// #192 — unit tests for `admin/policy-push.ts`: candidate selection (one
// status sweep + the exported projection), the count and wall-clock bounds,
// bounded concurrency, per-agent failure isolation and the report invariant.
// Direct `runPolicyPush` over the memory agent store and scripted seams (no
// route, no gateway). Recording mechanisms: `calls` receives the agent ids
// handed to the fake `recomposeAndApply`; `inFlight` is incremented around
// the fake's await (the `network-request-counts.test.ts` technique); the
// memory store's real `bumpConfigVersion`/`getConfig` back the
// `restartRequired` assertions.
import type { Agent } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  POLICY_PUSH_CONCURRENCY,
  type PolicyPushReport,
  runPolicyPush,
} from '../admin/policy-push.js';
import { AgentLockWaitTimeoutError } from '../agents/agent-lock.js';
import type { RecomposeOutcome } from '../agents/recompose.js';
import { AGENT_LABEL_KEY, AgentRuntimeError } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { SandboxSummary } from '../gateway/client.js';
import { createMemoryAgentStore } from './helpers/agents.js';
import { deferred } from './helpers/deferred.js';

interface TestLog extends FastifyBaseLogger {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
}

function testLog(): TestLog {
  return {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  } as unknown as TestLog;
}

function appliedOutcome(): RecomposeOutcome {
  return {
    kind: 'applied',
    status: 'running',
    composed: {
      harness: 'ccbox',
      network: {
        mode: 'open',
        globalAllow: ['*'],
        globalBlock: [],
        binaries: [],
        rules: [],
        hosts: [],
      },
    },
  };
}

/** N agents with sortable ids (`0000000N-…`), created through the memory
 *  store so `listAllAgents` and `bumpConfigVersion` are the real fakes. */
async function seedAgents(store: AgentStore, count: number): Promise<Agent[]> {
  const agents: Agent[] = [];
  for (let index = 1; index <= count; index += 1) {
    const id = `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;
    agents.push(
      await store.createAgent({
        id,
        name: `agent-${index}`,
        description: '',
        ownerSub: 'owner-sub',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${id}`,
        sharedVolumeName: null,
      }),
    );
  }
  return agents;
}

function sandboxFor(agent: Agent, phase: SandboxSummary['phase'] = 'ready'): SandboxSummary {
  return {
    id: `sandbox-${agent.id}`,
    name: agent.sandboxName,
    workspace: 'default',
    phase,
    labels: { [AGENT_LABEL_KEY]: agent.id, 'agents-jukebox.io/kind': 'agent' },
    resourceVersion: '1',
    serviceUrls: {},
    restartCount: 0,
  };
}

interface DepsOptions {
  /** By agent id; absent = `ready`, `null` = no sandbox at all. */
  phases?: Record<string, SandboxSummary['phase'] | null>;
  recompose?: (agentId: string) => Promise<RecomposeOutcome>;
  maxAgents?: number;
  budgetMs?: number;
  now?: () => number;
  lockWaitMs?: number;
  statusMap?: () => Promise<Map<string, SandboxSummary>>;
}

function makeDeps(store: AgentStore, options?: DepsOptions) {
  const calls: string[] = [];
  const lockWaits: Array<number | undefined> = [];
  const recompose = options?.recompose ?? (async () => appliedOutcome());
  const deps = {
    listAllAgents: () => store.listAllAgents(),
    bumpConfigVersion: (id: string) => store.bumpConfigVersion(id),
    statusMap:
      options?.statusMap ??
      (async () => {
        const map = new Map<string, SandboxSummary>();
        for (const agent of await store.listAllAgents()) {
          const phase = options?.phases?.[agent.id];
          if (phase === null) {
            continue; // no sandbox row -> the projection reads `off`
          }
          map.set(agent.sandboxName, sandboxFor(agent, phase ?? 'ready'));
        }
        return map;
      }),
    recomposeAndApply: async (
      _log: FastifyBaseLogger,
      agentId: string,
      opts?: { lockWaitMs?: number },
    ) => {
      calls.push(agentId);
      lockWaits.push(opts?.lockWaitMs);
      return recompose(agentId);
    },
    maxAgents: options?.maxAgents ?? 100,
    budgetMs: options?.budgetMs ?? 45_000,
    now: options?.now,
    lockWaitMs: options?.lockWaitMs,
    log: testLog(),
  };
  return { deps, calls, lockWaits };
}

/** The report invariant every case pins: the array is exhaustive and the
 *  counts are derived from it (`notApplied === non-applied entries`). */
function expectReportInvariants(report: PolicyPushReport): void {
  expect(report.candidates).toBe(report.agents.length);
  expect(report.notApplied).toBe(report.agents.filter((o) => o.outcome !== 'applied').length);
  expect(report.applied).toBe(report.agents.filter((o) => o.outcome === 'applied').length);
  expect(report.truncated).toBe(report.agents.some((o) => o.outcome === 'skipped'));
}

describe('runPolicyPush (#192)', () => {
  it('pushes only the running agents, in id order, with the narrowed lock wait', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 3);
    const [running, starting, off] = agents;
    const { deps, calls, lockWaits } = makeDeps(store, {
      phases: { [starting?.id ?? '']: 'starting', [off?.id ?? '']: null },
    });

    const report = await runPolicyPush(deps);

    expect(calls).toEqual([running?.id]);
    // POLICY_PUSH_LOCK_WAIT_MS bounds the runtime's 30 s default.
    expect(lockWaits).toEqual([2_000]);
    expect(report).toEqual({
      status: 'complete',
      candidates: 1,
      applied: 1,
      notApplied: 0,
      truncated: false,
      agents: [{ id: running?.id, name: 'agent-1', outcome: 'applied' }],
    });
    expectReportInvariants(report);
  });

  it('never reaches G1 for non-running sandboxes (starting/stopped/off)', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 3);
    const { deps, calls } = makeDeps(store, {
      phases: {
        [agents[0]?.id ?? '']: 'starting',
        [agents[1]?.id ?? '']: 'stopped',
        [agents[2]?.id ?? '']: null,
      },
    });

    const report = await runPolicyPush(deps);

    expect(calls).toEqual([]);
    expect(report).toMatchObject({ status: 'complete', candidates: 0, agents: [] });
    expectReportInvariants(report);
  });

  it('isolates a failed apply: the others still apply and only the failed agent becomes restart-required', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 3);
    const [first, bad, third] = agents;
    const { deps, calls } = makeDeps(store, {
      recompose: async (agentId) => {
        if (agentId === bad?.id) {
          throw new AgentRuntimeError('agent_runtime_failed');
        }
        return appliedOutcome();
      },
    });

    const report = await runPolicyPush(deps);

    expect(calls).toEqual([first?.id, bad?.id, third?.id]);
    expect(report.applied).toBe(2);
    expect(report.status).toBe('partial');
    expect(report.agents.find((entry) => entry.id === bad?.id)).toEqual({
      id: bad?.id,
      name: 'agent-2',
      outcome: 'failed',
      code: 'apply',
    });
    // The bump is the honest pending signal, and only for the failed agent.
    expect((await store.getConfig(bad?.id ?? '')).restartRequired).toBe(true);
    expect((await store.getConfig(first?.id ?? '')).restartRequired).toBe(false);
    expect((await store.getConfig(third?.id ?? '')).restartRequired).toBe(false);
    expectReportInvariants(report);
  });

  it('a busy lock is reported without a bump (the holder converges)', async () => {
    const store = createMemoryAgentStore();
    const [agent] = await seedAgents(store, 1);
    const { deps } = makeDeps(store, {
      recompose: async () => {
        throw new AgentLockWaitTimeoutError(2_000);
      },
    });

    const report = await runPolicyPush(deps);

    expect(report.agents).toEqual([{ id: agent?.id, name: 'agent-1', outcome: 'busy' }]);
    expect(report.status).toBe('partial');
    expect((await store.getConfig(agent?.id ?? '')).restartRequired).toBe(false);
    expectReportInvariants(report);
  });

  it('a vanished agent is gone, never bumped', async () => {
    const store = createMemoryAgentStore();
    const [agent] = await seedAgents(store, 1);
    const { deps } = makeDeps(store, { recompose: async () => ({ kind: 'not-found' }) });

    const report = await runPolicyPush(deps);

    expect(report.agents).toEqual([{ id: agent?.id, name: 'agent-1', outcome: 'gone' }]);
    expect((await store.getConfig(agent?.id ?? '')).restartRequired).toBe(false);
    expectReportInvariants(report);
  });

  it('a stopped-between-sweep-and-lock agent is not_running, never bumped', async () => {
    const store = createMemoryAgentStore();
    const [agent] = await seedAgents(store, 1);
    const { deps } = makeDeps(store, {
      recompose: async () => ({
        kind: 'not-running',
        status: 'off',
        composed: {
          harness: 'ccbox',
          network: {
            mode: 'open',
            globalAllow: ['*'],
            globalBlock: [],
            binaries: [],
            rules: [],
            hosts: [],
          },
        },
      }),
    });

    const report = await runPolicyPush(deps);

    expect(report.agents).toEqual([{ id: agent?.id, name: 'agent-1', outcome: 'not_running' }]);
    expect((await store.getConfig(agent?.id ?? '')).restartRequired).toBe(false);
    expectReportInvariants(report);
  });

  it('the count bound stops starting pushes and reports the unattempted tail as skipped/cap', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 5);
    const { deps, calls } = makeDeps(store, { maxAgents: 2 });

    const report = await runPolicyPush(deps);

    expect(calls).toEqual([agents[0]?.id, agents[1]?.id]);
    expect(report.candidates).toBe(5);
    expect(report.applied).toBe(2);
    expect(report.notApplied).toBe(3);
    expect(report.truncated).toBe(true);
    expect(report.status).toBe('partial');
    expect(report.agents.slice(2)).toEqual([
      { id: agents[2]?.id, name: 'agent-3', outcome: 'skipped', code: 'cap' },
      { id: agents[3]?.id, name: 'agent-4', outcome: 'skipped', code: 'cap' },
      { id: agents[4]?.id, name: 'agent-5', outcome: 'skipped', code: 'cap' },
    ]);
    expectReportInvariants(report);
  });

  it('the wall-clock budget stops starting pushes after it is spent, and the started one completes', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 5);
    // The injected clock starts at 0; the first push's fake advances it
    // past the budget SYNCHRONOUSLY (before its promise settles), so the
    // other workers' pre-start checks see the elapsed budget.
    let clock = 0;
    const { deps, calls } = makeDeps(store, {
      budgetMs: 1_000,
      now: () => clock,
      recompose: async () => {
        clock = 5_000;
        return appliedOutcome();
      },
    });

    const report = await runPolicyPush(deps);

    expect(calls).toEqual([agents[0]?.id]);
    expect(report.applied).toBe(1);
    expect(report.notApplied).toBe(4);
    expect(report.truncated).toBe(true);
    expect(report.agents.slice(1)).toEqual([
      { id: agents[1]?.id, name: 'agent-2', outcome: 'skipped', code: 'budget' },
      { id: agents[2]?.id, name: 'agent-3', outcome: 'skipped', code: 'budget' },
      { id: agents[3]?.id, name: 'agent-4', outcome: 'skipped', code: 'budget' },
      { id: agents[4]?.id, name: 'agent-5', outcome: 'skipped', code: 'budget' },
    ]);
    expectReportInvariants(report);
  });

  it('runs a bounded pool and resolves only after every started push settles', async () => {
    const store = createMemoryAgentStore();
    const agents = await seedAgents(store, 10);
    const gate = deferred();
    const composed: string[] = [];
    const inFlight = { current: 0, max: 0 };
    const { deps } = makeDeps(store);
    const parkedDeps = {
      ...deps,
      recomposeAndApply: async (_log: FastifyBaseLogger, agentId: string) => {
        composed.push(agentId);
        inFlight.current += 1;
        inFlight.max = Math.max(inFlight.max, inFlight.current);
        await gate.promise;
        inFlight.current -= 1;
        return appliedOutcome();
      },
    };

    const run = runPolicyPush(parkedDeps);
    // Let the workers reach the gate (breadth-first: the first batch parks).
    for (let flush = 0; flush < 20; flush += 1) {
      await Promise.resolve();
    }
    expect(inFlight.current).toBe(POLICY_PUSH_CONCURRENCY);
    expect(inFlight.max).toBe(POLICY_PUSH_CONCURRENCY);

    gate.resolve();
    const report = await run;

    expect(composed).toHaveLength(agents.length);
    expect(new Set(composed).size).toBe(agents.length);
    expect(inFlight.current).toBe(0);
    expect(inFlight.max).toBe(POLICY_PUSH_CONCURRENCY);
    expect(report.status).toBe('complete');
    expectReportInvariants(report);
  });

  it('a cold status sweep is unavailable: no compose call at all', async () => {
    const store = createMemoryAgentStore();
    await seedAgents(store, 2);
    const { deps, calls } = makeDeps(store, {
      statusMap: async () => {
        throw new Error('gateway unreachable');
      },
    });

    const report = await runPolicyPush(deps);

    expect(report).toEqual({
      status: 'unavailable',
      candidates: 0,
      applied: 0,
      notApplied: 0,
      truncated: false,
      agents: [],
    });
    expect(calls).toEqual([]);
    expectReportInvariants(report);
  });
});
