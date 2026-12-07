// Idle-stop evidence and warning store (#374, M26 26.3; ADR-018 amendment):
// one read for the reconciler's 30 s sweep (`listIdleCandidates`) and one
// idempotent write for the visible deadline (`setDeadline`). The evidence is
// all read-side: the stop's serialization is the guarded system
// `setDesiredState` in `agent-runtime-store.ts`, not a lease here (a
// read-only sweep is safe on two replicas). Shape follows
// `agent-status-store.ts`: `$n` parameters only, no ORM, no pool singleton;
// logs/fields carry ids and codes only (invariant 3).
//
// #374 fix r2 — three evidence pieces beyond 029's status tiers:
// - `running_since` (migration 031): the last observed -> running transition,
//   the chat class's baseline before any session activity exists;
// - `hasActiveTurn`: any session of the agent whose last lifecycle event is
//   `turn_started` IN THIS RUN. The single
//   `agent_status.session_state` is overwritten by whichever session reported
//   last, so a turn running in another session would otherwise look idle. The
//   `running_since` scope ignores a `turn_started` left by a previous run
//   whose host died mid-turn (session events persist across stops; the next
//   run would otherwise never sleep);
// - `provisionedInterfaces`: the offering's persisted interface declaration,
//   so a web-only provisioning on a terminal-capable harness is exempt.
//
// #374 fix r4 — the turn marker never ages: a `turn_started` as the last
// lifecycle event in the current run (no `turn_ended`) blocks the stop
// however old it is — a long turn must never be stopped. The host emits
// `turn_ended` on a recoverable prompt failure (fix r3), when the harness
// exits mid-turn and, at boot, `turn_ended` reason `host_restart` for every
// turn another incarnation left open (fix r5/r6), so the failed/abandoned
// cases are closed at the source without an evidence-ageing cutoff. The
// guard duplicates the same predicate under its row lock; keep the two in
// step.
//
// #374 fix r6 — a turn belongs to the host incarnation that started it. The
// candidate is the newest `turn_started` in the run; it is open unless a
// later `turn_ended` carries the same `hostId` (the start's incarnation, also
// stamped on the boot end that closes it). A delayed replay of a boot's
// `host_restart` end therefore cannot close a turn a newer incarnation
// started, whatever order the two rows arrive in. A start written before the
// field (no `hostId`) keeps the legacy any-end pairing, and a session-level
// `ended` also closes the turn (a harness exit leaves no executor).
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
  /** #374 fix r2 — the observed -> running transition (migration 031). */
  runningSince: Date | null;
  /** #374 fix r2/r4/r6 — any session's live turn in the current run: the
   *  newest `turn_started` is not closed by a later `turn_ended` of the same
   *  host incarnation (never aged). */
  hasActiveTurn: boolean;
  /** #374 fix r2 — the offering's persisted `runtime.interface.supported`;
   *  null = no offering (fall back to the catalog class). */
  provisionedInterfaces: string[] | null;
  hasPendingPermission: boolean;
  hasUndeliveredPrompt: boolean;
}

export interface IdleStore {
  /** Running, current-generation, not-errored rows plus their idle evidence.
   *  An open turn marker — the newest `turn_started` in this run with no
   *  later `turn_ended` of the same host incarnation — blocks regardless of
   *  age (fix r4/r6): there is no cutoff argument. */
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
  running_since: Date | null;
  provisioned_interfaces: unknown;
  has_active_turn: boolean;
  has_permission: boolean;
  has_prompt: boolean;
}

/** The persisted declaration is caller-controlled JSON: keep only the known
 *  interface names (an unknown word is not an interface). A non-array shape
 *  is not a declaration and falls back to the catalog. */
function toProvisionedInterfaces(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.filter(
    (entry): entry is string => entry === 'chat' || entry === 'terminal' || entry === 'web',
  );
}

export function bindIdleStore(db: Queryable): IdleStore {
  return {
    // One statement. No lease filter (D6): the sweep only reads; the guarded
    // intent re-checks the volatile conditions under the agents row lock. An
    // errored/attempt-bound row is excluded — the idle rule is not error
    // cleanup. The `has_active_turn` lateral is the same predicate the guard
    // re-runs under the lock (keep the two in step).
    async listIdleCandidates(attemptBound) {
      const result = await db.query<IdleCandidateRow>(
        `SELECT a.id AS agent_id, a.harness, a.keep_running_until,
                a.offering_idle_stop_minutes,
                a.runtime_resources->'interface'->'supported' AS provisioned_interfaces,
                ar.observed_state, ar.applied_generation, ar.idle_stop_at, ar.running_since,
                s.session_state, s.reported_state, s.manifest_state, s.last_activity_at,
                EXISTS (SELECT 1 FROM session_permission_requests p
                         WHERE p.agent_id = a.id AND p.state = 'requested')
                  AS has_permission,
                EXISTS (SELECT 1 FROM session_outbox o
                         WHERE o.agent_id = a.id AND o.delivered_at IS NULL
                           AND o.kind = 'prompt')
                  AS has_prompt,
                EXISTS (
                  SELECT 1 FROM sessions se
                  JOIN LATERAL (
                    SELECT e.seq, e.payload->>'hostId' AS host_id, e.created_at
                      FROM session_events e
                     WHERE e.session_id = se.id AND e.type = 'lifecycle'
                       AND e.payload->>'state' = 'turn_started'
                     ORDER BY e.seq DESC
                     LIMIT 1
                  ) started ON true
                  WHERE se.agent_id = a.id
                    AND (ar.running_since IS NULL OR started.created_at >= ar.running_since)
                    AND NOT EXISTS (
                      SELECT 1 FROM session_events ended
                       WHERE ended.session_id = se.id
                         AND ended.type = 'lifecycle'
                         AND ended.seq > started.seq
                         AND (
                           ended.payload->>'state' = 'ended'
                           OR (
                             ended.payload->>'state' = 'turn_ended'
                             AND (
                               started.host_id IS NULL
                               OR ended.payload->>'hostId' = started.host_id
                             )
                           )
                         )
                    )
                ) AS has_active_turn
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
        runningSince: row.running_since,
        hasActiveTurn: row.has_active_turn,
        provisionedInterfaces: toProvisionedInterfaces(row.provisioned_interfaces),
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
