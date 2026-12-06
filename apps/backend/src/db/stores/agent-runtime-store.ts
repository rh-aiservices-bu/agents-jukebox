// The declarative lifecycle store (#372, M26 26.1; ADR-018): the intent
// column (`agents.desired_state`) and the reconciler's one row per
// started/intended agent (`agent_runtime`) — observed phase, applied
// generation, lease, failure budget. Every lifecycle route writes the
// intent here and returns; the reconciler claims/leases/steps through
// `reconciler/lease.ts`.
//
// Invariant 3: `last_error` holds an `AgentRuntimeErrorCode` word | the two
// store-local words (`agent_not_found`, `unexpected_error`) — never gateway
// text. #373 splits supervision into two columns: `chat_composed` is the
// DURABLE composition a create/recreate recorded (written only by the create
// step's two markers below, never by an intent, a claim or a finish), and
// `channel_state` is the resettable supervision PHASE (grace/recheck/bound).
// `stop_reason` remains reserved (#374).
//
// Composition rule (fail-closed, #373): the marker always describes the
// sandbox the row currently observes. Because the gateway accept is an
// external side effect, the create step brackets it with two writes:
// `markCompositionUnknown` BEFORE the create (the row may not keep a
// PREVIOUS sandbox's `true` for a replacement whose request is not recorded)
// and `setComposition` AFTER the gateway accepted it — in the same statement
// as the accepted create's runtime status (`observed_state = 'starting'`), so
// a row never shows an accepted replacement's status with the old
// composition. A failed record can therefore only under-claim chat (the
// pre-create marker already replaced `true`) until the next accepted
// create/recreate; supervision never execs a row still marked false.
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
  /** #373 — the durable composition: true = the sandbox was created/recreated
   *  with the chat channel env/provider, false = terminal-only or unknown
   *  (fail-closed). Never reset by a lifecycle intent. */
  chatComposed: boolean;
  /** #373 — the resettable supervision phase. NULL = an absence just began
   *  (a fresh composition or an intent reset: spend the grace); `connecting`
   *  = the grace elapsed / ensure due; `connected` = a live channel was
   *  recorded; `disconnected` = an ensure ran, recheck due; `unavailable` =
   *  the attempt bound; `none` = not a chat composition. An intent resets
   *  it; it is not the composition. */
  channelState: string | null;
}

/** #375 — the wake intent's outcome. `wrote` is true only when THIS call
 *  wrote/reset the running intent inside the locked transaction; the
 *  session's `woke` audit marker keys on it (ADR-015: the marker means the
 *  message committed the intent, not that it found one current). */
export interface WakeIntentState {
  state: LifecycleState;
  wrote: boolean;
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
  ): Promise<LifecycleState | undefined>;
  /** #375 — the message wake. Writes `desired_state = 'running'` only when
   *  the intent is not already current (`desired_state <> 'running'`, a
   *  missing runtime row, or an exhausted failure budget), so a burst of
   *  messages writes/reset-attempts at most once. One transaction; the
   *  `agents` row is locked first (the module's lock order). `attemptBound`
   *  is passed by the lifecycle layer (`RECONCILE_MAX_ATTEMPTS`) so this
   *  store never imports the runtime. Returns the joined state plus whether
   *  this call wrote/reset the intent; undefined = no agent row. `actor` is
   *  the #372 reuse contract (#374's audit), unused here. */
  ensureRunning(
    agentId: string,
    actor: LifecycleActor,
    opts: { attemptBound: number },
  ): Promise<WakeIntentState | undefined>;
  requestRecreate(
    agentId: string,
    actor: LifecycleActor,
  ): Promise<{ agent: Agent; state: LifecycleState } | undefined>;
  /** #373 — fail-closed pre-create marker, written immediately BEFORE the
   *  gateway create: `chat_composed = false` (unknown/not-chat) with a NULL
   *  phase. A replacement must never inherit the previous sandbox's `true`
   *  while its own request is not yet recorded — a crash or a failed record
   *  between here and `setComposition` then leaves the row non-chat, so
   *  supervision cannot exec a terminal-only replacement. Written by the
   *  create step only; not an intent (no `intent_version` bump). */
  markCompositionUnknown(agentId: string): Promise<void>;
  /** #373 — the accepted create/recreate record: the composition this step
   *  ACTUALLY composed, written in the SAME statement as the accepted
   *  create's runtime status (`observed_state = 'starting'`). `chatComposed`
   *  true with a NULL phase when the create composed the chat channel
   *  environment (the absence begins, so supervision spends its grace),
   *  false with `'none'` for a terminal-only sandbox. The lifecycle intents
   *  reset the PHASE (`channel_state`) and deliberately never this column,
   *  so a Start on an existing chat sandbox keeps its composition and
   *  supervision resumes. Not an intent: it does not bump `intent_version`. */
  setComposition(
    agentId: string,
    composition: { readonly chatComposed: boolean; readonly channelState: string | null },
  ): Promise<void>;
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
  chat_composed: boolean;
  channel_state: string | null;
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
    chatComposed: row.chat_composed,
    channelState: row.channel_state,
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
         COALESCE(ar.chat_composed, false) AS chat_composed,
         ar.channel_state
    FROM agents a
    LEFT JOIN agent_runtime ar ON ar.agent_id = a.id`;

/** The upsert head reused by the intent writes: insert a baseline row
 *  (observed `off`, applied = the current generation — "the sandbox baseline
 *  is this generation") or keep the existing one, and reset the failure
 *  budget. `requestRecreate` binds a generation one behind the bump instead,
 *  which is what makes its step a recreate. The conflict branch resets the
 *  PHASE only: a composed row goes back to NULL (a fresh absence, so the next
 *  evaluation spends its grace before an ensure) and a terminal-only row to
 *  `'none'`; `chat_composed` is never written here. The inserted row's phase
 *  is NULL (no composition recorded yet; the create writes both). */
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

    // The signature takes the actor for #374/#375's reuse (ADR-015 system
    // actors); #372 persists nothing from it — the route audits the intent.
    // Lock order: the agents row first, then the runtime upsert. The
    // single-statement CTE this replaced locked the runtime row before the
    // agents row, which deadlocked a concurrent requestRecreate (agents →
    // runtime) on the same agent.
    async setDesiredState(agentId, desired, _actor) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          const locked = await client.query<{ generation: number }>(
            'SELECT generation FROM agents WHERE id = $1 FOR UPDATE',
            [agentId],
          );
          const agent = locked.rows[0];
          if (agent === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            chat_composed: boolean;
            channel_state: string | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = CASE
                     WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                   END,
                   intent_version = agent_runtime.intent_version + 1,
                   updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error,
                       chat_composed, channel_state`,
            [agentId, agent.generation],
          );
          const updated = await client.query<{ generation: number }>(
            'UPDATE agents SET desired_state = $2 WHERE id = $1 RETURNING generation',
            [agentId, desired],
          );
          const runtime = upserted.rows[0];
          const row = updated.rows[0];
          if (runtime === undefined || row === undefined) {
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
            chatComposed: runtime.chat_composed,
            channelState: runtime.channel_state,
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
                    COALESCE(ar.chat_composed, false) AS chat_composed,
                    ar.channel_state,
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
            return { state: toLifecycleState(current), wrote: false };
          }
          // The same upsert/update as setDesiredState, under the already-held
          // agents lock: insert a baseline row or reset the budget, then set
          // the intent.
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            chat_composed: boolean;
            channel_state: string | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = CASE
                     WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                   END,
                   intent_version = agent_runtime.intent_version + 1,
                   updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error,
                       chat_composed, channel_state`,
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
            state: {
              agentId,
              desiredState: 'running',
              observedState: runtime.observed_state as AgentStatus,
              appliedGeneration: runtime.applied_generation,
              generation: current.generation,
              attempts: runtime.attempts,
              lastError: runtime.last_error,
              chatComposed: runtime.chat_composed,
              channelState: runtime.channel_state,
            },
            wrote: true,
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
                     channel_state = CASE
                       WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                     END,
                     intent_version = agent_runtime.intent_version + 1,
                     updated_at = now()
               RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                         chat_composed, channel_state
             )
             UPDATE agents a SET desired_state = 'running'
               FROM upsert u WHERE a.id = u.agent_id
             RETURNING a.id AS agent_id, a.desired_state, a.generation, u.observed_state,
                       u.applied_generation, u.attempts, u.last_error, u.chat_composed,
                       u.channel_state`,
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

    // The fail-closed pre-create marker: before the gateway call the row
    // stops claiming any composition, so a crash or a failed record after the
    // accept can only under-claim chat. One statement, no transaction: the
    // create step holds the reconciler lease that fences every other writer,
    // and the write is not an intent (no `intent_version` bump).
    async markCompositionUnknown(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET chat_composed = false, channel_state = NULL, updated_at = now()
          WHERE agent_id = $1`,
        [agentId],
      );
    },

    // The create/recreate step's accepted-request record: the composition it
    // actually composed, in ONE statement with the runtime status of that
    // accepted create (`observed_state = 'starting'`). The two can therefore
    // never diverge — a row never shows the replacement's status with the
    // previous sandbox's composition. A chat composition begins with a NULL
    // phase (an absence, so supervision spends its grace); a terminal-only
    // one records `none`. The write is not an intent (no `intent_version`
    // bump, so the finish's intent guard ignores it), and the create step
    // holds the lease that fences every other writer.
    async setComposition(agentId, composition) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET chat_composed = $2,
                channel_state = $3,
                observed_state = 'starting',
                updated_at = now()
          WHERE agent_id = $1`,
        [agentId, composition.chatComposed, composition.channelState],
      );
    },

    async discard(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(
        `WITH del AS (
           DELETE FROM agent_runtime WHERE agent_id = $1
           RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                     chat_composed, channel_state
         )
         SELECT a.id AS agent_id, a.desired_state, a.generation, d.observed_state,
                d.applied_generation, d.attempts, d.last_error, d.chat_composed,
                d.channel_state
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
          // Neither the composition marker nor the channel phase is restored:
          // the sandbox was removed, so the row starts `chat_composed = false`
          // (the insert's default — fail-closed, no exec) with a NULL phase;
          // the next create/recreate records what it actually composes.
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
    // partly-seeded table converges instead of being treated as done. A
    // seeded legacy row keeps the defaults: `chat_composed = false` (an
    // unknown composition is never exec'd) and a NULL phase.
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
