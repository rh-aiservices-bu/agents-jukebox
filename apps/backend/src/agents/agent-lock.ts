// #179 — the per-agent config/delete lock.
//
// Two implementations behind one function:
//
// - The in-process FIFO promise chain below is the DB-free path (unit tests
//   and any app without a pool). Its serialization covers this Node process
//   only.
// - #271 (28.2) — once the bootstrap calls `configureAgentLockPool`, the
//   lock is a PostgreSQL session advisory lock keyed by `hashtext(key)`:
//   every replica serializes on the same lock, so a RollingUpdate window or
//   a two-replica deployment can no longer admit two writers for one agent.
//   The wait is a bounded try/poll loop (the waitMs bound applies to
//   acquisition only, never to the held fn — its gateway calls have their
//   own deadlines), and a caller that times out never runs its fn. Cross-pod
//   order is not FIFO (the DB grants a released lock to a poller), which is
//   weaker than the in-process chain but sufficient for the invariant this
//   lock protects: two writers for one agent never overlap.
//   Cost: a waiter holds a pool connection while it polls; configuration
//   writes are rare and the wait is bounded by `waitMs` (30 s default).
//
// #372 — lifecycle no longer takes this lock: the reconciler's PostgreSQL
// lease (reconciler/lease.ts, ADR-018) serializes lifecycle across replicas.
// A reconcile step does not take this lock either; a DELETE's
// `agent_runtime` discard narrows the delete-vs-claimed-step window (the
// ADR-018 residual).
//
// Contract (hard):
// - FIFO: a caller chains onto the key's current tail; queued fns run in
//   acquisition order.
// - NON-REENTRANT: a locked fn must NEVER call withAgentLock with the same
//   key — the inner call chains behind the outer tail that is waiting for
//   it and deadlocks until the wait bound expires. Exactly ONE acquisition
//   per HTTP operation (#179 deadlock audit; #176 adds the credential
//   create; #175 the network-request approve route): DELETE, the config
//   PUT and the credential create acquire at the route layer; remove and
//   applyNetworkPolicy are holder-callees that never acquire. Lifecycle
//   (start/stop/recreate) acquires nothing here. The approve route acquires
//   on its OWN key space, `network-approval:<agentId>`
//   (networkApprovalLockKey below), distinct from the raw-id config/delete
//   keys, so an approval never queues behind a DELETE's sandbox-removal
//   admission and a config operation never waits on an approval's gateway
//   RPC.
// - Bounded wait: a caller whose wait exceeds `waitMs` rejects with
//   AgentLockWaitTimeoutError and its queued fn is CANCELLED, not run
//   (fix round 1: the tail replaces the fn with the same rejection) —
//   a 409 `agent_busy` refuses the queued operation outright; it never
//   executes later.

import type { Pool } from 'pg';

export interface AgentLockConfig {
  lockWaitMs: number;
}

/** The `AGENT_LOCK_WAIT_TIMEOUT_MS` knob (the `loadAgentRuntimeConfig`
 *  shape: unset/empty → default, pattern miss → throw naming the env). */

const LOCK_WAIT_MS_DEFAULT = 30_000;
const LOCK_WAIT_MS_MIN = 1000;
const LOCK_WAIT_MS_MAX = 80_000;
// Matches a plain decimal integer of 4-5 digits (1000-99999); the range
// check below narrows it to the accepted 1000-80000 window. Exemplar:
// agents/runtime.ts's DELETE_TIMEOUT_MS_PATTERN.
const LOCK_WAIT_MS_PATTERN = /^[1-9][0-9]{3,4}$/;

export function loadAgentLockConfig(env: Record<string, string | undefined>): AgentLockConfig {
  const raw = env.AGENT_LOCK_WAIT_TIMEOUT_MS;
  if (raw === undefined || raw === '') {
    return { lockWaitMs: LOCK_WAIT_MS_DEFAULT };
  }
  const value = Number(raw);
  if (!LOCK_WAIT_MS_PATTERN.test(raw) || value < LOCK_WAIT_MS_MIN || value > LOCK_WAIT_MS_MAX) {
    throw new Error(
      `AGENT_LOCK_WAIT_TIMEOUT_MS value ${raw} is not an integer between ${LOCK_WAIT_MS_MIN} and ${LOCK_WAIT_MS_MAX}`,
    );
  }
  return { lockWaitMs: value };
}

/** Distinguished so each acquisition site can map it to the shipped 409
 *  `agent_busy` body (withLock in runtime.ts; the DELETE/PUT route
 *  catches). Lives here to avoid an import cycle with runtime.ts. */
export class AgentLockWaitTimeoutError extends Error {
  constructor(waitMs: number) {
    super(`agent lock wait timed out after ${waitMs}ms`);
    this.name = 'AgentLockWaitTimeoutError';
  }
}

/** #175 — the approve route's lock key space (distinct from the raw-id
 *  config/delete keys). One exported helper so the prefix exists once.
 *  Collision-free against a raw agent id: `AGENT_ID_PATTERN`
 *  (packages/shared/src/agents.ts) admits only lowercase hex and dashes,
 *  so no id can equal a prefixed key. Distinct on purpose: the approve
 *  route must not queue behind a DELETE's sandbox-removal admission (up to
 *  `agentRuntime.deleteTimeoutMs`, past the lock wait) or a config PUT,
 *  and a config operation must not wait on an approval's gateway RPC —
 *  the invariant this key closes is approval-vs-approval. */
export function networkApprovalLockKey(agentId: string): string {
  return `network-approval:${agentId}`;
}

// #271 — the pool the advisory-lock path checks out from. Set once by the
// bootstrap; unset keeps every caller on the in-process chain.
let advisoryPool: Pick<Pool, 'connect'> | undefined;

/** #271 — the production switch: after this call every `withAgentLock`
 *  serializes across replicas on the database. Idempotent; tests call it
 *  with a fake or not at all. */
export function configureAgentLockPool(pool: Pick<Pool, 'connect'> | undefined): void {
  advisoryPool = pool;
}

const ADVISORY_POLL_MS = 40;
// At most four lock acquisitions hold a pool connection on this pod; the
// fifth waits in-process for a slot (still bounded by waitMs). Without this
// a burst of lock-taking requests could pin every pool connection and starve
// the pod's other queries (the in-process chain had no such cost).
const ADVISORY_WAITERS_MAX = 4;
let advisoryWaiters = 0;
const advisoryQueue: Array<(transfer?: boolean) => void> = [];

/** A slot guards one pool connection while the advisory lock is acquired.
 *  The caller's waitMs bounds the slot wait too; a caller that gives up is
 *  removed from the queue, never run later. */
function acquireAdvisorySlot(waitMs: number): Promise<() => void> {
  // A slot is TRANSFERRED to the next waiter (the count stays); only a slot
  // with no successor leaves the counter. `transfer=true` marks the handoff.
  const release = (): void => {
    const next = advisoryQueue.shift();
    if (next === undefined) {
      advisoryWaiters -= 1;
    } else {
      next(true);
    }
  };
  if (advisoryWaiters < ADVISORY_WAITERS_MAX) {
    advisoryWaiters += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const at = advisoryQueue.indexOf(grant);
      if (at >= 0) advisoryQueue.splice(at, 1);
      reject(new AgentLockWaitTimeoutError(waitMs));
    }, waitMs);
    timer.unref();
    const grant = (transfer = false): void => {
      if (settled) {
        // The slot was granted after the caller gave up: hand it on.
        const next = advisoryQueue.shift();
        if (next === undefined) advisoryWaiters -= 1;
        else next(true);
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!transfer) advisoryWaiters += 1;
      resolve(release);
    };
    advisoryQueue.push(grant);
  });
}

/** The cross-replica path: a session advisory lock on a checked-out
 *  connection, acquired by polling until `waitMs` expires. The lock is
 *  released on every exit (a destroyed connection releases it server-side
 *  too). */
async function withAdvisoryLock<T>(
  pool: Pick<Pool, 'connect'>,
  key: string,
  waitMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const releaseSlot = await acquireAdvisorySlot(waitMs);
  const deadline = startedAt + waitMs;
  try {
    const client = await pool.connect();
    let destroy = false;
    try {
      for (;;) {
        const result = await client.query<{ ok: boolean }>(
          'SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok',
          [key],
        );
        if (result.rows[0]?.ok === true) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AgentLockWaitTimeoutError(waitMs);
        await new Promise((resolve) => setTimeout(resolve, Math.min(ADVISORY_POLL_MS, remaining)));
      }
      try {
        return await fn();
      } finally {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [key]);
        } catch {
          // A broken connection ends the session and the lock with it.
          destroy = true;
        }
      }
    } finally {
      client.release(destroy);
    }
  } finally {
    releaseSlot();
  }
}

// Module-local chain registry: key → the tail promise of everything queued
// for that key so far. An entry disappears once its tail settles (identity
// guard below), so quiescent keys cost nothing.
const locks = new Map<string, Promise<unknown>>();

/** #179 fix round 1 (boundary L3) — TEST HOOK: how many keys currently
 *  hold a registered (not yet settled) tail in the map. Read-only; lets
 *  agent-lock.test.ts pin delete-on-idle directly. Not part of the
 *  lock's contract; production code must not call it. */
export function lockEntryCount(): number {
  return locks.size;
}

/**
 * Runs `fn` serialized against every other `withAgentLock(key, …)` call:
 * the first caller runs immediately, later callers queue FIFO behind the
 * current tail. The WAIT is bounded — a queue wait past `waitMs` rejects
 * with AgentLockWaitTimeoutError (the #181 facade's bound shape; the
 * signal's timer does not keep the event loop alive).
 *
 * Cancel-on-timeout (#179 fix round 1): a caller whose QUEUE WAIT
 * exceeds `waitMs` rejects with AgentLockWaitTimeoutError AND its queued
 * fn is cancelled — the tail replaces the fn with the same rejection
 * instead of running it. The tail still settles in its FIFO position
 * (successors chain on it; their `prev.then(noop, noop)` slots consume
 * the rejection), so serialization and the identity-guarded settle-time
 * cleanup below are unchanged, and a 409 `agent_busy` now means the
 * queued mutation was REFUSED, never deferred — it will not execute
 * later. The bound covers the WAIT only, never a legitimate holder's own
 * execution: a caller whose slot arrives before its wait expires owns
 * the lock for as long as its facade RPCs need (each deadline-bounded by
 * #181).
 * Implementation: the timeout races the slot (the wait for the
 * predecessor's tail to settle) and sets a `waitExpired` flag the tail's
 * callback checks; the tail registration itself stays synchronous so
 * same-tick callers serialize.
 */
export async function withAgentLock<T>(
  key: string,
  waitMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (advisoryPool !== undefined) {
    return withAdvisoryLock(advisoryPool, key, waitMs, fn);
  }
  // SYNCHRONOUS tail registration: every caller chains its slot behind
  // the registered tail in the same tick it calls withAgentLock — two
  // callers in one tick can never observe the same predecessor (the
  // serialization invariant), even though the fn only runs after the
  // wait below.
  const prev = locks.get(key) ?? Promise.resolve();
  const noop = (): void => {};
  // `fn, fn` keeps a predecessor rejection from rejecting the slot chain;
  // the slot resolves when the predecessor's fn has SETTLED (success or
  // failure), not when our fn has run.
  const slot: Promise<void> = prev.then(noop, noop);
  // #179 fix round 1 (boundary M1) — CANCEL-ON-TIMEOUT: when this
  // caller's own wait expires, its queued fn is replaced by the same
  // AgentLockWaitTimeoutError rejection (no zombie tail). `waitExpired`
  // is set by the abort listener below and checked when the slot
  // arrives; the tail still settles in its FIFO position, so
  // serialization and the settle-time cleanup are unchanged, and a 409
  // `agent_busy` refuses the queued mutation outright instead of
  // deferring it.
  let waitExpired = false;
  const tail: Promise<T> = slot.then(() => {
    if (waitExpired) {
      throw new AgentLockWaitTimeoutError(waitMs);
    }
    return fn();
  });
  // The fn's own rejection — or a cancelled tail's timeout rejection —
  // must not become an unhandled rejection just because the waiter is
  // already gone: the waiter (below) or the test that awaited the result
  // consumes it, and when nobody does, this keeps the chain's settle-
  // time cleanup running all the same.
  tail.catch(() => {});
  locks.set(key, tail);
  // Settle-time delete-on-idle: only the still-registered tail removes
  // itself, and only once it has fully settled (a successor has replaced
  // the entry by then, or the map is genuinely idle).
  const settled = (): void => {
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  };
  tail.then(settled, settled);
  // The WAIT bound races the slot (the queue wait), never the fn's own
  // execution: once the slot resolves the caller owns the lock for as
  // long as its facade RPCs need (each deadline-bounded by #181). The
  // executor form (not `Promise.withResolvers` — the repo's ES2022 lib
  // predates it): the abort fires at most once, sets the cancellation
  // flag, and the rejection is consumed by the race below (or swallowed
  // when the slot wins).
  const timeout = new Promise<never>((_, reject) => {
    AbortSignal.timeout(waitMs).addEventListener(
      'abort',
      () => {
        waitExpired = true;
        reject(new AgentLockWaitTimeoutError(waitMs));
      },
      { once: true },
    );
  });
  timeout.catch(() => {});
  // WAIT-THEN-RUN: the race covers ONLY the wait for the slot (a plain
  // void resolution — tail is deliberately NOT chained here, or the
  // flatten would extend the wait over the fn's own execution and time
  // out a legitimate holder). Once the slot wins the race the caller owns
  // the lock; its fn's result (and any rejection) flows through the tail
  // alone — consumed by the caller's await (the normal path). A caller
  // the race already rejected hears the same error again from its tail
  // slot; that rejection is consumed by the `tail.catch` above.
  await Promise.race([slot, timeout]);
  return tail;
}
