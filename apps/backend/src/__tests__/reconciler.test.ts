// #372 — the reconciler loop over in-memory fakes: the upgrade seed, the
// decision table's action per observed phase, the attempt bound/backoff, the
// observation-failure policy (no attempt burned) and the projection. The SQL
// (claim/lease/finish, discard/restore) is covered against real PostgreSQL in
// reconciler.integration.test.ts; this file injects the lease trio, the same
// seam production never passes.
import type { Agent, AgentStatus } from '@agents-jukebox/shared';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentRuntimeError,
  projectAgentStatus,
  RECONCILE_MAX_ATTEMPTS,
} from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore } from '../db/stores/agent-runtime-store.js';
import type { SandboxSummary } from '../gateway/client.js';
import type { ClaimedRuntime, ClaimIntent } from '../reconciler/lease.js';
import {
  createReconcileLoop,
  type LeaseFns,
  RECONCILE_EXHAUSTED_RETRY_MS,
  RECONCILE_OBSERVE_RETRY_MS,
  RECONCILE_PENDING_INTERVAL_MS,
  RECONCILE_STEP_BACKOFF_MS,
  type ReconcileLogger,
  type ReconcileLoopDeps,
} from '../reconciler/loop.js';
import { selectAction } from '../reconciler/steps.js';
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
  nextAt: number;
  holder: string | null;
}

interface Harness {
  loop: ReturnType<typeof createReconcileLoop>;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  rows: Map<string, Row>;
  stepCalls: Array<{ op: 'start' | 'stop' | 'recreate'; agentId: string }>;
  observeCalls: string[];
  logs: string[];
  seedCalls: Array<ReadonlyArray<{ agentId: string; observedState: AgentStatus }>>;
  finishCalls: Array<{
    agentId: string;
    intent: ClaimIntent;
    outcome: { attempts: string; lastError: string | null; nextAttemptAt: Date };
  }>;
  stats: { claims: number };
  control: {
    renewResult: (() => boolean) | undefined;
    failObserve: boolean;
    failSeedSweep: boolean;
    getAgentError: unknown;
    stepError: unknown;
    stepGate: Deferred | undefined;
  };
  due(agentId: string): void;
  setDesiredState(agentId: string, desired: 'running' | 'stopped'): void;
  setPhase(agentId: string, phase: SandboxSummary['phase'] | 'absent'): void;
  projectionOf(agentId: string): AgentStatus;
}

function makeHarness(opts?: {
  agentIds?: readonly string[];
  agents?: readonly Agent[];
  seedStatusMapThrows?: boolean;
  stepError?: unknown;
  getAgentError?: unknown;
}): Harness {
  const seeds = opts?.agents ?? (opts?.agentIds ?? []).map((id) => makeAgent({ id }));
  const agents = new Map(seeds.map((agent) => [agent.id, agent]));
  const rows = new Map<string, Row>();
  const sandboxes = new Map<string, SandboxSummary>();
  const logs: string[] = [];
  const stepCalls: Array<{ op: 'start' | 'stop' | 'recreate'; agentId: string }> = [];
  const observeCalls: string[] = [];
  const seedCalls: Harness['seedCalls'] = [];
  const finishCalls: Harness['finishCalls'] = [];
  const stats = { claims: 0 };
  const control: Harness['control'] = {
    renewResult: undefined,
    failObserve: false,
    failSeedSweep: opts?.seedStatusMapThrows ?? false,
    getAgentError: opts?.getAgentError,
    stepError: opts?.stepError,
    stepGate: undefined,
  };

  const log: ReconcileLogger = {
    info: (msg) => {
      logs.push(msg);
    },
    warn: (msg) => {
      logs.push(msg);
    },
  };

  const db = { query: async () => ({ rows: [] }) } as unknown as TransactionalDb;

  const runtimeStore: Pick<AgentRuntimeStore, 'count' | 'seed' | 'discard'> = {
    count: vi.fn(async () => rows.size),
    seed: vi.fn(async (seedRows) => {
      seedCalls.push(seedRows);
      for (const seedRow of seedRows) {
        const agent = agents.get(seedRow.agentId);
        if (agent === undefined) {
          continue;
        }
        rows.set(seedRow.agentId, {
          desired: seedRow.desiredState,
          observed: seedRow.observedState,
          applied: agent.generation,
          generation: agent.generation,
          attempts: 0,
          lastError: null,
          nextAt: Date.now() - 1,
          holder: null,
        });
      }
      return seedRows.length;
    }),
    discard: vi.fn(async (agentId) => {
      rows.delete(agentId);
      return undefined;
    }),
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
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return 'starting' as const;
    }),
    stop: vi.fn(async (agent: Agent) => {
      stepCalls.push({ op: 'stop', agentId: agent.id });
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return 'stopping' as const;
    }),
    recreate: vi.fn(async (agent: Agent) => {
      stepCalls.push({ op: 'recreate', agentId: agent.id });
      await awaitStepGate();
      if (control.stepError !== undefined) {
        throw control.stepError;
      }
      return { agent, status: 'starting' as const };
    }),
  };

  const lease: LeaseFns = {
    claim: (async (_db, claimOpts) => {
      stats.claims += 1;
      const holder = claimOpts.holder;
      const now = Date.now();
      const claimed: ClaimedRuntime[] = [];
      for (const [agentId, row] of rows) {
        if (row.holder !== null || row.nextAt > now) {
          continue;
        }
        row.holder = holder;
        row.nextAt = now + 180_000;
        claimed.push({
          agentId,
          desiredState: row.desired,
          observedState: row.observed,
          appliedGeneration: row.applied,
          generation: row.generation,
          attempts: row.attempts,
          lastError: row.lastError,
        });
      }
      return claimed;
    }) as LeaseFns['claim'],
    renew: (async () => control.renewResult?.() ?? true) as LeaseFns['renew'],
    finish: (async (_db, agentId, holder, intent, outcome) => {
      const row = rows.get(agentId);
      if (row === undefined || row.holder !== holder) {
        return false;
      }
      row.holder = null;
      row.observed = outcome.observedState;
      // The production merge (lease.ts finishClaim): only an unchanged
      // intent takes the outcome's budget/code/next due time and applied
      // generation; a route intent that landed mid-step keeps its reset.
      const intentUnchanged =
        row.desired === intent.desiredState &&
        row.generation === intent.generation &&
        row.attempts === intent.attempts;
      if (
        intentUnchanged &&
        outcome.appliedGeneration !== undefined &&
        outcome.appliedGeneration !== null
      ) {
        row.applied = outcome.appliedGeneration;
      }
      if (intentUnchanged) {
        if (outcome.attempts === 'reset') {
          row.attempts = 0;
        } else if (outcome.attempts === 'increment') {
          row.attempts += 1;
        }
        row.lastError = outcome.lastError;
        row.nextAt = outcome.nextAttemptAt.getTime();
      }
      finishCalls.push({ agentId, intent, outcome });
      return true;
    }) as LeaseFns['finish'],
  };

  const loop = createReconcileLoop({
    db,
    agentStore,
    runtimeStore,
    runtime,
    log,
    lease,
    holder: 'test-holder',
  });

  return {
    loop,
    agentStore,
    rows,
    stepCalls,
    observeCalls,
    logs,
    seedCalls,
    finishCalls,
    stats,
    control,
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
        row.nextAt = Date.now() - 1;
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
    nextAt: Date.now() - 1,
    holder: null,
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

  it('desired running: transitional observations are pending (never a second start)', () => {
    expect(selectAction({ ...base, desiredState: 'running', observedState: 'starting' })).toBe(
      'pending',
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

  it('desired running / observed starting -> pending, no start, ~2 s next attempt', async () => {
    const harness = makeHarness({ agentIds: [A] });
    addRow(harness, A, { desired: 'running', observed: 'starting' });
    harness.setPhase(A, 'starting');
    await harness.loop.tickOnce();
    expect(harness.stepCalls).toEqual([]);
    const finish = harness.finishCalls.at(-1);
    expect(finish?.outcome.attempts).toBe('keep');
    const delta = (finish?.outcome.nextAttemptAt.getTime() ?? 0) - Date.now();
    expect(delta).toBeGreaterThanOrEqual(RECONCILE_PENDING_INTERVAL_MS - 250);
    expect(delta).toBeLessThanOrEqual(RECONCILE_PENDING_INTERVAL_MS + 250);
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
