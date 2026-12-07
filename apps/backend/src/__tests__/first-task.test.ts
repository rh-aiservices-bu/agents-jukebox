// #369 r5 — the first-task delivery gate: nothing is written unless a live
// channel is executable (a connected host proves the sandbox is up) AND the
// full setup status is ready.
import { randomUUID } from 'node:crypto';
import type { SessionEvent } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import type { DeliveredFirstTask, FirstTaskStore } from '../sessions/channel.js';
import { deliverGatedFirstTask } from '../sessions/first-task.js';

function countingStore(): FirstTaskStore & { calls: number } {
  const store = {
    calls: 0,
    async record() {},
    async deliver(agentId: string): Promise<DeliveredFirstTask> {
      store.calls += 1;
      const sessionId = randomUUID();
      const event: SessionEvent = {
        sessionId,
        seq: 1,
        hostEventId: `console:${randomUUID()}`,
        type: 'message',
        at: new Date().toISOString(),
        payload: {
          role: 'user',
          text: 'the task',
          final: true,
          author: { sub: agentId, name: agentId },
        },
      };
      return {
        event,
        commands: [
          { id: randomUUID(), payload: { kind: 'session_new', sessionId } },
          { id: randomUUID(), payload: { kind: 'prompt', sessionId, text: 'the task' } },
        ],
      };
    },
  };
  return store;
}

const log = { warn() {} };
const agent = { id: 'agent-1', name: 'demo' };

describe('#369 r5 deliverGatedFirstTask', () => {
  it('writes nothing without a connected, executable channel', async () => {
    for (const [has, canExecute] of [
      [false, false],
      [true, false],
      [false, true],
    ] as const) {
      const store = countingStore();
      await deliverGatedFirstTask(
        {
          firstTasks: store,
          channels: { has: () => has, canExecute: () => canExecute },
          isSetupReady: async () => true,
          log,
        },
        agent,
      );
      expect(store.calls).toBe(0);
    }
  });

  it('writes nothing while the setup is not ready', async () => {
    const store = countingStore();
    await deliverGatedFirstTask(
      {
        firstTasks: store,
        channels: { has: () => true, canExecute: () => true },
        isSetupReady: async () => false,
        log,
      },
      agent,
    );
    expect(store.calls).toBe(0);
  });

  it('delivers and publishes exactly once when the channel can execute and the setup is ready', async () => {
    const store = countingStore();
    const published: SessionEvent[] = [];
    await deliverGatedFirstTask(
      {
        firstTasks: store,
        channels: { has: () => true, canExecute: () => true },
        isSetupReady: async () => true,
        publish: (event) => published.push(event),
        log,
      },
      agent,
    );
    expect(store.calls).toBe(1);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      type: 'message',
      payload: { role: 'user', text: 'the task' },
    });
  });
});
