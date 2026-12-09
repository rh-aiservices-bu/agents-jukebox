import type { SessionEventDraft } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import type { AcpPermissionRequest, AdapterMessage } from '../adapters/adapter.js';
import { ClaudeCodeAdapter } from '../adapters/claude.js';
import { CodexAdapter } from '../adapters/codex.js';
import { selectAdapter } from '../adapters/factory.js';
import { HermesAdapter } from '../adapters/hermes.js';
import { OmpAdapter } from '../adapters/omp.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';
import { QwenAdapter } from '../adapters/qwen.js';

const SESSION = 'console-session-1';

function makeAdapter(): { adapter: HermesAdapter; emitted: SessionEventDraft[] } {
  let counter = 0;
  const emitted: SessionEventDraft[] = [];
  const adapter = new HermesAdapter({
    nextHostEventId: () => {
      counter += 1;
      return `host-${counter}`;
    },
    now: () => new Date('2026-12-07T12:00:00.000Z'),
    emit: (events) => emitted.push(...events),
    // Cadence flushes never fire; every assertion is a boundary the test
    // drives explicitly (tool call, prompt result).
    timers: { setTimeout: () => 0, clearTimeout: () => undefined },
  });
  return { adapter, emitted };
}

function chunk(text: string, messageId = 'm1'): AdapterMessage {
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

function toolCall(status: string): AdapterMessage {
  return {
    type: 'session_update',
    sessionId: SESSION,
    update: {
      sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
      toolCallId: 'call-1',
      title: 'read a file',
      kind: 'read',
      status,
    },
  };
}

/** Hermes's real ACP option ids and kinds (`acp_adapter/permissions.py`). */
const HERMES_OPTIONS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_session', name: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  { optionId: 'deny_always', name: 'Always deny', kind: 'reject_always' },
];

function request(options: AcpPermissionRequest['options']): AcpPermissionRequest {
  return { sessionId: SESSION, toolCall: { toolCallId: 'call-1' }, options };
}

describe('HermesAdapter (#378)', () => {
  it('maps a full Hermes turn: message, tool, usage, idle, turn end', () => {
    const { adapter, emitted } = makeAdapter();
    emitted.push(...adapter.toEvents(chunk('Hello ')));
    emitted.push(...adapter.toEvents(chunk('Hermes')));
    // The tool call is the boundary that flushes the held message.
    emitted.push(...adapter.toEvents(toolCall('pending')));
    emitted.push(...adapter.toEvents(toolCall('completed')));
    emitted.push(
      ...adapter.toEvents({
        type: 'prompt_result',
        sessionId: SESSION,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
        },
      }),
    );

    const message = emitted.find((event) => event.type === 'message');
    expect(message).toBeDefined();
    if (message?.type !== 'message') throw new Error('no message event');
    expect(message.payload).toMatchObject({ role: 'agent', text: 'Hello Hermes', final: true });

    const tools = emitted.filter((event) => event.type === 'tool');
    expect(tools.map((event) => (event.type === 'tool' ? event.payload.state : ''))).toEqual([
      'started',
      'finished',
    ]);

    const usage = emitted.find((event) => event.type === 'usage');
    expect(usage?.type === 'usage' ? usage.payload : undefined).toMatchObject({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
    });
    expect(emitted.some((event) => event.type === 'status' && event.payload.state === 'idle')).toBe(
      true,
    );
    expect(
      emitted.some(
        (event) =>
          event.type === 'lifecycle' &&
          event.payload.state === 'turn_ended' &&
          event.payload.reason === 'end_turn',
      ),
    ).toBe(true);
  });

  it('offers only allow_once, allow_session and deny — never a permanent allow', () => {
    const { adapter } = makeAdapter();
    expect(adapter.toPermissionOptions(request(HERMES_OPTIONS))).toEqual([
      'allow_once',
      'allow_session',
      'deny',
    ]);
  });

  it('maps allow_session to the allow_session option id, never allow_always', () => {
    const { adapter } = makeAdapter();
    const hermesRequest = request(HERMES_OPTIONS);
    expect(adapter.fromDecision(hermesRequest, 'allow_session')).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_session' },
    });
    expect(adapter.fromDecision(hermesRequest, 'allow_once')).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(adapter.fromDecision(hermesRequest, 'deny')).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    });
  });

  it('drops a permanent-only offer and cancels a session allow without one', () => {
    const { adapter } = makeAdapter();
    const permanentOnly = request([{ optionId: 'allow_always', kind: 'allow_always' }]);
    expect(adapter.toPermissionOptions(permanentOnly)).toEqual(['deny']);
    expect(adapter.fromDecision(permanentOnly, 'allow_session')).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('deny uses the one-shot reject and cancels without one', () => {
    const { adapter } = makeAdapter();
    expect(
      adapter.fromDecision(request([{ optionId: 'deny', kind: 'reject_once' }]), 'deny'),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(
      adapter.fromDecision(request([{ optionId: 'deny_always', kind: 'reject_always' }]), 'deny'),
    ).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('skillDir is <home>/.hermes/skills and canResume is true', () => {
    const { adapter } = makeAdapter();
    expect(adapter.key).toBe('hmbox');
    expect(adapter.canResume).toBe(true);
    expect(adapter.skillDir('/sandbox/home')).toBe('/sandbox/home/.hermes/skills');
  });

  it('{} is not a loadable result; models/modes/configOptions/_meta make one', () => {
    const { adapter } = makeAdapter();
    expect(adapter.isLoadResultValid({})).toBe(false);
    expect(adapter.isLoadResultValid(null)).toBe(false);
    expect(adapter.isLoadResultValid('loaded')).toBe(false);
    for (const key of ['models', 'modes', 'configOptions', '_meta']) {
      expect(adapter.isLoadResultValid({ [key]: {} })).toBe(true);
    }
  });

  it('selectAdapter picks Hermes for hmbox, Codex for cxbox, Claude Code for ccbox, Qwen for qcbox, OMP for ompbox and OpenCode for the rest', () => {
    const options = {
      nextHostEventId: () => 'host-1',
      emit: (_events: SessionEventDraft[]) => undefined,
    };
    expect(selectAdapter('hmbox', options)).toBeInstanceOf(HermesAdapter);
    expect(selectAdapter('cxbox', options)).toBeInstanceOf(CodexAdapter);
    expect(selectAdapter('ccbox', options)).toBeInstanceOf(ClaudeCodeAdapter);
    expect(selectAdapter('qcbox', options)).toBeInstanceOf(QwenAdapter);
    expect(selectAdapter('ompbox', options)).toBeInstanceOf(OmpAdapter);
    expect(selectAdapter('ocbox', options)).toBeInstanceOf(OpenCodeAdapter);
  });
});
