// The reconciler loop (#372, M26 26.1; ADR-018): claim due rows, observe the
// sandbox, run ONE existing runtime step toward the desired state, record the
// outcome with backoff. Leases live in PostgreSQL (reconciler/lease.ts), so a
// second replica is safe; a crashed worker strands an agent for at most one
// lease TTL.
//
// Invariant 3: every log line carries ids, codes and counts only — never a
// gateway message. The upgrade seed sweeps the gateway on every tick until
// its durable marker is set and writes nothing to a sandbox.
//
// #373 — session-host supervision is the loop's second path, beside the
// lifecycle step: only a `converged` row observed `running` is eligible. The
// create/recreate step records the sandbox's composition in
// `agent_runtime.channel_state` (`connecting` = chat env composed, `none` =
// terminal-only); supervision never reads the live catalog, so a later admin
// edit applies to the NEXT create/recreate. A live channel is proof (nothing
// is exec'd) and is re-sampled after the pre-exec lease renewal, so a hello
// that lands during that await suppresses the exec and its attempt charge. A
// recorded `connected` phase whose channel dropped waits one grace
// (absorbing the host's own reconnect backoff) before one bounded ensure,
// then rechecks. A NULL phase — an intent reset, a seeded legacy row, a
// restore — or an unknown value records no composition and never execs.
// Ensures share the lifecycle failure budget (8 attempts), so the bound
// names `session_channel_unavailable` and the projection is `error`; the
// phase (`channel_state`) and `next_attempt_at` carry the schedule, so a
// console restart resumes it. No readiness poll: the loop's observation is
// the readiness signal.
import { randomUUID } from 'node:crypto';
import type { Agent, AgentStatus } from '@agents-jukebox/shared';

import type { AgentRuntime } from '../agents/runtime.js';
import {
  AgentRuntimeError,
  observedStateOf,
  RECONCILE_MAX_ATTEMPTS,
  SESSION_CHANNEL_UNAVAILABLE,
} from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore, LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';
import { AgentNotFoundError } from '../db/stores/agent-store.js';
import type { SandboxSummary } from '../gateway/client.js';
import type { ChannelRegistry } from '../sessions/registry.js';
import {
  type ClaimedRuntime,
  type ClaimIntent,
  claimDueAgents,
  finishClaim,
  RECONCILE_BATCH,
  RECONCILE_LEASE_TTL_MS,
  renewLease,
} from './lease.js';
import { runStep, type StepOutcome, selectAction, selectSessionHostAction } from './steps.js';

export const RECONCILE_POLL_MS = 3_000;
/** Converged/pending re-observation: an out-of-band sandbox death surfaces
 *  within this interval (the list's freshness bound). */
export const RECONCILE_OBSERVE_INTERVAL_MS = 5_000;
/** Observation failed (gateway down): retry the read; no attempt is burned. */
export const RECONCILE_OBSERVE_RETRY_MS = 10_000;
/** Transitional observed state: poll again soon. */
export const RECONCILE_PENDING_INTERVAL_MS = 2_000;
/** Exponential backoff between consecutive failed steps: attempts 1–7 walk
 *  this table (2 s → 128 s); the 8th failure parks the row 1 h. */
export const RECONCILE_STEP_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000];
/** After the attempt bound: one retry per hour (the projection is `error`). */
export const RECONCILE_EXHAUSTED_RETRY_MS = 3_600_000;
/** #373 — settle window before the first ensure for an absent channel. The
 *  host reconnects by itself with a 1 s → 15 s exponential backoff and ×1.2
 *  jitter (session-host channel/client.ts), so 20 s absorbs a console restart
 *  or a blip without an exec into a healthy sandbox. */
export const RECONCILE_CHANNEL_GRACE_MS = 20_000;
/** #373 — re-observe window after an ensure: the host connects within a
 *  couple of seconds; 10 s spaces the bounded retries (8 × 10 s ≈ 80 s). */
export const RECONCILE_CHANNEL_RECHECK_MS = 10_000;
export const RECONCILE_CONCURRENCY = 4;

export interface ReconcileLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
}

/** Injectable for tests; production uses the real functions. */
export interface LeaseFns {
  claim: typeof claimDueAgents;
  renew: typeof renewLease;
  finish: typeof finishClaim;
}

export interface ReconcileLoopDeps {
  /** finishClaim runs its own transaction (the re-lock + intent re-read). */
  db: TransactionalDb;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  runtimeStore: Pick<AgentRuntimeStore, 'isSeeded' | 'seed' | 'markSeeded' | 'discard'>;
  runtime: Pick<
    AgentRuntime,
    'observe' | 'statusMap' | 'start' | 'stop' | 'recreate' | 'ensureSessionHost'
  >;
  /** #373 — the live-channel read; index.ts passes the one registry instance. */
  channels: Pick<ChannelRegistry, 'connectedSince'>;
  log: ReconcileLogger;
  /** The three lease functions from ./lease.js (the `statusMapCacheMs`
   *  test-seam shape). Production never passes it. */
  lease?: LeaseFns;
  pollMs?: number;
  leaseTtlMs?: number;
  observeIntervalMs?: number;
  /** Test seams only (compiled defaults; the #372 D12 pattern). */
  channelGraceMs?: number;
  channelRecheckMs?: number;
  holder?: string;
}

export interface ReconcileLoop {
  start(): void;
  stop(): void;
  signal(): void;
  tickOnce(): Promise<void>;
}

/** The error's fixed code — never its message (invariant 3). */
function codeOf(err: unknown): string | undefined {
  if (err instanceof AgentRuntimeError) {
    return err.code;
  }
  if (err instanceof AgentNotFoundError) {
    return 'agent_not_found';
  }
  return undefined;
}

/** Renews the lease every TTL/3 while one mutating step runs. The TTL
 *  already covers the full supported step envelope without any renewal
 *  (lease.ts derives it from the facade deadlines), so the heartbeat only
 *  extends the lease for PATHOLOGICAL scheduling — a stalled database call
 *  inside the step or a long process pause. The first failed renewal
 *  (holder lost or DB error) marks the outcome unfinishable: the caller
 *  records neither the success nor the failure result, leaves the lease to
 *  expire and lets the next claim re-decide from the database. Renewals are
 *  chained (never overlapping), and `stop` awaits an in-flight one so none
 *  lands after the finish write. No abort is threaded into the in-flight
 *  calls: the facade exposes per-call deadlines only and the SDK's
 *  `waitDeleted` has no signal option, so the envelope is what keeps a
 *  failed-heartbeat step from overlapping a second actor. */
function startLeaseHeartbeat(opts: {
  db: TransactionalDb;
  renew: LeaseFns['renew'];
  agentId: string;
  holder: string;
  ttlMs: number;
}): { stop(): Promise<void>; failure(): string | undefined } {
  const intervalMs = Math.max(1, Math.floor(opts.ttlMs / 3));
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let failure: string | undefined;

  const beat = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    try {
      if (!(await opts.renew(opts.db, opts.agentId, opts.holder, opts.ttlMs))) {
        failure ??= 'lease_lost';
        stopped = true;
        return;
      }
    } catch (err) {
      failure ??= codeOf(err) ?? 'unexpected_error';
      stopped = true;
      return;
    }
    if (!stopped) {
      timer = setTimeout(() => {
        inFlight = beat();
      }, intervalMs);
      timer.unref();
    }
  };
  timer = setTimeout(() => {
    inFlight = beat();
  }, intervalMs);
  timer.unref();

  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      await inFlight;
    },
    failure: () => failure,
  };
}

export function createReconcileLoop(deps: ReconcileLoopDeps): ReconcileLoop {
  const holder = deps.holder ?? randomUUID();
  const pollMs = deps.pollMs ?? RECONCILE_POLL_MS;
  const leaseTtlMs = deps.leaseTtlMs ?? RECONCILE_LEASE_TTL_MS;
  const observeIntervalMs = deps.observeIntervalMs ?? RECONCILE_OBSERVE_INTERVAL_MS;
  const channelGraceMs = deps.channelGraceMs ?? RECONCILE_CHANNEL_GRACE_MS;
  const channelRecheckMs = deps.channelRecheckMs ?? RECONCILE_CHANNEL_RECHECK_MS;
  const lease: LeaseFns = deps.lease ?? {
    claim: claimDueAgents,
    renew: renewLease,
    finish: finishClaim,
  };

  let timer: NodeJS.Timeout | undefined;
  let stopped = true;
  let busy = false;
  let wake = false;
  let seeded = false;

  /** The upgrade seed (ADR-018 § Upgrade): no SQL can know a sandbox phase,
   *  so the sweep reads the gateway and writes `observed = desired = the
   *  current phase` with `applied = generation` for every agent that lacks a
   *  runtime row. Runs on every tick until the DURABLE marker is set — a
   *  failed sweep plus any later intent row (which inserts one runtime row)
   *  must not end the seed — and marks completion only after the sweep and
   *  the insert-missing write both succeeded. Nothing is started or stopped:
   *  the next tick's action is `converged`/`pending`. */
  async function seed(): Promise<boolean> {
    if (seeded || (await deps.runtimeStore.isSeeded())) {
      seeded = true;
      return true;
    }
    const agents = await deps.agentStore.listAllAgents();
    let map: Map<string, SandboxSummary>;
    try {
      map = await deps.runtime.statusMap();
    } catch (err) {
      deps.log.warn(
        `reconciler: seed sweep failed (${codeOf(err) ?? 'unexpected_error'}); will retry`,
      );
      return false;
    }
    const rows = agents.map((agent) => {
      const observed = observedStateOf(map.get(agent.sandboxName) ?? null, agent.id);
      const desired: LifecycleDesiredState =
        observed === 'running' || observed === 'starting' ? 'running' : 'stopped';
      return { agentId: agent.id, observedState: observed, desiredState: desired };
    });
    const inserted = await deps.runtimeStore.seed(rows);
    await deps.runtimeStore.markSeeded();
    const running = rows.filter((row) => row.desiredState === 'running').length;
    deps.log.info(
      `reconciler: seeded ${inserted} agents (swept ${rows.length}, running ${running})`,
    );
    seeded = true;
    return true;
  }

  async function runClaimed(row: ClaimedRuntime): Promise<void> {
    // The intent the claim saw: every finish keeps a mid-step route intent's
    // reset instead of merging this stale outcome onto it.
    const intent: ClaimIntent = {
      desiredState: row.desiredState,
      generation: row.generation,
      attempts: row.attempts,
      intentVersion: row.intentVersion,
    };
    if (!(await lease.renew(deps.db, row.agentId, holder, leaseTtlMs))) {
      deps.log.warn(`reconciler: lease lost for ${row.agentId}; outcome discarded`);
      return;
    }
    const fresh = await deps.agentStore.getAgentWithShares(row.agentId);
    if (fresh === undefined) {
      // Row deleted between the claim and this read: clear the runtime row
      // so nothing keeps scheduling it.
      await deps.runtimeStore.discard(row.agentId);
      return;
    }
    let observed: AgentStatus;
    try {
      observed = await deps.runtime.observe(fresh.agent);
    } catch (err) {
      // A gateway outage must not burn the attempt budget or surface
      // `error`: retry the read, keep the last observed state and attempt
      // count.
      deps.log.warn(
        `reconciler: observation failed for ${row.agentId} (${codeOf(err) ?? 'unexpected_error'})`,
      );
      await lease.finish(deps.db, row.agentId, holder, intent, {
        observedState: row.observedState,
        attempts: 'keep',
        lastError: codeOf(err) ?? 'unexpected_error',
        channelState: row.channelState,
        nextAttemptAt: new Date(Date.now() + RECONCILE_OBSERVE_RETRY_MS),
      });
      return;
    }
    const action = selectAction({
      desiredState: row.desiredState,
      observedState: observed,
      appliedGeneration: row.appliedGeneration,
      generation: fresh.agent.generation,
    });
    if (action === 'converged') {
      if (observed === 'running') {
        await superviseSessionHost(fresh.agent, row, intent);
        return;
      }
      // desired stopped + off/error: nothing to supervise, no channel to keep.
      await lease.finish(deps.db, row.agentId, holder, intent, {
        observedState: observed,
        // A NULL applied generation is the baseline: record the current
        // generation so the row stops looking like a pending recreate.
        appliedGeneration: row.appliedGeneration === null ? fresh.agent.generation : null,
        attempts: 'reset',
        lastError: null,
        channelState: null,
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    if (action === 'pending') {
      await lease.finish(deps.db, row.agentId, holder, intent, {
        observedState: observed,
        attempts: 'keep',
        lastError: row.lastError,
        // A transitional observation (starting/stopping) must not erase the
        // composition the create recorded: preserve the stored phase.
        channelState: undefined,
        nextAttemptAt: new Date(Date.now() + RECONCILE_PENDING_INTERVAL_MS),
      });
      return;
    }
    // The step is the destructive sub-operation (a recreate deletes up to
    // two gateway budgets, then creates): renew right before it, so the
    // fencing check still refuses a lease stolen while the observation ran.
    // This renewal's TTL covers the whole supported step envelope; the
    // heartbeat only extends it for pathological scheduling.
    if (!(await lease.renew(deps.db, row.agentId, holder, leaseTtlMs))) {
      deps.log.warn(`reconciler: lease lost for ${row.agentId} before step; outcome discarded`);
      return;
    }
    const heartbeat = startLeaseHeartbeat({
      db: deps.db,
      renew: lease.renew,
      agentId: row.agentId,
      holder,
      ttlMs: leaseTtlMs,
    });
    let settled: { ok: true; outcome: StepOutcome } | { ok: false; error: unknown };
    try {
      settled = {
        ok: true,
        outcome: await runStep(deps.runtime, fresh.agent, action, row.appliedGeneration),
      };
    } catch (error) {
      settled = { ok: false, error };
    } finally {
      await heartbeat.stop();
    }
    const renewalFailure = heartbeat.failure();
    if (renewalFailure !== undefined) {
      // Fenced out mid-step: the row may already belong to another loop, so
      // neither the success nor the failure outcome is recorded. Leaving the
      // lease alone lets it expire and the next claim re-decide from SQL.
      deps.log.warn(
        `reconciler: lease renewal failed for ${row.agentId} (${renewalFailure}); step outcome discarded`,
      );
      return;
    }
    if (!settled.ok) {
      const code = codeOf(settled.error) ?? 'unexpected_error';
      const attempts = row.attempts + 1;
      const exhausted = attempts >= RECONCILE_MAX_ATTEMPTS;
      deps.log.warn(`reconciler: step failed for ${row.agentId} (${code}), attempt ${attempts}`);
      await lease.finish(deps.db, row.agentId, holder, intent, {
        observedState: observed,
        attempts: 'increment',
        lastError: code,
        channelState: row.channelState,
        nextAttemptAt: new Date(
          Date.now() +
            (exhausted
              ? RECONCILE_EXHAUSTED_RETRY_MS
              : (RECONCILE_STEP_BACKOFF_MS[attempts - 1] ?? RECONCILE_EXHAUSTED_RETRY_MS)),
        ),
      });
      return;
    }
    await lease.finish(deps.db, row.agentId, holder, intent, {
      observedState: settled.outcome.observedState,
      appliedGeneration: settled.outcome.appliedGeneration,
      attempts: 'reset',
      lastError: null,
      // A start/recreate keeps the composition the create just recorded in
      // `channel_state`; a stop has no channel to keep and clears it. The
      // delete a recreate performs makes the old phase stale, so the
      // create's write (or a failed create leaving NULL) is the truth.
      channelState: action === 'stop' ? null : undefined,
      nextAttemptAt: new Date(Date.now() + RECONCILE_PENDING_INTERVAL_MS),
    });
  }

  /** #373 — the session-host supervision path for one converged, running
   *  row. Finishes the lease exactly once (every branch) and never calls a
   *  lifecycle step. One exec at most per call; the row is thereafter not
   *  due for `channelRecheckMs` (or the observe interval at the bound).
   *  Invariant 3: logs carry the agent id, a code and a count only. */
  async function superviseSessionHost(
    agent: Agent,
    row: ClaimedRuntime,
    intent: ClaimIntent,
  ): Promise<void> {
    const connected = deps.channels.connectedSince(agent.id) !== undefined;
    // A NULL applied generation is the baseline (#372): record the current
    // one so the row stops looking like a pending recreate — same as the
    // plain converged path. NULL on every other row means "no marker from
    // this outcome" (finishClaim leaves the marker unchanged).
    const appliedGeneration = row.appliedGeneration === null ? agent.generation : null;
    const hostAction = selectSessionHostAction({
      channelConnected: connected,
      channelState: row.channelState,
    });
    if (hostAction === 'converged') {
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'reset',
        lastError: null,
        channelState: 'connected',
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    if (hostAction === 'unknown') {
      // No recorded composition (NULL after an intent reset, a seeded legacy
      // row, a restore) or a phase this version does not know: observation
      // only, never an exec. The stored NULL is kept — recording `none` here
      // would claim a terminal composition the row never proved. A catalog
      // edit cannot rearm supervision either; the next create/recreate
      // records the composition it actually composes.
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: row.lastError,
        channelState: undefined,
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    if (hostAction === 'unsupervised') {
      // Healthy running sandbox with no session channel (terminal-only):
      // evaluate once per supervision re-arm, then never read the catalog for
      // it again.
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'reset',
        lastError: null,
        channelState: 'none',
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    if (hostAction === 'grace') {
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: row.lastError,
        channelState: 'connecting',
        nextAttemptAt: new Date(Date.now() + channelGraceMs),
      });
      return;
    }
    if (hostAction === 'exhausted') {
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: SESSION_CHANNEL_UNAVAILABLE,
        channelState: 'unavailable',
        // Keep observing: a host that connects after the last recheck must
        // heal the projection without a lifecycle change, and no exec is
        // issued.
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    // 'ensure' — the exec is the destructive-ish call: renew right before it,
    // exactly like runStep.
    if (!(await lease.renew(deps.db, agent.id, holder, leaseTtlMs))) {
      deps.log.warn(
        `reconciler: lease lost for ${agent.id} before session host; outcome discarded`,
      );
      return;
    }
    // Re-sample AFTER the renewal await: the host may have completed its
    // hello while the PostgreSQL round-trip was in flight. A connected
    // channel is proof — skip the exec and charge no attempt.
    if (deps.channels.connectedSince(agent.id) !== undefined) {
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'reset',
        lastError: null,
        channelState: 'connected',
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      return;
    }
    let executed = false;
    let failedCode: string | null = null;
    try {
      executed = await deps.runtime.ensureSessionHost(agent);
    } catch (err) {
      failedCode = codeOf(err) ?? 'agent_runtime_failed';
    }
    if (!executed && failedCode === null) {
      // The sandbox vanished between the observation and the exec: the
      // lifecycle step owns it; nothing was attempted, so nothing is burned.
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'off',
        attempts: 'keep',
        lastError: row.lastError,
        channelState: null,
        nextAttemptAt: new Date(Date.now() + RECONCILE_PENDING_INTERVAL_MS),
      });
      return;
    }
    const attempts = row.attempts + 1;
    const exhausted = attempts >= RECONCILE_MAX_ATTEMPTS;
    if (failedCode !== null) {
      deps.log.warn(
        `reconciler: session host ensure failed for ${agent.id} (${failedCode}), attempt ${attempts}`,
      );
    } else {
      deps.log.info(`reconciler: session host ensure for ${agent.id} (attempt ${attempts})`);
    }
    await lease.finish(deps.db, agent.id, holder, intent, {
      observedState: 'running',
      appliedGeneration,
      attempts: 'increment',
      lastError: exhausted ? SESSION_CHANNEL_UNAVAILABLE : failedCode,
      channelState: exhausted ? 'unavailable' : 'disconnected',
      nextAttemptAt: new Date(Date.now() + (exhausted ? observeIntervalMs : channelRecheckMs)),
    });
  }

  async function runTick(): Promise<void> {
    if (!seeded && !(await seed())) {
      return;
    }
    const claimed = await lease.claim(deps.db, { holder, limit: RECONCILE_BATCH, leaseTtlMs });
    if (claimed.length === 0) {
      return;
    }
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(RECONCILE_CONCURRENCY, claimed.length) },
      async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          const row = claimed[index];
          if (row === undefined) {
            return;
          }
          await runClaimed(row);
        }
      },
    );
    const results = await Promise.allSettled(workers);
    // A worker rejects when one of its DB writes fails (finish/discard): the
    // row stays leased for one TTL, so the rejection must not vanish. Codes
    // only — never the error text (invariant 3).
    for (const result of results) {
      if (result.status === 'rejected') {
        deps.log.warn(`reconciler: worker failed (${codeOf(result.reason) ?? 'unexpected_error'})`);
      }
    }
  }

  function schedule(ms: number): void {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void tick();
    }, ms);
    // Never keep the process alive on the loop alone (the retention
    // sweeper's timers do the same).
    timer.unref();
  }

  async function tick(): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    try {
      await runTick();
    } catch (err) {
      // The timer path must never reject unobserved (a DB failure retries
      // next poll); `tickOnce` still surfaces the error to tests.
      deps.log.warn(`reconciler: tick failed (${codeOf(err) ?? 'unexpected_error'})`);
    } finally {
      busy = false;
      if (!stopped) {
        const delay = wake ? 0 : pollMs;
        wake = false;
        schedule(delay);
      }
    }
  }

  return {
    start() {
      if (!stopped) {
        return;
      }
      stopped = false;
      deps.log.info(`reconciler: started (holder ${holder}, poll ${pollMs})`);
      schedule(0);
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    signal() {
      if (stopped) {
        return;
      }
      if (busy) {
        wake = true;
        return;
      }
      schedule(0);
    },
    tickOnce: () => runTick(),
  };
}
