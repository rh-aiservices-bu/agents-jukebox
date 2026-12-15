// #372 — the reconciler loop over in-memory fakes: the upgrade seed, the
// decision table's action per observed phase, the attempt bound/backoff, the
// observation-failure policy (no attempt burned) and the projection. The SQL
// (claim/lease/finish, discard/restore) is covered against real PostgreSQL in
// reconciler.integration.test.ts; this file injects the lease trio, the same
// seam production never passes.
import type {
  Agent,
  AgentStatus,
  HarnessCatalogEntry,
  Harness as HarnessKey,
} from '@agents-jukebox/shared';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentRuntimeError,
  loadAgentRuntimeConfig,
  projectAgentStatus,
  RECONCILE_MAX_ATTEMPTS,
  SESSION_CHANNEL_UNAVAILABLE,
} from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { loadAgentVolumeConfig } from '../agents/volumes.js';
import { loadDatabaseConfig, type TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore, SessionHostStart } from '../db/stores/agent-runtime-store.js';
import type { SandboxSummary } from '../gateway/client.js';
import {
  type ClaimedRuntime,
  type ClaimIntent,
  deriveReconcileLeaseTtlMs,
  podReapRetryCreateRpcCalls,
  RECONCILE_LEASE_TTL_MS,
  RECONCILE_STEP_BOUNDS_FALLBACK,
  RECONCILE_STEP_CREATE_RPC_CALLS,
  RECONCILE_STEP_DB_CHECKOUTS,
  RECONCILE_STEP_DB_STATEMENTS,
  RECONCILE_STEP_ENVELOPE_MS,
  RECONCILE_STEP_READ_RPC_CALLS,
  RECONCILE_STEP_SHARED_ENV_READ_MS,
  RECONCILE_STEP_SLACK_MS,
  type ReconcileStepBounds,
  reconcileStepEnvelopeMs,
} from '../reconciler/lease.js';
import {
  createReconcileLoop,
  type LeaseFns,
  RECONCILE_CHANNEL_GRACE_MS,
  RECONCILE_CHANNEL_RECHECK_MS,
  RECONCILE_EXHAUSTED_RETRY_MS,
  RECONCILE_IMAGE_HOST_SETTLE_MS,
  RECONCILE_OBSERVE_INTERVAL_MS,
  RECONCILE_OBSERVE_RETRY_MS,
  RECONCILE_PENDING_INTERVAL_MS,
  RECONCILE_POLL_MS,
  RECONCILE_STEP_BACKOFF_MS,
  type ReconcileLogger,
  type ReconcileLoop,
  type ReconcileLoopDeps,
} from '../reconciler/loop.js';
import { selectAction, selectSessionHostAction } from '../reconciler/steps.js';
import { type Deferred, deferred } from './helpers/deferred.js';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? 'a0000000-0000-4000-8000-000000000001';
  return {
    id,
    name: 'agent',
    description: '',
    ownerSub: 'owner-sub',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    generation: 1,
    sandboxName: `agent-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** The live phase the fake gateway reports for one sandbox. */
function sandboxFor(agent: Agent, phase: SandboxSummary['phase']): SandboxSummary {
  return {
    id: `sbx-${agent.id}`,
    name: agent.sandboxName,
    workspace: 'default',
    phase,
    labels: { 'agents-jukebox.io/agent': agent.id, 'agents-jukebox.io/kind': 'agent' },
    resourceVersion: '1',
    serviceUrls: {},
    restartCount: 0,
  };
}

function phaseStatus(phase: string): AgentStatus {
  switch (phase) {
    case 'ready':
      return 'running';
    case 'provisioning':
    case 'starting':
      return 'starting';
    case 'stopping':
    case 'deleting':
    case 'suspending':
      return 'stopping';
    case 'stopped':
    case 'completed':
    case 'suspended':
      return 'off';
    default:
      return 'error';
  }
}

interface Row {
  desired: 'running' | 'stopped';
  observed: AgentStatus;
  applied: number | null;
  generation: number;
  attempts: number;
  lastError: string | null;
  /** #373 — the durable composition; only the create/recreate write sets it. */
  chatComposed: boolean;
  /** #505 — the durable canonical-main-process fact beside it. */
  hostStart: SessionHostStart;
  channelState: string | null;
  /** The migration-028 intent marker: only intent writes bump it. */
  intentVersion: number;
  nextAt: number;
  holder: string | null;
  leaseExpiresAt: number | null;
  /** #585 — the start-timing stamps the claim carries. */
  startIntentAt: Date | null;
  startIntentTrigger: string | null;
  startAcceptedAt: Date | null;
  runningSince: Date | null;
}

interface Harness {
  loop: ReconcileLoop;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  rows: Map<string, Row>;
  stepCalls: Array<{ op: 'start' | 'stop' | 'recreate'; agentId: string }>;
  ensureCalls: string[];
  /** #374 (fix r10) — channels asked to run their ordered outbox walk. */
  drainRequests: string[];
  observeCalls: string[];
  logs: string[];
  /** #585 — the structured info lines (the start-timing line). */
  timingLogs: Array<{ msg: string; fields: Record<string, unknown> }>;
  /** #585 — the store seam the loop calls to clear a completed start. */
  runtimeStore: Pick<AgentRuntimeStore, 'clearStartIntent'>;
  seedCalls: Array<
    ReadonlyArray<{ agentId: string; observedState: AgentStatus; chatComposed: boolean }>
  >;
  finishCalls: Array<{
    agentId: string;
    intent: ClaimIntent;
    outcome: {
      attempts: string;
      lastError: string | null;
      channelState: string | null | undefined;
      nextAttemptAt: Date;
    };
  }>;
  stats: { claims: number };
  events: string[];
  readonly idleSweeps: number;
  renewCount(): number;
  control: {
    renewResult: (() => boolean) | undefined;
    renewError: { onCall: number; error: unknown } | undefined;
    /** Runs inside a renew (after the fencing check) — the "host connects
     *  during the renewal await" interleaving. */
    onRenew: ((call: number) => void) | undefined;
    failObserve: boolean;
    failSeedSweep: boolean;
    getAgentError: unknown;
    stepError: unknown;
    stepGate: Deferred | undefined;
    ensureGate: Deferred | undefined;
    afterClaim: (() => void) | undefined;
    ensureResult: 'ok' | 'failed' | 'absent';
    ensureError: unknown;
    // #374 — the idle sweep's failure injection.
    idleError: unknown;
  };
  due(agentId: string): void;
  setDesiredState(agentId: string, desired: 'running' | 'stopped'): void;
  /** The create/recreate composition write: both the durable markers and the
   *  phase it starts from. */
  setComposition(
    agentId: string,
    chatComposed: boolean,
    channelState: string | null,
    hostStart?: SessionHostStart,
  ): void;
  /** `at` pins the hello stamp (the same-tick ordering needs it older than
   *  the finish's running stamp). Defaults to now. */
  setChannel(agentId: string, connected: boolean, at?: Date): void;
  bumpGeneration(agentId: string): void;
  addAgent(agent: Agent): void;
  newLoop(opts?: {
    channelGraceMs?: number;
    channelRecheckMs?: number;
    imageHostSettleMs?: number;
    idleIntervalMs?: number;
    pendingIntervalMs?: number;
  }): ReconcileLoop;
  setPhase(agentId: string, phase: SandboxSummary['phase'] | 'absent'): void;
  projectionOf(agentId: string): AgentStatus;
}

/** A catalog row as the seed reads it: `isChatCatalogDeclared` needs the
 *  interfaces and a valid session command (the other columns are unused by
 *  the composition derivation). */
function catalogEntry(
  key: HarnessKey,
  overrides: Partial<HarnessCatalogEntry> = {},
): HarnessCatalogEntry {
  return {
    key,
    displayName: null,
    image: `quay.io/example/${key}:1@sha256:${'0'.repeat(64)}`,
    tag: '1',
    digest: '0'.repeat(64),
    defaultCommand: [],
    cpu: '1',
    memory: '2Gi',
    volumeSize: null,
    enabled: true,
    exposedPort: null,
    serviceName: null,
    interfaces: ['terminal'],
    sessionCommand: [],
    sessionResume: false,
    updatedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const CHAT_DECLARATION = {
  interfaces: ['terminal', 'chat'] as HarnessCatalogEntry['interfaces'],
  sessionCommand: ['opencode', 'acp'],
};

function makeHarness(opts?: {
  agentIds?: readonly string[];
  agents?: readonly Agent[];
  seedStatusMapThrows?: boolean;
  /** The seed's catalog read; default empty (every agent fail-closed). */
  harnesses?: readonly HarnessCatalogEntry[];
  stepError?: unknown;
  getAgentError?: unknown;
  leaseTtlMs?: number;
}): Harness {
  const seeds = opts?.agents ?? (opts?.agentIds ?? []).map((id) => makeAgent({ id }));
  const agents = new Map(seeds.map((agent) => [agent.id, agent]));
  const rows = new Map<string, Row>();
  const sandboxes = new Map<string, SandboxSummary>();
  const logs: string[] = [];
  /** #585 — the structured fields of every info line (the timing line). */
  const timingLogs: Array<{ msg: string; fields: Record<string, unknown> }> = [];
  const stepCalls: Array<{ op: 'start' | 'stop' | 'recreate'; agentId: string }> = [];
  const ensureCalls: string[] = [];
  const drainRequests: string[] = [];
  const observeCalls: string[] = [];
  const seedCalls: Harness['seedCalls'] = [];
  const finishCalls: Harness['finishCalls'] = [];
  const stats = { claims: 0 };
  const events: string[] = [];
  // The registry's `connectedSince` is epoch ms, not a Date.
  const connected = new Map<string, number>();
  let renewCalls = 0;
  let idleSweeps = 0;
  const seedState = { marked: false };
  const control: Harness['control'] = {
    renewResult: undefined,
    renewError: undefined,
    onRenew: undefined,
    failObserve: false,
    failSeedSweep: opts?.seedStatusMapThrows ?? false,
    getAgentError: opts?.getAgentError,
    stepError: opts?.stepError,
    stepGate: undefined,
    ensureGate: undefined,
    afterClaim: undefined,
    ensureResult: 'ok',
    ensureError: undefined,
    idleError: undefined,
  };

  const log: ReconcileLogger = {
    info: (msg, fields) => {
      logs.push(msg);
      if (fields !== undefined) {
        timingLogs.push({ msg, fields });
      }
    },
    warn: (msg) => {
      logs.push(msg);
    },
  };

  const db = { query: async () => ({ rows: [] }) } as unknown as TransactionalDb;

  const runtimeStore: Pick<
    AgentRuntimeStore,
    'isSeeded' | 'seed' | 'markSeeded' | 'discard' | 'markStopIntent' | 'clearStartIntent'
  > = {
    isSeeded: vi.fn(async () => seedState.marked),
    markSeeded: vi.fn(async () => {
      seedState.marked = true;
    }),
    // The upgrade seed inserts ONLY the agents that lack a runtime row.
    seed: vi.fn(async (seedRows) => {
      seedCalls.push(seedRows);
      let inserted = 0;
      events.push('seed');
      for (const seedRow of seedRows) {
        const agent = agents.get(seedRow.agentId);
        if (agent === undefined || rows.has(seedRow.agentId)) {
          continue;
        }
        rows.set(seedRow.agentId, {
          desired: seedRow.desiredState,
          observed: seedRow.observedState,
          applied: agent.generation,
          generation: agent.generation,
          attempts: 0,
          lastError: null,
          chatComposed: seedRow.chatComposed,
          // The seed writes neither composition column (#505: the default).
          hostStart: 'exec',
          channelState: null,
          intentVersion: 0,
          nextAt: Date.now() - 1,
          holder: null,
          leaseExpiresAt: null,
          startIntentAt: null,
          startIntentTrigger: null,
          startAcceptedAt: null,
          runningSince: null,
        });
        inserted += 1;
      }
      return inserted;
    }),
    discard: vi.fn(async (agentId) => {
      rows.delete(agentId);
      return undefined;
    }),
    // #462 — the DB-free fixture's guard: the intent tuple is the whole
    // contract here; the prompt/turn evidence is PostgreSQL-only.
    markStopIntent: vi.fn(async (agentId, _holder, expect) => {
      const row = rows.get(agentId);
      if (row === undefined) {
        return { outcome: 'lost' as const };
      }
      if (
        row.desired !== expect.desiredState ||
        row.generation !== expect.generation ||
        row.intentVersion !== expect.intentVersion
      ) {
        return { outcome: 'intent_moved' as const };
      }
      return { outcome: 'marked' as const };
    }),
    // #585 — telemetry only: the fixture records no stamps.
    clearStartIntent: vi.fn(async () => undefined),
  };

  const agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'> = {
    getAgentWithShares: vi.fn(async (id: string) => {
      if (control.getAgentError !== undefined) {
        throw control.getAgentError;
      }
      const agent = agents.get(id);
      return agent === undefined ? undefined : { agent, shares: [] };
    }),
    listAllAgents: vi.fn(async () => [...agents.values()]),
  };

  const awaitStepGate = async (): Promise<void> => {
    if (control.stepGate !== undefined) {
      await control.stepGate.promise;
    }
  };
  const runtime: ReconcileLoopDeps['runtime'] = {
    observe: vi.fn(async (agent: Agent) => {
      observeCalls.push(agent.id);
      if (control.failObserve) {
        throw new AgentRuntimeError('agent_runtime_failed');
      }
      const sandbox = sandboxes.get(agent.sandboxName);
      return sandbox === undefined ? 'off' : phaseStatus(sandbox.phase);
    }),
    statusMap: vi.fn(async () => {
      if (control.failSeedSweep) {
        throw new Error('gateway unreachable');
      }
      return new Map(sandboxes) as Map<string, SandboxSummary>;
    }),
    start: vi.fn(async (agent: Agent) => {
      stepCalls.push({ op: 'start', agentId: agent.id });
      events.push('step:start');
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return 'starting' as const;
    }),
    stop: vi.fn(async (agent: Agent) => {
      stepCalls.push({ op: 'stop', agentId: agent.id });
      events.push('step:stop');
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return 'stopping' as const;
    }),
    recreate: vi.fn(async (agent: Agent) => {
      stepCalls.push({ op: 'recreate', agentId: agent.id });
      events.push('step:recreate');
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return { agent, status: 'starting' as const };
    }),
    ensureSessionHost: vi.fn(async (agent: Agent) => {
      ensureCalls.push(agent.id);
      events.push('ensure');
      if (control.ensureGate !== undefined) {
        await control.ensureGate.promise;
      }
      if (control.ensureResult === 'absent') {
        return false;
      }
      if (control.ensureResult === 'failed') {
        throw control.ensureError ?? new AgentRuntimeError('agent_runtime_failed');
      }
      return true;
    }),
  };

  const lease: LeaseFns = {
    claim: (async (_db, claimOpts) => {
      stats.claims += 1;
      const holder = claimOpts.holder;
      const ttlMs = claimOpts.leaseTtlMs ?? RECONCILE_LEASE_TTL_MS;
      events.push('claim');
      const now = Date.now();
      const claimed: ClaimedRuntime[] = [];
      for (const [agentId, row] of rows) {
        // A live lease fences the row; an expired one is claimable (the SQL's
        // `lease_expires_at IS NULL OR lease_expires_at <= now()`).
        if (row.holder !== null && (row.leaseExpiresAt ?? 0) > now) {
          continue;
        }
        if (row.nextAt > now) {
          continue;
        }
        row.holder = holder;
        row.leaseExpiresAt = now + ttlMs;
        row.nextAt = now + ttlMs;
        claimed.push({
          agentId,
          desiredState: row.desired,
          observedState: row.observed,
          appliedGeneration: row.applied,
          generation: row.generation,
          attempts: row.attempts,
          lastError: row.lastError,
          chatComposed: row.chatComposed,
          hostStart: row.hostStart,
          channelState: row.channelState,
          intentVersion: row.intentVersion,
          stopIntentPending: false,
          startIntentAt: row.startIntentAt,
          startIntentTrigger: row.startIntentTrigger,
          startAcceptedAt: row.startAcceptedAt,
          runningSince: row.runningSince,
        });
      }
      control.afterClaim?.();
      return claimed;
    }) as LeaseFns['claim'],
    renew: (async (_db, agentId, holder, ttlMs) => {
      renewCalls += 1;
      events.push('renew');
      if (control.renewError?.onCall === renewCalls) {
        throw control.renewError.error;
      }
      const row = rows.get(agentId);
      if (row === undefined || row.holder !== holder) {
        return false;
      }
      if (!(control.renewResult?.() ?? true)) {
        return false;
      }
      // The SQL renew extends the lease and keeps an earlier parked due time
      // (`LEAST(COALESCE(next_attempt_at, expiry), expiry)`).
      const expiresAt = Date.now() + (ttlMs ?? RECONCILE_LEASE_TTL_MS);
      row.leaseExpiresAt = expiresAt;
      row.nextAt = Math.min(row.nextAt, expiresAt);
      control.onRenew?.(renewCalls);
      return true;
    }) as LeaseFns['renew'],
    snapshot: (async (_db, agentId, holder) => {
      const row = rows.get(agentId);
      if (row === undefined || row.holder !== holder) {
        return undefined;
      }
      return {
        desiredState: row.desired,
        generation: row.generation,
        intentVersion: row.intentVersion,
        channelState: row.channelState,
      };
    }) as LeaseFns['snapshot'],
    finish: (async (_db, agentId, holder, intent, outcome) => {
      const row = rows.get(agentId);
      if (row === undefined || row.holder !== holder) {
        return { finished: false, runningSince: null };
      }
      row.holder = null;
      row.leaseExpiresAt = null;
      // lease.ts:564-569 — the transition stamps, a repeated running outcome
      // keeps the stored stamp, leaving running clears it (a SET expression
      // reads the old row, so the capture must come before the write).
      const wasObserved = row.observed;
      row.observed = outcome.observedState;
      if (outcome.observedState === 'running' && wasObserved !== 'running') {
        row.runningSince = new Date();
      } else if (outcome.observedState !== 'running') {
        row.runningSince = null;
      }
      // The production merge (lease.ts finishClaim): only an unchanged
      // intent takes the outcome's budget/code/next due time; the applied
      // generation names the step's own generation and is recorded
      // monotonically even when the intent moved. `channelState: undefined`
      // keeps the stored phase (the create's composition record).
      const intentUnchanged =
        row.desired === intent.desiredState &&
        row.generation === intent.generation &&
        row.attempts === intent.attempts &&
        row.intentVersion === intent.intentVersion;
      if (outcome.appliedGeneration !== undefined && outcome.appliedGeneration !== null) {
        row.applied =
          row.applied === null
            ? outcome.appliedGeneration
            : Math.max(row.applied, outcome.appliedGeneration);
      }
      if (intentUnchanged) {
        if (outcome.attempts === 'reset') {
          row.attempts = 0;
        } else if (outcome.attempts === 'increment') {
          row.attempts += 1;
        }
        row.lastError = outcome.lastError;
        if (outcome.channelState !== undefined) {
          row.channelState = outcome.channelState;
        }
        row.nextAt = outcome.nextAttemptAt.getTime();
      }
      finishCalls.push({ agentId, intent, outcome });
      return { finished: true, runningSince: row.runningSince };
    }) as LeaseFns['finish'],
  };

  const buildLoop = (loopOpts?: {
    channelGraceMs?: number;
    channelRecheckMs?: number;
    imageHostSettleMs?: number;
    idleIntervalMs?: number;
    pendingIntervalMs?: number;
  }): ReconcileLoop =>
    createReconcileLoop({
      db,
      agentStore,
      harnessStore: {
        listHarnesses: async () => [...(opts?.harnesses ?? [])],
      },
      runtimeStore,
      runtime,
      channels: {
        connectedSince: (agentId: string) => connected.get(agentId),
        requestDrain: (agentId: string) => {
          drainRequests.push(agentId);
          return connected.has(agentId);
        },
      },
      idle: {
        sweep: async () => {
          idleSweeps += 1;
          events.push('idle');
          if (control.idleError !== undefined) {
            throw control.idleError;
          }
          return { candidates: 0, stopped: 0, waiting: 0, held: 0, cleared: 0, failed: 0 };
        },
      },
      ...(loopOpts?.idleIntervalMs !== undefined
        ? { idleIntervalMs: loopOpts.idleIntervalMs }
        : {}),
      log,
      lease,
      holder: 'test-holder',
      ...(opts?.leaseTtlMs !== undefined ? { leaseTtlMs: opts.leaseTtlMs } : {}),
      ...(loopOpts?.channelGraceMs !== undefined
        ? { channelGraceMs: loopOpts.channelGraceMs }
        : {}),
      ...(loopOpts?.channelRecheckMs !== undefined
        ? { channelRecheckMs: loopOpts.channelRecheckMs }
        : {}),
      ...(loopOpts?.imageHostSettleMs !== undefined
        ? { imageHostSettleMs: loopOpts.imageHostSettleMs }
        : {}),
      ...(loopOpts?.pendingIntervalMs !== undefined
        ? { pendingIntervalMs: loopOpts.pendingIntervalMs }
        : {}),
    });
  const loop = buildLoop();

  return {
    loop,
    agentStore,
    rows,
    stepCalls,
    ensureCalls,
    drainRequests,
    observeCalls,
    logs,
    timingLogs,
    runtimeStore,
    seedCalls,
    finishCalls,
    stats,
    events,
    get idleSweeps() {
      return idleSweeps;
    },
    renewCount: () => renewCalls,
    control,
    newLoop: buildLoop,
    addAgent(agent) {
      agents.set(agent.id, agent);
    },
    bumpGeneration(agentId) {
      const agent = agents.get(agentId);
      const row = rows.get(agentId);
      if (agent === undefined || row === undefined) {
        throw new Error(`no agent/row ${agentId}`);
      }
      const bumped = { ...agent, generation: agent.generation + 1 };
      agents.set(agentId, bumped);
      row.generation = bumped.generation;
      row.desired = 'running';
      row.attempts = 0;
      row.lastError = null;
      // The intent resets the phase only; the composition survives.
      row.channelState = row.chatComposed ? null : 'none';
      row.intentVersion += 1;
      row.nextAt = Date.now() - 1;
    },
    due(agentId) {
      const row = rows.get(agentId);
      if (row !== undefined) {
        row.nextAt = Date.now() - 1;
      }
    },
    setDesiredState(agentId, desired) {
      const row = rows.get(agentId);
      if (row !== undefined) {
        row.desired = desired;
        row.attempts = 0;
        row.lastError = null;
        // The intent resets the phase only, never the composition: a
        // composed row goes back to NULL (a fresh absence, so the next
        // evaluation spends its grace) and a terminal-only one to `none`.
        row.channelState = row.chatComposed ? null : 'none';
        // Every intent write bumps the migration-028 marker, even when
        // desired/generation/attempts do not move (the same-state Start).
        row.intentVersion += 1;
        row.nextAt = Date.now() - 1;
      }
    },
    setComposition(agentId, chatComposed, channelState, hostStart = 'exec') {
      const row = rows.get(agentId);
      if (row !== undefined) {
        row.chatComposed = chatComposed;
        row.hostStart = hostStart;
        row.channelState = channelState;
      }
    },
    setChannel(agentId, isConnected, at = new Date()) {
      if (isConnected) {
        connected.set(agentId, at.getTime());
      } else {
        connected.delete(agentId);
      }
    },
    setPhase(agentId, phase) {
      const agent = agents.get(agentId);
      if (agent === undefined) {
        throw new Error(`no agent ${agentId}`);
      }
      if (phase === 'absent') {
        sandboxes.delete(agent.sandboxName);
        return;
      }
      sandboxes.set(agent.sandboxName, sandboxFor(agent, phase));
    },
    projectionOf(agentId) {
      const row = rows.get(agentId);
      if (row === undefined) {
        throw new Error(`no row for ${agentId}`);
      }
      return projectAgentStatus({
        desiredState: row.desired,
        observedState: row.observed,
        appliedGeneration: row.applied,
        generation: row.generation,
        attempts: row.attempts,
      });
    },
  };
}

function addRow(
  harness: Harness,
  agentId: string,
  row: Partial<Row> & { desired: Row['desired']; observed: AgentStatus },
): void {
  harness.rows.set(agentId, {
    applied: 1,
    generation: 1,
    attempts: 0,
    lastError: null,
    chatComposed: false,
    hostStart: 'exec',
    channelState: null,
    intentVersion: 0,
    nextAt: Date.now() - 1,
    holder: null,
    leaseExpiresAt: null,
    startIntentAt: null,
    startIntentTrigger: null,
    startAcceptedAt: null,
    runningSince: null,
    ...row,
  });
}

describe('selectAction (the decision table)', () => {
  const base = { appliedGeneration: 1, generation: 1 };
  it('desired running: converged only on a current-generation running observation', () => {
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'running' })).toBe(
      'converged',
    );
    expect(
      selectAction({
        ...base,
        desiredState: 'running',
        observedState: 'running',
        appliedGeneration: null,
      }),
    ).toBe('converged');
    expect(
      selectAction({
        ...base,
        desiredState: 'running',
        observedState: 'running',
        appliedGeneration: 0,
      }),
    ).toBe('recreate');
  });

  it('desired running: starting re-enters start (the claim recheck); stopping is pending', () => {
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'starting' })).toBe(
      'start',
    );
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'stopping' })).toBe(
      'pending',
    );
    expect(
      selectAction({
        ...base,
        desiredState: 'running',
        observedState: 'starting',
        appliedGeneration: 0,
      }),
    ).toBe('recreate');
  });

  it('desired running: off/error start at the current generation, recreate behind it', () => {
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'off' })).toBe('start');
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'error' })).toBe(
      'start',
    );
    expect(
      selectAction({
        ...base,
        desiredState: 'running',
        observedState: 'off',
        appliedGeneration: 0,
      }),
    ).toBe('recreate');
  });

  it('desired stopped: off/error converged, stopping pending, running/starting stop', () => {
    expect(selectAction({ ...base, desiredState: 'stopped', observedState: 'off' })).toBe(
      'converged',
    );
    expect(selectAction({ ...base, desiredState: 'stopped', observedState: 'error' })).toBe(
      'converged',
    );
    expect(selectAction({ ...base, desiredState: 'stopped', observedState: 'stopping' })).toBe(
      'pending',
    );
    expect(selectAction({ ...base, desiredState: 'stopped', observedState: 'running' })).toBe(
      'stop',
    );
    expect(selectAction({ ...base, desiredState: 'stopped', observedState: 'starting' })).toBe(
      'stop',
    );
  });
});

describe('selectSessionHostAction (the supervision table)', () => {
  it('a live channel is proof regardless of the composition and phase', () => {
    for (const chatComposed of [true, false]) {
      for (const channelState of [
        null,
        'none',
        'connected',
        'connecting',
        'disconnected',
        'unavailable',
        'weird',
      ]) {
        expect(
          selectSessionHostAction({
            channelConnected: true,
            chatComposed,
            hostStart: 'exec',
            channelState,
          }),
        ).toBe('converged');
      }
    }
  });

  it('a non-chat composition is never supervised, whatever the phase', () => {
    // The durable composition gate: terminal-only, a fail-closed seed result
    // and a restore are all `chatComposed: false` and never exec, even if
    // the live catalog would now say chat.
    for (const channelState of [
      null,
      'none',
      'connected',
      'connecting',
      'disconnected',
      'unavailable',
      'weird',
    ]) {
      expect(
        selectSessionHostAction({
          channelConnected: false,
          chatComposed: false,
          hostStart: 'exec',
          channelState,
        }),
      ).toBe('unsupervised');
    }
  });

  it('a composed sandbox spends one grace on an absence, then ensures', () => {
    // NULL (a fresh create/recreate, an intent reset), a dropped channel and
    // an unknown value mean the absence just began: one grace, no exec yet.
    for (const channelState of [null, 'connected', 'weird']) {
      expect(
        selectSessionHostAction({
          channelConnected: false,
          chatComposed: true,
          hostStart: 'exec',
          channelState,
        }),
      ).toBe('grace');
    }
    // `connecting` is only readable once due, i.e. after the grace; a
    // recheck after an ensure is due immediately.
    expect(
      selectSessionHostAction({
        channelConnected: false,
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'connecting',
      }),
    ).toBe('ensure');
    expect(
      selectSessionHostAction({
        channelConnected: false,
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'disconnected',
      }),
    ).toBe('ensure');
    expect(
      selectSessionHostAction({
        channelConnected: false,
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'unavailable',
      }),
    ).toBe('exhausted');
  });

  it('#505: an image-started fresh absence settles; everything else is unchanged', () => {
    const image = (channelState: string | null) =>
      selectSessionHostAction({
        channelConnected: false,
        chatComposed: true,
        hostStart: 'image',
        channelState,
      });
    // Only an exact NULL phase takes the short settle (a fresh composition or
    // an intent reset)...
    expect(image(null)).toBe('settle');
    // ...a DROPPED channel keeps the 20 s grace (the #505 constraint)...
    expect(image('connected')).toBe('grace');
    // ...an unknown phase word stays conservative...
    expect(image('weird')).toBe('grace');
    // ...and the rest of the table is hostStart-independent.
    expect(image('connecting')).toBe('ensure');
    expect(image('disconnected')).toBe('ensure');
    expect(image('unavailable')).toBe('exhausted');
    // An exec composition keeps the pre-#505 grace on a fresh absence.
    expect(
      selectSessionHostAction({
        channelConnected: false,
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      }),
    ).toBe('grace');
  });
});

describe('session host supervision (#373)', () => {
  const A = 'a0000000-0000-4000-8000-000000000001';

  /** A converged, observed-ready row with a recorded composition. `phase` is
   *  the resettable supervision phase (NULL = an absence just began,
   *  `connecting` = grace elapsed / ensure due, `connected` = a prior live
   *  channel that dropped). */
  const runningHarness = (
    phase: string | null = 'connecting',
    chatComposed = true,
    hostStart: SessionHostStart = 'exec',
  ) => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      chatComposed,
      hostStart,
      channelState: phase,
    });
    harness.setPhase(A, 'ready');
    return harness;
  };

  const dueIn = (row: Row | undefined, expected: number) => {
    const delta = (row?.nextAt ?? 0) - Date.now();
    expect(delta).toBeGreaterThanOrEqual(expected - 250);
    expect(delta).toBeLessThanOrEqual(expected + 250);
  };

  it('a fresh chat create waits its grace, then exactly one ensure; a connect suppresses it', async () => {
    // The create recorded the chat composition with a NULL phase: an
    // absence, not "ensure now".
    const harness = runningHarness(null);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    // Inside the grace the row is not due: another tick observes only.
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);

    // Grace elapsed: exactly one ensure, then the recheck.
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.channelState).toBe('disconnected');
    expect(harness.rows.get(A)?.attempts).toBe(1);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_RECHECK_MS);

    // The host connects: no further exec, the budget resets.
    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toHaveLength(1);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.stepCalls).toEqual([]);
  });

  it('a connect inside the fresh-create grace prevents the ensure entirely', async () => {
    const harness = runningHarness(null);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
  });

  it('an ensure-due phase gets one ensure, then the recheck; a connect resets', async () => {
    const harness = runningHarness('connecting');
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.channelState).toBe('disconnected');
    expect(harness.rows.get(A)?.attempts).toBe(1);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_RECHECK_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A, A]);
    expect(harness.rows.get(A)?.attempts).toBe(2);

    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.ensureCalls).toHaveLength(2);
    expect(harness.stepCalls).toEqual([]);
  });

  it('a connected channel is proof: no exec, even with an unknown phase', async () => {
    const harness = runningHarness(null);
    harness.setChannel(A, true);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
  });

  it('a prior connect whose channel dropped enters the grace before one ensure', async () => {
    const harness = runningHarness('connected');
    await harness.loop.tickOnce();
    // The console-restart case: the host is reconnecting on its own.
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    // It reconnects inside the grace: no exec ever happened.
    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.ensureCalls).toEqual([]);
  });

  it('Start on an existing chat sandbox with no live host resumes supervision', async () => {
    // The acceptance regression: the sandbox was chat-composed (its host
    // connected, then died) and is still running. A Start resets only the
    // phase; the durable composition survives, so the next absent-channel
    // tick spends a fresh grace and then ensures — never a false
    // converged/running with no host.
    const harness = runningHarness('connected');
    harness.setDesiredState(A, 'running');
    const reset = harness.rows.get(A);
    expect(reset?.chatComposed).toBe(true);
    expect(reset?.channelState).toBeNull();
    expect(reset?.attempts).toBe(0);

    await harness.loop.tickOnce();
    // The grace, not observe-only and not an exec inside the window.
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.channelState).toBe('disconnected');
    expect(harness.rows.get(A)?.attempts).toBe(1);
    // No lifecycle step ran over the same sandbox.
    expect(harness.stepCalls).toEqual([]);
  });

  it('a terminal-only composition is never exec’d, whatever the live catalog says', async () => {
    // `'none'` is what the create recorded for a terminal-only sandbox; the
    // durable flag is false. Supervision has no catalog input: an admin
    // enabling Chat later cannot change this row — it applies to the next
    // create/recreate.
    const harness = runningHarness('none', false);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('none');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.ensureCalls).toEqual([]);
    dueIn(harness.rows.get(A), RECONCILE_OBSERVE_INTERVAL_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('none');
  });

  it('a composition-less row (restore, refused create) observes only and never execs', async () => {
    const harness = runningHarness(null, false);
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      attempts: 2,
      lastError: 'agent_runtime_failed',
      chatComposed: false,
      channelState: null,
    });
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    // Fail-closed: no composition is invented and no exec is attempted; the
    // non-chat branch records `none` and resets the budget.
    expect(harness.rows.get(A)?.chatComposed).toBe(false);
    expect(harness.rows.get(A)?.channelState).toBe('none');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.rows.get(A)?.lastError).toBeNull();
    dueIn(harness.rows.get(A), RECONCILE_OBSERVE_INTERVAL_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('none');
  });

  it('the bound names the state, stops execs; a Start on the composed row re-arms supervision', async () => {
    const harness = runningHarness('disconnected');
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      attempts: RECONCILE_MAX_ATTEMPTS - 1,
      chatComposed: true,
      channelState: 'disconnected',
    });
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.attempts).toBe(RECONCILE_MAX_ATTEMPTS);
    expect(harness.rows.get(A)?.channelState).toBe('unavailable');
    expect(harness.rows.get(A)?.lastError).toBe(SESSION_CHANNEL_UNAVAILABLE);
    expect(harness.projectionOf(A)).toBe('error');
    dueIn(harness.rows.get(A), RECONCILE_OBSERVE_INTERVAL_MS);

    // Observation-only afterwards: no second exec at the bound.
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toHaveLength(1);
    expect(harness.rows.get(A)?.channelState).toBe('unavailable');
    expect(harness.projectionOf(A)).toBe('error');

    // A Start resets the budget and the phase, but NOT the composition: the
    // same sandbox gets a fresh grace and then an ensure.
    harness.setDesiredState(A, 'running');
    expect(harness.rows.get(A)?.chatComposed).toBe(true);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.ensureCalls).toHaveLength(1);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toHaveLength(2);
    expect(harness.rows.get(A)?.attempts).toBe(1);
  });

  it('a slow provisioning sandbox burns no attempt, preserves the composition and then spends its grace', async () => {
    const harness = makeHarness({ agentIds: [A] });
    // The create recorded the chat composition while the sandbox was still
    // provisioning: transitional observations must preserve both the
    // composition flag and the waiting phase.
    addRow(harness, A, {
      desired: 'running',
      observed: 'starting',
      chatComposed: true,
      channelState: null,
    });
    harness.setPhase(A, 'starting');
    // As many ticks as a 85 s cold pull wants: every one is `pending`.
    for (let i = 0; i < 3; i += 1) {
      harness.due(A);
      await harness.loop.tickOnce();
      expect(harness.rows.get(A)?.observed).toBe('starting');
      expect(harness.rows.get(A)?.attempts).toBe(0);
      expect(harness.rows.get(A)?.chatComposed).toBe(true);
      expect(harness.rows.get(A)?.channelState).toBeNull();
      expect(harness.ensureCalls).toEqual([]);
      dueIn(harness.rows.get(A), RECONCILE_PENDING_INTERVAL_MS);
    }
    // Ready now: the recorded chat composition earns its grace, not an
    // immediate exec.
    harness.setPhase(A, 'ready');
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.attempts).toBe(1);
  });

  it('the host connects during the lease-renew await: no exec, no attempt charge', async () => {
    const harness = runningHarness('disconnected');
    // Renewal #1 is the claim pickup; renewal #2 is the pre-exec fencing
    // renew. The hello lands while that await is in flight.
    harness.control.onRenew = (call) => {
      if (call === 2) {
        harness.setChannel(A, true);
      }
    };
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.rows.get(A)?.lastError).toBeNull();
    dueIn(harness.rows.get(A), RECONCILE_OBSERVE_INTERVAL_MS);
  });

  it('a same-state Start committed before the pre-exec renewal requeues: no exec, no charge, fresh grace', async () => {
    const harness = runningHarness('disconnected');
    // The Start commits between the claim read and the pre-exec renewal: the
    // claimed `ensure` belongs to the old intent (phase `disconnected`).
    harness.control.afterClaim = () => {
      harness.setDesiredState(A, 'running');
    };
    await harness.loop.tickOnce();
    harness.control.afterClaim = undefined;
    // The pre-exec re-read saw the bumped intent marker and the reset phase:
    // no exec, nothing charged, and the finish kept the reset.
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.rows.get(A)?.chatComposed).toBe(true);
    expect(harness.rows.get(A)?.channelState).toBeNull();
    expect(harness.rows.get(A)?.lastError).toBeNull();
    expect(harness.projectionOf(A)).toBe('running');

    // The requeued row is due now and the next tick spends the FRESH grace,
    // not the old intent's ensure.
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.attempts).toBe(1);
  });

  it('a same-state Start during an in-flight ensure keeps its reset (attempts 0, NULL phase, fresh due)', async () => {
    const harness = runningHarness('disconnected');
    harness.control.ensureGate = deferred();
    const pending = harness.loop.tickOnce();
    await vi.waitFor(() => expect(harness.ensureCalls).toEqual([A]));
    // Start on an already-running agent: desired_state stays `running`, the
    // generation does not move and attempts are already 0 — only the intent
    // marker, the reset phase/due time and the composition-preserving budget
    // move.
    harness.setDesiredState(A, 'running');
    harness.control.ensureGate.resolve();
    await pending;
    const row = harness.rows.get(A);
    // The stale finish (attempt 1, `disconnected`, +10 s) must not undo the
    // reset.
    expect(row).toMatchObject({
      attempts: 0,
      chatComposed: true,
      channelState: null,
      lastError: null,
    });
    expect((row?.nextAt ?? Number.POSITIVE_INFINITY) - Date.now()).toBeLessThanOrEqual(0);
    expect(harness.projectionOf(A)).toBe('running');

    // The reset is not observe-only: the next tick starts the grace.
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    expect(harness.ensureCalls).toHaveLength(1);
  });

  it('a sandbox gone during the ensure burns nothing and returns to the lifecycle step', async () => {
    const harness = runningHarness('disconnected');
    harness.control.ensureResult = 'absent';
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.observed).toBe('off');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.rows.get(A)?.chatComposed).toBe(true);
    expect(harness.rows.get(A)?.channelState).toBeNull();
    expect(harness.rows.get(A)?.lastError).toBeNull();
    dueIn(harness.rows.get(A), RECONCILE_PENDING_INTERVAL_MS);
  });

  it('an exec failure is recorded as a code, never as text', async () => {
    const harness = runningHarness('disconnected');
    harness.control.ensureResult = 'failed';
    harness.control.ensureError = new AgentRuntimeError('agent_runtime_failed');
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.attempts).toBe(1);
    expect(harness.rows.get(A)?.lastError).toBe('agent_runtime_failed');
    expect(harness.rows.get(A)?.channelState).toBe('disconnected');
    const line = harness.logs.find((entry) => entry.includes('session host ensure failed'));
    expect(line).toContain(A);
    expect(line).toContain('agent_runtime_failed');
    // Invariant 3: the fixed message text never reaches a log line.
    expect(line).not.toContain('the agent runtime operation failed');
  });

  it('aborts a stop whose intent flipped back to running, keeps the socket and drains (#374 fix r10)', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'stopped', observed: 'running' });
    harness.setPhase(A, 'ready');
    harness.setChannel(A, true);
    // The message wake commits while the claim observes: the intent flips
    // back to running before the step would dispatch its gateway stop.
    harness.control.onRenew = () => {
      harness.setDesiredState(A, 'running');
    };
    await harness.loop.tickOnce();
    // No stop was dispatched and no attempt burned: the running sandbox
    // (and its session host socket) is kept, and the prompts the `stopping`
    // projection held back go out through the channel's ordered walk.
    expect(harness.stepCalls).toEqual([]);
    expect(harness.rows.get(A)?.desired).toBe('running');
    expect(harness.rows.get(A)?.observed).toBe('running');
    expect(harness.finishCalls.at(-1)?.outcome.attempts).toBe('keep');
    expect(harness.drainRequests).toEqual([A]);
    expect(harness.logs.some((line) => line.includes('stop aborted'))).toBe(true);
  });

  it('lifecycle steps still win: stop and recreate never reach supervision', async () => {
    const stopping = makeHarness({ agentIds: [A] });
    addRow(stopping, A, {
      desired: 'stopped',
      observed: 'running',
      chatComposed: true,
      channelState: 'connected',
    });
    stopping.setPhase(A, 'ready');
    await stopping.loop.tickOnce();
    expect(stopping.stepCalls).toEqual([{ op: 'stop', agentId: A }]);
    expect(stopping.ensureCalls).toEqual([]);
    // A stop has no channel to keep: the phase is cleared, the composition
    // (the sandbox's own property) survives.
    expect(stopping.rows.get(A)?.channelState).toBeNull();
    expect(stopping.rows.get(A)?.chatComposed).toBe(true);

    const recreating = makeHarness({ agents: [makeAgent({ id: A, generation: 2 })] });
    addRow(recreating, A, {
      desired: 'running',
      observed: 'running',
      applied: 1,
      generation: 2,
      chatComposed: true,
      channelState: 'connected',
    });
    recreating.setPhase(A, 'ready');
    await recreating.loop.tickOnce();
    expect(recreating.stepCalls).toEqual([{ op: 'recreate', agentId: A }]);
    expect(recreating.ensureCalls).toEqual([]);
    // The step does not clobber the phase; the create inside the real step
    // writes the new composition.
    expect(recreating.rows.get(A)?.channelState).toBe('connected');
  });

  // #505 — the image start: a fresh composition on an image-started sandbox
  // spends the short settle (no exec), and one fallback ensure runs at its
  // due time only. A dropped channel and an exec composition keep the 20 s
  // grace (the constraint).
  it('#505: an image-started fresh composition settles 5 s, then one fallback ensure', async () => {
    const harness = runningHarness(null, true, 'image');
    // The seam carries the compiled 5 s (the production default).
    const loop = harness.newLoop({ imageHostSettleMs: RECONCILE_IMAGE_HOST_SETTLE_MS });
    await loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    expect(harness.rows.get(A)?.attempts).toBe(0);
    expect(harness.rows.get(A)?.lastError).toBeNull();
    dueIn(harness.rows.get(A), RECONCILE_IMAGE_HOST_SETTLE_MS);

    // Not due before the settle elapses: an observe-only tick.
    await loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);

    // Settle elapsed with no hello: exactly one ensure — the fallback — and
    // the ordinary recheck phase.
    harness.due(A);
    await loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.channelState).toBe('disconnected');
    expect(harness.rows.get(A)?.attempts).toBe(1);
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_RECHECK_MS);
  });

  it('#505: a connect inside the image settle prevents the ensure entirely', async () => {
    const harness = runningHarness(null, true, 'image');
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_IMAGE_HOST_SETTLE_MS);

    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
    expect(harness.rows.get(A)?.attempts).toBe(0);
  });

  it('#505: a DROPPED channel keeps the 20 s grace on an image-started sandbox', async () => {
    const harness = runningHarness('connected', true, 'image');
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);

    harness.setChannel(A, true);
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
  });

  it('#505: an exec composition keeps the 20 s grace on a fresh absence', async () => {
    const harness = runningHarness(null, true, 'exec');
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
    expect(harness.rows.get(A)?.channelState).toBe('connecting');
    dueIn(harness.rows.get(A), RECONCILE_CHANNEL_GRACE_MS);
  });

  it('the projection: attempts 8 is error; the same code alone is not', () => {
    const base = {
      desiredState: 'running' as const,
      observedState: 'running' as const,
      appliedGeneration: 1,
      generation: 1,
    };
    expect(projectAgentStatus({ ...base, attempts: RECONCILE_MAX_ATTEMPTS })).toBe('error');
    expect(projectAgentStatus({ ...base, attempts: RECONCILE_MAX_ATTEMPTS - 1 })).toBe('running');
  });
});

describe('reconciler loop (unit)', () => {
  const A = 'a0000000-0000-4000-8000-000000000001';
  const B = 'b0000000-0000-4000-8000-000000000002';

  it('seed: existing agents get desired=observed from one sweep; a converged tick never mutates', async () => {
    const harness = makeHarness({ agentIds: [A, B] });
    harness.setPhase(A, 'ready');
    harness.setPhase(B, 'absent');
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.rows.get(A)).toMatchObject({
      desired: 'running',
      observed: 'running',
      applied: 1,
    });
    expect(harness.rows.get(B)).toMatchObject({
      desired: 'stopped',
      observed: 'off',
      applied: 1,
    });
    // The seed's first tick already claimed and observed both: zero steps.
    expect(harness.stepCalls).toEqual([]);
    // A second tick re-observes (a read) and still takes no step.
    harness.due(A);
    harness.due(B);
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([]);
    expect(harness.logs.some((line) => line.startsWith('reconciler: seeded 2 agents'))).toBe(true);
  });

  it('seed: a failed sweep blocks claims and the next tick retries it', async () => {
    const harness = makeHarness({ agentIds: [A], seedStatusMapThrows: true });
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toEqual([]);
    expect(harness.stats.claims).toBe(0);
    expect(harness.logs.some((line) => line.includes('seed sweep failed'))).toBe(true);

    // The gateway is back on the next poll: the seed runs, and the same
    // tick claims the seeded row (desired = observed = off, converged).
    harness.control.failSeedSweep = false;
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.rows.get(A)).toMatchObject({
      desired: 'stopped',
      observed: 'off',
      applied: 1,
      attempts: 0,
    });
    expect(harness.stats.claims).toBe(1);
    expect(harness.logs.some((line) => line.startsWith('reconciler: seeded 1 agents'))).toBe(true);
  });

  it('seed: a failed sweep plus a later intent row does not end the seed; the next successful tick fills the rest', async () => {
    const harness = makeHarness({ agentIds: [A, B], seedStatusMapThrows: true });
    await harness.loop.tickOnce();
    expect(harness.rows.size).toBe(0);
    // A successful Stop on A while the gateway is still down inserts one
    // runtime row — the old `count() > 0` shortcut would now declare the
    // upgrade seeded and never touch B.
    addRow(harness, A, { desired: 'stopped', observed: 'off' });
    harness.control.failSeedSweep = false;
    harness.setPhase(B, 'ready');
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.seedCalls[0]?.map((row) => row.agentId)).toEqual([A, B]);
    // A keeps the row its intent wrote; B got the sweep's baseline.
    expect(harness.rows.get(A)).toMatchObject({ desired: 'stopped', observed: 'off' });
    expect(harness.rows.get(B)).toMatchObject({
      desired: 'running',
      observed: 'running',
      applied: 1,
    });
    expect(harness.logs.some((line) => line.startsWith('reconciler: seeded 1 agents'))).toBe(true);
  });

  it('seed: the durable marker stops reseeding for a later process; new agents stay with their intents', async () => {
    const harness = makeHarness({ agentIds: [A] });
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    // An agent created after the marker is not a legacy agent: its desired
    // state comes from its own intent path, and the seed must not re-sweep.
    const C = 'c0000000-0000-4000-8000-000000000003';
    harness.addAgent(makeAgent({ id: C }));
    const restarted = harness.newLoop();
    await restarted.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.rows.has(C)).toBe(false);
  });

  it('seed: a running chat agent without a runtime row records its catalog composition and gets grace, then one ensure', async () => {
    // The #373 upgrade gap: an ocbox agent created with Chat before M26 has
    // no runtime row; the seed must record the composition it was built
    // under, or Start shows Running with no host and no named error.
    const harness = makeHarness({
      agents: [makeAgent({ id: A, harness: 'ocbox' })],
      harnesses: [catalogEntry('ocbox', CHAT_DECLARATION)],
    });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.seedCalls[0]?.[0]?.chatComposed).toBe(true);
    expect(harness.rows.get(A)).toMatchObject({
      desired: 'running',
      observed: 'running',
      chatComposed: true,
      // The seed writes a NULL phase; the first supervision spends a grace.
      channelState: 'connecting',
    });
    expect(harness.ensureCalls).toEqual([]);

    // No host process survived the upgrade: after the grace, one ensure.
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([A]);
    expect(harness.rows.get(A)?.attempts).toBe(1);
    expect(harness.stepCalls).toEqual([]);
  });

  it('seed: a terminal-only catalog row seeds non-chat and is never exec’d', async () => {
    const harness = makeHarness({
      agentIds: [A],
      harnesses: [catalogEntry('ccbox')],
    });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.seedCalls[0]?.[0]?.chatComposed).toBe(false);
    expect(harness.rows.get(A)).toMatchObject({ chatComposed: false, channelState: 'none' });
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.ensureCalls).toEqual([]);
  });

  it('seed: a missing or disabled catalog row fails closed', async () => {
    const catalog: HarnessCatalogEntry[] = [
      catalogEntry('ocbox', { ...CHAT_DECLARATION, enabled: false }),
    ];
    const harness = makeHarness({
      agents: [
        // A disabled row: the sandbox's composition is not trustworthy.
        makeAgent({ id: A, harness: 'ocbox' }),
        // No row at all (a legacy catalog gap).
        makeAgent({ id: B, harness: 'cxbox' }),
      ],
      harnesses: catalog,
    });
    harness.setPhase(A, 'ready');
    harness.setPhase(B, 'ready');
    await harness.loop.tickOnce();
    expect(harness.seedCalls[0]?.map((row) => row.chatComposed)).toEqual([false, false]);
    expect(harness.rows.get(A)?.chatComposed).toBe(false);
    expect(harness.rows.get(B)?.chatComposed).toBe(false);

    // A later catalog edit (chat enabled) does not reach a seeded row either:
    // it applies to the next create/recreate.
    catalog[0] = catalogEntry('ocbox', CHAT_DECLARATION);
    catalog.push(catalogEntry('cxbox', CHAT_DECLARATION));
    harness.due(A);
    harness.due(B);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.chatComposed).toBe(false);
    expect(harness.rows.get(B)?.chatComposed).toBe(false);
    expect(harness.ensureCalls).toEqual([]);
  });

  it('seed: a catalog edit after the upgrade never rewrites the seeded composition', async () => {
    const catalog: HarnessCatalogEntry[] = [catalogEntry('ocbox', CHAT_DECLARATION)];
    const harness = makeHarness({
      agents: [makeAgent({ id: A, harness: 'ocbox' })],
      harnesses: catalog,
    });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.chatComposed).toBe(true);

    // The admin disables the row afterwards: the durable record is what the
    // sandbox was composed under, and supervision never reads the catalog.
    catalog[0] = catalogEntry('ocbox', { ...CHAT_DECLARATION, enabled: false });
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.seedCalls).toHaveLength(1);
    expect(harness.rows.get(A)?.chatComposed).toBe(true);
    expect(harness.ensureCalls).toEqual([A]);

    // Only the next accepted create/recreate records a new composition.
    harness.setComposition(A, false, 'none');
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.chatComposed).toBe(false);
    expect(harness.ensureCalls).toHaveLength(1);
  });

  it('the lease TTL covers the whole supported step envelope without a heartbeat', async () => {
    // The supported worst case is a chat-declared recreate plus its
    // finishClaim write: both delete legs (the 80 s loader maximum for the
    // admission, the ceil for waitDeleted), seven create-class deadlines
    // (two createAgentSandbox calls — the D5 stale-replay one included —
    // with the facade's bump-once retry each, the profile update/import and
    // createProvider's collision retry), six read-class calls (two sandbox
    // reads, the rotation's two provider deletes, the cleanup's provider +
    // profile delete), the paginated listPlatformProfiles at one deadline
    // per page up to its 100-page cap, the awaited ConfigMap GET, 19
    // database statements priced by both the server statement timer and the
    // client query timer (the 15 step statements INCLUDING the two #373
    // composition writes, plus finishClaim's four), 16 pool checkouts, and
    // the fixed slack.
    expect(RECONCILE_STEP_CREATE_RPC_CALLS).toBe(7);
    expect(RECONCILE_STEP_READ_RPC_CALLS).toBe(6);
    expect(RECONCILE_STEP_DB_STATEMENTS).toBe(19);
    expect(RECONCILE_STEP_DB_CHECKOUTS).toBe(16);
    expect(RECONCILE_STEP_ENVELOPE_MS).toBe(
      80_000 +
        80_000 +
        RECONCILE_STEP_CREATE_RPC_CALLS * 30_000 +
        (100 + RECONCILE_STEP_READ_RPC_CALLS) * 15_000 +
        // #401 — the pod-reap create retries and the claim's Bound wait.
        podReapRetryCreateRpcCalls(80_000) * 30_000 +
        60_000 +
        1_000 +
        10_000 +
        RECONCILE_STEP_SHARED_ENV_READ_MS +
        RECONCILE_STEP_DB_STATEMENTS * (10_000 + 30_000) +
        RECONCILE_STEP_DB_CHECKOUTS * 10_000 +
        RECONCILE_STEP_SLACK_MS,
    );
    expect(RECONCILE_STEP_ENVELOPE_MS).toBe(3_561_000);
    // The next whole minute strictly above it: a supported step cannot
    // outlive this lease without any renewal, and the crash window is it.
    expect(RECONCILE_LEASE_TTL_MS).toBe(3_600_000);
    expect(RECONCILE_LEASE_TTL_MS).toBeGreaterThan(RECONCILE_STEP_ENVELOPE_MS);
    // The derivation scales with the deployment's configured create bound —
    // both the fixed create chain and the #401 pod-reap retries use it.
    const raisedCreate = deriveReconcileLeaseTtlMs({
      ...RECONCILE_STEP_BOUNDS_FALLBACK,
      rpcCreateTimeoutMs: 240_000,
    });
    expect(raisedCreate).toBe(8_820_000); // 7 + 18 create RPCs at 240 000
    expect(raisedCreate).toBeGreaterThan(RECONCILE_LEASE_TTL_MS);
  });

  it('the priced statement/checkout totals enumerate every counted site', () => {
    // #373 r4 — the derivation is only as honest as its enumeration: each
    // entry names one awaited database statement on the supported worst-case
    // step, and each statement checks out its own pool client. Adding a
    // write to the path means adding it here and bumping
    // RECONCILE_STEP_DB_* — the length assertion below makes a mismatched
    // total (a bumped constant with an unlisted write, or the reverse)
    // fail instead of silently underpricing the lease.
    const stepStatements = [
      'getAgentWithShares (recreate fresh row)',
      'store.getConfig (create composition)',
      'store.getConfig (applied-marker staleness re-read)',
      'getHarness (catalog row)',
      'listSharedProviders',
      'resolveCeiling (cold load)',
      'resolveCeiling (cold-load invalidate re-read)',
      'listApprovedNetworkRules',
      'getPolicyOverride',
      'listCredentialProviders',
      'channel key read',
      'channel key upsert',
      'runtimeStore.markCompositionUnknown (#373 pre-create marker)',
      'runtimeStore.setComposition (#373 accepted-composition record)',
      'store.markConfigApplied',
    ];
    const finishClaimStatements = [
      'finishClaim BEGIN',
      'finishClaim SELECT (row lock + intent re-read)',
      'finishClaim UPDATE',
      'finishClaim COMMIT',
    ];
    expect(stepStatements).toHaveLength(15);
    expect(RECONCILE_STEP_DB_STATEMENTS).toBe(stepStatements.length + finishClaimStatements.length);
    // finishClaim's four statements share its single connect(); every step
    // statement waits on a checkout of its own.
    expect(RECONCILE_STEP_DB_CHECKOUTS).toBe(stepStatements.length + 1);
  });

  it('the derived TTL exceeds the envelope at every supported config bound', () => {
    // The config loaders bound only the delete timeout (1–80 s); the RPC and
    // database loaders accept any positive integer, so the table covers the
    // compiled defaults, the documented loader maximum, the acceptance
    // counterexample (raised 120 s database deadlines under 1 s RPC bounds)
    // and a large accepted value for every knob. The derivation must stay
    // strictly above each envelope: that is the no-takeover guarantee.
    const rows: Array<{ name: string; bounds: ReconcileStepBounds }> = [
      {
        name: 'compiled defaults',
        bounds: {
          deleteTimeoutMs: 45_000,
          rpcTimeoutMs: 15_000,
          rpcCreateTimeoutMs: 30_000,
          bindTimeoutMs: 60_000,
          dbStatementTimeoutMs: 10_000,
          dbQueryTimeoutMs: 30_000,
          dbConnectTimeoutMs: 10_000,
        },
      },
      {
        name: 'delete loader maximum at the compiled RPC/DB defaults',
        bounds: RECONCILE_STEP_BOUNDS_FALLBACK,
      },
      {
        name: 'acceptance counterexample: 1 s RPC bounds, 120 s DB bounds',
        bounds: {
          deleteTimeoutMs: 1_000,
          rpcTimeoutMs: 1_000,
          rpcCreateTimeoutMs: 1_000,
          bindTimeoutMs: 60_000,
          dbStatementTimeoutMs: 120_000,
          dbQueryTimeoutMs: 120_000,
          dbConnectTimeoutMs: 10_000,
        },
      },
      {
        name: 'every knob at a large accepted value',
        bounds: {
          deleteTimeoutMs: 80_000,
          rpcTimeoutMs: 240_000,
          rpcCreateTimeoutMs: 240_000,
          bindTimeoutMs: 240_000,
          dbStatementTimeoutMs: 120_000,
          dbQueryTimeoutMs: 120_000,
          dbConnectTimeoutMs: 60_000,
        },
      },
    ];
    for (const { name, bounds } of rows) {
      const envelope = reconcileStepEnvelopeMs(bounds);
      const ttl = deriveReconcileLeaseTtlMs(bounds);
      expect(ttl, name).toBeGreaterThan(envelope);
      // Whole minutes, with at most the one documented slack minute added
      // above the envelope (which already prices a minute of slack).
      expect(ttl % 60_000, name).toBe(0);
      expect(ttl - envelope, name).toBeGreaterThan(0);
      expect(ttl - envelope, name).toBeLessThanOrEqual(60_000);
    }
    // Every configurable field enters the sum with its own coefficient and
    // call count — a deadline added to the path cannot be silently omitted.
    const base = reconcileStepEnvelopeMs(rows[0]?.bounds as ReconcileStepBounds);
    const defaults = rows[0]?.bounds as ReconcileStepBounds;
    expect(reconcileStepEnvelopeMs({ ...defaults, dbStatementTimeoutMs: 120_000 })).toBe(
      base + RECONCILE_STEP_DB_STATEMENTS * (120_000 - 10_000),
    );
    expect(reconcileStepEnvelopeMs({ ...defaults, dbQueryTimeoutMs: 120_000 })).toBe(
      base + RECONCILE_STEP_DB_STATEMENTS * (120_000 - 30_000),
    );
    expect(reconcileStepEnvelopeMs({ ...defaults, dbConnectTimeoutMs: 60_000 })).toBe(
      base + RECONCILE_STEP_DB_CHECKOUTS * (60_000 - 10_000),
    );
    expect(reconcileStepEnvelopeMs({ ...defaults, rpcTimeoutMs: 240_000 })).toBe(
      base + (RECONCILE_STEP_READ_RPC_CALLS + 100) * (240_000 - 15_000),
    );
    expect(reconcileStepEnvelopeMs({ ...defaults, rpcCreateTimeoutMs: 240_000 })).toBe(
      base +
        (RECONCILE_STEP_CREATE_RPC_CALLS + podReapRetryCreateRpcCalls(45_000)) * (240_000 - 30_000),
    );
    // #401 — the bind wait is its own priced deadline.
    expect(reconcileStepEnvelopeMs({ ...defaults, bindTimeoutMs: 240_000 })).toBe(
      base + (240_000 - 60_000),
    );
    // The wait leg rounds up to the SDK's whole seconds; #401's pod-reap
    // retries also scale with the delete deadline.
    expect(reconcileStepEnvelopeMs({ ...defaults, deleteTimeoutMs: 80_000 })).toBe(
      base +
        (80_000 + 80_000) -
        (45_000 + 45_000) +
        (podReapRetryCreateRpcCalls(80_000) - podReapRetryCreateRpcCalls(45_000)) * 30_000,
    );
    expect(reconcileStepEnvelopeMs({ ...defaults, deleteTimeoutMs: 45_500 })).toBe(
      base +
        (45_500 + 46_000) -
        (45_000 + 45_000) +
        (podReapRetryCreateRpcCalls(45_500) - podReapRetryCreateRpcCalls(45_000)) * 30_000,
    );
    // The acceptance counterexample: 4 980 000 ms envelope → 5 040 000 ms,
    // far above the superseded three-minute window.
    const counterexample = rows[2]?.bounds as ReconcileStepBounds;
    expect(reconcileStepEnvelopeMs(counterexample)).toBe(4_980_000);
    expect(deriveReconcileLeaseTtlMs(counterexample)).toBe(5_040_000);
  });

  it('the compiled fallback prices the loaders’ compiled defaults and delete maximum', () => {
    // index.ts builds the same bounds object from the loaded config; this
    // pins the fallback to the loader values so a default change cannot
    // leave a loop built without them underpriced.
    const db = loadDatabaseConfig({ DATABASE_URL: 'postgresql://u:p@db:5432/app' });
    const runtime = loadAgentRuntimeConfig({ AGENT_SANDBOX_DELETE_TIMEOUT_MS: '80000' });
    expect(RECONCILE_STEP_BOUNDS_FALLBACK).toEqual({
      deleteTimeoutMs: runtime.deleteTimeoutMs,
      rpcTimeoutMs: 15_000, // GATEWAY_RPC_TIMEOUT_MS compiled default
      rpcCreateTimeoutMs: 30_000, // GATEWAY_RPC_CREATE_TIMEOUT_MS compiled default
      bindTimeoutMs: loadAgentVolumeConfig({}).bindTimeoutMs,
      dbStatementTimeoutMs: db.statementTimeoutMs,
      dbQueryTimeoutMs: db.queryTimeoutMs,
      dbConnectTimeoutMs: db.connectTimeoutMs,
    });
    expect(loadAgentRuntimeConfig({}).deleteTimeoutMs).toBe(45_000);
    expect(loadAgentVolumeConfig({}).bindTimeoutMs).toBe(60_000);
  });

  it('a URL statement_timeout/query_timeout cannot raise the derived lease', () => {
    // pg parses URI parameters over explicit options; the loader drops the
    // two deadline parameters, so the values passed into the derivation (and
    // therefore the TTL) are the env values, not the URL's. The db-connection
    // test constructs a real pg Client and proves those are the effective
    // pool timers.
    const hostile = loadDatabaseConfig({
      DATABASE_URL: 'postgresql://u:p@db:5432/app?statement_timeout=120000&query_timeout=120000',
      DATABASE_STATEMENT_TIMEOUT_MS: '1000',
      DATABASE_QUERY_TIMEOUT_MS: '1000',
    });
    expect(hostile.statementTimeoutMs).toBe(1000);
    expect(hostile.queryTimeoutMs).toBe(1000);
    const priced = deriveReconcileLeaseTtlMs({
      ...RECONCILE_STEP_BOUNDS_FALLBACK,
      dbStatementTimeoutMs: hostile.statementTimeoutMs,
      dbQueryTimeoutMs: hostile.queryTimeoutMs,
    });
    expect(priced).toBe(
      deriveReconcileLeaseTtlMs({
        ...RECONCILE_STEP_BOUNDS_FALLBACK,
        dbStatementTimeoutMs: 1000,
        dbQueryTimeoutMs: 1000,
      }),
    );
    // The superseded behavior (pricing the URL's 120 s) would be far larger.
    expect(priced).toBeLessThan(
      deriveReconcileLeaseTtlMs({
        ...RECONCILE_STEP_BOUNDS_FALLBACK,
        dbStatementTimeoutMs: 120_000,
        dbQueryTimeoutMs: 120_000,
      }),
    );
  });

  it('a claimed step renews twice and settles without a heartbeat', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.setPhase(A, 'absent');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'start', agentId: A }]);
    // One renew when the claimed row is picked up, one immediately before
    // the destructive step; an instant step settles before a heartbeat fires.
    expect(harness.renewCount()).toBe(2);
    expect(harness.events).toEqual(['seed', 'idle', 'claim', 'renew', 'renew', 'step:start']);
  });

  it('the heartbeat renews a step that outlives the TTL and stops when it settles', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({ agentIds: [A], leaseTtlMs: 60 });
      addRow(harness, A, { desired: 'running', observed: 'off' });
      harness.setPhase(A, 'absent');
      harness.control.stepGate = deferred();
      const tick = harness.loop.tickOnce();
      // Flush the claim/observe chain without advancing a timer: the two
      // fencing renews ran and the gated step is in flight.
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.stepCalls).toHaveLength(1);
      // Three heartbeat renews (TTL/3 = 20 ms) while the step outlives the
      // whole TTL.
      await vi.advanceTimersByTimeAsync(60);
      expect(harness.renewCount()).toBeGreaterThanOrEqual(5);
      harness.control.stepGate.resolve();
      await tick;
      expect(harness.finishCalls).toHaveLength(1);
      expect(harness.finishCalls[0]?.outcome.attempts).toBe('reset');
      // Settled: the heartbeat is released and no renewal lands afterwards.
      const settled = harness.renewCount();
      await vi.advanceTimersByTimeAsync(200);
      expect(harness.renewCount()).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a heartbeat renewal that loses the lease abandons the step outcome', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({ agentIds: [A], leaseTtlMs: 60 });
      addRow(harness, A, { desired: 'running', observed: 'off' });
      harness.setPhase(A, 'absent');
      harness.control.stepGate = deferred();
      // Claim pickup and the pre-step fencing renew succeed; the first
      // heartbeat renew (call 3) finds the row stolen.
      harness.control.renewResult = () => harness.renewCount() !== 3;
      const tick = harness.loop.tickOnce();
      await vi.advanceTimersByTimeAsync(21);
      expect(harness.renewCount()).toBe(3);
      // The step itself succeeds after the lease was lost: its outcome must
      // still not be recorded — the row may belong to the next claimer.
      harness.control.stepGate.resolve();
      await tick;
      expect(harness.stepCalls).toHaveLength(1);
      expect(harness.finishCalls).toEqual([]);
      const row = harness.rows.get(A);
      expect(row?.holder).toBe('test-holder'); // left leased until it expires
      expect(row?.observed).toBe('off'); // the step's observation was not applied
      expect(
        harness.logs.some(
          (line) => line.includes('lease renewal failed') && line.includes('(lease_lost)'),
        ),
      ).toBe(true);
      const after = harness.renewCount();
      await vi.advanceTimersByTimeAsync(200);
      expect(harness.renewCount()).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a heartbeat DB error also abandons the step outcome instead of recording a failure', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({
        agentIds: [A],
        leaseTtlMs: 60,
        stepError: new AgentRuntimeError('agent_runtime_failed'),
      });
      addRow(harness, A, { desired: 'running', observed: 'off' });
      harness.setPhase(A, 'absent');
      harness.control.stepGate = deferred();
      harness.control.renewError = { onCall: 3, error: new Error('connection reset') };
      const tick = harness.loop.tickOnce();
      await vi.advanceTimersByTimeAsync(21);
      expect(harness.renewCount()).toBe(3);
      harness.control.stepGate.resolve();
      await tick;
      // Neither the success nor the failure budget is written: no finish
      // call, attempts stay 0.
      expect(harness.finishCalls).toEqual([]);
      expect(harness.rows.get(A)?.attempts).toBe(0);
      expect(
        harness.logs.some(
          (line) => line.includes('lease renewal failed') && line.includes('(unexpected_error)'),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed renewal cannot let a second loop claim the step before its own deadline', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({ agentIds: [A], leaseTtlMs: RECONCILE_LEASE_TTL_MS });
      addRow(harness, A, { desired: 'running', observed: 'off' });
      harness.setPhase(A, 'absent');
      harness.control.stepGate = deferred();
      // Claim pickup and the pre-step fencing renew succeed; the first
      // heartbeat beat (TTL/3) throws a transient DB error, and no renewal
      // lands for the rest of the step.
      harness.control.renewError = { onCall: 3, error: new Error('connection reset') };
      const tick = harness.loop.tickOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.stepCalls).toHaveLength(1);
      const firstBeat = Math.floor(RECONCILE_LEASE_TTL_MS / 3);
      // The failed beat happens INSIDE the step's own envelope.
      expect(firstBeat).toBeLessThan(RECONCILE_STEP_ENVELOPE_MS);
      await vi.advanceTimersByTimeAsync(firstBeat + 1);
      expect(harness.renewCount()).toBe(3);
      // Run the step to its own deadline — longer than the superseded fixed
      // 360 s lease — and let a second loop try to claim.
      await vi.advanceTimersByTimeAsync(RECONCILE_STEP_ENVELOPE_MS - firstBeat - 1);
      expect(RECONCILE_STEP_ENVELOPE_MS).toBeGreaterThan(360_000);
      const second = harness.newLoop();
      await second.tickOnce();
      expect(harness.observeCalls).toHaveLength(1);
      expect(harness.stepCalls).toHaveLength(1);
      // The step settles after its renewal was lost: the outcome is
      // discarded and the row stays fenced until the lease expires.
      harness.control.stepGate.resolve();
      await tick;
      expect(harness.finishCalls).toEqual([]);
      expect(
        harness.logs.some(
          (line) => line.includes('lease renewal failed') && line.includes('(unexpected_error)'),
        ),
      ).toBe(true);
      await second.tickOnce();
      expect(harness.stepCalls).toHaveLength(1);
      // Only past the TTL (envelope + slack) may another loop act on it.
      await vi.advanceTimersByTimeAsync(RECONCILE_LEASE_TTL_MS - RECONCILE_STEP_ENVELOPE_MS + 1);
      await second.tickOnce();
      expect(harness.stepCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lease lost between observation and the step is fenced out of the step', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.setPhase(A, 'absent');
    harness.control.renewResult = () => harness.renewCount() === 1;
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([]);
    expect(harness.logs.some((line) => line.includes('before step'))).toBe(true);
  });

  it('a recreate bumped between claim and step applies once; the next tick does not replace again', async () => {
    const harness = makeHarness({ agents: [makeAgent({ id: A, generation: 1 })] });
    addRow(harness, A, { desired: 'running', observed: 'running', applied: 1, generation: 1 });
    harness.setPhase(A, 'ready');
    // The only route intent (a recreate) commits after the claim selected
    // generation 1 but before the worker's fresh read: the step runs at 2.
    harness.control.afterClaim = () => {
      harness.control.afterClaim = undefined;
      harness.bumpGeneration(A);
    };
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'recreate', agentId: A }]);
    expect(harness.rows.get(A)).toMatchObject({
      desired: 'running',
      observed: 'starting',
      generation: 2,
      applied: 2,
    });

    // The replacement is starting at the generation the step applied: the
    // next tick re-enters the start step for the claim recheck (#401), never
    // a second delete-and-create of it.
    harness.setPhase(A, 'starting');
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([
      { op: 'recreate', agentId: A },
      { op: 'start', agentId: A },
    ]);
    expect(harness.rows.get(A)?.applied).toBe(2);
  });

  it('desired running / observed off -> one start, observed starting; then running without a second call', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.setPhase(A, 'absent');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'start', agentId: A }]);
    expect(harness.rows.get(A)?.observed).toBe('starting');
    expect(harness.projectionOf(A)).toBe('starting');

    harness.setPhase(A, 'ready');
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'start', agentId: A }]);
    expect(harness.rows.get(A)?.observed).toBe('running');
    expect(harness.projectionOf(A)).toBe('running');
  });

  it('desired running / observed starting -> one start (the claim recheck), never a silent pending', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'starting' });
    harness.setPhase(A, 'starting');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'start', agentId: A }]);
    expect(harness.rows.get(A)?.observed).toBe('starting');
  });

  // #585 — the completion line. A terminal-only sandbox's start completes at
  // the observed running transition; a chat sandbox's at the connected
  // supervision tick below, carrying the registry's hello stamp.
  it('#585: a terminal-only start logs one running line and clears the intent', async () => {
    const harness = makeHarness({ agentIds: [A] });
    const intentAt = new Date(Date.now() - 2_000);
    addRow(harness, A, {
      desired: 'running',
      observed: 'off',
      startIntentAt: intentAt,
      startIntentTrigger: 'manual',
      startAcceptedAt: new Date(Date.now() - 1_000),
    });
    harness.setPhase(A, 'absent');
    await harness.loop.tickOnce();
    expect(harness.timingLogs.filter((line) => line.msg === 'agent start timing')).toHaveLength(0);

    harness.setPhase(A, 'ready');
    harness.due(A);
    await harness.loop.tickOnce();

    const lines = harness.timingLogs.filter((line) => line.msg === 'agent start timing');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({
      agentId: A,
      harness: 'ccbox',
      trigger: 'manual',
      outcome: 'running',
    });
    expect(typeof lines[0]?.fields.requestToRunningMs).toBe('number');
    expect(harness.runtimeStore.clearStartIntent).toHaveBeenCalledWith(A);
  });

  it('#585: a chat start emits one channel line at the connected tick, with phases', async () => {
    const harness = makeHarness({ agentIds: [A] });
    const intentAt = new Date(Date.now() - 3_000);
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      chatComposed: true,
      hostStart: 'image',
      channelState: null,
      startIntentAt: intentAt,
      startIntentTrigger: 'manual',
      startAcceptedAt: new Date(Date.now() - 2_000),
      runningSince: new Date(Date.now() - 1_000),
    });
    harness.setPhase(A, 'ready');
    harness.setChannel(A, true);
    await harness.loop.tickOnce();

    const lines = harness.timingLogs.filter((line) => line.msg === 'agent start timing');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({
      agentId: A,
      harness: 'ccbox',
      trigger: 'manual',
      outcome: 'channel',
    });
    expect(typeof lines[0]?.fields.intentToStartMs).toBe('number');
    expect(typeof lines[0]?.fields.startToRunningMs).toBe('number');
    expect(typeof lines[0]?.fields.runningToChannelMs).toBe('number');
    expect(typeof lines[0]?.fields.requestToChannelMs).toBe('number');
    expect(harness.runtimeStore.clearStartIntent).toHaveBeenCalledWith(A);

    // A later connected tick is not a new start.
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.timingLogs.filter((line) => line.msg === 'agent start timing')).toHaveLength(1);
  });

  // #603 — the same-tick ordering: the claim saw `starting` (no running
  // stamp), the tick's own observation reports running and the hello already
  // arrived, so one finish writes both. The line must carry the running
  // split from the stamp that finish wrote, never the pre-finish snapshot.
  it('#603: a chat start whose running observation lands in the connected tick carries the running split', async () => {
    const harness = makeHarness({ agentIds: [A] });
    const intentAt = new Date(Date.now() - 3_000);
    addRow(harness, A, {
      desired: 'running',
      observed: 'starting',
      chatComposed: true,
      hostStart: 'image',
      channelState: null,
      startIntentAt: intentAt,
      startIntentTrigger: 'manual',
      startAcceptedAt: new Date(Date.now() - 2_000),
      runningSince: null,
    });
    harness.setPhase(A, 'ready');
    harness.setChannel(A, true, new Date(Date.now() - 1_000));
    await harness.loop.tickOnce();

    const lines = harness.timingLogs.filter((line) => line.msg === 'agent start timing');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({
      agentId: A,
      harness: 'ccbox',
      trigger: 'manual',
      outcome: 'channel',
    });
    const fields: Record<string, unknown> = lines[0]?.fields ?? {};
    // The written stamp is the tick's `now()`, so it postdates the hello by
    // the 1 s set above: `delta` refuses the impossible order and omits it.
    expect(fields).not.toHaveProperty('runningToChannelMs');
    // The defect signature: every retained phase is present AND nonnegative.
    // A dropped phase (the pre-fix snapshot) or a clamped/negative one fails
    // on its own key, not on a shared matcher.
    expect(fields.intentToStartMs as number).toBeGreaterThanOrEqual(0);
    expect(fields.startToRunningMs as number).toBeGreaterThanOrEqual(0);
    expect(fields.requestToRunningMs as number).toBeGreaterThanOrEqual(0);
    expect(fields.requestToChannelMs as number).toBeGreaterThanOrEqual(0);

    // One emission, one clear. The fake clear is a spy (a no-op store), and a
    // duplicate clear would wipe whatever intent a later start writes: the
    // store clears by agent id alone (agent-runtime-store.ts clearStartIntent).
    expect(harness.runtimeStore.clearStartIntent).toHaveBeenCalledTimes(1);
    expect(harness.runtimeStore.clearStartIntent).toHaveBeenCalledWith(A);

    // The intent is cleared and the phase recorded: a later connected tick
    // emits no line and clears nothing (a second clear is the regression).
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.timingLogs.filter((line) => line.msg === 'agent start timing')).toHaveLength(1);
    expect(harness.runtimeStore.clearStartIntent).toHaveBeenCalledTimes(1);
  });

  it('#585: a chat connect with no start intent logs nothing (a reconcile/reconnect)', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      chatComposed: true,
      hostStart: 'image',
      channelState: null,
    });
    harness.setPhase(A, 'ready');
    harness.setChannel(A, true);
    await harness.loop.tickOnce();
    expect(harness.timingLogs.filter((line) => line.msg === 'agent start timing')).toHaveLength(0);
    expect(harness.rows.get(A)?.channelState).toBe('connected');
  });

  it('a starting sandbox whose claim does not bind is the recorded volume_provision_failed', async () => {
    const harness = makeHarness({
      agentIds: [A],
      stepError: new AgentRuntimeError('volume_provision_failed'),
    });
    addRow(harness, A, { desired: 'running', observed: 'starting' });
    harness.setPhase(A, 'starting');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'start', agentId: A }]);
    const finish = harness.finishCalls.at(-1);
    expect(finish?.outcome.attempts).toBe('increment');
    expect(finish?.outcome.lastError).toBe('volume_provision_failed');
  });

  it('desired stopped / observed running -> one stop; observed stopping -> pending, no stop', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'stopped', observed: 'running' });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'stop', agentId: A }]);
    expect(harness.projectionOf(A)).toBe('stopping');

    harness.setPhase(A, 'stopping');
    harness.due(A);
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'stop', agentId: A }]);
  });

  it('desired stopped / observed error -> converged, no stop call, projection error', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'stopped', observed: 'error' });
    harness.setPhase(A, 'error');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([]);
    expect(harness.projectionOf(A)).toBe('error');
  });

  it('a stale generation on a running sandbox -> one recreate at the bumped generation', async () => {
    const harness = makeHarness({ agents: [makeAgent({ id: A, generation: 2 })] });
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      applied: 1,
      generation: 2,
    });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([{ op: 'recreate', agentId: A }]);
    expect(harness.rows.get(A)?.applied).toBe(2);
    expect(harness.rows.get(A)?.observed).toBe('starting');
    expect(harness.projectionOf(A)).toBe('starting');
  });

  it('a pending recreate on a running sandbox projects starting, not running', () => {
    expect(
      projectAgentStatus({
        desiredState: 'running',
        observedState: 'running',
        appliedGeneration: 1,
        generation: 2,
        attempts: 0,
      }),
    ).toBe('starting');
  });

  it('8 consecutive step failures walk the documented exponential, then error', async () => {
    // The schedule the ADR and the CHANGELOG name: 2, 4, …, 128 s across
    // attempts 1–7 (the 8th failure parks an hour).
    expect(RECONCILE_STEP_BACKOFF_MS).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000,
    ]);
    for (let i = 1; i < RECONCILE_STEP_BACKOFF_MS.length; i += 1) {
      expect(RECONCILE_STEP_BACKOFF_MS[i]).toBe((RECONCILE_STEP_BACKOFF_MS[i - 1] as number) * 2);
    }
    const error = new AgentRuntimeError('agent_runtime_failed');
    const harness = makeHarness({ agentIds: [A], stepError: error });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.setPhase(A, 'absent');
    for (let attempt = 1; attempt <= RECONCILE_MAX_ATTEMPTS; attempt += 1) {
      harness.due(A);
      await harness.loop.tickOnce();
      const row = harness.rows.get(A);
      expect(row?.attempts).toBe(attempt);
      expect(row?.lastError).toBe('agent_runtime_failed');
      // The row's EFFECTIVE next due time, not only the finish argument: the
      // claim's parked lease expiry must never clamp the computed backoff.
      const delta = (row?.nextAt ?? 0) - Date.now();
      const expectedBackoff =
        attempt >= RECONCILE_MAX_ATTEMPTS
          ? RECONCILE_EXHAUSTED_RETRY_MS
          : (RECONCILE_STEP_BACKOFF_MS[attempt - 1] as number);
      expect(delta).toBeGreaterThanOrEqual(expectedBackoff - 250);
      expect(delta).toBeLessThanOrEqual(expectedBackoff + 250);
    }
    expect(harness.projectionOf(A)).toBe('error');
    expect(harness.stepCalls).toHaveLength(RECONCILE_MAX_ATTEMPTS);

    // The row is parked an hour out: a tick before it is due takes no step.
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toHaveLength(RECONCILE_MAX_ATTEMPTS);

    // A new intent resets the budget (`setDesiredState`): the projection is
    // `starting` again and the next tick steps.
    harness.setDesiredState(A, 'running');
    expect(harness.projectionOf(A)).toBe('starting');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toHaveLength(RECONCILE_MAX_ATTEMPTS + 1);
    expect(harness.rows.get(A)?.attempts).toBe(1);
  });

  it('an observation failure burns no attempt and retries in ~10 s', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off', attempts: 2 });
    harness.control.failObserve = true;
    await harness.loop.tickOnce();
    const row = harness.rows.get(A);
    expect(row?.attempts).toBe(2);
    expect(row?.lastError).toBe('agent_runtime_failed');
    const finish = harness.finishCalls.at(-1);
    expect(finish?.outcome.attempts).toBe('keep');
    const delta = (finish?.outcome.nextAttemptAt.getTime() ?? 0) - Date.now();
    expect(delta).toBeGreaterThanOrEqual(RECONCILE_OBSERVE_RETRY_MS - 250);
    expect(delta).toBeLessThanOrEqual(RECONCILE_OBSERVE_RETRY_MS + 250);
    expect(harness.stepCalls).toEqual([]);
  });

  it('a rejected worker is logged with its code and the tick still resolves', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.control.getAgentError = new AgentRuntimeError('agent_runtime_failed');
    // allSettled swallows the worker rejection by design; the loop must still
    // leave a code-only line (no gateway text).
    await expect(harness.loop.tickOnce()).resolves.toBeUndefined();
    expect(harness.logs).toContain('reconciler: worker failed (agent_runtime_failed)');
  });

  it('a mid-step intent reset survives the stale finish: attempts 0, no error, next tick acts on it', async () => {
    const harness = makeHarness({
      agents: [makeAgent({ id: A, generation: 2 })],
      stepError: new AgentRuntimeError('agent_runtime_failed'),
    });
    addRow(harness, A, {
      desired: 'running',
      observed: 'running',
      applied: 1,
      generation: 2,
      attempts: 7,
      lastError: 'agent_runtime_failed',
    });
    harness.setPhase(A, 'ready');
    harness.control.stepGate = deferred();
    const pending = harness.loop.tickOnce();
    await vi.waitFor(() => expect(harness.stepCalls).toHaveLength(1));
    expect(harness.stepCalls[0]).toEqual({ op: 'recreate', agentId: A });
    // The user stops the agent while the recreate step is in flight; the
    // intent resets the budget and sets the row due now.
    harness.setDesiredState(A, 'stopped');
    harness.control.stepGate.resolve();
    await pending;
    // The stale failure neither projects `error` nor parks an hour: the
    // intent's reset survives (attempts 0, no code) and the row stays due.
    const row = harness.rows.get(A);
    expect(row).toMatchObject({ desired: 'stopped', attempts: 0, lastError: null });
    expect(harness.projectionOf(A)).toBe('stopping');
    expect((row?.nextAt ?? Number.POSITIVE_INFINITY) - Date.now()).toBeLessThanOrEqual(0);
    // The next tick acts on the new intent: a stop step for the new desired
    // state, not another recreate.
    harness.control.stepError = undefined;
    await harness.loop.tickOnce();
    expect(harness.stepCalls.map((call) => call.op)).toEqual(['recreate', 'stop']);
    expect(harness.rows.get(A)?.observed).toBe('stopping');
  });

  it('a lost lease discards the outcome: no observe, no step, no finish', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.control.renewResult = () => false;
    await harness.loop.tickOnce();
    expect(harness.observeCalls).toEqual([]);
    expect(harness.stepCalls).toEqual([]);
    expect(harness.logs.some((line) => line.includes('lease lost'))).toBe(true);
  });

  it('a converged NULL applied generation records the current generation', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'running', applied: null });
    harness.setPhase(A, 'ready');
    await harness.loop.tickOnce();
    expect(harness.rows.get(A)?.applied).toBe(1);
    expect(harness.stepCalls).toEqual([]);
  });

  it('start() logs the holder; signal while stopped is a no-op; stop() clears the timer', () => {
    const harness = makeHarness({ agentIds: [] });
    harness.loop.signal(); // stopped: no timer scheduled
    harness.loop.start();
    harness.loop.stop();
    expect(
      harness.logs.some((line) => line.includes('reconciler: started (holder test-holder')),
    ).toBe(true);
  });
});

// #507 — the transition cadence: a 1 s tick with a 1 s transitional
// re-observe (a 2 s pending interval under a 3 s tick was tick-bounded), and
// the wake-on-intent path it already had: a burst of signals coalesces into
// ONE follow-up tick and the claim gate keeps one observation per due row.
describe('transition cadence (#507)', () => {
  const A = 'a0000000-0000-4000-8000-000000000001';

  /** A transitional observation: `ready` is not what the row wants yet, so
   *  the claim re-arms it at the pending interval without a step. */
  const pendingHarness = (opts?: { pendingIntervalMs?: number }) => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'off' });
    harness.setPhase(A, 'stopping');
    return { harness, loop: harness.newLoop(opts) };
  };

  it('the compiled cadence is 1 s and the pending interval is a seam', async () => {
    expect(RECONCILE_POLL_MS).toBe(1_000);
    expect(RECONCILE_PENDING_INTERVAL_MS).toBe(1_000);

    const compiled = pendingHarness();
    const before = Date.now();
    await compiled.loop.tickOnce();
    expect(compiled.harness.observeCalls).toEqual([A]);
    expect(compiled.harness.stepCalls).toEqual([]);
    // The default re-arms 1 s out (the recorded due time, not the constant).
    const compiledDue = (compiled.harness.rows.get(A)?.nextAt ?? 0) - before;
    expect(compiledDue).toBeGreaterThanOrEqual(1_000);
    expect(compiledDue).toBeLessThanOrEqual(1_250);

    const overridden = pendingHarness({ pendingIntervalMs: 250 });
    const overriddenBefore = Date.now();
    await overridden.loop.tickOnce();
    const overriddenDue = (overridden.harness.rows.get(A)?.nextAt ?? 0) - overriddenBefore;
    expect(overriddenDue).toBeGreaterThanOrEqual(250);
    expect(overriddenDue).toBeLessThanOrEqual(500);
  });

  it('a burst of wakes coalesces into one follow-up tick and observes each due row once', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({ agentIds: [A] });
      addRow(harness, A, { desired: 'running', observed: 'off' });
      harness.setPhase(A, 'absent');
      harness.control.stepGate = deferred();
      harness.loop.start();
      // The first tick runs to the gated start step: one claim, one observe.
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.stats.claims).toBe(1);
      expect(harness.observeCalls).toEqual([A]);
      expect(harness.stepCalls).toHaveLength(1);

      // Five route intents land while the tick is busy: `wake` is one flag,
      // so no tick and no claim is started per signal.
      for (let i = 0; i < 5; i += 1) {
        harness.loop.signal();
      }
      expect(harness.stats.claims).toBe(1);

      // The step settles: exactly ONE coalesced follow-up claim runs, and the
      // row is parked 1 s out, so it is NOT observed a second time.
      harness.control.stepGate.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.stats.claims).toBe(2);
      expect(harness.observeCalls).toEqual([A]);
      expect(harness.stepCalls).toHaveLength(1);

      // Once the pending interval elapses, exactly one more claim observes it.
      await vi.advanceTimersByTimeAsync(RECONCILE_PENDING_INTERVAL_MS);
      expect(harness.stats.claims).toBe(3);
      expect(harness.observeCalls).toEqual([A, A]);
      harness.loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// #374 — the idle sweep is the loop's third path: gated by its own cadence,
// run after the upgrade seed and BEFORE the claim, and never able to fail a
// tick.
describe('idle sweep cadence (#374)', () => {
  const A = 'a0000000-0000-4000-8000-000000000001';

  it('sweeps after the seed and before the first claim', async () => {
    const harness = makeHarness({ agentIds: [A] });
    await harness.loop.tickOnce();
    expect(harness.idleSweeps).toBe(1);
    expect(harness.events.slice(0, 3)).toEqual(['seed', 'idle', 'claim']);
  });

  it('honours the cadence; a 0 interval sweeps on every tick', async () => {
    const spaced = makeHarness();
    const spacedLoop = spaced.newLoop({ idleIntervalMs: 60_000 });
    await spacedLoop.tickOnce();
    await spacedLoop.tickOnce();
    expect(spaced.idleSweeps).toBe(1);

    const every = makeHarness();
    const everyLoop = every.newLoop({ idleIntervalMs: 0 });
    await everyLoop.tickOnce();
    await everyLoop.tickOnce();
    expect(every.idleSweeps).toBe(2);
  });

  it('a sweep throw is logged with a code and the claim still runs', async () => {
    const harness = makeHarness({ agentIds: [A] });
    harness.control.idleError = new AgentRuntimeError('agent_runtime_failed');
    await harness.loop.tickOnce();
    expect(
      harness.logs.some((line) => line.includes('idle sweep failed (agent_runtime_failed)')),
    ).toBe(true);
    expect(harness.stats.claims).toBeGreaterThan(0);
  });
});
