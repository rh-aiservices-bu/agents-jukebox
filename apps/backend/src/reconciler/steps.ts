// Pure reconcile decision + the one wrapper that calls the existing runtime
// steps (#372, M26 26.1; ADR-018 § Decision). No SQL, no gateway reads of its
// own: the loop observes, this decides one step toward the desired state.
// #373 adds the session-host supervision table beside the lifecycle table:
// steps stay lifecycle-only; supervision is the loop's second, separate path.
import type { Agent, AgentStatus } from '@agents-jukebox/shared';

import type { AgentRuntime } from '../agents/runtime.js';
import type { LifecycleDesiredState, SessionHostStart } from '../db/stores/agent-runtime-store.js';

export type ReconcileAction = 'converged' | 'pending' | 'start' | 'stop' | 'recreate';

/**
 * The exact decision table (ADR-018):
 * - desired running, observed running: converged when the applied generation
 *   is the current one (NULL = the baseline); recreate when it is behind.
 * - desired running, observed starting/stopping: pending (a recreate when the
 *   generation is behind); `pending` deliberately never re-runs `start` on a
 *   starting sandbox — #373 owns host supervision.
 * - desired running, observed starting: start at the current generation
 *   (the runtime re-checks the claim's Bound; #401), recreate behind it;
 *   observed stopping: pending.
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
    if (input.observedState === 'starting') {
      // #401 — a current-generation `starting` sandbox re-enters the start
      // step: the runtime's starting branch re-checks the agent claim
      // (`awaitBound`) and fails with `volume_provision_failed` if it did
      // not bind. Without this the row would stay `starting` forever after a
      // crash between the create and the bind wait (the create step's own
      // wait cannot run again on the next claim).
      return appliedCurrent ? 'start' : 'recreate';
    }
    if (input.observedState === 'stopping') {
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
  | 'unsupervised' // recorded terminal-only (or unknown) composition: never exec
  | 'settle' // #505 image start, fresh absence: one short settle, no exec
  | 'grace' // an absence began: wait one settle window, no exec yet
  | 'ensure' // chat composition, grace elapsed (or a retry due): one exec
  | 'exhausted'; // attempt bound reached: observe only, no exec

/** #373 — the supervision decision, evaluated only for a `converged` row
 *  whose observed state is `running` (desired running + sandbox ready +
 *  generation current). `chatComposed` is the DURABLE composition the
 *  create/recreate recorded (migration 028), fail-closed (`false`) until an
 *  accepted create records it — a replacement whose record did not commit is
 *  never exec'd — not the resettable phase: a lifecycle intent resets the
 *  phase and this gate keeps a Start on an existing chat sandbox supervised.
 *  A live channel is proof regardless (§ D10). The live catalog row is never
 *  consulted — an admin enabling Chat later applies to the next
 *  create/recreate, never to an existing sandbox, and a terminal-only sandbox
 *  (`chatComposed` false) is never exec'd even if the catalog now says chat.
 *
 *  #505 — `hostStart` is the second durable composition fact (migration 044):
 *  `'image'` means the create composed the image wrapper that starts the
 *  host with the sandbox, so a fresh absence (an exact NULL phase: a fresh
 *  composition or an intent reset) takes a short `settle` instead of the
 *  grace, and the next due read's ensure is only a fallback. The value never
 *  shortens anything else: a DROPPED channel (`'connected'`) and an unknown
 *  phase word keep the full grace for either value, and an `'exec'`
 *  composition behaves exactly as pre-#505.
 *
 *  The phase carries the schedule (D3/D4): `'connecting'` is only readable
 *  once the row is due, i.e. after its settle/grace, and means "ensure now";
 *  `'disconnected'` is a recheck/retry after an ensure; `'unavailable'` is
 *  the bound. `NULL` (a fresh composition or an intent reset) and any
 *  unknown value on a composed sandbox mean the absence just began: one
 *  settle/grace first. `'connected'` means a channel existed and dropped, so
 *  the host's own reconnect gets the same grace. */
export function selectSessionHostAction(input: {
  channelConnected: boolean;
  chatComposed: boolean;
  hostStart: SessionHostStart;
  channelState: string | null;
}): SessionHostAction {
  if (input.channelConnected) {
    return 'converged';
  }
  if (!input.chatComposed) {
    // Terminal-only, a seeded legacy row without a chat declaration, or a
    // failed composition record: the sandbox was not composed with the
    // channel, so an exec can never work.
    return 'unsupervised';
  }
  if (input.hostStart === 'image' && input.channelState === null) {
    // #505 — a fresh composition (or an intent reset) on an image-started
    // sandbox: the host starts with the sandbox, so one short settle (no
    // exec) replaces the 20 s grace. The next due read sees `'connecting'`
    // and the existing ensure is the fallback.
    return 'settle';
  }
  switch (input.channelState) {
    case 'connecting':
    case 'disconnected':
      return 'ensure';
    case 'unavailable':
      return 'exhausted';
    default:
      // NULL (a fresh create/recreate or an intent reset), 'connected' (a
      // dropped channel) or a value this version does not know: the absence
      // just began, so spend one grace without exec'ing.
      return 'grace';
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
