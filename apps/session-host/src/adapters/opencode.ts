// OpenCode/ACP adapter (#352; S19 mapping table). Turns ACP notifications and
// host-correlated responses into the shared seven-kind session events. Message
// chunks are accumulated per message id and emitted once, split at the payload
// bound (D-A) so the carrying frame stays under the console's frame cap.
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

export interface OpenCodeAdapterOptions {
  nextHostEventId: () => string;
  now?: () => Date;
}

interface MessageBuffer {
  key: string;
  role: 'user' | 'agent';
  messageId: string;
  text: string;
}

const TOOL_STATES: Record<string, 'started' | 'updated' | 'finished'> = {
  pending: 'started',
  in_progress: 'updated',
  completed: 'finished',
  failed: 'finished',
};

export class OpenCodeAdapter implements HarnessAdapter {
  readonly key = 'ocbox';
  readonly canResume = true;
  private readonly nextHostEventId: () => string;
  private readonly now: () => Date;
  private message: MessageBuffer | null = null;

  constructor(options: OpenCodeAdapterOptions) {
    this.nextHostEventId = options.nextHostEventId;
    this.now = options.now ?? (() => new Date());
  }

  skillDir(home: string): string {
    return `${home}/.config/opencode/skills`;
  }

  toEvents(message: AdapterMessage): SessionEventDraft[] {
    switch (message.type) {
      case 'session_update':
        return this.sessionUpdate(message.sessionId, message.update);
      case 'prompt_result': {
        const events = this.flush(message.sessionId, true);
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
        const events = this.flush(message.sessionId, false);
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
      case 'permission_decided': {
        const events = this.flush(message.sessionId, false);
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

  toPermissionOptions(request: AcpPermissionRequest): PermissionOption[] {
    const offered = new Set<PermissionOption>();
    for (const option of request.options ?? []) {
      if (option.kind === 'allow_once' || option.kind === 'allow_always') {
        offered.add('allow_once');
      } else if (option.kind === 'reject_once' || option.kind === 'reject_always') {
        offered.add('deny');
      }
    }
    if (offered.has('allow_once')) {
      // Host-owned session scope is offered even though ACP has no such option.
      offered.add('allow_session');
    }
    if (offered.size === 0) {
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
        return this.messageChunk(sessionId, 'user', update, kind);
      case 'agent_message_chunk':
        return this.messageChunk(sessionId, 'agent', update, kind);
      case 'tool_call':
      case 'tool_call_update': {
        const events = this.flush(sessionId, false);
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
    update: Record<string, unknown>,
    _kind: string,
  ): SessionEventDraft[] {
    const messageId = typeof update.messageId === 'string' ? update.messageId : '';
    const key = `${role}:${messageId}`;
    const text = extractText(update.content);
    if (text.length === 0) {
      return [];
    }
    if (this.message !== null && this.message.key !== key) {
      const events = this.flush(sessionId, true);
      this.message = { key, role, messageId, text };
      return events;
    }
    if (this.message === null) {
      this.message = { key, role, messageId, text };
    } else {
      this.message.text += text;
    }
    return [];
  }

  private flush(sessionId: string, final: boolean): SessionEventDraft[] {
    const buffer = this.message;
    this.message = null;
    if (buffer === null || buffer.text.length === 0) {
      return [];
    }
    return splitMessage(sessionId, buffer, final, (type, payload) =>
      this.event(sessionId, type, payload),
    );
  }

  private toolEvent(sessionId: string, update: Record<string, unknown>): SessionEventDraft {
    const status = typeof update.status === 'string' ? update.status : '';
    const rawOutput = update.rawOutput;
    const hasToolError =
      typeof rawOutput === 'object' && rawOutput !== null && 'error' in rawOutput;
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

function splitMessage(
  sessionId: string,
  buffer: MessageBuffer,
  finalLast: boolean,
  make: (type: 'message', payload: Record<string, unknown>) => SessionEventDraft,
): SessionEventDraft[] {
  const { role, messageId, text } = buffer;
  const payloadFor = (part: string, final: boolean) => ({
    role,
    text: part,
    final,
    ...(messageId.length > 0 ? { messageId } : {}),
  });
  const base = {
    sessionId,
    hostEventId: 'measure',
    type: 'message' as const,
    at: new Date(0).toISOString(),
    payload: payloadFor('', false),
  };
  const overhead =
    sessionPayloadBytes(base) + Buffer.byteLength(role) + Buffer.byteLength(messageId);
  const budget = SESSION_EVENT_PAYLOAD_MAX_BYTES - overhead;
  const parts: string[] = [];
  let current = '';
  let used = 0;
  for (const character of text) {
    const size = Buffer.byteLength(JSON.stringify(character), 'utf8') - 2;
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
