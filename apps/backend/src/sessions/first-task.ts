// #369 r2 — the gated first-task delivery, shared by the channel's skill
// confirmation and the manual-start / credential-save attempts. Delivery is
// only attempted when the agent's FULL setup is ready (the same computation
// `GET /api/agents/:id/setup` answers): a missing connection, a pending skill
// confirmation, an attach failure or a typed start error leaves the task
// undelivered for the next attempt. The store's delivered marker keeps it
// exactly once across all callers.
import type { Agent, SessionEvent } from '@agents-jukebox/shared';

import type { FirstTaskStore, SessionOutboxStore } from './channel.js';
import type { ChannelRegistry } from './registry.js';

export interface FirstTaskDeliveryDeps {
  firstTasks: FirstTaskStore;
  /** Absent or false = not ready, so the task stays undelivered (fail
   *  closed; production always wires it). */
  isSetupReady?: (agentId: string) => Promise<boolean>;
  publish?: (event: SessionEvent) => void;
  /** Present = flush the two queued commands when a live, executable channel
   *  exists (the start/credential triggers). The channel's own path omits
   *  these and flushes the outbox immediately after. */
  channels?: Pick<ChannelRegistry, 'has' | 'canExecute' | 'send'>;
  outbox?: Pick<SessionOutboxStore, 'listUndelivered'>;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
}

export async function deliverGatedFirstTask(
  deps: FirstTaskDeliveryDeps,
  agent: Pick<Agent, 'id' | 'name'>,
): Promise<void> {
  try {
    if (deps.isSetupReady === undefined || !(await deps.isSetupReady(agent.id))) {
      return;
    }
    const event = await deps.firstTasks.deliver(agent.id, { title: agent.name });
    if (event === undefined) {
      return;
    }
    deps.publish?.(event);
    if (
      deps.channels !== undefined &&
      deps.outbox !== undefined &&
      deps.channels.has(agent.id) &&
      deps.channels.canExecute(agent.id)
    ) {
      for (const row of await deps.outbox.listUndelivered(agent.id, 1000)) {
        try {
          deps.channels.send(agent.id, { type: 'command', id: row.id, command: row.payload });
        } catch {
          // The row stays queued; the next hello replays it.
        }
      }
    }
  } catch (err) {
    // The code only — never the task text (invariant 9).
    deps.log.warn(
      { agentId: agent.id, code: (err as NodeJS.ErrnoException).code ?? null },
      'first task delivery failed; left undelivered',
    );
  }
}
