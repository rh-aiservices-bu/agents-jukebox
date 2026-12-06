// Pure reconcile decision + the one wrapper that calls the existing runtime
// steps (#372, M26 26.1; ADR-018 § Decision). No SQL, no gateway reads of its
// own: the loop observes, this decides one step toward the desired state.
// #373 adds the session-host supervision table beside the lifecycle table:
// steps stay lifecycle-only; supervision is the loop's second, separate path.
import type { Agent, AgentStatus } from '@agents-jukebox/shared';

import type { AgentRuntime } from '../agents/runtime.js';
import type { LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';

export type ReconcileAction = 'converged' | 'pending' | 'start' | 'stop' | 'recreate';

/**
 * The exact decision table (ADR-018):
 * - desired running, observed running: converged when the applied generation
 *   is the current one (NULL = the baseline); recreate when it is behind.
 * - desired running, observed starting/stopping: pending (a recreate when the
 *   generation is behind); `pending` deliberately never re-runs `start` on a
 *   starting sandbox — #373 owns host supervision.
 * - desired running, observed off/error: start (create-or-start), or recreate
 *   when the generation is behind.
 * - desired stopped, observed off/error: converged (an errored sandbox is not
 *   stopped by a stop call); observed stopping: pending; observed
 *   running/starting: stop.
 */
export function selectAction(input: {
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
}): ReconcileAction {
  const appliedCurrent =
    input.appliedGeneration === null || input.appliedGeneration >= input.generation;
  if (input.desiredState === 'running') {
    if (input.observedState === 'running') {
      return appliedCurrent ? 'converged' : 'recreate';
    }
    if (input.observedState === 'starting' || input.observedState === 'stopping') {
      return appliedCurrent ? 'pending' : 'recreate';
    }
    // off | error
    return appliedCurrent ? 'start' : 'recreate';
  }
  if (input.observedState === 'off' || input.observedState === 'error') {
    return 'converged';
  }
  if (input.observedState === 'stopping') {
    return 'pending';
  }
  return 'stop'; // running | starting
}

export interface StepOutcome {
  observedState: AgentStatus;
  appliedGeneration: number | null;
}

export type SessionHostAction =
  | 'converged' // channel connected: proof enough, reset the budget
  | 'unsupervised' // not chat-capable: record 'none', never exec
  | 'grace' // an absence began (or a new sandbox): wait out the settle window
  | 'ensure' // absence past the window: one exec
  | 'exhausted'; // attempt bound reached: observe only, no exec

/** #373 — the supervision decision, evaluated only for a `converged` row
 *  whose observed state is `running` (desired running + sandbox ready +
 *  generation current). `chatCapable` is consulted only when the phase was
 *  never evaluated (`NULL`) and no channel is live; a live channel is proof
 *  (§ D10). `'connecting'` is normally readable only after its grace (the
 *  row was scheduled for then), so it means "ensure now"; a route intent that
 *  made the row due early takes the same branch, which is the wanted
 *  immediate retry for an explicit start. An unknown value (a future writer,
 *  a downgrade) degrades to one ensure, never to an endless wait. */
export function selectSessionHostAction(input: {
  channelConnected: boolean;
  chatCapable: boolean;
  channelState: string | null;
}): SessionHostAction {
  if (input.channelConnected) {
    return 'converged';
  }
  if (input.channelState === 'none') {
    return 'unsupervised';
  }
  if (input.channelState === null) {
    return input.chatCapable ? 'grace' : 'unsupervised';
  }
  if (input.channelState === 'connected') {
    return 'grace';
  }
  if (input.channelState === 'unavailable') {
    return 'exhausted';
  }
  return 'ensure'; // 'connecting' | 'disconnected' | an unknown value
}

/** Runs one existing runtime step and maps its answer to the observed row.
 *  `appliedGeneration` is the claimed value: a `start` on an absent sandbox
 *  (a create) applies the current generation; `recreate` always applies the
 *  fresh row's bumped generation. */
export async function runStep(
  runtime: Pick<AgentRuntime, 'start' | 'stop' | 'recreate'>,
  agent: Agent,
  action: 'start' | 'stop' | 'recreate',
  appliedGeneration: number | null,
): Promise<StepOutcome> {
  switch (action) {
    case 'start': {
      const observedState = await runtime.start(agent);
      return {
        observedState,
        appliedGeneration: appliedGeneration === null ? agent.generation : appliedGeneration,
      };
    }
    case 'stop': {
      const observedState = await runtime.stop(agent);
      return { observedState, appliedGeneration };
    }
    case 'recreate': {
      const result = await runtime.recreate(agent);
      return { observedState: result.status, appliedGeneration: result.agent.generation };
    }
  }
}
