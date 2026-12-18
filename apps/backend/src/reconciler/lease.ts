// The one lease/claim SQL for the reconciler (#372, M26 26.1; ADR-018
// § Leases). PostgreSQL is the cross-replica mutex: `FOR UPDATE SKIP
// LOCKED` claims a due row, the time-based lease fences every later write,
// and an expired lease is claimable by anyone.
//
// The TTL is the step's own ENVELOPE plus slack, derived at boot from EVERY
// deadline the worst supported step can consume (`deriveReconcileLeaseTtlMs`),
// so a second loop cannot claim the row before the step's own deadlines even
// if every heartbeat renewal fails. The enumeration is exhaustive rather than
// a margin: the worst supported step is a chat-declared recreate (with a
// rotating channel key and the D5 stale-replay + collision retries) followed
// by its `finishClaim` write, and each awaited call on that path is priced as
// one of the classes below:
//
//   gateway read/delete RPC       `GATEWAY_RPC_TIMEOUT_MS` per call — the two
//                                 sandbox reads, the rotation's provider
//                                 delete, the collision delete, the cleanup's
//                                 provider + profile delete, and the
//                                 paginated `listPlatformProfiles` at one
//                                 deadline per page (its cap);
//   gateway create RPC            `GATEWAY_RPC_CREATE_TIMEOUT_MS` per call —
//                                 profile update/import, `createProvider`
//                                 (with its `already_exists` retry) and
//                                 `createAgentSandbox` twice (the D5 replay)
//                                 with the facade's bump-once retry each;
//   delete legs                   `AGENT_SANDBOX_DELETE_TIMEOUT_MS` for the
//                                 admission RPC plus the `waitDeleted` leg
//                                 (the SDK takes whole seconds, so the wait
//                                 is the ceil);
//   volume bind wait (#401)       `AGENT_VOLUME_BIND_TIMEOUT_MS` once — the
//                                 create/start step waits for the agent
//                                 claim to bind after its sandbox exists —
//                                 plus one `KUBERNETES_TIMEOUT_MS` GET and
//                                 the poll interval's last sleep;
//   pod-reap create retries        `POD_REAP_RETRY_MS`-spaced
//   (#401)                        `createAgentSandbox` calls while the driver
//                                 reports the previous workload Pod still
//                                 holds the volume, bounded by the delete
//                                 deadline; each call is priced with the
//                                 facade's bump-once retry (2 create RPCs);
//   shared-env read               `KUBERNETES_TIMEOUT_MS` for the ConfigMap
//                                 GET `createSandbox` awaits (a wall-clock
//                                 deadline over the whole call);
//   database statements           each awaited statement is bounded by both
//                                 `DATABASE_STATEMENT_TIMEOUT_MS` (server
//                                 timer) and `DATABASE_QUERY_TIMEOUT_MS`
//                                 (client timer) — independent timers, each
//                                 priced — and each pool checkout by
//                                 `DATABASE_CONNECT_TIMEOUT_MS`. These are
//                                 the pool's EFFECTIVE timers: the loader
//                                 drops a URL's statement_timeout/
//                                 query_timeout parameters so pg cannot
//                                 override them (db/connection.ts);
//   slack                         a fixed minute for the unpriced parts
//                                 (file reads, parsing, event-loop dispatch).
//
// A configurable deadline added to this path must be added to
// `ReconcileStepBounds` and priced in `reconcileStepEnvelopeMs`; a bound the
// step does NOT consume (the per-agent `AGENT_LOCK_WAIT_TIMEOUT_MS` — the
// reconciler takes no in-process lock, the lease is the serialization) is
// deliberately absent. The loop's separate session-host supervision path
// awaits at most one sandbox read, one harness read, the fixed 5 s exec and
// the same finish write — all below this envelope; a supervision deadline
// that ever becomes configurable belongs here too. Production passes the
// loaded values (index.ts); a loop
// built without them uses the compiled fallback. The heartbeat (loop.ts) only
// extends the lease beyond the envelope for pathological scheduling — a
// stalled database call or a long process pause. A crashed worker strands its
// agent for at most one TTL (the claim parks `next_attempt_at` at the expiry);
// the value grows with the configured deadlines by construction. No abort is
// threaded through the gateway calls: the facade exposes per-call deadlines
// only (and the SDK's `waitDeleted` has no signal option), so the envelope —
// not cancellation — is the exclusivity guarantee.
//
// The claim PARKS `next_attempt_at` at the lease expiry: a worker that dies
// mid-step leaves the row due again at that point. `finishClaim` re-locks
// the row and re-reads the intent before writing: only an unchanged intent
// takes the step's attempts/`last_error`/next due time; a route intent that
// landed mid-step reset the budget and set `next_attempt_at = now()`, and
// the finish keeps that reset. The intent is the (desired_state, generation,
// attempts, intent_version) tuple: `intent_version` (migration 028) catches
// the same-state Start that moves none of the other three. The
// applied-generation marker is recorded monotonically even when the intent
// changed — it names the generation the step actually ran at, so a completed
// replacement is never replayed. `channel_state` (#373) is the resettable
// supervision PHASE and follows the same intent-merge rule: a finish whose
// claimed intent moved keeps the row's phase, so a detected intent's reset
// survives; an `undefined` outcome phase leaves the stored value (a lifecycle
// step does not clobber the phase the create recorded). The durable
// COMPOSITION (`chat_composed`) is never written by a claim, a renewal, an
// intent or a finish — only the create/recreate step's two markers
// (`markCompositionUnknown` before its gateway create, `setComposition`
// after the accept). Before an ensure exec the loop re-reads the intent and
// phase (`readPreExecState`) after the pre-exec renewal: a same-state Start
// that committed in that window reset the phase and bumped `intent_version`,
// so the claimed ensure belongs to the old intent and is requeued instead of
// dispatched.
import type { AgentStatus } from '@agents-jukebox/shared';

import { BIND_POLL_MS } from '../agents/volumes.js';
import type { Queryable, TransactionalDb } from '../db/connection.js';
import type { LifecycleDesiredState, SessionHostStart } from '../db/stores/agent-runtime-store.js';
import { POD_REAP_RETRY_MS, PROFILE_LIST_MAX_PAGES } from '../gateway/bounds.js';
import { KUBERNETES_TIMEOUT_MS } from '../kube/request.js';

/** The deployment bounds the step envelope is priced from; production
 *  passes the loaded config (index.ts). A configurable deadline the step can
 *  wait on belongs here — see the enumeration in the module comment. */
export interface ReconcileStepBounds {
  /** `AGENT_SANDBOX_DELETE_TIMEOUT_MS`: 1–80 s (the loader's documented
   *  range, runtime.ts). Bounds the delete admission and, rounded up to whole
   *  seconds, the `waitDeleted` leg. */
  deleteTimeoutMs: number;
  /** `GATEWAY_RPC_TIMEOUT_MS`: the facade's read/delete per-call deadline —
   *  also the per-page deadline of the paginated `listPlatformProfiles`. */
  rpcTimeoutMs: number;
  /** `GATEWAY_RPC_CREATE_TIMEOUT_MS`: the facade's create/import/update
   *  per-call deadline; the loader accepts any positive value, so the TTL
   *  scales with a raised one at boot. */
  rpcCreateTimeoutMs: number;
  /** #401 — `AGENT_VOLUME_BIND_TIMEOUT_MS`: how long one create/start step
   *  may wait for the agent claim to reach Bound after its sandbox exists.
   *  Priced with one Kubernetes GET deadline and the poll interval's last
   *  sleep (the loop's deadline check follows a GET). */
  bindTimeoutMs: number;
  /** `DATABASE_STATEMENT_TIMEOUT_MS`: the server-side per-statement timer
   *  (it also bounds a statement's lock wait). */
  dbStatementTimeoutMs: number;
  /** `DATABASE_QUERY_TIMEOUT_MS`: the client-side per-query timer — an
   *  independent bound (a query that never reaches the server is bounded by
   *  this one only), so the envelope prices it as its own term. */
  dbQueryTimeoutMs: number;
  /** `DATABASE_CONNECT_TIMEOUT_MS`: the pool checkout bound every query and
   *  the finish transaction's `connect()` can wait on (pg-pool applies it to
   *  both a new connection and a queued checkout). */
  dbConnectTimeoutMs: number;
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

/** Awaited database statements on that step and its outcome write: 15 step
 *  statements (the recreate's fresh-agent read, the two config reads, the
 *  harness/shared-provider/ceiling/approved-rule/override/credential reads,
 *  the channel key read + upsert, the #373 composition writes — the
 *  fail-closed `markCompositionUnknown` before the first create RPC and the
 *  accepted `setComposition` after it — and `markConfigApplied`; the ceiling
 *  read is counted twice — a cold load racing an admin invalidate re-reads
 *  once) plus `finishClaim`'s BEGIN/SELECT/UPDATE/COMMIT = 19. */
export const RECONCILE_STEP_DB_STATEMENTS = 19;

/** Pool checkouts those statements wait on: one per step query (15) plus
 *  `finishClaim`'s single `connect()` — its four statements share the held
 *  client = 16. */
export const RECONCILE_STEP_DB_CHECKOUTS = 16;

/** The one awaited non-gateway call in `createSandbox`: the shared-env
 *  ConfigMap GET, bounded by the Kubernetes client's wall-clock deadline
 *  (kube/request.ts — a timer from call start to settle, not the socket
 *  inactivity timeout, so a trickling response cannot outlive it). A fixed
 *  term (not a deployment knob) priced so the enumeration stays complete. */
export const RECONCILE_STEP_SHARED_ENV_READ_MS = KUBERNETES_TIMEOUT_MS;

/** The unpriced tail of a step: SA-token/CA file reads, JSON parsing, crypto
 *  and event-loop dispatch around the priced awaits. Kept small and named so
 *  the TTL derivation never silently absorbs a new call. */
export const RECONCILE_STEP_SLACK_MS = 60_000;

/** #401 — the create RPCs the pod-reap wait can add: one retry per
 *  `POD_REAP_RETRY_MS` inside the delete deadline (plus the attempt that
 *  finds the deadline passed), each one `createAgentSandbox` facade call with
 *  up to two create RPCs (the facade's bump-once retry). */
export function podReapRetryCreateRpcCalls(deleteTimeoutMs: number): number {
  return (Math.ceil(deleteTimeoutMs / POD_REAP_RETRY_MS) + 1) * 2;
}

/** The supported worst-case step in milliseconds — the complete sum of the
 *  deadlines enumerated in the module comment:
 *
 *    deleteTimeoutMs                       delete admission RPC
 *  + ceil(deleteTimeoutMs / 1000) × 1000   the `waitDeleted` leg (seconds)
 *  + 7 × rpcCreateTimeoutMs                create chain + rotation
 *  + (6 + PROFILE_LIST_MAX_PAGES) ×
 *      rpcTimeoutMs                        reads/deletes + the profile list,
 *                                          one per-page deadline per page
 *  + (ceil(deleteTimeoutMs /
 *          POD_REAP_RETRY_MS) + 1) × 2 ×
 *      rpcCreateTimeoutMs                  the pod-reap create retries (#401)
 *  + bindTimeoutMs + BIND_POLL_MS +
 *      KUBERNETES_TIMEOUT_MS               the claim's Bound wait (#401)
 *  + RECONCILE_STEP_SHARED_ENV_READ_MS     the awaited ConfigMap GET
 *  + 19 × (dbStatementTimeoutMs +
 *          dbQueryTimeoutMs)               every awaited statement, both
 *                                          independent timers
 *  + 16 × dbConnectTimeoutMs               every pool checkout
 *  + RECONCILE_STEP_SLACK_MS               unpriced dispatch/file/parsing
 *
 *  Every term is an actual deadline the step awaits (gateway/client.ts,
 *  `deleteAndWait`, `KUBERNETES_TIMEOUT_MS`, pg's statement/query/pool
 *  timers), not an observed latency. */
export function reconcileStepEnvelopeMs(bounds: ReconcileStepBounds): number {
  const deleteWaitMs = Math.ceil(bounds.deleteTimeoutMs / 1000) * 1000;
  return (
    bounds.deleteTimeoutMs +
    deleteWaitMs +
    RECONCILE_STEP_CREATE_RPC_CALLS * bounds.rpcCreateTimeoutMs +
    (RECONCILE_STEP_READ_RPC_CALLS + PROFILE_LIST_MAX_PAGES) * bounds.rpcTimeoutMs +
    podReapRetryCreateRpcCalls(bounds.deleteTimeoutMs) * bounds.rpcCreateTimeoutMs +
    bounds.bindTimeoutMs +
    BIND_POLL_MS +
    KUBERNETES_TIMEOUT_MS +
    RECONCILE_STEP_SHARED_ENV_READ_MS +
    RECONCILE_STEP_DB_STATEMENTS * (bounds.dbStatementTimeoutMs + bounds.dbQueryTimeoutMs) +
    RECONCILE_STEP_DB_CHECKOUTS * bounds.dbConnectTimeoutMs +
    RECONCILE_STEP_SLACK_MS
  );
}

/** The lease TTL: the next whole minute STRICTLY above the envelope, so a
 *  supported step can never outlive the lease even with no renewal. */
export function deriveReconcileLeaseTtlMs(bounds: ReconcileStepBounds): number {
  return Math.floor(reconcileStepEnvelopeMs(bounds) / 60_000) * 60_000 + 60_000;
}

/** The delete loader's documented maximum (`DELETE_TIMEOUT_MS_MAX`,
 *  agents/runtime.ts) — the largest accepted value the compiled fallback can
 *  prove. Exported so the bounds test stays pinned to the loader. */
export const RECONCILE_STEP_DELETE_TIMEOUT_MAX_MS = 80_000;

/** The compiled fallback (production passes the deployment's derived TTL):
 *  the delete maximum above, the compiled RPC defaults (15 s/30 s), the
 *  agent-volume bind default (60 s, `volumes.ts`) and the compiled database
 *  defaults (10 s statement / 30 s query / 10 s connect, db/connection.ts). A
 *  loop built without the deployment values is therefore safe for the
 *  compiled configuration; any raised knob is safe only through the
 *  production wiring (index.ts), which is where the loader value enters the
 *  sum. 3 561 000 ms → a 3 600 000 ms (60 min) TTL. */
export const RECONCILE_STEP_BOUNDS_FALLBACK: ReconcileStepBounds = {
  deleteTimeoutMs: RECONCILE_STEP_DELETE_TIMEOUT_MAX_MS,
  rpcTimeoutMs: 15_000,
  rpcCreateTimeoutMs: 30_000,
  bindTimeoutMs: 60_000,
  dbStatementTimeoutMs: 10_000,
  dbQueryTimeoutMs: 30_000,
  dbConnectTimeoutMs: 10_000,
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
  /** #373 — the durable composition the create/recreate recorded; the
   *  supervision gate. Never written by a claim, renewal, intent or finish. */
  chatComposed: boolean;
  /** #505 — the durable canonical-main-process fact beside it: `'image'`
   *  when the create composed the image start wrapper (the short settle),
   *  `'exec'` for the pre-#505 grace + exec path. Mapped fail-closed from
   *  the closed vocabulary; read at claim time only. */
  hostStart: SessionHostStart;
  /** #373 — the resettable supervision phase. */
  channelState: string | null;
  /** The intent marker at claim time (migration 028): bumped by every intent
   *  write, never by the claim, a renewal or the composition write. */
  intentVersion: number;
  /** #462 — a stop-intent token was present when this claim took the row
   *  (a crashed holder's dispatch, or one that outlived a heartbeat error).
   *  The claim KEEPS it: the accept's projection must stay `stopping` until
   *  this claim's finish clears it, so a prompt committed during the
   *  observation cannot be flushed into the old host. A converged+connected
   *  supervision pass clears it and drains; every branch that leaves the
   *  token in place preserves the hint for the next claim. */
  stopIntentPending: boolean;
  /** #585 — the current start intent's stamp and closed trigger word (NULL
   *  = a reconciler-only start since the last stop/completion). */
  startIntentAt: Date | null;
  startIntentTrigger: string | null;
  /** #585 — the gateway accept of the create/recreate (or the StartSandbox
   *  RPC for an existing sandbox). */
  startAcceptedAt: Date | null;
  /** #585 — the observed -> running stamp (migration 031); the reconcile
   *  classification compares the intent against it. */
  runningSince: Date | null;
}

interface ClaimRow {
  agent_id: string;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  last_error: string | null;
  chat_composed: boolean;
  host_start: string;
  channel_state: string | null;
  intent_version: string;
  desired_state: string;
  generation: number;
  prior_stop_intent: string | null;
  start_intent_at: Date | null;
  start_intent_trigger: string | null;
  start_accepted_at: Date | null;
  running_since: Date | null;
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
       SELECT ar.agent_id, ar.stop_intent AS prior_stop_intent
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
            -- #462 — the token is NOT cleared here: a stale one means a stop
            -- may have been dispatched, and the accept must keep queueing
            -- until this claim's finish (which clears it) or the next claim
            -- re-decides. Dropping it at the claim would reopen the old host
            -- to a flush during the observation window.
            updated_at = now()
       FROM candidate c
       JOIN agents a ON a.id = c.agent_id
      WHERE ar.agent_id = c.agent_id
     RETURNING ar.agent_id, ar.observed_state, ar.applied_generation, ar.attempts,
               ar.last_error, ar.chat_composed, ar.host_start, ar.channel_state,
               ar.intent_version, a.desired_state, a.generation, c.prior_stop_intent,
               ar.start_intent_at, ar.start_intent_trigger, ar.start_accepted_at,
               ar.running_since`,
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
    chatComposed: row.chat_composed,
    // The closed vocabulary maps fail-closed: a hand-inserted or future
    // value keeps the pre-#505 exec path.
    hostStart: row.host_start === 'image' ? 'image' : 'exec',
    channelState: row.channel_state,
    // pg returns bigint as a string (precision guard); the marker is a small
    // counter, so Number() is exact.
    intentVersion: Number(row.intent_version),
    stopIntentPending: row.prior_stop_intent !== null,
    startIntentAt: row.start_intent_at,
    startIntentTrigger: row.start_intent_trigger,
    startAcceptedAt: row.start_accepted_at,
    runningSince: row.running_since,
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

/** The row values the pre-exec re-check compares against the claim: the
 *  intent marker and the resettable supervision phase. `undefined` = the
 *  lease is gone (another worker owns the row, or it was discarded), so the
 *  worker must not act. */
export interface PreExecState {
  desiredState: LifecycleDesiredState;
  generation: number;
  /** `agent_runtime.intent_version` as it is NOW. */
  intentVersion: number;
  channelState: string | null;
}

/** Holder-checked read used immediately before an ensure exec, after the
 *  pre-exec lease renewal (#373): a route intent that committed while the
 *  renewal was in flight — in particular a same-state Start, which only
 *  bumps `intent_version` and resets the phase — makes the claimed `ensure`
 *  stale. The caller then finishes without exec'ing so the intent's own
 *  reset (phase, budget, due time) survives and the next claim re-decides
 *  from SQL. */
export async function readPreExecState(
  db: Queryable,
  agentId: string,
  holder: string,
): Promise<PreExecState | undefined> {
  const result = await db.query<{
    desired_state: string;
    generation: number;
    intent_version: string;
    channel_state: string | null;
  }>(
    `SELECT a.desired_state, a.generation, ar.intent_version, ar.channel_state
       FROM agent_runtime ar
       JOIN agents a ON a.id = ar.agent_id
      WHERE ar.agent_id = $1 AND ar.lease_holder = $2`,
    [agentId, holder],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return undefined;
  }
  return {
    desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
    generation: row.generation,
    // pg returns bigint as a string (the claim's precision guard); the
    // marker is a small counter, so Number() is exact.
    intentVersion: Number(row.intent_version),
    channelState: row.channel_state,
  };
}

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
 *  (recreate), resets the attempt budget, or — the same-state Start case —
 *  only bumps `intent_version` (migration 028). The stale finish then keeps
 *  that reset instead of projecting the old failures/timeout onto the new
 *  intent. */
export interface ClaimIntent {
  desiredState: LifecycleDesiredState;
  generation: number;
  attempts: number;
  /** `agent_runtime.intent_version` as the claim read it. */
  intentVersion: number;
}

interface FinishRow {
  desired_state: string;
  generation: number;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date | null;
  channel_state: string | null;
  intent_version: string;
}

/** The finish's answer: whether this claim's outcome was written, and the
 *  row's `running_since` AFTER that write (read from the write itself). */
export interface FinishResult {
  /** true = the outcome was written; false = a stale holder's outcome was
   *  discarded and nothing was written. */
  finished: boolean;
  /** The `running_since` this finish left on the row: the `now()` an
   *  observed -> running transition stamped, the stamp a repeated running
   *  outcome kept, or NULL when the outcome did not leave the row running
   *  (or the row had no stamp). NULL when `finished` is false. */
  runningSince: Date | null;
}

/** Holder-checked: clears the lease, records the observed outcome and the
 *  next due time. Runs in one transaction: the row is re-locked and the
 *  intent re-read, so the compare-then-write cannot interleave with a route
 *  write (the intent's own `agent_runtime` write waits on this lock and
 *  re-applies after it, or committed before the read). `finished === false`
 *  = a stale holder's outcome was discarded. */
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
    /** `undefined` = leave the stored phase unchanged: a lifecycle step that
     *  did not recompose the sandbox keeps the phase recorded by the create
     *  that composed it (#373). `null` clears it; a string writes it. The
     *  durable composition (`chat_composed`) is never part of an outcome. */
    channelState: string | null | undefined;
    /** #462 — keep a stop-intent token this claim did not resolve (a stale
     *  holder's, or one whose observation failed): the accept keeps queueing
     *  and the next claim sees the hint again. Default false = clear it, the
     *  normal end of this claim's own stop or of a decision that supersedes
     *  it. */
    keepStopIntent?: boolean;
  },
): Promise<FinishResult> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const current = await client.query<FinishRow>(
        `SELECT a.desired_state, a.generation, ar.attempts, ar.last_error,
                ar.next_attempt_at, ar.channel_state, ar.intent_version
           FROM agent_runtime ar
           JOIN agents a ON a.id = ar.agent_id
          WHERE ar.agent_id = $1 AND ar.lease_holder = $2
          FOR UPDATE OF ar`,
        [agentId, holder],
      );
      const row = current.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return { finished: false, runningSince: null };
      }
      const intentUnchanged =
        row.desired_state === intent.desiredState &&
        row.generation === intent.generation &&
        row.attempts === intent.attempts &&
        Number(row.intent_version) === intent.intentVersion;
      // undefined = no phase from this outcome; keep whatever the step wrote
      // (the create's composition record) or the intent's own reset.
      const writeChannelState = intentUnchanged && outcome.channelState !== undefined;
      const result = await client.query<{ running_since: Date | null }>(
        `UPDATE agent_runtime
            SET lease_holder = NULL,
                lease_expires_at = NULL,
                observed_state = $3,
                -- #374 fix r2 — the observed -> running transition's durable
                -- stamp, the chat class's baseline when no session activity
                -- exists yet. A repeated running outcome keeps it; leaving
                -- running clears it (SET expressions read the old row).
                running_since = CASE
                  WHEN $3::text = 'running' AND observed_state IS DISTINCT FROM 'running'
                    THEN now()
                  WHEN $3::text <> 'running' THEN NULL
                  ELSE running_since
                END,
                applied_generation = GREATEST(applied_generation, $4::int),
                attempts = $5,
                last_error = $6,
                next_attempt_at = $7,
                channel_state = CASE WHEN $9::boolean THEN $8::text ELSE channel_state END,
                -- #462 — the claim's own stop marker ends with it, unless the
                -- finish could not resolve the row (an observation failure
                -- keeps the hint for the next claim).
                stop_intent = CASE WHEN $10::boolean THEN stop_intent ELSE NULL END,
                updated_at = now()
          WHERE agent_id = $1 AND lease_holder = $2
          RETURNING running_since`,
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
          outcome.channelState ?? null,
          writeChannelState,
          outcome.keepStopIntent === true,
        ],
      );
      await client.query('COMMIT');
      return {
        finished: (result.rowCount ?? 0) > 0,
        runningSince: result.rows[0]?.running_since ?? null,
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
}
