// OpenCode/ACP adapter (#352; S19 mapping table). Turns ACP notifications and
// host-correlated responses into the shared seven-kind session events. Message
// chunks are coalesced per console session and flushed at most every 250 ms
// (#438), holding back the trailing code point so a boundary flush can close
// the run with exactly one non-empty `final: true` slice. Every slice is split
// at the payload bound (D-A) so the carrying frame stays under the console's
// frame cap.
import {
  PERMISSION_OPTIONS,
  type PermissionOption,
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  type SessionEventDraft,
  sessionPayloadBytes,
} from '@agents-jukebox/shared';

import type {
  AcpPermissionReply,
  AcpPermissionRequest,
  AdapterMessage,
  HarnessAdapter,
} from './adapter.js';

/** Owner decision (#438): coalesce ACP message chunks and flush at most every
 *  250 ms; boundary flushes are immediate. */
export const MESSAGE_FLUSH_INTERVAL_MS = 250;

export interface MessageFlushTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface OpenCodeAdapterOptions {
  nextHostEventId: () => string;
  now?: () => Date;
  /** Delivery for cadence flushes; boundary flushes come back from toEvents. */
  emit: (events: SessionEventDraft[]) => void;
  /** Test seam; defaults to node:timers. */
  timers?: MessageFlushTimers;
}

interface MessageBuffer {
  key: string; // `${role}:${kind}:${messageId}`
  role: 'user' | 'agent';
  kind: 'text' | 'thinking';
  messageId: string;
  /** Unemitted text; non-empty by construction. */
  text: string;
  /** JSON-escaped bytes `text` contributes to the serialized payload — the
   *  measure the payload cap is defined on (#438); maintained on append and
   *  after a streaming flush. */
  bytes: number;
}

interface SessionMessageState {
  buffer: MessageBuffer | null;
  timer: { readonly handle: unknown } | null;
  /** True once the turn ended (prompt result, prompt failure, harness exit):
   *  a late chunk must not reopen a run after `lifecycle turn_ended` (#438). */
  turnClosed: boolean;
}

const DEFAULT_MESSAGE_FLUSH_TIMERS: MessageFlushTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    // A cadence flush must not keep the process alive on its own.
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

const TOOL_STATES: Record<string, 'started' | 'updated' | 'finished'> = {
  pending: 'started',
  in_progress: 'updated',
  completed: 'finished',
  failed: 'finished',
};

export class OpenCodeAdapter implements HarnessAdapter {
  readonly key: string = 'ocbox';
  readonly canResume = true;
  private readonly nextHostEventId: () => string;
  private readonly now: () => Date;
  /** Per console session, one buffer + one cadence timer + the turn flag.
   *  Entries live for the process lifetime (like the host's session map), not
   *  per turn: pruning between turns would orphan a timer callback. Only
   *  `reset()` removes them. */
  private readonly messageStates = new Map<string, SessionMessageState>();
  private readonly timers: MessageFlushTimers;
  private readonly emit: (events: SessionEventDraft[]) => void;

  constructor(options: OpenCodeAdapterOptions) {
    this.nextHostEventId = options.nextHostEventId;
    this.now = options.now ?? (() => new Date());
    this.emit = options.emit;
    this.timers = options.timers ?? DEFAULT_MESSAGE_FLUSH_TIMERS;
  }

  skillDir(home: string): string {
    return `${home}/.config/opencode/skills`;
  }

  toEvents(message: AdapterMessage): SessionEventDraft[] {
    switch (message.type) {
      case 'session_update':
        return this.sessionUpdate(message.sessionId, message.update);
      case 'prompt_result': {
        const events = this.endTurn(message.sessionId);
        const usage = message.result.usage;
        if (usage !== undefined) {
          events.push(
            this.event(message.sessionId, 'usage', {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.totalTokens,
            }),
          );
        }
        events.push(this.event(message.sessionId, 'status', { state: 'idle' }));
        events.push(
          this.event(message.sessionId, 'lifecycle', {
            state: 'turn_ended',
            ...(typeof message.result.stopReason === 'string'
              ? { reason: message.result.stopReason }
              : {}),
          }),
        );
        return events;
      }
      case 'permission_request': {
        const events = this.flushFinal(message.sessionId);
        events.push(
          this.event(message.sessionId, 'permission', {
            requestId: message.requestId,
            state: 'requested',
            options: this.toPermissionOptions(message.request),
            ...(typeof message.request.toolCall?.title === 'string'
              ? { description: message.request.toolCall.title }
              : {}),
          }),
        );
        return events;
      }
      // Only the host's own auto-answered `allow_session` short-circuit uses
      // this variant: a console decision is recorded durably by the console
      // (with `decidedBy`), so the host must not append a second `decided`
      // event for it (the console's sweep owns the durable `expired` too).
      case 'permission_decided': {
        const events = this.flushFinal(message.sessionId);
        events.push(
          this.event(message.sessionId, 'permission', {
            requestId: message.requestId,
            state: 'decided',
            decision: message.decision,
          }),
        );
        return events;
      }
    }
  }

  /** S19 mapping: `once` → `allow_once`, `always` → `allow_session` (the
   *  host-owned process-memory scope, never a permanent grant), any reject
   *  → `deny`; unknown kinds are dropped. `allow_session` is implemented by
   *  selecting the harness's `allow_once` option and remembering the tool
   *  kind in the host, so it is only offered when that option exists. A
   *  harness with no reject path gets a synthesized `deny` implemented by
   *  cancelling the tool call (S19: cancel works). */
  toPermissionOptions(request: AcpPermissionRequest): PermissionOption[] {
    const offered = new Set<PermissionOption>();
    for (const option of request.options ?? []) {
      switch (option.kind) {
        case 'allow_once':
          offered.add('allow_once');
          break;
        case 'allow_always':
          offered.add('allow_session');
          break;
        case 'reject_once':
        case 'reject_always':
          offered.add('deny');
          break;
        default:
          break;
      }
    }
    if (offered.has('allow_session') && !offered.has('allow_once')) {
      offered.delete('allow_session');
    }
    if (!offered.has('deny')) {
      offered.add('deny');
    }
    return PERMISSION_OPTIONS.filter((option) => offered.has(option));
  }

  fromDecision(request: AcpPermissionRequest, decision: PermissionOption): AcpPermissionReply {
    if (decision === 'deny') {
      const reject = this.optionByKind(request, ['reject_once']);
      return reject === undefined
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: reject.optionId } };
    }
    // Never select `allow_always`: it is a permanent harness-side grant the
    // user did not approve and #356 cannot see. No one-shot option ⇒ cancel.
    const allow = this.optionByKind(request, ['allow_once']);
    return allow === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }

  private optionByKind(
    request: AcpPermissionRequest,
    kinds: string[],
  ): { optionId: string } | undefined {
    return (request.options ?? []).find(
      (option) => option.kind !== undefined && kinds.includes(option.kind),
    );
  }

  private sessionUpdate(sessionId: string, update: Record<string, unknown>): SessionEventDraft[] {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined;
    switch (kind) {
      case 'user_message_chunk':
        return this.messageChunk(sessionId, 'user', 'text', update);
      case 'agent_message_chunk':
        return this.messageChunk(sessionId, 'agent', 'text', update);
      // ACP reasoning stream. It is a message event with `kind: 'thinking'`
      // so the console can fold it into a collapsible row; an older console
      // that ignores the additive field renders it as ordinary agent text.
      case 'agent_thought_chunk':
        return this.messageChunk(sessionId, 'agent', 'thinking', update);
      case 'tool_call':
      case 'tool_call_update': {
        const events = this.flushFinal(sessionId);
        events.push(this.toolEvent(sessionId, update));
        return events;
      }
      default:
        // available_commands_update and future variants are not one of the
        // seven kinds; ignore them without failing the turn.
        return [];
    }
  }

  private messageChunk(
    sessionId: string,
    role: 'user' | 'agent',
    kind: 'text' | 'thinking',
    update: Record<string, unknown>,
  ): SessionEventDraft[] {
    const messageId = typeof update.messageId === 'string' ? update.messageId : '';
    const key = `${role}:${kind}:${messageId}`;
    const text = extractText(update.content);
    if (text.length === 0) {
      return [];
    }
    const state = this.stateFor(sessionId);
    if (state.turnClosed) {
      // Late session update after the turn's ended event: emit nothing rather
      // than reopen a run the console has already folded (#438).
      return [];
    }
    const events: SessionEventDraft[] = [];
    if (state.buffer !== null && state.buffer.key !== key) {
      events.push(...this.flushFinal(sessionId));
    }
    const chunkBytes = escapedTextBytes(text);
    const budget = messageTextBudget(role, kind, messageId);
    if (state.buffer !== null && state.buffer.bytes + chunkBytes > budget) {
      events.push(...this.flushStreaming(sessionId));
    }
    if (state.buffer === null) {
      state.buffer = { key, role, kind, messageId, text: '', bytes: 0 };
    }
    const buffer = state.buffer;
    buffer.text += text;
    buffer.bytes += chunkBytes;
    if (buffer.bytes > budget) {
      events.push(...this.flushStreaming(sessionId));
    }
    this.armFlushTimer(sessionId, state);
    return events;
  }

  private stateFor(sessionId: string): SessionMessageState {
    let state = this.messageStates.get(sessionId);
    if (state === undefined) {
      state = { buffer: null, timer: null, turnClosed: false };
      this.messageStates.set(sessionId, state);
    }
    return state;
  }

  /** Reopen the session for the next turn; the host calls this before it
   *  sends `session/prompt` (#438). */
  beginTurn(sessionId: string): void {
    this.stateFor(sessionId).turnClosed = false;
  }

  /** Flush the held tail as final and close the turn. A chunk arriving after
   *  this is dropped, so no `message` event can follow the turn's ended
   *  event (#438). */
  endTurn(sessionId: string): SessionEventDraft[] {
    const events = this.flushFinal(sessionId);
    this.stateFor(sessionId).turnClosed = true;
    return events;
  }

  private clearFlushTimer(state: SessionMessageState): void {
    if (state.timer === null) {
      return;
    }
    this.timers.clearTimeout(state.timer.handle);
    state.timer = null;
  }

  private armFlushTimer(sessionId: string, state: SessionMessageState): void {
    if (state.timer !== null || state.buffer === null) {
      return;
    }
    state.timer = {
      handle: this.timers.setTimeout(() => {
        const current = this.messageStates.get(sessionId);
        if (current !== state) {
          return;
        }
        state.timer = null;
        const events = this.flushStreaming(sessionId);
        if (events.length > 0) {
          this.emit(events);
        }
      }, MESSAGE_FLUSH_INTERVAL_MS),
    };
  }

  /** Emit everything but the trailing code point as non-final slices. */
  private flushStreaming(sessionId: string): SessionEventDraft[] {
    const state = this.messageStates.get(sessionId);
    if (state === undefined) {
      return [];
    }
    this.clearFlushTimer(state);
    const buffer = state.buffer;
    if (buffer === null) {
      return [];
    }
    const { head, tail } = splitTrailingCodePoint(buffer.text);
    if (head.length === 0) {
      return []; // one code point held: nothing to stream
    }
    buffer.text = tail;
    buffer.bytes = escapedTextBytes(tail);
    return splitMessage(buffer, head, false, (type, payload) =>
      this.event(sessionId, type, payload),
    );
  }

  /** Emit the remainder (including the held code point) as final and close. */
  private flushFinal(sessionId: string): SessionEventDraft[] {
    const state = this.messageStates.get(sessionId);
    if (state === undefined) {
      return [];
    }
    this.clearFlushTimer(state);
    const buffer = state.buffer;
    state.buffer = null;
    if (buffer === null) {
      return [];
    }
    return splitMessage(buffer, buffer.text, true, (type, payload) =>
      this.event(sessionId, type, payload),
    );
  }

  reset(): void {
    for (const state of this.messageStates.values()) {
      this.clearFlushTimer(state);
      state.buffer = null;
    }
    this.messageStates.clear();
  }

  private toolEvent(sessionId: string, update: Record<string, unknown>): SessionEventDraft {
    const status = typeof update.status === 'string' ? update.status : '';
    const rawOutput = update.rawOutput;
    // #386 — qwen's `rawOutput` always carries `error`, `null` on success; only
    // a non-null error is a failure (a present key alone is not).
    const rawError =
      typeof rawOutput === 'object' && rawOutput !== null
        ? (rawOutput as { error?: unknown }).error
        : undefined;
    const hasToolError = rawError !== undefined && rawError !== null;
    const state = TOOL_STATES[status] ?? 'updated';
    const outcome =
      hasToolError || status === 'failed' ? 'failed' : status === 'completed' ? 'ok' : undefined;
    return this.event(sessionId, 'tool', {
      callId: typeof update.toolCallId === 'string' ? update.toolCallId : 'tool',
      name:
        typeof update.title === 'string'
          ? update.title
          : typeof update.kind === 'string'
            ? update.kind
            : 'tool',
      state,
      ...(outcome === undefined ? {} : { outcome }),
    });
  }

  private event(
    sessionId: string,
    type: 'message' | 'tool' | 'permission' | 'status' | 'file' | 'usage' | 'lifecycle',
    payload: Record<string, unknown>,
  ): SessionEventDraft {
    return {
      sessionId,
      hostEventId: this.nextHostEventId(),
      type,
      at: this.now().toISOString(),
      payload,
    } as SessionEventDraft;
  }
}

function extractText(content: unknown): string {
  if (typeof content !== 'object' || content === null || !('text' in content)) {
    return '';
  }
  return typeof content.text === 'string' ? content.text : '';
}

/** JSON-escaped UTF-8 bytes a text value contributes inside the serialized
 *  payload (`JSON.stringify` quotes stripped). This — not the raw UTF-8
 *  length — is what the payload cap bounds: escapes like `\n` expand, so a
 *  raw-byte check lets escape-heavy text cross the cap (#438). */
function escapedTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;
}

function splitMessage(
  buffer: MessageBuffer,
  text: string,
  finalLast: boolean,
  make: (type: 'message', payload: Record<string, unknown>) => SessionEventDraft,
): SessionEventDraft[] {
  const { role, kind, messageId } = buffer;
  const payloadFor = (part: string, final: boolean) => ({
    role,
    text: part,
    final,
    ...(kind === 'thinking' ? { kind: 'thinking' as const } : {}),
    ...(messageId.length > 0 ? { messageId } : {}),
  });
  const budget = messageTextBudget(role, kind, messageId);
  const parts: string[] = [];
  let current = '';
  let used = 0;
  for (const character of text) {
    const size = escapedTextBytes(character);
    if (used + size > budget && current.length > 0) {
      parts.push(current);
      current = '';
      used = 0;
    }
    current += character;
    used += size;
  }
  parts.push(current);
  return parts.map((part, index) =>
    make('message', payloadFor(part, finalLast && index === parts.length - 1)),
  );
}

function messageTextBudget(
  role: 'user' | 'agent',
  kind: 'text' | 'thinking',
  messageId: string,
): number {
  const base = {
    sessionId: 'measure',
    hostEventId: 'measure',
    type: 'message' as const,
    at: new Date(0).toISOString(),
    payload: {
      role,
      text: '',
      final: false,
      ...(kind === 'thinking' ? { kind: 'thinking' as const } : {}),
      ...(messageId.length > 0 ? { messageId } : {}),
    },
  };
  return (
    SESSION_EVENT_PAYLOAD_MAX_BYTES -
    (sessionPayloadBytes(base) + Buffer.byteLength(role) + Buffer.byteLength(messageId))
  );
}

/** Split at the last code point without breaking a surrogate pair. `text` is
 *  non-empty by the buffer invariant. */
function splitTrailingCodePoint(text: string): { head: string; tail: string } {
  let start = text.length - 1;
  const last = text.charCodeAt(start);
  if (last >= 0xdc00 && last <= 0xdfff && start > 0) {
    const high = text.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) {
      start -= 1;
    }
  }
  return { head: text.slice(0, start), tail: text.slice(start) };
}
