// #369 — the gated first-task delivery. The ONLY attempt site is the
// channel's welcome/confirmation path: a connected host that is executable
// is a running sandbox, so a sandbox that never becomes ready can neither
// receive the task nor get its delivered marker. Delivery additionally waits
// for the agent's FULL setup status (the same computation
// `GET /api/agents/:id/setup` answers): a missing connection, a pending skill
// confirmation, an attach failure or a typed start error leaves the task
// undelivered for the next welcome. The store's delivered marker keeps it
// exactly once.
import type { Agent, SessionEvent } from '@agents-jukebox/shared';

import type { DeliveredFirstTask, FirstTaskStore } from './channel.js';
import type { ChannelRegistry } from './registry.js';

export interface FirstTaskDeliveryDeps {
  firstTasks: FirstTaskStore;
  /** The live channel registry. Delivery requires a connected channel that
   *  may execute commands (the host has welcomed and its skills confirmed);
   *  otherwise nothing is written. */
  channels: Pick<ChannelRegistry, 'has' | 'canExecute'>;
  /** Absent or false = not ready, so the task stays undelivered (fail
   *  closed; production always wires it). */
  isSetupReady?: (agentId: string) => Promise<boolean>;
  publish?: (event: SessionEvent) => void;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
}

export async function deliverGatedFirstTask(
  deps: FirstTaskDeliveryDeps,
  agent: Pick<Agent, 'id' | 'name'>,
): Promise<DeliveredFirstTask | undefined> {
  try {
    // A connected, executable channel is the proof that the sandbox is up:
    // the welcome arrived and the skill gate released execution. Without it
    // (a `starting` sandbox, a dead host, a replaced socket) the task is not
    // delivered and no marker is written.
    if (!deps.channels.has(agent.id) || !deps.channels.canExecute(agent.id)) {
      return undefined;
    }
    if (deps.isSetupReady === undefined || !(await deps.isSetupReady(agent.id))) {
      return undefined;
    }
    const delivered = await deps.firstTasks.deliver(agent.id, { title: agent.name });
    if (delivered === undefined) {
      return undefined;
    }
    deps.publish?.(delivered.event);
    return delivered;
  } catch (err) {
    // The code only — never the task text (invariant 9).
    deps.log.warn(
      { agentId: agent.id, code: (err as NodeJS.ErrnoException).code ?? null },
      'first task delivery failed; left undelivered',
    );
    return undefined;
  }
}
