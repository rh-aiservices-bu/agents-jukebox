import {
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  SESSION_FRAME_MAX_BYTES,
  sessionPayloadBytes,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { OpenCodeAdapter } from '../adapters/opencode.js';

const SESSION = 'console-session-1';

function makeAdapter(): OpenCodeAdapter {
  let counter = 0;
  const nextHostEventId = (): string => {
    counter += 1;
    return `host-${counter}`;
  };
  return new OpenCodeAdapter({
    nextHostEventId,
    now: () => new Date('2026-12-04T12:00:00.000Z'),
  });
}

function chunk(
  text: string,
  messageId = 'm1',
): {
  type: 'session_update';
  sessionId: string;
  update: Record<string, unknown>;
} {
  return {
    type: 'session_update',
    sessionId: SESSION,
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    },
  };
}

describe('OpenCode adapter (#352, S19 mapping)', () => {
  it('maps a full turn: message, tools, usage, idle, turn end', () => {
    const adapter = makeAdapter();
    const events = [
      ...adapter.toEvents(chunk('Hel')),
      ...adapter.toEvents(chunk('lo')),
      ...adapter.toEvents(chunk('!')),
      ...adapter.toEvents({
        type: 'session_update',
        sessionId: SESSION,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'read a file',
          kind: 'read',
          status: 'pending',
        },
      }),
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
      final: false,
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

  it('splits a 300 KiB multi-byte answer at the payload bound on UTF-8 boundaries', () => {
    const adapter = makeAdapter();
    const text = 'é'.repeat(150_000);
    const events = [
      ...adapter.toEvents(chunk(text, 'big')),
      ...adapter.toEvents({
        type: 'prompt_result',
        sessionId: SESSION,
        result: { stopReason: 'end_turn' },
      }),
    ].filter((event) => event.type === 'message');

    expect(events.length).toBeGreaterThan(1);
    expect(events.map((event) => (event.payload as { text: string }).text).join('')).toBe(text);
    for (const [index, event] of events.entries()) {
      expect(sessionPayloadBytes(event)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
      const frame = { type: 'event', event };
      expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThanOrEqual(
        SESSION_FRAME_MAX_BYTES,
      );
      expect((event.payload as { final: boolean }).final).toBe(index === events.length - 1);
      expect((event.payload as { text: string }).text).not.toContain('\uFFFD');
    }
  });

  it('offers only allow_once/allow_session/deny and maps decisions to the harness options', () => {
    const adapter = makeAdapter();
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
    const adapter = makeAdapter();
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
    const adapter = makeAdapter();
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
    const adapter = makeAdapter();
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
    const adapter = makeAdapter();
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
