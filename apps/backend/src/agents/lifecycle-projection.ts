// The durable lifecycle projection (#372, ADR-018 § Projection). Pure: no
// gateway call, no database handle, no session import — the reconciler, the
// route layer and the message accept's locked read share this one rule so
// they cannot drift. Living outside `runtime.ts` lets a DB store project the
// rows it read under its own row lock without importing the gateway facade.
import type { AgentStatus } from '@agents-jukebox/shared';

import type { LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';

/** #372 — the consecutive failed steps an agent may accumulate before its
 *  projection is `error` and retries drop to once an hour (ADR-018 § Bound;
 *  the gateway admits 1000 request ids per caller per 24 h, #145). Shared by
 *  the loop and the projection so the two never drift. */
export const RECONCILE_MAX_ATTEMPTS = 8;

export interface AgentStatusProjectionInput {
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
  attempts: number;
}

/** The durable projection (#372, ADR-018 § Projection): desired vs observed,
 *  five output words with unchanged meaning. `error` covers the attempt bound
 *  and an errored sandbox; `starting` covers a pending recreate (applied
 *  generation behind) and every desired-running-not-yet-running case;
 *  `stopping` is the reverse. No gateway call, no `last_error` on the wire. */
export function projectAgentStatus(input: AgentStatusProjectionInput): AgentStatus {
  if (input.attempts >= RECONCILE_MAX_ATTEMPTS) {
    return 'error';
  }
  if (input.desiredState === 'running') {
    if (input.observedState === 'error') {
      return 'error';
    }
    if (
      input.observedState === 'running' &&
      (input.appliedGeneration === null || input.appliedGeneration >= input.generation)
    ) {
      return 'running';
    }
    return 'starting'; // off | starting | stopping | a stale generation
  }
  return input.observedState === 'off' || input.observedState === 'error'
    ? input.observedState
    : 'stopping'; // running | starting | stopping
}
