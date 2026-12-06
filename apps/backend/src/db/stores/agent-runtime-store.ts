// The declarative lifecycle store (#372, M26 26.1; ADR-018): the intent
// column (`agents.desired_state`) and the reconciler's one row per
// started/intended agent (`agent_runtime`) — observed phase, applied
// generation, lease, failure budget. Every lifecycle route writes the
// intent here and returns; the reconciler claims/leases/steps through
// `reconciler/lease.ts`.
//
// Invariant 3: `last_error` holds an `AgentRuntimeErrorCode` word | the two
// store-local words (`agent_not_found`, `unexpected_error`) — never gateway
// text. `channel_state`/`stop_reason` are reserved (#373/#374) and unused.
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
}

export interface AgentRuntimeStore {
  get(agentId: string): Promise<LifecycleState | undefined>;
  list(agentIds: readonly string[]): Promise<Map<string, LifecycleState>>;
  count(): Promise<number>;
  setDesiredState(
    agentId: string,
    desired: LifecycleDesiredState,
    actor: LifecycleActor,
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
  };
}

/** A row plus the agent's desired/generation; a missing `agent_runtime` row
 *  reads as the defaults (observed `off`, applied NULL, attempts 0). */
const LIFECYCLE_SELECT = `
  SELECT a.id AS agent_id, a.desired_state, a.generation,
         COALESCE(ar.observed_state, 'off') AS observed_state,
         ar.applied_generation,
         COALESCE(ar.attempts, 0) AS attempts,
         ar.last_error
    FROM agents a
    LEFT JOIN agent_runtime ar ON ar.agent_id = a.id`;

/** The one-statement upsert reused by the intent writes: insert a baseline
 *  row (observed `off`, applied = the current generation — "the sandbox
 *  baseline is this generation") or keep the existing one, and reset the
 *  failure budget. `requestRecreate` binds a generation one behind the bump
 *  instead, which is what makes its step a recreate. */
const INTENT_UPSERT_HEAD = `
  INSERT INTO agent_runtime (agent_id, observed_state, applied_generation, next_attempt_at, updated_at)`;

function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown };
  return e?.code === '23503';
}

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

    async count() {
      const result = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_runtime');
      return result.rows[0]?.n ?? 0;
    },

    // The signature takes the actor for #374/#375's reuse (ADR-015 system
    // actors); #372 persists nothing from it — the route audits the intent.
    async setDesiredState(agentId, desired, _actor) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(
        `WITH upsert AS (
           ${INTENT_UPSERT_HEAD}
           SELECT a.id, 'off', a.generation, now(), now()
             FROM agents a
            WHERE a.id = $1
           ON CONFLICT (agent_id) DO UPDATE
             SET next_attempt_at = now(), attempts = 0, last_error = NULL, updated_at = now()
           RETURNING agent_id, observed_state, applied_generation, attempts, last_error
         )
         UPDATE agents a
            SET desired_state = $2
           FROM upsert u
          WHERE a.id = u.agent_id
         RETURNING a.id AS agent_id, a.desired_state, a.generation, u.observed_state,
                   u.applied_generation, u.attempts, u.last_error`,
        [agentId, desired],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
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
                 SET next_attempt_at = now(), attempts = 0, last_error = NULL, updated_at = now()
               RETURNING agent_id, observed_state, applied_generation, attempts, last_error
             )
             UPDATE agents a SET desired_state = 'running'
               FROM upsert u WHERE a.id = u.agent_id
             RETURNING a.id AS agent_id, a.desired_state, a.generation, u.observed_state,
                       u.applied_generation, u.attempts, u.last_error`,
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
           RETURNING agent_id, observed_state, applied_generation, attempts, last_error
         )
         SELECT a.id AS agent_id, a.desired_state, a.generation, d.observed_state,
                d.applied_generation, d.attempts, d.last_error
           FROM del d JOIN agents a ON a.id = d.agent_id`,
        [agentId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
    },

    async restore(state) {
      try {
        await db.query(
          `INSERT INTO agent_runtime
             (agent_id, observed_state, applied_generation, attempts, last_error, next_attempt_at, updated_at)
           VALUES ($1, 'off', $2, $3, $4, now(), now())
           ON CONFLICT (agent_id) DO NOTHING`,
          [state.agentId, state.appliedGeneration, state.attempts, state.lastError],
        );
      } catch (err) {
        // The agent row vanished between the discard and the restore (a
        // concurrent delete won): nothing to restore, the cascade will.
        if (isForeignKeyViolation(err)) {
          return;
        }
        throw err;
      }
    },

    async seed(rows) {
      if (rows.length === 0) {
        return 0;
      }
      const ids = rows.map((row) => row.agentId);
      const observed = rows.map((row) => row.observedState);
      const desired = rows.map((row) => row.desiredState);
      // Only rows this statement inserted have their `desired_state`
      // written, so a user intent that won the race is never clobbered.
      // rowCount = the UPDATE's affected rows = exactly the inserted rows.
      const result = await db.query(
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
      return result.rowCount ?? 0;
    },
  };
}
