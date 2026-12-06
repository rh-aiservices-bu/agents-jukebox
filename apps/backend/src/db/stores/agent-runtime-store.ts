// The declarative lifecycle store (#372, M26 26.1; ADR-018): the intent
// column (`agents.desired_state`) and the reconciler's one row per
// started/intended agent (`agent_runtime`) — observed phase, applied
// generation, lease, failure budget. Every lifecycle route writes the
// intent here and returns; the reconciler claims/leases/steps through
// `reconciler/lease.ts`.
//
// Invariant 3: `last_error` holds an `AgentRuntimeErrorCode` word | the two
// store-local words (`agent_not_found`, `unexpected_error`) — never gateway
// text. `channel_state` is written by the reconciler (#373): the durable
// session-host supervision phase; `stop_reason` remains reserved (#374).
//
// Lock order — one order everywhere so concurrent intents cannot deadlock:
// the `agents` row FIRST, then its `agent_runtime` row. `setDesiredState`,
// `ensureRunning` and `requestRecreate` take `FOR UPDATE` on the parent, the
// seed takes it in id order, and `restore` takes a `FOR KEY SHARE` (the same
// share lock its insert's FK check needs, taken before the child row exists).
// The reconciler never closes a cycle: `finishClaim` locks only the runtime
// row while reading `agents` under MVCC, and claims take runtime rows with
// SKIP LOCKED.
import { AGENT_ID_PATTERN, type Agent, type AgentStatus } from '@agents-jukebox/shared';

import type { TransactionalDb } from '../connection.js';
import { bumpAgentGeneration } from './agent-store.js';

export type LifecycleDesiredState = 'running' | 'stopped';

/** #374/#375 reuse the system form for the audit line (ADR-015 system-actor
 *  amendment is #374's); #372 persists nothing from it. */
export type LifecycleActor =
  | { readonly type: 'user'; readonly sub: string }
  | { readonly type: 'system'; readonly reason: string };

export interface LifecycleState {
  agentId: string;
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
  attempts: number;
  lastError: string | null;
  channelState: string | null;
  /** #374 — `'idle'` after a platform idle stop; NULL for a user stop/start
   *  (closed vocabulary, written by the intent path only). */
  stopReason: 'idle' | null;
  /** #374 — the projected stop deadline (ISO) while running; NULL otherwise. */
  idleStopAt: string | null;
  /** #374 — the owner switch's expiry (ISO); NULL/expired = off. */
  keepRunningUntil: string | null;
}

/** #374 — the guarded system stop's volatile re-check (D7). */
export interface IdleStopGuard {
  /** The sweep's idle-since stamp: `agent_status.last_activity_at` must
   *  still be at or before it, i.e. no state-word change since the read. */
  idleSince: Date;
  /** #374 fix r1 — the delivered-prompt grace: a prompt the host ACKED
   *  (`session_outbox.delivered_at`) after this instant blocks the stop.
   *  The ack lands a channel round-trip before the turn's first `working`
   *  status event, so without the grace the guard sees no queued prompt and
   *  a quiet stamp and stops a just-delivered turn. */
  promptGraceSince: Date;
  /** #374 fix r1 — the sweep's in-process terminal evidence, re-read here
   *  under the lock: the sweep's snapshot predates the hold exec (up to 5 s)
   *  and a socket attached in that window must abort the stop. Synchronous
   *  by contract — it runs inside the open transaction. */
  attached: () => boolean;
}

export interface DesiredStateResult extends LifecycleState {
  /** false = a guarded system stop found the row moved and wrote nothing. */
  committed: boolean;
}

export interface AgentRuntimeStore {
  get(agentId: string): Promise<LifecycleState | undefined>;
  list(agentIds: readonly string[]): Promise<Map<string, LifecycleState>>;
  isSeeded(): Promise<boolean>;
  markSeeded(): Promise<void>;
  setDesiredState(
    agentId: string,
    desired: LifecycleDesiredState,
    actor: LifecycleActor,
    guard?: IdleStopGuard,
  ): Promise<DesiredStateResult | undefined>;
  /** #374 — the owner keep-running switch: 0 clears; > 0 sets
   *  `now() + minutes`. undefined = no agent row. The route clamps the
   *  minutes against the admin cap before calling. */
  setKeepRunningUntil(agentId: string, minutes: number): Promise<string | null | undefined>;
  /** #375 — the message wake. Writes `desired_state = 'running'` only when
   *  the intent is not already current (`desired_state <> 'running'`, a
   *  missing runtime row, or an exhausted failure budget), so a burst of
   *  messages writes/reset-attempts at most once. One transaction; the
   *  `agents` row is locked first (the module's lock order). `attemptBound`
   *  is passed by the lifecycle layer (`RECONCILE_MAX_ATTEMPTS`) so this
   *  store never imports the runtime. Returns the joined state; undefined =
   *  no agent row. `actor` is the #372 reuse contract (#374's audit), unused
   *  here. */
  ensureRunning(
    agentId: string,
    actor: LifecycleActor,
    opts: { attemptBound: number },
  ): Promise<LifecycleState | undefined>;
  requestRecreate(
    agentId: string,
    actor: LifecycleActor,
  ): Promise<{ agent: Agent; state: LifecycleState } | undefined>;
  discard(agentId: string): Promise<LifecycleState | undefined>;
  restore(state: LifecycleState): Promise<void>;
  seed(
    rows: ReadonlyArray<{
      agentId: string;
      observedState: AgentStatus;
      desiredState: LifecycleDesiredState;
    }>,
  ): Promise<number>;
}

interface LifecycleRow {
  agent_id: string;
  desired_state: string;
  generation: number;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  last_error: string | null;
  channel_state: string | null;
  stop_reason: string | null;
  idle_stop_at: Date | null;
  keep_running_until: Date | null;
}

function toLifecycleState(row: LifecycleRow): LifecycleState {
  return {
    agentId: row.agent_id,
    desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
    observedState: row.observed_state as AgentStatus,
    appliedGeneration: row.applied_generation,
    generation: row.generation,
    attempts: row.attempts,
    lastError: row.last_error,
    channelState: row.channel_state,
    // #374 — a closed vocabulary: a future word degrades to null rather
    // than reaching the wire.
    stopReason: row.stop_reason === 'idle' ? 'idle' : null,
    idleStopAt: row.idle_stop_at === null ? null : row.idle_stop_at.toISOString(),
    keepRunningUntil: row.keep_running_until === null ? null : row.keep_running_until.toISOString(),
  };
}

/** A row plus the agent's desired/generation; a missing `agent_runtime` row
 *  reads as the defaults (observed `off`, applied NULL, attempts 0). */
const LIFECYCLE_SELECT = `
  SELECT a.id AS agent_id, a.desired_state, a.generation,
         COALESCE(ar.observed_state, 'off') AS observed_state,
         ar.applied_generation,
         COALESCE(ar.attempts, 0) AS attempts,
         ar.last_error,
         ar.channel_state,
         ar.stop_reason,
         ar.idle_stop_at,
         a.keep_running_until
    FROM agents a
    LEFT JOIN agent_runtime ar ON ar.agent_id = a.id`;

/** The upsert head reused by the intent writes: insert a baseline row
 *  (observed `off`, applied = the current generation — "the sandbox baseline
 *  is this generation") or keep the existing one, and reset the failure
 *  budget. `requestRecreate` binds a generation one behind the bump instead,
 *  which is what makes its step a recreate. */
const INTENT_UPSERT_HEAD = `
  INSERT INTO agent_runtime (agent_id, observed_state, applied_generation, next_attempt_at, updated_at)`;

export function bindAgentRuntimeStore(db: TransactionalDb): AgentRuntimeStore {
  return {
    async get(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(`${LIFECYCLE_SELECT} WHERE a.id = $1`, [agentId]);
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
    },

    async list(agentIds) {
      const out = new Map<string, LifecycleState>();
      if (agentIds.length === 0) {
        return out;
      }
      const result = await db.query<LifecycleRow>(
        `${LIFECYCLE_SELECT} WHERE a.id = ANY($1::uuid[]) ORDER BY a.id`,
        [agentIds],
      );
      for (const row of result.rows) {
        out.set(row.agent_id, toLifecycleState(row));
      }
      return out;
    },

    async isSeeded() {
      const result = await db.query<{ seeded: boolean }>(
        'SELECT seed_completed_at IS NOT NULL AS seeded FROM reconciler_state WHERE singleton',
      );
      return result.rows[0]?.seeded ?? false;
    },

    // Written only after a fully successful sweep (and the insert of every
    // missing runtime row); a second replica's write is a no-op.
    async markSeeded() {
      await db.query(
        `INSERT INTO reconciler_state (singleton, seed_completed_at)
         VALUES (true, now())
         ON CONFLICT (singleton) DO NOTHING`,
      );
    },

    // The intent write (#372; #374's guarded system stop). Lock order: the
    // agents row first, then the runtime upsert. The single-statement CTE
    // this replaced locked the runtime row before the agents row, which
    // deadlocked a concurrent requestRecreate (agents → runtime) on the same
    // agent. A guarded call (only a system stop) re-checks the volatile
    // conditions under the agents lock — the delivered-prompt grace and the
    // in-process terminal attachment included (#374 fix r1) — and writes
    // nothing when the row moved: one commit across sweeps/replicas
    // (ADR-018 amendment #374).
    async setDesiredState(agentId, desired, actor, guard) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const guarded = desired === 'stopped' && actor.type === 'system' && guard !== undefined;
      const stopReason =
        actor.type === 'system' && desired === 'stopped' && actor.reason === 'idle' ? 'idle' : null;
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          let generation: number;
          if (guarded) {
            const checked = await client.query<{
              generation: number;
              desired_state: string;
              keep_running: boolean;
              has_prompt: boolean;
              recent_prompt: boolean;
              has_permission: boolean;
              quiet: boolean;
            }>(
              `SELECT a.generation, a.desired_state,
                      (a.keep_running_until IS NOT NULL AND a.keep_running_until > now())
                        AS keep_running,
                      EXISTS (SELECT 1 FROM session_outbox o
                               WHERE o.agent_id = a.id AND o.delivered_at IS NULL
                                 AND o.kind = 'prompt') AS has_prompt,
                      -- #374 fix r1 — a prompt the host acked inside the grace
                      -- window may be mid-turn: its first working status
                      -- event has not moved the activity stamp yet.
                      EXISTS (SELECT 1 FROM session_outbox o
                               WHERE o.agent_id = a.id AND o.kind = 'prompt'
                                 AND o.delivered_at IS NOT NULL
                                 AND o.delivered_at > $3::timestamptz) AS recent_prompt,
                      EXISTS (SELECT 1 FROM session_permission_requests p
                               WHERE p.agent_id = a.id AND p.state = 'requested')
                        AS has_permission,
                      EXISTS (SELECT 1 FROM agent_status s
                               WHERE s.agent_id = a.id AND s.last_activity_at <= $2::timestamptz)
                        AS quiet
                 FROM agents a
                WHERE a.id = $1
                  FOR UPDATE OF a`,
              [agentId, guard.idleSince, guard.promptGraceSince],
            );
            const row = checked.rows[0];
            if (row === undefined) {
              await client.query('ROLLBACK');
              return undefined;
            }
            // The in-process attachment predicate runs last, under the lock
            // and immediately before the write: a terminal attached during
            // the sweep's gateway hold read aborts the stop (fix r1).
            if (
              row.desired_state !== 'running' ||
              row.keep_running ||
              row.has_prompt ||
              row.recent_prompt ||
              row.has_permission ||
              !row.quiet ||
              guard.attached()
            ) {
              await client.query('ROLLBACK');
              const current = await client.query<LifecycleRow>(
                `${LIFECYCLE_SELECT} WHERE a.id = $1`,
                [agentId],
              );
              const stale = current.rows[0];
              return stale === undefined
                ? undefined
                : { ...toLifecycleState(stale), committed: false };
            }
            generation = row.generation;
          } else {
            const locked = await client.query<{ generation: number }>(
              'SELECT generation FROM agents WHERE id = $1 FOR UPDATE',
              [agentId],
            );
            const agent = locked.rows[0];
            if (agent === undefined) {
              await client.query('ROLLBACK');
              return undefined;
            }
            generation = agent.generation;
          }
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            channel_state: string | null;
            stop_reason: string | null;
            idle_stop_at: Date | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = NULL, updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error, channel_state,
                       stop_reason, idle_stop_at`,
            [agentId, generation],
          );
          const updated = await client.query<{
            generation: number;
            keep_running_until: Date | null;
          }>(
            `UPDATE agents SET desired_state = $2 WHERE id = $1
             RETURNING generation, keep_running_until`,
            [agentId, desired],
          );
          // #374 — the closed stop_reason vocabulary: 'idle' only from the
          // guarded system stop; every user intent clears it. The warning
          // deadline is always cleared (the sweep republishes it).
          const runtimeState = await client.query<{
            stop_reason: string | null;
            idle_stop_at: Date | null;
          }>(
            `UPDATE agent_runtime SET stop_reason = $2, idle_stop_at = NULL
              WHERE agent_id = $1
              RETURNING stop_reason, idle_stop_at`,
            [agentId, stopReason],
          );
          const runtime = upserted.rows[0];
          const row = updated.rows[0];
          const markers = runtimeState.rows[0];
          if (runtime === undefined || row === undefined || markers === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return {
            agentId,
            desiredState: desired,
            observedState: runtime.observed_state as AgentStatus,
            appliedGeneration: runtime.applied_generation,
            generation: row.generation,
            attempts: runtime.attempts,
            lastError: runtime.last_error,
            channelState: runtime.channel_state,
            stopReason: markers.stop_reason === 'idle' ? 'idle' : null,
            idleStopAt: markers.idle_stop_at === null ? null : markers.idle_stop_at.toISOString(),
            keepRunningUntil:
              row.keep_running_until === null ? null : row.keep_running_until.toISOString(),
            committed: true,
          };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    // #374 — the owner keep-running switch. Clamped in SQL so the route and
    // the store share the clock (`now() + make_interval`); 0 clears. The
    // date is semantic (an expired value is off), so it serializes as ISO.
    async setKeepRunningUntil(agentId, minutes) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<{ keep_running_until: Date | null }>(
        `UPDATE agents
            SET keep_running_until = CASE WHEN $2::int > 0
                  THEN now() + make_interval(mins => $2::int) ELSE NULL END,
                updated_at = now()
          WHERE id = $1
          RETURNING keep_running_until`,
        [agentId, minutes],
      );
      const row = result.rows[0];
      if (row === undefined) {
        return undefined;
      }
      return row.keep_running_until === null ? null : row.keep_running_until.toISOString();
    },

    async ensureRunning(agentId, _actor, opts) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          const locked = await client.query<LifecycleRow & { has_runtime: boolean }>(
            `SELECT a.id AS agent_id, a.desired_state, a.generation,
                    COALESCE(ar.observed_state, 'off') AS observed_state,
                    ar.applied_generation,
                    COALESCE(ar.attempts, 0) AS attempts,
                    ar.last_error,
                    ar.channel_state,
                    ar.stop_reason,
                    ar.idle_stop_at,
                    a.keep_running_until,
                    (ar.agent_id IS NOT NULL) AS has_runtime
               FROM agents a
               LEFT JOIN agent_runtime ar ON ar.agent_id = a.id
              WHERE a.id = $1
                FOR UPDATE OF a`,
            [agentId],
          );
          const current = locked.rows[0];
          if (current === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          // The intent is current and the budget is not exhausted: no write,
          // no reset. This is the burst guard.
          if (
            current.desired_state === 'running' &&
            current.has_runtime &&
            current.attempts < opts.attemptBound
          ) {
            await client.query('ROLLBACK');
            return toLifecycleState(current);
          }
          // The same upsert/update as setDesiredState, under the already-held
          // agents lock: insert a baseline row or reset the budget, then set
          // the intent. #374 — a wake clears the sleeping markers (a
          // user-visible wake is never still "Sleeping").
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            channel_state: string | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = NULL, stop_reason = NULL, idle_stop_at = NULL,
                   updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error, channel_state`,
            [agentId, current.generation],
          );
          await client.query("UPDATE agents SET desired_state = 'running' WHERE id = $1", [
            agentId,
          ]);
          const runtime = upserted.rows[0];
          if (runtime === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return {
            agentId,
            desiredState: 'running',
            observedState: runtime.observed_state as AgentStatus,
            appliedGeneration: runtime.applied_generation,
            generation: current.generation,
            attempts: runtime.attempts,
            lastError: runtime.last_error,
            channelState: runtime.channel_state,
            stopReason: null,
            idleStopAt: null,
            keepRunningUntil:
              current.keep_running_until === null ? null : current.keep_running_until.toISOString(),
          };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    async requestRecreate(agentId, _actor) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          // The generation bump + Agent mapping stays the shipped helper
          // (one UPDATE .. RETURNING): a vanished row yields undefined → 404.
          // Lock order: the bump locks the agents row before the runtime
          // upsert below — the store's one order (see the file header).
          const bumped = await bumpAgentGeneration(client, agentId);
          if (bumped === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          const result = await client.query<LifecycleRow>(
            `WITH upsert AS (
               ${INTENT_UPSERT_HEAD}
               VALUES ($1, 'off', $2, now(), now())
               ON CONFLICT (agent_id) DO UPDATE
                 SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                     channel_state = NULL, stop_reason = NULL, idle_stop_at = NULL,
                     updated_at = now()
               RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                         channel_state, stop_reason, idle_stop_at
             )
             UPDATE agents a SET desired_state = 'running'
               FROM upsert u WHERE a.id = u.agent_id
             RETURNING a.id AS agent_id, a.desired_state, a.generation, u.observed_state,
                       u.applied_generation, u.attempts, u.last_error, u.channel_state,
                       u.stop_reason, u.idle_stop_at, a.keep_running_until`,
            [agentId, bumped.generation - 1],
          );
          const row = result.rows[0];
          if (row === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return { agent: bumped, state: toLifecycleState(row) };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    async discard(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(
        `WITH del AS (
           DELETE FROM agent_runtime WHERE agent_id = $1
           RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                     channel_state, stop_reason, idle_stop_at
         )
         SELECT a.id AS agent_id, a.desired_state, a.generation, d.observed_state,
                d.applied_generation, d.attempts, d.last_error, d.channel_state,
                d.stop_reason, d.idle_stop_at, a.keep_running_until
           FROM del d JOIN agents a ON a.id = d.agent_id`,
        [agentId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
    },

    // The failed-DELETE restore. Lock order: the agents row first, with the
    // `FOR KEY SHARE` the insert's FK check itself needs — taking it before
    // the child insert keeps a concurrent Start/Stop (agents `FOR UPDATE`,
    // then the runtime upsert) from deadlocking: the old child-first insert
    // held the new agent_runtime row while waiting for this share lock, and
    // the Start's upsert then waited on that row (40P01).
    async restore(state) {
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          const parent = await client.query('SELECT id FROM agents WHERE id = $1 FOR KEY SHARE', [
            state.agentId,
          ]);
          if (parent.rowCount === 0) {
            // The agent row vanished between the discard and the restore (a
            // concurrent delete won): nothing to restore, the cascade will.
            await client.query('ROLLBACK');
            return;
          }
          // The channel phase is deliberately not restored: the sandbox was
          // removed, so the row starts as NULL ("evaluate on the next running
          // observation"), never as its pre-delete phase. #374 — the insert
          // omits `stop_reason`/`idle_stop_at` too: a failed delete restores
          // `off` and drops the idle reason (the sandbox is gone).
          await client.query(
            `INSERT INTO agent_runtime
               (agent_id, observed_state, applied_generation, attempts, last_error, next_attempt_at, updated_at)
             VALUES ($1, 'off', $2, $3, $4, now(), now())
             ON CONFLICT (agent_id) DO NOTHING`,
            [state.agentId, state.appliedGeneration, state.attempts, state.lastError],
          );
          await client.query('COMMIT');
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    // The upgrade seed's write. Runs on every tick until `markSeeded` — not
    // only when the table is empty — and inserts a baseline row for exactly
    // the agents that still lack one (one atomic INSERT … SELECT), so a
    // partly-seeded table converges instead of being treated as done.
    // Lock order: every listed agents row first (id order, so two replicas
    // cannot cycle), then the runtime insert; a concurrent intent write on
    // one of these agents either committed before the locks (its row makes
    // NOT EXISTS skip it) or waits and re-applies after the seed.
    async seed(rows) {
      if (rows.length === 0) {
        return 0;
      }
      const ids = rows.map((row) => row.agentId);
      const observed = rows.map((row) => row.observedState);
      const desired = rows.map((row) => row.desiredState);
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          await client.query(
            'SELECT id FROM agents WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
            [ids],
          );
          // Only rows this statement inserted have their `desired_state`
          // written, so an intent that won the race is never clobbered.
          // rowCount = the UPDATE's affected rows = exactly the inserted rows.
          const result = await client.query(
            `WITH ins AS (
               INSERT INTO agent_runtime
                 (agent_id, observed_state, applied_generation, next_attempt_at, updated_at)
               SELECT s.id, s.observed, a.generation, now(), now()
                 FROM unnest($1::uuid[], $2::text[]) AS s(id, observed)
                 JOIN agents a ON a.id = s.id
                WHERE NOT EXISTS (SELECT 1 FROM agent_runtime ar WHERE ar.agent_id = s.id)
               ON CONFLICT (agent_id) DO NOTHING
               RETURNING agent_id
             )
             UPDATE agents a
                SET desired_state = s.desired
               FROM unnest($1::uuid[], $3::text[]) AS s(id, desired)
              WHERE a.id = s.id
                AND a.id IN (SELECT agent_id FROM ins)`,
            [ids, observed, desired],
          );
          await client.query('COMMIT');
          return result.rowCount ?? 0;
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },
  };
}
