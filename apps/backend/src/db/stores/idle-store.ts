// Idle-stop evidence and warning store (#374, M26 26.3; ADR-018 amendment):
// one read for the reconciler's 30 s sweep (`listIdleCandidates`) and one
// idempotent write for the visible deadline (`setDeadline`). The evidence is
// all read-side: the stop's serialization is the guarded system
// `setDesiredState` in `agent-runtime-store.ts`, not a lease here (a
// read-only sweep is safe on two replicas). Shape follows
// `agent-status-store.ts`: `$n` parameters only, no ORM, no pool singleton;
// logs/fields carry ids and codes only (invariant 3).
import type { AgentStatus, Harness } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

export interface IdleCandidate {
  agentId: string;
  harness: Harness;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  idleStopAt: Date | null;
  keepRunningUntil: Date | null;
  offeringIdleStopMinutes: number | null;
  sessionState: string | null;
  reportedState: string | null;
  manifestState: string | null;
  lastActivityAt: Date | null;
  hasPendingPermission: boolean;
  hasUndeliveredPrompt: boolean;
}

export interface IdleStore {
  /** Running, current-generation, not-errored rows plus their idle evidence. */
  listIdleCandidates(attemptBound: number): Promise<IdleCandidate[]>;
  /** The warning write: idempotent (`IS DISTINCT FROM`), never churns. */
  setDeadline(agentId: string, at: Date | null): Promise<void>;
}

interface IdleCandidateRow {
  agent_id: string;
  harness: string;
  keep_running_until: Date | null;
  offering_idle_stop_minutes: number | null;
  observed_state: string;
  applied_generation: number | null;
  idle_stop_at: Date | null;
  session_state: string | null;
  reported_state: string | null;
  manifest_state: string | null;
  last_activity_at: Date | null;
  has_permission: boolean;
  has_prompt: boolean;
}

export function bindIdleStore(db: Queryable): IdleStore {
  return {
    // One statement. No lease filter (D6): the sweep only reads; the guarded
    // intent re-checks the volatile conditions under the agents row lock. An
    // errored/attempt-bound row is excluded — the idle rule is not error
    // cleanup.
    async listIdleCandidates(attemptBound) {
      const result = await db.query<IdleCandidateRow>(
        `SELECT a.id AS agent_id, a.harness, a.keep_running_until,
                a.offering_idle_stop_minutes,
                ar.observed_state, ar.applied_generation, ar.idle_stop_at,
                s.session_state, s.reported_state, s.manifest_state, s.last_activity_at,
                EXISTS (SELECT 1 FROM session_permission_requests p
                         WHERE p.agent_id = a.id AND p.state = 'requested')
                  AS has_permission,
                EXISTS (SELECT 1 FROM session_outbox o
                         WHERE o.agent_id = a.id AND o.delivered_at IS NULL
                           AND o.kind = 'prompt')
                  AS has_prompt
           FROM agents a
           JOIN agent_runtime ar ON ar.agent_id = a.id
           LEFT JOIN agent_status s ON s.agent_id = a.id
          WHERE a.desired_state = 'running'
            AND ar.observed_state = 'running'
            AND ar.attempts < $1
            AND (ar.applied_generation IS NULL OR ar.applied_generation >= a.generation)
          ORDER BY a.id`,
        [attemptBound],
      );
      return result.rows.map((row) => ({
        agentId: row.agent_id,
        harness: row.harness as Harness,
        observedState: row.observed_state as AgentStatus,
        appliedGeneration: row.applied_generation,
        idleStopAt: row.idle_stop_at,
        keepRunningUntil: row.keep_running_until,
        offeringIdleStopMinutes: row.offering_idle_stop_minutes,
        sessionState: row.session_state,
        reportedState: row.reported_state,
        manifestState: row.manifest_state,
        lastActivityAt: row.last_activity_at,
        hasPendingPermission: row.has_permission,
        hasUndeliveredPrompt: row.has_prompt,
      }));
    },

    async setDeadline(agentId, at) {
      await db.query(
        `UPDATE agent_runtime SET idle_stop_at = $2, updated_at = now()
          WHERE agent_id = $1 AND idle_stop_at IS DISTINCT FROM $2::timestamptz`,
        [agentId, at],
      );
    },
  };
}
