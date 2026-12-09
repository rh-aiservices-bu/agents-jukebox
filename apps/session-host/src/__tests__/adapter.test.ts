import {
  checkSessionEventDraft,
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  SESSION_FRAME_MAX_BYTES,
  type SessionEventDraft,
  sessionPayloadBytes,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import type { AdapterMessage } from '../adapters/adapter.js';
import {
  MESSAGE_FLUSH_INTERVAL_MS,
  type MessageFlushTimers,
  OpenCodeAdapter,
} from '../adapters/opencode.js';

const SESSION = 'console-session-1';
const SESSION_TWO = 'console-session-2';

class ManualTimers implements MessageFlushTimers {
  private next = 1;
  private now = 0;
  private readonly queue = new Map<number, { at: number; run: () => void }>();
  readonly delays: number[] = [];

  setTimeout = (run: () => void, ms: number): number => {
    const handle = this.next;
    this.next += 1;
    this.delays.push(ms);
    this.queue.set(handle, { at: this.now + ms, run });
    return handle;
  };

  clearTimeout = (handle: unknown): void => {
    this.queue.delete(handle as number);
  };

  advance(ms: number): void {
    this.now += ms;
    for (;;) {
      const due = [...this.queue.entries()]
        .filter(([, timer]) => timer.at <= this.now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) {
        return;
      }
      this.queue.delete(due[0]);
      due[1].run();
    }
  }
}

function makeAdapter(): {
  adapter: OpenCodeAdapter;
  emitted: SessionEventDraft[];
  timers: ManualTimers;
} {
  let counter = 0;
  const nextHostEventId = (): string => {
    counter += 1;
    return `host-${counter}`;
  };
  const emitted: SessionEventDraft[] = [];
  const timers = new ManualTimers();
  const adapter = new OpenCodeAdapter({
    nextHostEventId,
    now: () => new Date('2026-12-04T12:00:00.000Z'),
    emit: (events) => emitted.push(...events),
    timers,
  });
  return { adapter, emitted, timers };
}

function chunk(
  text: string,
  messageId = 'm1',
  sessionId = SESSION,
): {
  type: 'session_update';
  sessionId: string;
  update: Record<string, unknown>;
} {
  return {
    type: 'session_update',
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    },
  };
}

function thoughtChunk(
  text: string,
  messageId = 'm1',
  sessionId = SESSION,
): {
  type: 'session_update';
  sessionId: string;
  update: Record<string, unknown>;
} {
  return {
    type: 'session_update',
    sessionId,
    update: {
      sessionUpdate: 'agent_thought_chunk',
      messageId,
      content: { type: 'text', text },
    },
  };
}

function toolCall(toolCallId = 'call-1'): AdapterMessage {
  return {
    type: 'session_update',
    sessionId: SESSION,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'read a file',
      kind: 'read',
      status: 'pending',
    },
  };
}

function promptResult(sessionId = SESSION): AdapterMessage {
  return { type: 'prompt_result', sessionId, result: { stopReason: 'end_turn' } };
}

function take(
  adapter: OpenCodeAdapter,
  emitted: SessionEventDraft[],
  message: AdapterMessage,
): SessionEventDraft[] {
  const events = adapter.toEvents(message);
  emitted.push(...events);
  return events;
}

function messageText(event: SessionEventDraft): string {
  return event.type === 'message' ? event.payload.text : '';
}

function messageFinal(event: SessionEventDraft): boolean {
  return event.type === 'message' ? event.payload.final : false;
}

describe('OpenCode adapter (#352, S19 mapping)', () => {
  it('maps a full turn: message, tools, usage, idle, turn end', () => {
    const { adapter } = makeAdapter();
    const events = [
      ...adapter.toEvents(chunk('Hel')),
      ...adapter.toEvents(chunk('lo')),
      ...adapter.toEvents(chunk('!')),
      ...adapter.toEvents(toolCall()),
      ...adapter.toEvents({
        type: 'session_update',
        sessionId: SESSION,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'completed',
          rawOutput: { output: 'ok' },
        },
      }),
      ...adapter.toEvents({
        type: 'prompt_result',
        sessionId: SESSION,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
        },
      }),
    ];

    expect(events.map((event) => event.type)).toEqual([
      'message',
      'tool',
      'tool',
      'usage',
      'status',
      'lifecycle',
    ]);
    expect(events[0]?.payload).toEqual({
      role: 'agent',
      text: 'Hello!',
      final: true,
      messageId: 'm1',
    });
    expect(events[1]?.payload).toMatchObject({
      callId: 'call-1',
      name: 'read a file',
      state: 'started',
    });
    expect(events[2]?.payload).toMatchObject({
      callId: 'call-1',
      state: 'finished',
      outcome: 'ok',
    });
    expect(events[3]?.payload).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
    expect(events[4]?.payload).toEqual({ state: 'idle' });
    expect(events[5]?.payload).toEqual({ state: 'turn_ended', reason: 'end_turn' });
    expect(new Set(events.map((event) => event.hostEventId)).size).toBe(events.length);
  });

  it('treats a present-but-null rawOutput.error as success (#386, qwen)', () => {
    const { adapter } = makeAdapter();
    const events = adapter.toEvents({
      type: 'session_update',
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-2',
        status: 'in_progress',
        rawOutput: { output: 'finished', error: null },
      },
    });
    expect(events[0]?.payload).toMatchObject({ callId: 'call-2', state: 'updated' });
    const done = adapter.toEvents({
      type: 'session_update',
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-2',
        status: 'completed',
        rawOutput: { output: 'finished', error: null },
      },
    });
    expect(done[0]?.payload).toMatchObject({ outcome: 'ok' });
    const failed = adapter.toEvents({
      type: 'session_update',
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-3',
        status: 'completed',
        rawOutput: { error: 'boom' },
      },
    });
    expect(failed[0]?.payload).toMatchObject({ outcome: 'failed' });
  });

  it('coalesces chunks and streams non-final at the cadence', () => {
    const { adapter, emitted, timers } = makeAdapter();
    take(adapter, emitted, chunk('aaa'));
    timers.advance(100);
    take(adapter, emitted, chunk('bbb'));
    timers.advance(100);
    take(adapter, emitted, chunk('ccc'));
    expect(emitted).toEqual([]);

    timers.advance(50);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.payload).toEqual({
      role: 'agent',
      text: 'aaabbbcc',
      final: false,
      messageId: 'm1',
    });
    expect(timers.delays).toEqual([MESSAGE_FLUSH_INTERVAL_MS]);
  });

  it('closes the streamed run with exactly one final slice', () => {
    const { adapter, emitted, timers } = makeAdapter();
    for (const text of ['aaa', 'bbb', 'ccc']) {
      take(adapter, emitted, chunk(text));
    }
    timers.advance(250);
    take(adapter, emitted, chunk('ddd'));
    timers.advance(250);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.payload).toEqual({
      role: 'agent',
      text: 'cdd',
      final: false,
      messageId: 'm1',
    });

    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages.map(messageText).join('')).toBe('aaabbbcccddd');
    expect(messages.filter(messageFinal)).toHaveLength(1);
    expect(messages.at(-1)?.payload).toEqual({
      role: 'agent',
      text: 'd',
      final: true,
      messageId: 'm1',
    });

    const count = emitted.length;
    timers.advance(1_000);
    expect(emitted).toHaveLength(count);
  });

  it('turn end before the cadence flushes everything as one final slice', () => {
    const { adapter, emitted, timers } = makeAdapter();
    take(adapter, emitted, chunk('abc'));
    take(adapter, emitted, promptResult());

    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.payload).toEqual({
      role: 'agent',
      text: 'abc',
      final: true,
      messageId: 'm1',
    });

    const count = emitted.length;
    timers.advance(1_000);
    expect(emitted).toHaveLength(count);
  });

  it('flushes and finalizes pending text before a tool call', () => {
    const buffered = makeAdapter();
    take(buffered.adapter, buffered.emitted, chunk('hello'));
    const events = take(buffered.adapter, buffered.emitted, toolCall());
    expect(events.map((event) => event.type)).toEqual(['message', 'tool']);
    expect(events[0]?.payload).toEqual({
      role: 'agent',
      text: 'hello',
      final: true,
      messageId: 'm1',
    });

    const streamed = makeAdapter();
    take(streamed.adapter, streamed.emitted, chunk('hello'));
    streamed.timers.advance(250);
    const afterCadence = take(streamed.adapter, streamed.emitted, toolCall());
    expect(afterCadence.map((event) => event.type)).toEqual(['message', 'tool']);
    expect(afterCadence[0]?.payload).toEqual({
      role: 'agent',
      text: 'o',
      final: true,
      messageId: 'm1',
    });
  });

  it('finalizes pending text before a permission request', () => {
    const { adapter, emitted } = makeAdapter();
    take(adapter, emitted, chunk('waiting'));
    const events = take(adapter, emitted, {
      type: 'permission_request',
      sessionId: SESSION,
      requestId: 'req-1',
      request: {
        sessionId: 'ses_1',
        toolCall: { toolCallId: 'c', title: 'edit', kind: 'edit', status: 'pending' },
        options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
      },
    });
    expect(events.map((event) => event.type)).toEqual(['message', 'permission']);
    expect(events[0]?.payload).toEqual({
      role: 'agent',
      text: 'waiting',
      final: true,
      messageId: 'm1',
    });
  });

  it('finalizes the previous run on a message-id change', () => {
    const { adapter, emitted } = makeAdapter();
    take(adapter, emitted, chunk('first', 'm1'));
    const switched = take(adapter, emitted, chunk('second', 'm2'));
    expect(switched).toHaveLength(1);
    expect(switched[0]?.payload).toEqual({
      role: 'agent',
      text: 'first',
      final: true,
      messageId: 'm1',
    });

    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages).toHaveLength(2);
    expect(messages[1]?.payload).toEqual({
      role: 'agent',
      text: 'second',
      final: true,
      messageId: 'm2',
    });
  });

  it('maps ACP thought chunks to a thinking message kind, separate from text', () => {
    const { adapter, emitted } = makeAdapter();
    // The thought is held in its own buffer.
    expect(take(adapter, emitted, thoughtChunk('weigh'))).toHaveLength(0);

    // Switching to ordinary agent text finalizes the thought first.
    const switched = take(adapter, emitted, chunk('answer'));
    expect(switched.map((event) => event.type)).toEqual(['message']);
    expect(switched[0]?.payload).toEqual({
      role: 'agent',
      text: 'weigh',
      final: true,
      kind: 'thinking',
      messageId: 'm1',
    });

    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages).toHaveLength(2);
    expect(messages[1]?.payload).toEqual({
      role: 'agent',
      text: 'answer',
      final: true,
      messageId: 'm1',
    });
    for (const message of messages) {
      expect(checkSessionEventDraft(message).ok).toBe(true);
    }
  });

  it('keeps per-session buffers and timers separate', () => {
    const { adapter, emitted, timers } = makeAdapter();
    take(adapter, emitted, chunk('aaa', 'm1', SESSION));
    take(adapter, emitted, chunk('bbb', 'm1', SESSION_TWO));
    timers.advance(250);

    const streamed = emitted.filter((event) => event.type === 'message');
    expect(streamed).toHaveLength(2);
    expect(streamed.find((event) => event.sessionId === SESSION)?.payload).toEqual({
      role: 'agent',
      text: 'aa',
      final: false,
      messageId: 'm1',
    });
    expect(streamed.find((event) => event.sessionId === SESSION_TWO)?.payload).toEqual({
      role: 'agent',
      text: 'bb',
      final: false,
      messageId: 'm1',
    });

    const endOne = take(adapter, emitted, promptResult(SESSION));
    expect(endOne.filter((event) => event.type === 'message')).toHaveLength(1);
    expect(endOne[0]?.payload).toEqual({
      role: 'agent',
      text: 'a',
      final: true,
      messageId: 'm1',
    });
    const endTwo = take(adapter, emitted, promptResult(SESSION_TWO));
    expect(endTwo.filter((event) => event.type === 'message')).toHaveLength(1);
    expect(endTwo[0]?.payload).toEqual({
      role: 'agent',
      text: 'b',
      final: true,
      messageId: 'm1',
    });
  });

  it('holds back a whole surrogate pair at a cadence flush', () => {
    const { adapter, emitted, timers } = makeAdapter();
    take(adapter, emitted, chunk('a\u{1F600}'));
    timers.advance(250);
    expect(emitted[0]?.payload).toEqual({
      role: 'agent',
      text: 'a',
      final: false,
      messageId: 'm1',
    });
    take(adapter, emitted, promptResult());
    expect(emitted[1]?.payload).toEqual({
      role: 'agent',
      text: '\u{1F600}',
      final: true,
      messageId: 'm1',
    });
    expect(emitted.map((event) => messageText(event)).join('')).toBe('a\u{1F600}');
    for (const event of emitted) {
      expect(messageText(event)).not.toContain('\uFFFD');
    }
  });

  it('flushes the coalesced buffer before a chunk would exceed the payload cap', () => {
    const { adapter, emitted } = makeAdapter();
    const first = 'x'.repeat(150_000);
    const second = 'x'.repeat(150_000);
    take(adapter, emitted, chunk(first, 'cap'));

    const split = take(adapter, emitted, chunk(second, 'cap'));
    expect(split).toHaveLength(1);
    expect(split[0]?.type).toBe('message');
    expect(split[0]?.payload).toEqual({
      role: 'agent',
      text: 'x'.repeat(149_999),
      final: false,
      messageId: 'cap',
    });

    const end = take(adapter, emitted, promptResult()).filter((event) => event.type === 'message');
    expect(end).toHaveLength(1);
    expect(end[0]?.payload).toEqual({
      role: 'agent',
      text: 'x'.repeat(150_001),
      final: true,
      messageId: 'cap',
    });

    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages.map(messageText).join('')).toBe(first + second);
    for (const event of messages) {
      expect(sessionPayloadBytes(event)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
      const frame = { type: 'event', event };
      expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThanOrEqual(
        SESSION_FRAME_MAX_BYTES,
      );
    }
  });

  it('flushes immediately when escape-heavy text crosses the payload cap', () => {
    const { adapter, emitted } = makeAdapter();
    // Each chunk is 45_000 code points of 'x\n': 90_000 raw bytes but 135_000
    // JSON-escaped bytes, so two in one window cross the cap only in the
    // serialized measure (#438 acceptance finding).
    const half = 'x\n'.repeat(45_000);
    take(adapter, emitted, chunk(half, 'esc'));
    expect(emitted).toEqual([]);

    const split = take(adapter, emitted, chunk(half, 'esc'));
    expect(split.length).toBeGreaterThan(0);
    expect(split.every((event) => event.type === 'message')).toBe(true);
    expect(split.every((event) => messageFinal(event) === false)).toBe(true);

    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages.map(messageText).join('')).toBe(half + half);
    expect(messageFinal(messages.at(-1) as SessionEventDraft)).toBe(true);
    for (const event of messages) {
      expect(sessionPayloadBytes(event)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
      const frame = { type: 'event', event };
      expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThanOrEqual(
        SESSION_FRAME_MAX_BYTES,
      );
    }
  });

  it('splits a single oversized multi-byte chunk immediately', () => {
    const { adapter, emitted } = makeAdapter();
    const text = 'é'.repeat(150_000);
    take(adapter, emitted, chunk(text, 'big'));
    const streamed = emitted.filter((event) => event.type === 'message');
    expect(streamed.length).toBeGreaterThan(1);
    expect(streamed.every((event) => messageFinal(event) === false)).toBe(true);
    expect(streamed.map(messageText).join('')).toBe('é'.repeat(149_999));

    take(adapter, emitted, promptResult());
    const events = emitted.filter((event) => event.type === 'message');
    expect(events.length).toBeGreaterThan(2);
    expect(events.map(messageText).join('')).toBe(text);
    for (const [index, event] of events.entries()) {
      expect(sessionPayloadBytes(event)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
      const frame = { type: 'event', event };
      expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThanOrEqual(
        SESSION_FRAME_MAX_BYTES,
      );
      expect(messageFinal(event)).toBe(index === events.length - 1);
      expect(messageText(event)).not.toContain('\uFFFD');
    }
  });

  it('reset drops the buffer and cancels the cadence timer', () => {
    const { adapter, emitted, timers } = makeAdapter();
    take(adapter, emitted, chunk('pending text'));
    adapter.reset();
    timers.advance(1_000);
    expect(emitted).toEqual([]);

    const end = take(adapter, emitted, promptResult());
    expect(end.filter((event) => event.type === 'message')).toEqual([]);
  });

  it('finalizes the held tail when the host ends a failed turn', () => {
    const { adapter, emitted, timers } = makeAdapter();
    adapter.beginTurn(SESSION);
    take(adapter, emitted, chunk('partial'));
    timers.advance(250);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.payload).toEqual({
      role: 'agent',
      text: 'partia',
      final: false,
      messageId: 'm1',
    });

    const ended = adapter.endTurn(SESSION);
    emitted.push(...ended);
    expect(ended).toHaveLength(1);
    expect(ended[0]?.payload).toEqual({
      role: 'agent',
      text: 'l',
      final: true,
      messageId: 'm1',
    });
    const count = emitted.length;
    timers.advance(1_000);
    expect(emitted).toHaveLength(count);

    // The next turn starts clean: no held tail is folded into its text.
    adapter.beginTurn(SESSION);
    take(adapter, emitted, chunk('next', 'm2'));
    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages.map(messageText)).toEqual(['partia', 'l', 'next']);
    expect(messages.at(-1)?.payload).toEqual({
      role: 'agent',
      text: 'next',
      final: true,
      messageId: 'm2',
    });
  });

  it('drops a chunk that arrives after the turn ended', () => {
    const { adapter, emitted, timers } = makeAdapter();
    adapter.beginTurn(SESSION);
    take(adapter, emitted, chunk('done'));
    take(adapter, emitted, promptResult());
    const endedIndex = emitted.findIndex(
      (event) => event.type === 'lifecycle' && event.payload.state === 'turn_ended',
    );
    expect(endedIndex).toBeGreaterThan(-1);
    const count = emitted.length;

    expect(take(adapter, emitted, chunk('late'))).toEqual([]);
    timers.advance(1_000);
    expect(emitted).toHaveLength(count);
    expect(emitted.slice(endedIndex + 1).filter((event) => event.type === 'message')).toEqual([]);

    adapter.beginTurn(SESSION);
    take(adapter, emitted, chunk('next'));
    take(adapter, emitted, promptResult());
    const messages = emitted.filter((event) => event.type === 'message');
    expect(messages.map(messageText)).toEqual(['done', 'next']);
    expect(messages.every(messageFinal)).toBe(true);
  });

  it('offers only allow_once/allow_session/deny and maps decisions to the harness options', () => {
    const { adapter } = makeAdapter();
    const request = {
      sessionId: 'ses_1',
      toolCall: { toolCallId: 'c', title: 'edit', kind: 'edit', status: 'pending' },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    expect(adapter.toPermissionOptions(request)).toEqual(['allow_once', 'allow_session', 'deny']);
    expect(adapter.fromDecision(request, 'allow_once')).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' },
    });
    expect(adapter.fromDecision(request, 'allow_session')).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' },
    });
    expect(adapter.fromDecision(request, 'deny')).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    expect(adapter.fromDecision({ sessionId: 's', options: [] }, 'deny')).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(
      adapter.fromDecision(
        {
          sessionId: 's',
          options: [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }],
        },
        'allow_once',
      ),
    ).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('drops session scope when there is no one-shot option and keeps deny', () => {
    const { adapter } = makeAdapter();
    const alwaysOnly = {
      sessionId: 's',
      options: [
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    expect(adapter.toPermissionOptions(alwaysOnly)).toEqual(['deny']);
    expect(adapter.fromDecision(alwaysOnly, 'deny')).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject' },
    });

    const onceAndReject = {
      sessionId: 's',
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_always', name: 'Never', kind: 'reject_always' },
      ],
    };
    expect(adapter.toPermissionOptions(onceAndReject)).toEqual(['allow_once', 'deny']);
    expect(adapter.fromDecision(onceAndReject, 'deny')).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('synthesizes deny as a cancel when the harness offers no reject path', () => {
    const { adapter } = makeAdapter();
    const request = {
      sessionId: 's',
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
    };
    expect(adapter.fromDecision(request, 'deny')).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(adapter.toPermissionOptions(request)).toEqual(['allow_once', 'deny']);
  });

  it('never emits allow_always or an unknown kind in the requested event', () => {
    const { adapter } = makeAdapter();
    const events = adapter.toEvents({
      type: 'permission_request',
      sessionId: SESSION,
      requestId: 'req-1',
      request: {
        sessionId: 'ses_1',
        toolCall: { toolCallId: 'c', title: 'edit', kind: 'edit', status: 'pending' },
        options: [
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'weird', name: 'Something', kind: 'future_kind' },
        ],
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      requestId: 'req-1',
      state: 'requested',
      options: ['allow_once', 'allow_session', 'deny'],
      description: 'edit',
    });
    expect(JSON.stringify(events[0]?.payload)).not.toContain('allow_always');
  });

  it('ignores unknown update variants and maps user chunks to the user role', () => {
    const { adapter } = makeAdapter();
    expect(
      adapter.toEvents({
        type: 'session_update',
        sessionId: SESSION,
        update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
      }),
    ).toEqual([]);
    const events = [
      ...adapter.toEvents({
        type: 'session_update',
        sessionId: SESSION,
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u1',
          content: { type: 'text', text: 'question' },
        },
      }),
      ...adapter.toEvents({ type: 'prompt_result', sessionId: SESSION, result: {} }),
    ];
    expect(events[0]?.payload).toMatchObject({ role: 'user', text: 'question', final: true });
  });
});
