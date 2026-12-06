// The one lease/claim SQL for the reconciler (#372, M26 26.1; ADR-018
// § Leases). PostgreSQL is the cross-replica mutex: `FOR UPDATE SKIP
// LOCKED` claims a due row, the time-based lease fences every later write,
// and an expired lease is claimable by anyone — a crashed worker strands an
// agent for at most one TTL, while the loop renews a RUNNING step's lease
// every TTL/3 (the heartbeat in loop.ts) so a supported long step never
// loses it.
//
// The claim PARKS `next_attempt_at` at the lease expiry: a worker that dies
// mid-step leaves the row due again at that point. `finishClaim` re-locks
// the row and re-reads the intent before writing: only an unchanged intent
// takes the step's attempts/`last_error`/next due time; a route intent that
// landed mid-step reset the budget and set `next_attempt_at = now()`, and
// the finish keeps that reset. The applied-generation marker is recorded
// monotonically even when the intent changed — it names the generation the
// step actually ran at, so a completed replacement is never replayed.
import type { AgentStatus } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../db/connection.js';
import type { LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';

/** The delete leg runs two 80 s budgets — admission plus disappearance
 *  (`DELETE_TIMEOUT_MS_MAX` in runtime.ts, `deleteAndWait` in
 *  gateway/client.ts) — and the create leg one RPC bounded by
 *  `GATEWAY_RPC_CREATE_TIMEOUT_MS` (the compiled 30 s default; the loader
 *  accepts any positive value, so a deployment may legally raise it). */
const RECONCILE_STEP_DELETE_BUDGET_MS = 2 * 80_000;
const RECONCILE_STEP_CREATE_BUDGET_MS = 30_000;
/** The DEFAULT-envelope worst case (reads, the chat-credential rotation and
 *  the facade's bump retry excluded): two delete budgets plus one create at
 *  the compiled RPC default. NOT an upper bound on a supported step — at
 *  `GATEWAY_RPC_CREATE_TIMEOUT_MS=240000` the same shape is already 400 s. */
export const RECONCILE_STEP_WORST_CASE_MS =
  RECONCILE_STEP_DELETE_BUDGET_MS + RECONCILE_STEP_CREATE_BUDGET_MS;
/** The CRASH-RECOVERY window, floored to whole minutes (360 s) at twice the
 *  default-envelope step. It does not bound a running step: a supported
 *  recreate can legally outlive any fixed TTL (two 80 s delete budgets plus
 *  a raised create RPC timeout does), so exclusivity comes from the step
 *  heartbeat — loop.ts renews this holder-checked lease every TTL/3 while
 *  the step runs and abandons the outcome (no finish write) on the first
 *  failed renewal. The TTL itself only bounds how long a CRASHED worker
 *  strands its agent; a claim taken over after a crash re-runs an
 *  idempotent step. */
export const RECONCILE_LEASE_TTL_MS =
  Math.floor((2 * RECONCILE_STEP_WORST_CASE_MS) / 60_000) * 60_000;
export const RECONCILE_BATCH = 20;

export interface ClaimedRuntime {
  agentId: string;
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
  attempts: number;
  lastError: string | null;
}

interface ClaimRow {
  agent_id: string;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  last_error: string | null;
  desired_state: string;
  generation: number;
}

/** Claims up to `limit` due rows: `next_attempt_at` due, no live lease.
 *  The CTE locks the candidates so a second replica skips them. */
export async function claimDueAgents(
  db: Queryable,
  opts: { holder: string; limit?: number; leaseTtlMs?: number },
): Promise<ClaimedRuntime[]> {
  const limit = opts.limit ?? RECONCILE_BATCH;
  const ttlMs = opts.leaseTtlMs ?? RECONCILE_LEASE_TTL_MS;
  const result = await db.query<ClaimRow>(
    `WITH candidate AS (
       SELECT ar.agent_id
         FROM agent_runtime ar
        WHERE ar.next_attempt_at IS NOT NULL
          AND ar.next_attempt_at <= now()
          AND (ar.lease_expires_at IS NULL OR ar.lease_expires_at <= now())
        ORDER BY ar.next_attempt_at, ar.agent_id
        LIMIT $1
        FOR UPDATE OF ar SKIP LOCKED
     )
     UPDATE agent_runtime ar
        SET lease_holder = $2,
            lease_expires_at = now() + ($3::int * interval '1 second'),
            next_attempt_at = now() + ($3::int * interval '1 second'),
            updated_at = now()
       FROM candidate c
       JOIN agents a ON a.id = c.agent_id
      WHERE ar.agent_id = c.agent_id
     RETURNING ar.agent_id, ar.observed_state, ar.applied_generation, ar.attempts,
               ar.last_error, a.desired_state, a.generation`,
    [limit, opts.holder, Math.ceil(ttlMs / 1000)],
  );
  return result.rows.map((row) => ({
    agentId: row.agent_id,
    desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
    observedState: row.observed_state as AgentStatus,
    appliedGeneration: row.applied_generation,
    generation: row.generation,
    attempts: row.attempts,
    lastError: row.last_error,
  }));
}

/** Extends the lease and re-parks `next_attempt_at` at the new expiry for
 *  crash recovery — but keeps an earlier value: a route intent that landed
 *  between the claim and this renew set `next_attempt_at = now()`, and that
 *  earlier due time must survive to `finishClaim` (the lease still fences a
 *  second replica until then). `false` = the lease was stolen/expired → the
 *  worker must not act. Also the fencing check before a mutating step. */
export async function renewLease(
  db: Queryable,
  agentId: string,
  holder: string,
  ttlMs: number = RECONCILE_LEASE_TTL_MS,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE agent_runtime
        SET lease_expires_at = now() + ($3::int * interval '1 second'),
            next_attempt_at = LEAST(
              COALESCE(next_attempt_at, now() + ($3::int * interval '1 second')),
              now() + ($3::int * interval '1 second')
            ),
            updated_at = now()
      WHERE agent_id = $1 AND lease_holder = $2`,
    [agentId, holder, Math.ceil(ttlMs / 1000)],
  );
  return (result.rowCount ?? 0) > 0;
}

export type AttemptPolicy = 'reset' | 'keep' | 'increment';

function attemptsAfter(policy: AttemptPolicy, current: number): number {
  switch (policy) {
    case 'reset':
      return 0;
    case 'keep':
      return current;
    case 'increment':
      return current + 1;
  }
}

/** The intent the claim saw. `finishClaim` writes the failure budget, the
 *  code and the next due time only while these still match: a route intent
 *  landing mid-step either changes `desired_state`, bumps the generation
 *  (recreate) or resets the attempt budget, and the stale finish must keep
 *  that reset instead of projecting the old failures onto the new intent. */
export interface ClaimIntent {
  desiredState: LifecycleDesiredState;
  generation: number;
  attempts: number;
}

interface FinishRow {
  desired_state: string;
  generation: number;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date | null;
}

/** Holder-checked: clears the lease, records the observed outcome and the
 *  next due time. Runs in one transaction: the row is re-locked and the
 *  intent re-read, so the compare-then-write cannot interleave with a route
 *  write (the intent's own `agent_runtime` write waits on this lock and
 *  re-applies after it, or committed before the read). `false` = a stale
 *  holder's outcome was discarded. */
export async function finishClaim(
  db: TransactionalDb,
  agentId: string,
  holder: string,
  intent: ClaimIntent,
  outcome: {
    observedState: AgentStatus;
    appliedGeneration?: number | null;
    attempts: AttemptPolicy;
    lastError: string | null;
    nextAttemptAt: Date;
  },
): Promise<boolean> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const current = await client.query<FinishRow>(
        `SELECT a.desired_state, a.generation, ar.attempts, ar.last_error, ar.next_attempt_at
           FROM agent_runtime ar
           JOIN agents a ON a.id = ar.agent_id
          WHERE ar.agent_id = $1 AND ar.lease_holder = $2
          FOR UPDATE OF ar`,
        [agentId, holder],
      );
      const row = current.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return false;
      }
      const intentUnchanged =
        row.desired_state === intent.desiredState &&
        row.generation === intent.generation &&
        row.attempts === intent.attempts;
      const result = await client.query(
        `UPDATE agent_runtime
            SET lease_holder = NULL,
                lease_expires_at = NULL,
                observed_state = $3,
                applied_generation = GREATEST(applied_generation, $4::int),
                attempts = $5,
                last_error = $6,
                next_attempt_at = $7,
                updated_at = now()
          WHERE agent_id = $1 AND lease_holder = $2`,
        [
          agentId,
          holder,
          outcome.observedState,
          // The generation the STEP actually ran at (a recreate's fresh,
          // possibly newer generation). Recorded even when the claimed intent
          // moved on: the row then reads as applied for that generation and
          // the next tick re-derives against the newer one, while dropping
          // the marker would recreate — and delete — the replacement again.
          // GREATEST keeps a newer marker; NULL means "no marker from this
          // outcome".
          outcome.appliedGeneration ?? null,
          intentUnchanged ? attemptsAfter(outcome.attempts, row.attempts) : row.attempts,
          intentUnchanged ? outcome.lastError : row.last_error,
          intentUnchanged ? outcome.nextAttemptAt : row.next_attempt_at,
        ],
      );
      await client.query('COMMIT');
      return (result.rowCount ?? 0) > 0;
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
}
