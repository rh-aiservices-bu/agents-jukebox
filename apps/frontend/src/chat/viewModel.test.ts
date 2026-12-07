import type { SessionEvent, SessionFileEvent, SessionUsageEvent } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import {
  lifecycleEvent,
  messageEvent,
  permissionEvent,
  statusEvent,
  toolEvent,
} from '../test/stream';
import {
  type ChatMessageItem,
  type ChatToolItem,
  foldSessionEvents,
  hasAgentEventAfter,
} from './viewModel';

describe('foldSessionEvents', () => {
  it('merges consecutive agent chunks into one final message', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 1, role: 'agent', text: 'Hel', final: false }),
      messageEvent({ seq: 2, role: 'agent', text: 'lo, ', final: false }),
      messageEvent({ seq: 3, role: 'agent', text: 'world', final: true }),
    ]);
    expect(view.items).toHaveLength(1);
    const item = view.items[0] as ChatMessageItem;
    expect(item.kind).toBe('message');
    expect(item.role).toBe('agent');
    expect(item.text).toBe('Hello, world');
    expect(item.final).toBe(true);
  });

  it('folds thinking chunks into their own item and never into agent text', () => {
    const view = foldSessionEvents([
      messageEvent({
        seq: 1,
        role: 'agent',
        text: 'weighing ',
        final: false,
        kind: 'thinking',
        messageId: 'm1',
      }),
      messageEvent({
        seq: 2,
        role: 'agent',
        text: 'options',
        final: true,
        kind: 'thinking',
        messageId: 'm1',
      }),
      messageEvent({
        seq: 3,
        role: 'agent',
        text: 'Answer',
        final: true,
        messageId: 'm1',
      }),
    ]);
    expect(view.items).toHaveLength(2);
    expect(view.items[0]).toMatchObject({
      kind: 'message',
      variant: 'thinking',
      text: 'weighing options',
      final: true,
      at: '2026-12-05T00:00:00.000Z',
    });
    expect(view.items[1]).toMatchObject({
      kind: 'message',
      variant: 'text',
      text: 'Answer',
    });
  });

  it('a tool event between chunks splits the agent text around the tool item', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 1, role: 'agent', text: 'Before', final: false }),
      toolEvent({ seq: 2, callId: 'call-1', name: 'read', state: 'started' }),
      messageEvent({ seq: 3, role: 'agent', text: 'After', final: true }),
    ]);
    expect(view.items.map((item) => item.kind)).toEqual(['message', 'tool', 'message']);
    expect((view.items[0] as ChatMessageItem).text).toBe('Before');
    expect((view.items[2] as ChatMessageItem).text).toBe('After');
  });

  it('two final agent messages stay two items', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 1, role: 'agent', text: 'First', final: true }),
      messageEvent({ seq: 2, role: 'agent', text: 'Second', final: true }),
    ]);
    expect(view.items).toHaveLength(2);
    expect(view.items.map((item) => (item as ChatMessageItem).text)).toEqual(['First', 'Second']);
  });

  it('keys two non-mergeable messages apart even when the host reuses a messageId', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 1, role: 'agent', text: 'one', final: true, messageId: 'reused' }),
      messageEvent({ seq: 2, role: 'agent', text: 'two', final: true, messageId: 'reused' }),
    ]);
    expect(view.items).toHaveLength(2);
    expect(view.items.map((item) => item.key)).toEqual(['message:1', 'message:2']);
  });

  it('tolerates unsorted and duplicate seqs, keeping the first of each seq', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 2, role: 'agent', text: 'Second', final: true }),
      messageEvent({ seq: 1, role: 'agent', text: 'First', final: true }),
      messageEvent({ seq: 1, role: 'agent', text: 'Duplicate', final: true }),
    ]);
    expect(view.items).toHaveLength(2);
    expect(view.items.map((item) => (item as ChatMessageItem).text)).toEqual(['First', 'Second']);
  });

  it('updates one tool item in place from started to finished', () => {
    const view = foldSessionEvents([
      toolEvent({ seq: 1, callId: 'call-1', name: 'bash', state: 'started' }),
      messageEvent({ seq: 2, role: 'agent', text: 'Ran it.', final: true }),
      toolEvent({
        seq: 3,
        callId: 'call-1',
        name: 'bash',
        state: 'finished',
        summary: 'exit code 0',
        outcome: 'ok',
      }),
    ]);
    expect(view.items).toHaveLength(2);
    const tool = view.items[0] as ChatToolItem;
    expect(tool.kind).toBe('tool');
    expect(tool.key).toBe('tool:call-1');
    expect(tool.state).toBe('finished');
    expect(tool.summary).toBe('exit code 0');
    expect(tool.outcome).toBe('ok');
    expect(view.items[1]?.kind).toBe('message');
  });

  it('updates one permission item from requested to decided', () => {
    const view = foldSessionEvents([
      permissionEvent({
        seq: 1,
        requestId: 'req-1',
        state: 'requested',
        description: 'Run a command?',
        options: ['allow_once', 'deny'],
      }),
      permissionEvent({
        seq: 2,
        requestId: 'req-1',
        state: 'decided',
        decision: 'deny',
        decidedBy: 'user-2',
        decidedByName: 'Alice',
      }),
    ]);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({
      kind: 'permission',
      key: 'permission:req-1',
      state: 'decided',
      description: 'Run a command?',
      decision: 'deny',
      decidedBy: 'user-2',
      decidedByName: 'Alice',
    });
  });

  it('a decided-only stream still creates the permission item', () => {
    const view = foldSessionEvents([
      permissionEvent({ seq: 1, requestId: 'req-1', state: 'expired' }),
    ]);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ kind: 'permission', state: 'expired' });
  });

  it('status sets the header state and idle ends the turn', () => {
    const view = foldSessionEvents([
      messageEvent({
        seq: 1,
        role: 'user',
        text: 'Do it',
        final: true,
        author: { sub: 'user-1', name: 'User One' },
      }),
      statusEvent({ seq: 2, state: 'working' }),
      statusEvent({ seq: 3, state: 'idle' }),
    ]);
    expect(view.agentState).toBe('idle');
    expect(view.turnRunning).toBe(false);
    expect((view.items[0] as ChatMessageItem).authorName).toBe('User One');
  });

  it('a user message starts the turn; turn_ended clears it; ended is sticky', () => {
    const running = foldSessionEvents([
      messageEvent({ seq: 1, role: 'user', text: 'Hello', final: true }),
    ]);
    expect(running.turnRunning).toBe(true);
    expect(running.sessionEnded).toBe(false);

    const endedTurn = foldSessionEvents([
      messageEvent({ seq: 1, role: 'user', text: 'Hello', final: true }),
      lifecycleEvent({ seq: 2, state: 'turn_started' }),
      lifecycleEvent({ seq: 3, state: 'turn_ended' }),
    ]);
    expect(endedTurn.turnRunning).toBe(false);

    const ended = foldSessionEvents([
      lifecycleEvent({ seq: 1, state: 'turn_started' }),
      lifecycleEvent({ seq: 2, state: 'ended' }),
    ]);
    expect(ended.sessionEnded).toBe(true);
    expect(ended.turnRunning).toBe(false);
  });

  it('file and usage events create no items', () => {
    const file: SessionFileEvent = {
      sessionId: 'session-1',
      seq: 1,
      hostEventId: 'host-1',
      at: '2026-12-05T00:00:00.000Z',
      type: 'file',
      payload: { path: 'src/a.ts', change: 'modified' },
    };
    const usage: SessionUsageEvent = {
      sessionId: 'session-1',
      seq: 2,
      hostEventId: 'host-2',
      at: '2026-12-05T00:00:00.000Z',
      type: 'usage',
      payload: { totalTokens: 12 },
    };
    const view = foldSessionEvents([file, usage] satisfies SessionEvent[]);
    expect(view.items).toHaveLength(0);
    expect(view.agentState).toBeUndefined();
    expect(view.turnRunning).toBe(false);
    expect(view.sessionEnded).toBe(false);
  });
});

// #375 — the waking state's end condition: any agent-origin event after the
// accepted user message's seq. A user-role message is the console's own
// echo, never evidence the agent woke.
describe('hasAgentEventAfter', () => {
  it('ignores user messages and older events, counts every agent event', () => {
    const events = [
      messageEvent({ seq: 1, role: 'user', text: 'Hello', final: true }),
      statusEvent({ seq: 2, state: 'working' }),
      messageEvent({ seq: 3, role: 'agent', text: 'Hi', final: true }),
    ];
    expect(hasAgentEventAfter(events, 1)).toBe(true);
    expect(hasAgentEventAfter(events, 2)).toBe(true);
    expect(hasAgentEventAfter(events, 3)).toBe(false);
    expect(hasAgentEventAfter(events, 0)).toBe(true);
  });

  it('a later user message alone does not end the wake', () => {
    const events = [
      messageEvent({ seq: 1, role: 'user', text: 'one', final: true }),
      messageEvent({ seq: 2, role: 'user', text: 'two', final: true }),
    ];
    expect(hasAgentEventAfter(events, 1)).toBe(false);
  });

  it('a status event (including #450 session_not_loaded) ends the wake', () => {
    const events = [statusEvent({ seq: 2, state: 'error' })];
    expect(hasAgentEventAfter(events, 1)).toBe(true);
  });
});

// #376 — the restart boundary: a `started` carrying `continuesFrom` folds to
// one boundary item at its seq; the stored history stays whole and the turn
// flags are untouched.
describe('restart boundary (#376)', () => {
  it('adds the boundary at its seq and keeps the messages around it', () => {
    const view = foldSessionEvents([
      messageEvent({ seq: 1, role: 'user', text: 'before', final: true }),
      lifecycleEvent({ seq: 2, state: 'started', continuesFrom: 'ses_old' }),
      messageEvent({ seq: 3, role: 'agent', text: 'after', final: true }),
    ]);
    expect(view.items.map((item) => item.kind)).toEqual(['message', 'boundary', 'message']);
    expect(view.items[1]).toEqual({ kind: 'boundary', key: 'boundary:2' });
    expect((view.items[0] as ChatMessageItem).text).toBe('before');
    expect((view.items[2] as ChatMessageItem).text).toBe('after');
  });

  it('creates no item for the other lifecycle events', () => {
    const view = foldSessionEvents([
      lifecycleEvent({ seq: 1, state: 'started' }),
      lifecycleEvent({ seq: 2, state: 'resumed' }),
      lifecycleEvent({ seq: 3, state: 'turn_started' }),
      lifecycleEvent({ seq: 4, state: 'turn_ended' }),
      lifecycleEvent({ seq: 5, state: 'ended' }),
    ]);
    expect(view.items).toHaveLength(0);
  });

  it('a boundary alone leaves turnRunning, agentState and sessionEnded unchanged', () => {
    const view = foldSessionEvents([
      lifecycleEvent({ seq: 1, state: 'started', continuesFrom: 'ses_old' }),
    ]);
    expect(view.items).toEqual([{ kind: 'boundary', key: 'boundary:1' }]);
    expect(view.turnRunning).toBe(false);
    expect(view.agentState).toBeUndefined();
    expect(view.sessionEnded).toBe(false);
  });

  it('collapses two boundary events that reuse a seq', () => {
    const view = foldSessionEvents([
      lifecycleEvent({ seq: 2, state: 'started', continuesFrom: 'ses_a' }),
      lifecycleEvent({ seq: 2, state: 'started', continuesFrom: 'ses_b' }),
    ]);
    expect(view.items).toEqual([{ kind: 'boundary', key: 'boundary:2' }]);
  });
});
