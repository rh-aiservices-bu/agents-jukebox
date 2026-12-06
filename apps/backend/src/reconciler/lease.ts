// The one lease/claim SQL for the reconciler (#372, M26 26.1; ADR-018
// § Leases). PostgreSQL is the cross-replica mutex: `FOR UPDATE SKIP
// LOCKED` claims a due row, the time-based lease fences every later write,
// and an expired lease is claimable by anyone.
//
// The TTL is the step's own ENVELOPE plus slack, derived at boot from the
// deployment's configured RPC deadlines (`deriveReconcileLeaseTtlMs`), so a
// second loop cannot claim the row before the step's own deadlines even if
// every heartbeat renewal fails: every awaited RPC is bounded by its
// per-call deadline and the TTL is strictly above their sum. The heartbeat
// (loop.ts) only extends the lease beyond that envelope for pathological
// scheduling — a stalled database call or a long process pause. A crashed
// worker strands its agent for at most one TTL (the claim parks
// `next_attempt_at` at the expiry); the value grows with the configured
// deadlines by construction. No abort is threaded through the gateway
// calls: the facade exposes per-call deadlines only (and the SDK's
// `waitDeleted` has no signal option), so the envelope — not cancellation —
// is the exclusivity guarantee.
//
// The claim PARKS `next_attempt_at` at the lease expiry: a worker that dies
// mid-step leaves the row due again at that point. `finishClaim` re-locks
// the row and re-reads the intent before writing: only an unchanged intent
// takes the step's attempts/`last_error`/next due time; a route intent that
// landed mid-step reset the budget and set `next_attempt_at = now()`, and
// the finish keeps that reset. The applied-generation marker is recorded
// monotonically even when the intent changed — it names the generation the
// step actually ran at, so a completed replacement is never replayed.
// `channel_state` (#373) follows the same intent-merge rule: a finish whose
// claimed intent moved keeps the row's phase, so a detected intent's `NULL`
// reset survives.
import type { AgentStatus } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../db/connection.js';
import type { LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';
import { PROFILE_LIST_MAX_PAGES } from '../gateway/bounds.js';

/** The deployment bounds the step envelope is priced from; production
 *  passes the loaded config (index.ts). */
export interface ReconcileStepBounds {
  /** `AGENT_SANDBOX_DELETE_TIMEOUT_MS`: 1–80 s (the loader's documented
   *  range, runtime.ts). */
  deleteTimeoutMs: number;
  /** `GATEWAY_RPC_TIMEOUT_MS`: the facade's read/delete per-call deadline. */
  rpcTimeoutMs: number;
  /** `GATEWAY_RPC_CREATE_TIMEOUT_MS`: the facade's create/import/update
   *  per-call deadline; the loader accepts any positive value, so the TTL
   *  scales with a raised one at boot. */
  rpcCreateTimeoutMs: number;
}

/** Create-class facade calls on the worst supported step, a chat-declared
 *  recreate: `createAgentSandbox` twice (the D5 stale-replay call) with the
 *  facade's bump-once retry each = 4, plus the channel rotation's profile
 *  update/import (1) and `createProvider`'s `already_exists` retry (2). */
export const RECONCILE_STEP_CREATE_RPC_CALLS = 7;

/** Read-class facade calls on the same step: the two `getSandbox` reads
 *  (before the delete and after the create), the rotation's two
 *  `deleteProvider` calls (the rotation delete and the collision retry) and
 *  the credential cleanup's provider + profile delete. The paginated
 *  `listPlatformProfiles` is priced per page below. */
export const RECONCILE_STEP_READ_RPC_CALLS = 6;

/** The step's database legs and scheduling slack: its statements are each
 *  bounded by `DATABASE_STATEMENT_TIMEOUT_MS` (10 s compiled default), and
 *  this margin covers them at that default (a dozen-plus round trips) plus
 *  pool/dispatch slack. A deployment that raises the database bound far
 *  above its default is the heartbeat's pathological case. */
export const RECONCILE_STEP_DB_MARGIN_MS = 180_000;

/** The supported worst-case step in milliseconds:
 *
 *    2 × deleteTimeoutMs                    both `deleteAndWait` legs
 *  + 7 × rpcCreateTimeoutMs                 create chain + rotation (above)
 *  + 6 × rpcTimeoutMs                       reads/deletes (above)
 *  + PROFILE_LIST_MAX_PAGES × rpcTimeoutMs  the rotation's profile list,
 *                                           one per-page deadline per page
 *  + RECONCILE_STEP_DB_MARGIN_MS            database legs + slack
 *
 *  Every term is an actual `CallOptions.timeoutMs` bound the step awaits
 *  (gateway/client.ts), not an observed latency; the delete legs use the
 *  caller's own bound (client.ts's `deleteAndWait`, #236). */
export function reconcileStepEnvelopeMs(bounds: ReconcileStepBounds): number {
  return (
    2 * bounds.deleteTimeoutMs +
    RECONCILE_STEP_CREATE_RPC_CALLS * bounds.rpcCreateTimeoutMs +
    (PROFILE_LIST_MAX_PAGES + RECONCILE_STEP_READ_RPC_CALLS) * bounds.rpcTimeoutMs +
    RECONCILE_STEP_DB_MARGIN_MS
  );
}

/** The lease TTL: the next whole minute STRICTLY above the envelope, so a
 *  supported step can never outlive the lease even with no renewal. */
export function deriveReconcileLeaseTtlMs(bounds: ReconcileStepBounds): number {
  return Math.floor(reconcileStepEnvelopeMs(bounds) / 60_000) * 60_000 + 60_000;
}

/** The compiled fallback (production passes the deployment's derived TTL):
 *  the delete loader's documented maximum (80 s), so a loop built without
 *  the deployment values is still safe for any accepted delete bound, plus
 *  the compiled RPC defaults. 2 140 000 ms → a 2 160 000 ms (36 min) TTL. */
const RECONCILE_STEP_BOUNDS_FALLBACK: ReconcileStepBounds = {
  deleteTimeoutMs: 80_000,
  rpcTimeoutMs: 15_000,
  rpcCreateTimeoutMs: 30_000,
};
export const RECONCILE_STEP_ENVELOPE_MS = reconcileStepEnvelopeMs(RECONCILE_STEP_BOUNDS_FALLBACK);
export const RECONCILE_LEASE_TTL_MS = deriveReconcileLeaseTtlMs(RECONCILE_STEP_BOUNDS_FALLBACK);
export const RECONCILE_BATCH = 20;

export interface ClaimedRuntime {
  agentId: string;
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
  attempts: number;
  lastError: string | null;
  channelState: string | null;
}

interface ClaimRow {
  agent_id: string;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  last_error: string | null;
  channel_state: string | null;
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
               ar.last_error, ar.channel_state, a.desired_state, a.generation`,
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
    channelState: row.channel_state,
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
  channel_state: string | null;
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
    channelState: string | null;
  },
): Promise<boolean> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const current = await client.query<FinishRow>(
        `SELECT a.desired_state, a.generation, ar.attempts, ar.last_error,
                ar.next_attempt_at, ar.channel_state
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
      const channelState = intentUnchanged ? outcome.channelState : row.channel_state;
      const result = await client.query(
        `UPDATE agent_runtime
            SET lease_holder = NULL,
                lease_expires_at = NULL,
                observed_state = $3,
                applied_generation = GREATEST(applied_generation, $4::int),
                attempts = $5,
                last_error = $6,
                next_attempt_at = $7,
                channel_state = $8,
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
          channelState,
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
