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
// create/recreate step records the sandbox's DURABLE composition in
// `agent_runtime.chat_composed` (true = chat env/provider composed, false =
// terminal-only or unknown); it brackets its gateway call with a fail-closed
// pre-create marker and the accepted record, so a replacement whose record
// did not commit reads false and is never exec'd. Supervision never reads the
// live catalog, so a later admin edit applies to the NEXT create/recreate.
// The lifecycle intents reset the resettable phase (`channel_state`) only,
// never this flag, so Start on an existing chat sandbox resumes supervision.
// A live channel is proof (nothing is exec'd) and is re-sampled after the
// pre-exec lease renewal, so a hello that lands during that await suppresses
// the exec and its attempt charge. The same pre-exec re-check re-reads the
// intent marker and phase: a same-state Start that committed during the
// renewal reset the phase and bumped `intent_version`, so the claimed ensure
// is requeued without an exec or an attempt charge and the Start gets its
// fresh absence window on the next claim. An absence on a composed sandbox —
// a fresh create/recreate (NULL phase), an intent reset (NULL), a dropped
// channel (`connected`) or an unknown value — first spends one settle/grace
// (absorbing the host's own reconnect backoff and covering a fresh create),
// then one bounded ensure, then rechecks. A terminal-only or unknown
// composition (`chat_composed` false: terminal-only, a seeded legacy row
// whose catalog declaration is not chat or missing, a failed record, a
// restore) never execs. The upgrade seed derives a legacy row's composition
// from its harness catalog declaration at upgrade time (missing/disabled =
// false, fail-closed); no other path reads the catalog. Ensures share the
// lifecycle failure budget (8 attempts), so the bound names
// `session_channel_unavailable` and the projection is `error`; the phase
// (`channel_state`) and `next_attempt_at` carry the schedule, so a console
// restart resumes it. No readiness poll: the loop's observation is the
// readiness signal.
//
// #505 — the harness image can own the start (ADR-016 §7). The create spec
// of a chat-composed sandbox carries the image's canonical main process
// (`SandboxSpec.command`: the fixed wrapper literal), and the create records
// that fact in the durable `agent_runtime.host_start` ('image') beside
// `chat_composed`; a terminal-only or pre-#505 composition records 'exec'
// and is byte-identical to the pre-#505 path. On an 'image' row a FRESH
// absence (an exact NULL phase) spends the short RECONCILE_IMAGE_HOST_SETTLE_MS
// (5 s: the host boots in 0.26–0.50 s and dials immediately, S23) instead of
// the 20 s grace, then one idempotent ensure is the fallback. The grace is
// now the DROPPED channel's (and the pre-#505 sandbox's): a `connected`
// phase, an unknown phase word and every 'exec' row keep it unchanged. The
// wrapper's `has-session` makes a healthy image start's fallback ensure a
// no-op; a broken start is still reported by the ensure's failure path.
//
// #374 — idle stop is the THIRD path: once per RECONCILE_IDLE_INTERVAL_MS the
// tick sweeps the running/current rows after the upgrade seed and BEFORE the
// claim (so a stop intent committed by the sweep is claimed and stepped in
// the same tick). The sweep takes no lease (read-only evidence); its write is
// the guarded system `setDesiredState`, so a message wake, a keep-running
// switch or an activity change serializes on the agents row. A sweep failure
// never fails the tick.
//
// #507 — the transition cadence: the tick runs every 1 s and a transitional
// observation (starting/stopping) re-arms the row 1 s out, so `running` is
// observed within ~1 s of `SandboxReady` (S23 measured 0–3 s under the 3 s
// tick). The wake-on-intent path is unchanged (every intent writer's `notify`
// signals a zero-delay tick; `busy` + `wake` coalesce a burst into ONE
// follow-up tick) and nothing here fans out: the claim still gates on
// `next_attempt_at`, leases stay per agent, and no gateway watch is added
// (SDK 0.1.11 has none).
import { randomUUID } from 'node:crypto';
import {
  type Agent,
  type AgentStatus,
  type Harness,
  isChatCatalogDeclared,
} from '@agents-jukebox/shared';

import type { HarnessStore } from '../admin/store.js';
import type { AgentRuntime } from '../agents/runtime.js';
import {
  AgentRuntimeError,
  AgentStopError,
  observedStateOf,
  RECONCILE_MAX_ATTEMPTS,
  SESSION_CHANNEL_UNAVAILABLE,
} from '../agents/runtime.js';
import {
  acceptedForIntent,
  reconcileStartIntent,
  startTimingFields,
  wireStartTrigger,
} from '../agents/start-timing.js';
import type { AgentStore } from '../agents/store.js';
import type { TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore, LifecycleDesiredState } from '../db/stores/agent-runtime-store.js';
import { AgentNotFoundError } from '../db/stores/agent-store.js';
import type { SandboxSummary } from '../gateway/client.js';
import type { ChannelRegistry } from '../sessions/registry.js';
import { IDLE_PROMPT_GRACE_MS, type IdleStopSweeper, RECONCILE_IDLE_INTERVAL_MS } from './idle.js';
import {
  type ClaimedRuntime,
  type ClaimIntent,
  claimDueAgents,
  finishClaim,
  RECONCILE_BATCH,
  RECONCILE_LEASE_TTL_MS,
  readPreExecState,
  renewLease,
} from './lease.js';
import { runStep, type StepOutcome, selectAction, selectSessionHostAction } from './steps.js';

/** #507 — tick cadence: the next tick starts this long after the previous one
 *  finishes. A tick claims only rows due at that instant (lease.ts), so a
 *  shorter cadence adds claim queries only: each due row is still observed
 *  exactly once per due interval, and the upgrade seed's `statusMap` read is
 *  the 3 s-cached sweep. 1 s makes the transitional re-observation real — a
 *  2 s pending interval under a 3 s tick was bounded by the tick, the S23
 *  "running observed 0–3 s after SandboxReady" jitter. */
export const RECONCILE_POLL_MS = 1_000;
/** Converged/pending re-observation: an out-of-band sandbox death surfaces
 *  within this interval (the list's freshness bound). */
export const RECONCILE_OBSERVE_INTERVAL_MS = 5_000;
/** Observation failed (gateway down): retry the read; no attempt is burned. */
export const RECONCILE_OBSERVE_RETRY_MS = 10_000;
/** Transitional observed state: poll again soon. #507 — 1 s, the bounded
 *  ≤1–2 s cut S23 predicted (it must stay at or below the tick cadence to
 *  bind the observation). */
export const RECONCILE_PENDING_INTERVAL_MS = 1_000;
/** Exponential backoff between consecutive failed steps: attempts 1–7 walk
 *  this table (2 s → 128 s); the 8th failure parks the row 1 h. */
export const RECONCILE_STEP_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000];
/** After the attempt bound: one retry per hour (the projection is `error`). */
export const RECONCILE_EXHAUSTED_RETRY_MS = 3_600_000;
/** #373 — settle window before the first ensure for an absent channel. The
 *  host reconnects by itself with a 1 s → 15 s exponential backoff and ×1.2
 *  jitter (session-host channel/client.ts), so 20 s absorbs a console restart
 *  or a blip without an exec into a healthy sandbox. #505 — this is now the
 *  DROPPED channel's (and a pre-#505 sandbox's) window: an image-started
 *  fresh composition spends the short settle below instead. */
export const RECONCILE_CHANNEL_GRACE_MS = 20_000;
/** #505 — the settle window for a FRESH composition on an image-started
 *  sandbox (`host_start = 'image'`): the image wrapper starts the host with
 *  the container (S23: hello ≈0.3–0.5 s after boot), while `running` is
 *  observed 1.9–3.5 s after `SandboxReady`; 5 s covers the host's first
 *  three dials (t≈0, 1, 3 s on the 1 s → 2 s → 4 s ladder) plus one poll
 *  cycle, so the fallback exec never races a healthy start. No exec is
 *  issued in the settle branch. A dropped channel keeps the grace. */
export const RECONCILE_IMAGE_HOST_SETTLE_MS = 5_000;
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
  /** #373 — the pre-exec intent/phase re-read. Defaults to the real
   *  function; a test that fakes `renew` over its own row map fakes this
   *  too (the loop's pre-exec check must see that map). */
  snapshot?: typeof readPreExecState;
}

export interface ReconcileLoopDeps {
  /** finishClaim runs its own transaction (the re-lock + intent re-read). */
  db: TransactionalDb;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  /** #373 — the upgrade seed's composition source: one catalog read per seed
   *  tick. Supervision itself never reads it (the create record is durable). */
  harnessStore: Pick<HarnessStore, 'listHarnesses'>;
  runtimeStore: Pick<
    AgentRuntimeStore,
    'isSeeded' | 'seed' | 'markSeeded' | 'discard' | 'markStopIntent' | 'clearStartIntent'
  >;
  runtime: Pick<
    AgentRuntime,
    'observe' | 'statusMap' | 'start' | 'stop' | 'recreate' | 'ensureSessionHost'
  >;
  /** #373 — the live-channel read; index.ts passes the one registry instance.
   *  #374 (fix r10) — `requestDrain` delivers the prompts an aborted stop
   *  left queued on the socket it kept alive. */
  channels: Pick<ChannelRegistry, 'connectedSince' | 'requestDrain'>;
  /** #374 — the idle rule; the loop gates its cadence and calls it after
   *  the seed, before the claim (a committed stop intent is claimed in the
   *  same tick). */
  idle: Pick<IdleStopSweeper, 'sweep'>;
  /** #374 — test seam (compiled default, D15). */
  idleIntervalMs?: number;
  log: ReconcileLogger;
  /** The three lease functions from ./lease.js (the `statusMapCacheMs`
   *  test-seam shape). Production never passes it. */
  lease?: LeaseFns;
  pollMs?: number;
  leaseTtlMs?: number;
  observeIntervalMs?: number;
  /** #507 — the transitional re-observe interval (compiled default 1 s). */
  pendingIntervalMs?: number;
  /** Test seams only (compiled defaults; the #372 D12 pattern). */
  channelGraceMs?: number;
  channelRecheckMs?: number;
  /** #505 — the image-start settle window (compiled 5 s). */
  imageHostSettleMs?: number;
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
  const pendingIntervalMs = deps.pendingIntervalMs ?? RECONCILE_PENDING_INTERVAL_MS;
  const channelGraceMs = deps.channelGraceMs ?? RECONCILE_CHANNEL_GRACE_MS;
  const channelRecheckMs = deps.channelRecheckMs ?? RECONCILE_CHANNEL_RECHECK_MS;
  const imageHostSettleMs = deps.imageHostSettleMs ?? RECONCILE_IMAGE_HOST_SETTLE_MS;
  const idleIntervalMs = deps.idleIntervalMs ?? RECONCILE_IDLE_INTERVAL_MS;
  const lease: LeaseFns = deps.lease ?? {
    claim: claimDueAgents,
    renew: renewLease,
    finish: finishClaim,
  };
  const snapshot = lease.snapshot ?? readPreExecState;

  /** #585 — one content-free start-timing line plus the intent clear, at a
   *  terminal start state: the observed `running` transition (non-chat), the
   *  connected supervision tick (chat, carrying the registry's hello stamp),
   *  `failed` (the step attempt bound) or `unavailable` (the channel bound).
   *  `intentIsLive` is the channel case: by then the current run's
   *  `running_since` sits after the intent, so the stale-stamp heuristic the
   *  running line uses would misclassify a live start; a non-NULL intent at
   *  that point IS the start being completed (the first completion clears
   *  it). The closed fields are ids/enums/numbers only (invariant 9). */
  function logStartTiming(
    row: ClaimedRuntime,
    harness: string,
    claimStartedAt: Date,
    outcome: 'channel' | 'running' | 'failed' | 'unavailable',
    runningAt?: Date,
    channelAt?: Date,
    intentIsLive = false,
  ): void {
    const { trigger, intentAt } = intentIsLive
      ? {
          trigger: wireStartTrigger(row.startIntentTrigger),
          intentAt: row.startIntentAt ?? claimStartedAt,
        }
      : reconcileStartIntent(row, claimStartedAt);
    deps.log.info(
      'agent start timing',
      startTimingFields({
        agentId: row.agentId,
        harness,
        trigger,
        outcome,
        intentAt,
        acceptedAt: acceptedForIntent(intentAt, row.startAcceptedAt),
        runningAt: runningAt ?? null,
        channelAt: channelAt ?? null,
      }),
    );
    void deps.runtimeStore.clearStartIntent(row.agentId).catch((err: unknown) => {
      deps.log.warn(
        `reconciler: start intent clear failed for ${row.agentId} (${
          codeOf(err) ?? 'unexpected_error'
        })`,
      );
    });
  }

  let timer: NodeJS.Timeout | undefined;
  let stopped = true;
  let busy = false;
  let wake = false;
  let seeded = false;
  // #374 — 0 = sweep on the first tick (and every tick when the test seam is
  // 0); the compiled 30 s otherwise.
  let nextIdleSweepAt = 0;

  /** The upgrade seed (ADR-018 § Upgrade): no SQL can know a sandbox phase,
   *  so the sweep reads the gateway and writes `observed = desired = the
   *  current phase` with `applied = generation` for every agent that lacks a
   *  runtime row. #373 — the composition is not observable, so the seed
   *  derives it from the agent's harness catalog declaration at upgrade time
   *  (the sandbox was composed under that row): a missing or disabled row is
   *  fail-closed `false`. Only the seed reads the catalog; supervision uses
   *  the durable record, so a later admin edit applies to the next
   *  create/recreate. Runs on every tick until the DURABLE marker is set — a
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
    let catalog: Map<Harness, boolean>;
    try {
      catalog = new Map(
        (await deps.harnessStore.listHarnesses()).map((row) => [
          row.key,
          row.enabled && isChatCatalogDeclared(row),
        ]),
      );
    } catch (err) {
      // A failed catalog read is a database fault, not an unknown
      // composition: retry the whole seed instead of seeding `false`.
      deps.log.warn(
        `reconciler: seed catalog read failed (${codeOf(err) ?? 'unexpected_error'}); will retry`,
      );
      return false;
    }
    const rows = agents.map((agent) => {
      const observed = observedStateOf(map.get(agent.sandboxName) ?? null, agent.id);
      const desired: LifecycleDesiredState =
        observed === 'running' || observed === 'starting' ? 'running' : 'stopped';
      return {
        agentId: agent.id,
        observedState: observed,
        desiredState: desired,
        chatComposed: catalog.get(agent.harness) === true,
      };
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
    // #585 — the claim's own start time: a reconciler-only start (a NULL or
    // stale intent) is timed from here, the earliest the loop can know it.
    const claimStartedAt = new Date();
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
        // #462 — a claim that inherited a stop token could not resolve it
        // (it never observed the sandbox): keep the hint for the next claim
        // instead of dropping it at the lease end.
        keepStopIntent: row.stopIntentPending,
      });
      // #462 — the claimed intent was a stop: a wake committed during the
      // failed observation left its 202-accepted prompt queued (the accept
      // saw this claim's lease and deliberately did not flush). No stop
      // dispatched and a connected socket proves the host is alive, so the
      // prompt has a live executor now; without this drain it would wait for
      // an unrelated hello. A channel that is absent is healed by the next
      // host hello or the supervision pass.
      if (
        row.desiredState === 'stopped' &&
        deps.channels.connectedSince(row.agentId) !== undefined
      ) {
        deps.channels.requestDrain(row.agentId);
      }
      return;
    }
    // #462 — an inherited stop token is an UNRESOLVED stop dispatch: no
    // observation can prove the stop will not land later, so NO other step
    // may run while it is pending (a start/recreate of the same sandbox could
    // be cut by the late stop). Resolve it first by running the stop step:
    // the gateway's phase is then authoritative (stopping/off = the stop took;
    // another failure keeps the token and the next claim retries). No live
    // turn can be cut: the token has fenced every prompt since it was written.
    const inheritedStop = row.stopIntentPending;
    const resolveStop = inheritedStop;
    const action = resolveStop
      ? 'stop'
      : selectAction({
          desiredState: row.desiredState,
          observedState: observed,
          appliedGeneration: row.appliedGeneration,
          generation: fresh.agent.generation,
        });
    if (action === 'converged') {
      if (observed === 'running') {
        await superviseSessionHost(fresh.agent, row, intent, claimStartedAt);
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
        nextAttemptAt: new Date(Date.now() + pendingIntervalMs),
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
    // #374 (fix r10) / #462 — the stop is the one lifecycle step that
    // destroys the live session host with its sandbox. The pre-dispatch guard
    // and the durable stop-intent token are ONE write, under the agents row
    // lock the accept takes for its own projection read and commit:
    //
    // - a wake (or a same-state Start) that committed during this claim's
    //   observation moved the intent: abort, keep the socket, and run the
    //   channel's ordered outbox walk for the prompts the `stopping`
    //   projection held back (r10);
    // - a prompt committed since the idle sweep (undelivered or ACKed inside
    //   the sweep's grace) may already be a live turn: abort and drain before
    //   `stopSandbox` can cut it;
    // - otherwise write the token. The accept's locked projection now reads
    //   `stopping` even after a later wake flips `desired` back to running,
    //   so a second prompt queues for the replacement host's hello instead of
    //   flushing into the socket this stop is about to cut. The finish (or,
    //   after a crash, the next claim) clears the token.
    //
    // Nothing was attempted on an abort, so no attempt is charged; the
    // finish's intent guard keeps a moved intent's own reset.
    if (action === 'stop' && resolveStop) {
      deps.log.info(`reconciler: resolving an ambiguous stop for ${row.agentId}`);
      // A SUCCESSFUL resolve is authoritative (the gateway phase says the
      // sandbox is stopping/off); only a failure keeps the inherited token
      // (see the failure branches below).
    } else if (action === 'stop') {
      const stopIntent = await deps.runtimeStore.markStopIntent(
        row.agentId,
        holder,
        {
          desiredState: intent.desiredState,
          generation: intent.generation,
          intentVersion: intent.intentVersion,
        },
        randomUUID(),
        new Date(Date.now() - IDLE_PROMPT_GRACE_MS),
      );
      if (stopIntent.outcome === 'lost') {
        deps.log.warn(`reconciler: lease lost for ${row.agentId} before stop; outcome discarded`);
        return;
      }
      if (stopIntent.outcome !== 'marked') {
        deps.log.info(`reconciler: stop aborted for ${row.agentId} (${stopIntent.outcome})`);
        await lease.finish(deps.db, row.agentId, holder, intent, {
          observedState: observed,
          // No applied-generation marker from an aborted step: the sandbox
          // this observation saw is still the one running.
          appliedGeneration: null,
          attempts: 'keep',
          lastError: row.lastError,
          // No stop ran, so the channel phase is untouched (the wake's
          // intent reset already wrote its own value).
          channelState: undefined,
          // #462 — an INHERITED token means an earlier dispatch's outcome is
          // still unknown: aborting this attempt proves nothing about it, so
          // keep the fence (and the next claim resolves it). Only a token this
          // claim wrote can be released here.
          keepStopIntent: inheritedStop,
          // Ignored by the finish's intent guard (a moved intent); a moved
          // intent's own reset drives the next claim. A prompt hold backs
          // off one observe interval instead of re-entering every tick
          // while the grace window lasts.
          nextAttemptAt:
            stopIntent.outcome === 'intent_moved' && !inheritedStop
              ? new Date()
              : new Date(Date.now() + RECONCILE_OBSERVE_RETRY_MS),
        });
        // An inherited ambiguity must not drain into the host a stop may still
        // retire. A claim that wrote its own token has no dispatch behind it.
        if (!inheritedStop) {
          deps.channels.requestDrain(row.agentId);
        }
        return;
      }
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
      // #462 — a stop that failed BEFORE the gateway dispatch leaves the old
      // session host as the only executor: the prompts this claim's guard/token
      // held back can drain now. A stop whose dispatch outcome is unknown may
      // have started the teardown: do NOT finish. Leaving the lease and the
      // token alone keeps the accept's projection `stopping` until the lease
      // expires, and the next claim clears them and decides from the observed
      // state (a stopped/stopping sandbox routes the prompt to the replacement
      // host's hello; a still-running one is drained by the supervision path).
      if (action === 'stop' && settled.error instanceof AgentStopError) {
        if (settled.error.dispatched) {
          deps.log.warn(
            `reconciler: stop outcome unknown for ${row.agentId} (${code}); lease left to expire`,
          );
          return;
        }
        await lease.finish(deps.db, row.agentId, holder, intent, {
          observedState: observed,
          attempts: 'increment',
          lastError: code,
          channelState: row.channelState,
          // #462 — pre-dispatch only proves THIS attempt did not send. An
          // inherited token names an earlier unknown dispatch that can still
          // land, so keep the fence and leave the resolution to the next
          // claim; only a token this claim wrote may be released and drained.
          keepStopIntent: inheritedStop,
          nextAttemptAt: new Date(
            Date.now() +
              (exhausted
                ? RECONCILE_EXHAUSTED_RETRY_MS
                : (RECONCILE_STEP_BACKOFF_MS[attempts - 1] ?? RECONCILE_EXHAUSTED_RETRY_MS)),
          ),
        });
        if (!inheritedStop && deps.channels.connectedSince(row.agentId) !== undefined) {
          deps.channels.requestDrain(row.agentId);
        }
        return;
      }
      const { finished: failedFinished } = await lease.finish(
        deps.db,
        row.agentId,
        holder,
        intent,
        {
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
        },
      );
      // #585 — the start's attempt bound is terminal: one failed line, only
      // for a COMMITTED finish (a stale holder's line would clear a newer
      // intent's stamps).
      if (failedFinished && exhausted && (action === 'start' || action === 'recreate')) {
        logStartTiming(row, fresh.agent.harness, claimStartedAt, 'failed');
      }
      return;
    }
    const { finished } = await lease.finish(deps.db, row.agentId, holder, intent, {
      observedState: settled.outcome.observedState,
      appliedGeneration: settled.outcome.appliedGeneration,
      attempts: 'reset',
      lastError: null,
      // A start/recreate leaves the phase to the create's composition write
      // (or to the intent's reset when the create failed); a stop has no
      // channel to keep and clears the phase. The durable `chat_composed`
      // marker is never touched by a step outcome — only the create writes it.
      channelState: action === 'stop' ? null : undefined,
      nextAttemptAt: new Date(Date.now() + pendingIntervalMs),
    });
    // #585 — a non-chat sandbox completes its start at the observed running
    // transition (a chat sandbox's line comes from the channel hello, and a
    // repeated running outcome is not a new start).
    if (
      finished &&
      action !== 'stop' &&
      settled.outcome.observedState === 'running' &&
      row.observedState !== 'running' &&
      !row.chatComposed
    ) {
      logStartTiming(row, fresh.agent.harness, claimStartedAt, 'running', new Date());
    }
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
    /** #585 — the claim's start time for a reconciler-only start's clock. */
    claimStartedAt: Date,
  ): Promise<void> {
    // #585 — the hello stamp, not the tick: the channel line's phase is exact
    // even though it is emitted at the tick that records `connected`.
    const connectedAt = deps.channels.connectedSince(agent.id);
    const connected = connectedAt !== undefined;
    // A NULL applied generation is the baseline (#372): record the current
    // one so the row stops looking like a pending recreate — same as the
    // plain converged path. NULL on every other row means "no marker from
    // this outcome" (finishClaim leaves the marker unchanged).
    const appliedGeneration = row.appliedGeneration === null ? agent.generation : null;
    const hostAction = selectSessionHostAction({
      channelConnected: connected,
      chatComposed: row.chatComposed,
      hostStart: row.hostStart,
      channelState: row.channelState,
    });
    if (hostAction === 'converged') {
      const { finished, runningSince } = await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'reset',
        lastError: null,
        channelState: 'connected',
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
      });
      // #585 — a chat start completes at the channel open; the line is
      // emitted here, by the pod that observes the connection (the same
      // projection the UI calls chat-ready), with the hello's exact stamp.
      // #603 — the running stamp is the one this finish just wrote: the
      // running observation and the hello can land in the same tick, so the
      // claim's pre-finish snapshot may predate the transition.
      // Only a live start intent emits: once the line clears it, a later
      // reconnect is not a new start.
      if (
        finished &&
        row.chatComposed &&
        connectedAt !== undefined &&
        row.channelState !== 'connected' &&
        row.startIntentAt !== null
      ) {
        logStartTiming(
          row,
          agent.harness,
          claimStartedAt,
          'channel',
          runningSince ?? undefined,
          new Date(connectedAt),
          true,
        );
      }
      return;
    }
    if (hostAction === 'unsupervised') {
      // Healthy running sandbox whose recorded composition is not chat
      // (`chat_composed` false: terminal-only, a seeded legacy row without a
      // chat declaration, or a restore). Never exec, whatever the live
      // catalog now says; the phase records `none` and the durable flag stays
      // the gate.
      const { finished } = await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'reset',
        lastError: null,
        channelState: 'none',
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
        keepStopIntent: row.stopIntentPending,
      });
      // #585 — a terminal-only start completes at this observed running
      // transition (the loop usually converges without re-running the start
      // step: the claim saw `starting`, the gateway now reports ready).
      if (finished && row.observedState !== 'running') {
        logStartTiming(row, agent.harness, claimStartedAt, 'running', new Date());
      }
      return;
    }
    if (hostAction === 'settle') {
      // #505 — a fresh composition on an image-started sandbox: the wrapper
      // starts the host with the container, so one short settle replaces the
      // 20 s grace. The phase word is `connecting` ("ensure due") and its
      // DUE TIME carries the settle: the next due read runs exactly one
      // ensure, which the wrapper's `has-session` makes a no-op when the
      // host is healthy, and the existing pre-exec re-check and attempt
      // budget are untouched. No exec here, nothing charged.
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: row.lastError,
        channelState: 'connecting',
        nextAttemptAt: new Date(Date.now() + imageHostSettleMs),
        keepStopIntent: row.stopIntentPending,
      });
      return;
    }
    if (hostAction === 'grace') {
      // An absence just began (a fresh create/recreate on a pre-#505
      // composition, an intent reset, a dropped channel, or no phase at
      // all): wait one settle window and record `connecting`, whose due
      // read issues the ensure. No exec here, nothing charged.
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: row.lastError,
        channelState: 'connecting',
        nextAttemptAt: new Date(Date.now() + channelGraceMs),
        keepStopIntent: row.stopIntentPending,
      });
      return;
    }
    if (hostAction === 'exhausted') {
      const { finished, runningSince } = await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        appliedGeneration,
        attempts: 'keep',
        lastError: SESSION_CHANNEL_UNAVAILABLE,
        channelState: 'unavailable',
        // Keep observing: a host that connects after the last recheck must
        // heal the projection without a lifecycle change, and no exec is
        // issued.
        nextAttemptAt: new Date(Date.now() + observeIntervalMs),
        keepStopIntent: row.stopIntentPending,
      });
      // #585 — the channel bound is terminal for the start only once: a
      // later recheck that stays unavailable emits nothing. #603 — the
      // running stamp is the one this finish wrote, never the pre-finish
      // claim snapshot.
      if (finished && row.channelState !== 'unavailable') {
        logStartTiming(
          row,
          agent.harness,
          claimStartedAt,
          'unavailable',
          runningSince ?? undefined,
        );
      }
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
    // Re-read the claim's intent AFTER the renewal await: a route intent that
    // committed in that window — in particular a same-state Start, which only
    // bumps `intent_version` and resets the phase — makes this `ensure`
    // stale. Dispatching it would apply the OLD intent's "ensure now" to the
    // reset and bypass the fresh grace the Start is entitled to. Finish
    // instead: the finish's intent guard keeps that reset (phase, budget,
    // due time), and the next claim re-decides from SQL.
    const current = await snapshot(deps.db, agent.id, holder);
    if (current === undefined) {
      deps.log.warn(
        `reconciler: lease lost for ${agent.id} before session host; outcome discarded`,
      );
      return;
    }
    if (
      current.intentVersion !== intent.intentVersion ||
      current.channelState !== row.channelState ||
      current.desiredState !== intent.desiredState ||
      current.generation !== intent.generation
    ) {
      deps.log.info(`reconciler: session host ensure requeued for ${agent.id} (intent_moved)`);
      await lease.finish(deps.db, agent.id, holder, intent, {
        observedState: 'running',
        // No applied-generation marker from a stale outcome: if the moved
        // intent was a recreate, the fresh generation names a sandbox this
        // observation never saw. NULL leaves the stored marker unchanged.
        appliedGeneration: null,
        attempts: 'keep',
        lastError: row.lastError,
        // The intent already wrote its own phase reset: keep it.
        channelState: undefined,
        // Ignored by the finish's intent guard (the intent moved); the reset's
        // own due time drives the next claim.
        nextAttemptAt: new Date(),
      });
      return;
    }
    // Re-sample the registry AFTER the same awaits: the host may have
    // completed its hello while the PostgreSQL round-trip was in flight. A
    // connected channel is proof — skip the exec and charge no attempt.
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
        nextAttemptAt: new Date(Date.now() + pendingIntervalMs),
        keepStopIntent: row.stopIntentPending,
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
      keepStopIntent: row.stopIntentPending,
    });
  }

  async function runTick(): Promise<void> {
    if (!seeded && !(await seed())) {
      return;
    }
    // #374 — the idle sweep runs after the upgrade seed and BEFORE the claim,
    // so a stop intent it commits (`next_attempt_at = now()`) is claimed and
    // stepped in this same tick. A sweep failure never fails the tick (D14).
    if (Date.now() >= nextIdleSweepAt) {
      nextIdleSweepAt = Date.now() + idleIntervalMs;
      try {
        await deps.idle.sweep();
      } catch (err) {
        deps.log.warn(`reconciler: idle sweep failed (${codeOf(err) ?? 'unexpected_error'})`);
      }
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
