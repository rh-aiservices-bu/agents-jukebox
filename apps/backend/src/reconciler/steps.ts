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
  | 'unsupervised' // recorded terminal-only composition: never exec
  | 'unknown' // no recorded composition (NULL/unknown): never exec
  | 'grace' // a prior connect's channel dropped: wait out the settle window
  | 'ensure' // recorded chat composition, absence past the window: one exec
  | 'exhausted'; // attempt bound reached: observe only, no exec

/** #373 — the supervision decision, evaluated only for a `converged` row
 *  whose observed state is `running` (desired running + sandbox ready +
 *  generation current). The stored phase IS the sandbox's recorded
 *  composition: the create/recreate step writes `'connecting'` when it
 *  composed the chat channel and `'none'` when it composed a terminal-only
 *  sandbox. A live channel is proof regardless (§ D10). The live catalog row
 *  is never consulted — an admin enabling Chat later applies to the next
 *  create/recreate, never to an existing sandbox. `NULL` (and any value this
 *  table does not know) records no composition: the intent writes clear the
 *  phase and a cleared phase must never invent chat capability, so it
 *  observes only. `'connecting'` means "ensure now" (the row was scheduled
 *  for its grace); `'connected'` means a channel existed and dropped, so the
 *  host's own reconnect gets the grace first. */
export function selectSessionHostAction(input: {
  channelConnected: boolean;
  channelState: string | null;
}): SessionHostAction {
  if (input.channelConnected) {
    return 'converged';
  }
  switch (input.channelState) {
    case 'none':
      return 'unsupervised';
    case 'connected':
      return 'grace';
    case 'connecting':
    case 'disconnected':
      return 'ensure';
    case 'unavailable':
      return 'exhausted';
    default:
      // NULL (an intent reset, a seeded legacy row, a restore) or a value
      // this version does not know: no composition recorded, never exec.
      return 'unknown';
  }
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
