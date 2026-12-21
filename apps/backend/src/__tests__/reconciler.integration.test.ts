// #372 — the reconciler against real PostgreSQL (the CI postgres:16 job
// provides TEST_DATABASE_URL; locally the suite skips when it is unset). Every
// case builds its own throwaway schema and drops it. This file is the SQL
// evidence: the migration applies on an empty schema, `FOR UPDATE SKIP
// LOCKED` + the time lease never let two pools step one agent concurrently,
// an expired lease is taken over, a step outliving the old TTL stays fenced,
// the heartbeat keeps a running step exclusive past its TTL, the upgrade seed
// runs until its durable marker, concurrent intents take the agents row first
// without deadlocking (restore included), and the holder-checked finish /
// discard+restore behave.
import { randomUUID } from 'node:crypto';
import type { Agent, AgentStatus, Harness } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

import { bindHarnessStore } from '../admin/store.js';
import { AgentRuntimeError, AgentStopError, projectAgentStatus } from '../agents/runtime.js';
import { bindAgentStore } from '../agents/store.js';
import { DEFAULT_HARNESS_CATALOG } from '../config.js';
import {
  bindAgentRuntimeStore,
  createAgent,
  enqueueOutbox,
  type LifecycleState,
  seedHarnessCatalog,
  updateHarness,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import type { SandboxSummary } from '../gateway/client.js';
import {
  type ClaimedRuntime,
  claimDueAgents,
  type FinishResult,
  finishClaim,
  readPreExecState,
  renewLease,
} from '../reconciler/lease.js';
import {
  createReconcileLoop,
  type LeaseFns,
  type ReconcileLoop,
  type ReconcileLoopDeps,
} from '../reconciler/loop.js';
import { deferred } from './helpers/deferred.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

interface StepInterval {
  agentId: string;
  op: 'start' | 'stop' | 'recreate';
  start: number;
  end: number;
}

/** A fake runtime over the durable rows: `observe` reads a test-set phase
 *  map, the steps record intervals (and may await a gate) without a gateway.
 *  #373 adds `ensureSessionHost`: the supervision path must be provable
 *  without a gateway. */
function makeFakeRuntime(
  phases: Map<string, AgentStatus> = new Map(),
  gate?: Promise<void>,
  failOp?: StepInterval['op'],
  failObserve?: ReadonlySet<string>,
  stopFailure?: 'pre' | 'post',
) {
  const intervals: StepInterval[] = [];
  const mutating: string[] = [];
  const ensures: string[] = [];
  const record = async (agent: Agent, op: StepInterval['op']): Promise<void> => {
    const entry: StepInterval = { agentId: agent.id, op, start: Date.now(), end: 0 };
    intervals.push(entry);
    mutating.push(`${op}:${agent.id}`);
    if (gate !== undefined) {
      await gate;
    }
    entry.end = Date.now();
    if (op === failOp) {
      throw new AgentRuntimeError('agent_runtime_failed');
    }
    if (op === 'stop' && stopFailure !== undefined) {
      throw new AgentStopError('agent_runtime_failed', stopFailure === 'post');
    }
  };
  const runtime: ReconcileLoopDeps['runtime'] = {
    observe: async (agent: Agent) => {
      if (failObserve?.has(agent.id) === true) {
        throw new AgentRuntimeError('agent_runtime_failed');
      }
      return phases.get(agent.id) ?? 'off';
    },
    statusMap: async () => new Map(),
    start: async (agent: Agent) => {
      await record(agent, 'start');
      return 'starting';
    },
    stop: async (agent: Agent) => {
      await record(agent, 'stop');
      return 'stopping';
    },
    recreate: async (agent: Agent) => {
      await record(agent, 'recreate');
      return { agent, status: 'starting' };
    },
    ensureSessionHost: async (agent: Agent) => {
      ensures.push(agent.id);
      return true;
    },
  };
  return { runtime, intervals, mutating, ensures };
}

async function setup(
  agentCount = 0,
  opts?: { harnesses?: readonly Harness[] },
): Promise<{ s: TestSchema; pools: Pool[]; agentIds: string[] }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  if (opts?.harnesses !== undefined) {
    // The boot seed's effect, so the #373 composition derivation sees real
    // catalog rows (every shipped row declares chat since #385).
    await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
  }
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentIds: string[] = [];
  for (let i = 0; i < agentCount; i += 1) {
    const id = randomUUID();
    await createAgent(pool, {
      id,
      name: `agent-${i}-${id.slice(0, 8)}`,
      description: '',
      ownerSub: 'alice',
      harness: opts?.harnesses?.[i] ?? 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${id}`,
      sharedVolumeName: null,
    });
    agentIds.push(id);
  }
  return { s, pools: [pool], agentIds };
}

/** A gateway sweep keyed by sandbox name (the seed's statusMap shape). */
async function sandboxMap(
  pool: Pool,
  entries: ReadonlyArray<{ id: string; phase: SandboxSummary['phase'] }>,
): Promise<Map<string, SandboxSummary>> {
  const out = new Map<string, SandboxSummary>();
  for (const entry of entries) {
    const info = await pool.query<{ sandbox_name: string }>(
      'SELECT sandbox_name FROM agents WHERE id = $1',
      [entry.id],
    );
    const name = info.rows[0]?.sandbox_name;
    if (name === undefined) {
      continue;
    }
    out.set(name, {
      id: `sbx-${entry.id}`,
      name,
      workspace: 'default',
      phase: entry.phase,
      labels: { 'agents-jukebox.io/agent': entry.id },
      resourceVersion: '1',
      serviceUrls: {},
      restartCount: 0,
    });
  }
  return out;
}

function makeLoop(
  pool: Pool,
  runtime: ReconcileLoopDeps['runtime'],
  opts?: {
    holder?: string;
    lease?: LeaseFns;
    channels?: ReconcileLoopDeps['channels'];
    leaseTtlMs?: number;
    channelGraceMs?: number;
    channelRecheckMs?: number;
    imageHostSettleMs?: number;
  },
): { loop: ReconcileLoop; logs: string[] } {
  const logs: string[] = [];
  const loop = createReconcileLoop({
    db: pool,
    agentStore: bindAgentStore(pool),
    harnessStore: bindHarnessStore(pool),
    runtimeStore: bindAgentRuntimeStore(pool),
    runtime,
    // Supervision reads the in-process registry; an integration test has no
    // socket, so absent = undefined (the "channel absent" branch).
    channels: opts?.channels ?? { connectedSince: () => undefined, requestDrain: () => false },
    // #374 — this suite covers the lifecycle/lease SQL; the idle sweep's own
    // SQL and rule are covered by idle*.test.ts. A no-op keeps every tick
    // fast and side-effect free.
    idle: {
      sweep: async () => ({
        candidates: 0,
        stopped: 0,
        waiting: 0,
        held: 0,
        cleared: 0,
        failed: 0,
      }),
    },
    log: {
      info: (msg) => {
        logs.push(msg);
      },
      warn: (msg) => {
        logs.push(msg);
      },
    },
    ...(opts?.holder !== undefined ? { holder: opts.holder } : {}),
    ...(opts?.lease !== undefined ? { lease: opts.lease } : {}),
    ...(opts?.leaseTtlMs !== undefined ? { leaseTtlMs: opts.leaseTtlMs } : {}),
    ...(opts?.channelGraceMs !== undefined ? { channelGraceMs: opts.channelGraceMs } : {}),
    ...(opts?.channelRecheckMs !== undefined ? { channelRecheckMs: opts.channelRecheckMs } : {}),
    ...(opts?.imageHostSettleMs !== undefined ? { imageHostSettleMs: opts.imageHostSettleMs } : {}),
  });
  return { loop, logs };
}

async function row(pool: Pool, agentId: string): Promise<Record<string, unknown> | undefined> {
  const result = await pool.query('SELECT * FROM agent_runtime WHERE agent_id = $1', [agentId]);
  return result.rows[0] as Record<string, unknown> | undefined;
}

async function desiredState(pool: Pool, agentId: string): Promise<string | undefined> {
  const result = await pool.query<{ desired_state: string }>(
    'SELECT desired_state FROM agents WHERE id = $1',
    [agentId],
  );
  return result.rows[0]?.desired_state;
}

describeWithDatabase('reconciler (integration, #372)', () => {
  it('two loops on two pools never step one agent concurrently', async () => {
    const { s, pools, agentIds } = await setup(3);
    try {
      const pool2 = s.createPool(4);
      const runtimeStore = bindAgentRuntimeStore(pools[0] as Pool);
      for (const agentId of agentIds) {
        await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      }
      const fake = makeFakeRuntime();
      // Deterministic overlap at the claim boundary: both real claims
      // complete before either loop proceeds to observe/step. A regressed
      // SKIP LOCKED would hand the same agent to both loops.
      const bothClaimed = deferred();
      let claimCount = 0;
      const barrierLease: LeaseFns = {
        claim: async (db, opts) => {
          const claimed = await claimDueAgents(db, opts);
          claimCount += 1;
          if (claimCount === 2) {
            bothClaimed.resolve();
          }
          await bothClaimed.promise;
          return claimed;
        },
        renew: renewLease,
        finish: finishClaim,
      };
      const first = makeLoop(pools[0] as Pool, fake.runtime, {
        holder: 'loop-one',
        lease: barrierLease,
      });
      const second = makeLoop(pool2, fake.runtime, { holder: 'loop-two', lease: barrierLease });
      await Promise.all([first.loop.tickOnce(), second.loop.tickOnce()]);

      for (const agentId of agentIds) {
        const steps = fake.intervals.filter((entry) => entry.agentId === agentId);
        expect(steps).toHaveLength(1);
        const [only] = steps;
        expect(only?.op).toBe('start');
        expect(only?.end ?? 0).toBeGreaterThanOrEqual(only?.start ?? 0);
      }
      // No agent's intervals overlap (with one each, the stronger statement
      // is pinned by the per-agent count above; this catches a same-tick
      // duplicate if the claim ever regressed).
      for (const agentId of agentIds) {
        const steps = fake.intervals.filter((entry) => entry.agentId === agentId);
        for (let i = 1; i < steps.length; i += 1) {
          const prev = steps[i - 1] as StepInterval;
          const next = steps[i] as StepInterval;
          expect(next.start).toBeGreaterThanOrEqual(prev.end);
        }
      }
      const rowAfter = await row(pools[0] as Pool, agentIds[0] as string);
      expect(rowAfter?.observed_state).toBe('starting');
      expect(rowAfter?.lease_holder).toBeNull();
      expect(rowAfter?.attempts).toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('a fresh lease is not claimed; an expired lease is taken over', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        `UPDATE agent_runtime
            SET lease_holder = 'other', lease_expires_at = now() + interval '60 seconds',
                next_attempt_at = now()
          WHERE agent_id = $1`,
        [agentId],
      );
      const fake = makeFakeRuntime();
      const { loop } = makeLoop(pool, fake.runtime, { holder: 'taker' });
      await loop.tickOnce();
      expect(fake.intervals).toEqual([]);

      await pool.query(
        `UPDATE agent_runtime
            SET lease_holder = 'dead', lease_expires_at = now() - interval '1 second',
                next_attempt_at = now()
          WHERE agent_id = $1`,
        [agentId],
      );
      await loop.tickOnce();
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['start']);
      const after = await row(pool, agentId);
      // The claimer wrote its own holder, then finish cleared the lease.
      expect(after?.lease_holder).toBeNull();
      expect(after?.observed_state).toBe('starting');
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed never starts or stops a sandbox; the second tick is a read', async () => {
    const { s, pools, agentIds } = await setup(2);
    const pool = pools[0] as Pool;
    try {
      const [runningId, absentId] = agentIds as [string, string];
      const phases = new Map<string, AgentStatus>([[runningId, 'running']]);
      const fake = makeFakeRuntime(phases);
      // The seed's sweep reports the running sandbox; observe reads the same map.
      fake.runtime.statusMap = async () => {
        const agent = await pool.query<{ sandbox_name: string; id: string }>(
          'SELECT id, sandbox_name FROM agents WHERE id = $1',
          [runningId],
        );
        const rowInfo = agent.rows[0];
        return new Map(
          rowInfo === undefined
            ? []
            : [
                [
                  rowInfo.sandbox_name,
                  {
                    id: 'sbx-seed',
                    name: rowInfo.sandbox_name,
                    workspace: 'default',
                    phase: 'ready' as const,
                    labels: { 'agents-jukebox.io/agent': rowInfo.id },
                    resourceVersion: '1',
                    serviceUrls: {},
                    restartCount: 0,
                  },
                ],
              ],
        );
      };
      const { loop, logs } = makeLoop(pool, fake.runtime);
      await loop.tickOnce();
      expect(logs.some((line) => line.startsWith('reconciler: seeded 2 agents'))).toBe(true);
      expect(fake.mutating).toEqual([]);
      expect(await desiredState(pool, runningId)).toBe('running');
      expect(await desiredState(pool, absentId)).toBe('stopped');
      for (const agentId of agentIds) {
        const seeded = await row(pool, agentId);
        expect(seeded).toBeDefined();
        const generation = await pool.query<{ generation: number }>(
          'SELECT generation FROM agents WHERE id = $1',
          [agentId],
        );
        expect(seeded?.applied_generation).toBe(generation.rows[0]?.generation);
        expect(seeded?.observed_state).toBe(agentId === runningId ? 'running' : 'off');
      }

      // Force both rows due: a converged re-observation takes no step.
      await pool.query('UPDATE agent_runtime SET next_attempt_at = now()');
      await loop.tickOnce();
      expect(fake.mutating).toEqual([]);
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed records the catalog composition; a chat sandbox is supervised without any runtime row', async () => {
    // The #373 gap: a pre-M26 ocbox agent has no runtime row, and the new
    // column defaults false. The seed must record the composition the
    // sandbox was built under (the catalog at upgrade time), or Start shows
    // Running with no host and no named error.
    const { s, pools, agentIds } = await setup(2, { harnesses: ['ocbox', 'ccbox'] });
    const pool = pools[0] as Pool;
    // ccbox declares chat by default since #385: make it the terminal-only
    // pre-M26 shape this test needs.
    await updateHarness(pool, 'ccbox', {
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
    });
    try {
      const [chatId, terminalId] = agentIds as [string, string];
      const phases = new Map<string, AgentStatus>([
        [chatId, 'running'],
        [terminalId, 'running'],
      ]);
      const fake = makeFakeRuntime(phases);
      fake.runtime.statusMap = async () =>
        sandboxMap(pool, [
          { id: chatId, phase: 'ready' },
          { id: terminalId, phase: 'ready' },
        ]);
      const { loop, logs } = makeLoop(pool, fake.runtime);
      await loop.tickOnce();
      expect(logs.some((line) => line.startsWith('reconciler: seeded 2 agents'))).toBe(true);

      // The seed writes the derived composition beside the observed state.
      expect((await row(pool, chatId))?.chat_composed).toBe(true);
      expect((await row(pool, terminalId))?.chat_composed).toBe(false);
      // Chat: one grace first (no exec yet). Terminal-only: never touched.
      expect((await row(pool, chatId))?.channel_state).toBe('connecting');
      expect((await row(pool, terminalId))?.channel_state).toBe('none');
      expect(fake.ensures).toEqual([]);

      // No host survived the upgrade: after the grace the ensure runs — for
      // the chat row only, and with no lifecycle step on the live sandbox.
      await pool.query('UPDATE agent_runtime SET next_attempt_at = now()');
      await loop.tickOnce();
      expect(fake.ensures).toEqual([chatId]);
      expect(fake.mutating).toEqual([]);
    } finally {
      await s.drop();
    }
  });

  it('finishClaim/renewLease from a stale holder leave the row untouched', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      const claimed: ClaimedRuntime[] = await claimDueAgents(pool, { holder: 'holder-a' });
      expect(claimed).toHaveLength(1);
      const claim = claimed[0] as ClaimedRuntime;
      const intent = {
        desiredState: claim.desiredState,
        generation: claim.generation,
        attempts: claim.attempts,
        intentVersion: claim.intentVersion,
      };
      expect(await renewLease(pool, agentId, 'holder-b')).toBe(false);
      const staleOutcome = await finishClaim(pool, agentId, 'holder-b', intent, {
        observedState: 'running',
        attempts: 'increment',
        lastError: 'agent_runtime_failed',
        nextAttemptAt: new Date(Date.now() + 60_000),
        channelState: 'disconnected',
      });
      expect(staleOutcome.finished).toBe(false);
      expect(staleOutcome.runningSince).toBeNull();
      const untouched = await row(pool, agentId);
      expect(untouched?.lease_holder).toBe('holder-a');
      expect(untouched?.observed_state).toBe('off');
      expect(untouched?.attempts).toBe(0);
      expect(untouched?.last_error).toBeNull();

      // A route intent landing between claim and renew sets an earlier due
      // time; renew only extends the crash-recovery park, so it survives.
      await pool.query(
        `UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second'
          WHERE agent_id = $1`,
        [agentId],
      );
      expect(await renewLease(pool, agentId, 'holder-a')).toBe(true);
      const renewed = await pool.query<{ early: boolean }>(
        'SELECT next_attempt_at < now() AS early FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(renewed.rows[0]?.early).toBe(true);
      const written = await finishClaim(pool, agentId, 'holder-a', intent, {
        observedState: 'starting',
        appliedGeneration: 1,
        attempts: 'reset',
        lastError: null,
        nextAttemptAt: new Date(Date.now() - 1),
        channelState: 'connecting',
      });
      expect(written.finished).toBe(true);
      const finished = await row(pool, agentId);
      expect(finished?.lease_holder).toBeNull();
      expect(finished?.observed_state).toBe('starting');
      expect(finished?.applied_generation).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('a mid-step intent reset wins over the stale finish: attempts 0, due now, next tick acts', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'stopped', { type: 'user', sub: 'alice' });
      // Seven failed stop steps: the budget is nearly exhausted and the
      // sandbox still reports running.
      await pool.query(
        `UPDATE agent_runtime
            SET observed_state = 'running', attempts = 7, last_error = 'agent_runtime_failed'
          WHERE agent_id = $1`,
        [agentId],
      );
      const phases = new Map<string, AgentStatus>([[agentId, 'running']]);
      const gate = deferred();
      const fake = makeFakeRuntime(phases, gate.promise, 'stop');
      const { loop } = makeLoop(pool, fake.runtime);
      const tick = loop.tickOnce();
      await vi.waitFor(() => expect(fake.intervals).toHaveLength(1), { timeout: 5_000 });
      expect(fake.intervals[0]?.op).toBe('stop');
      // The user clicks Start while the stop step is in flight: the route
      // bumps the generation and resets the failure budget.
      const recreated = await runtimeStore.requestRecreate(agentId, {
        type: 'user',
        sub: 'alice',
      });
      expect(recreated?.agent.generation).toBe(2);
      gate.resolve();
      await tick;

      // The stale stop failure did not clobber the new intent: attempts
      // stayed 0 (not 8 -> `error`), no code, and the row is due now rather
      // than parked for an hour.
      const after = await row(pool, agentId);
      expect(after?.attempts).toBe(0);
      expect(after?.last_error).toBeNull();
      expect(after?.lease_holder).toBeNull();
      expect(after?.observed_state).toBe('running');
      expect(after?.applied_generation).toBe(1);
      const due = await pool.query<{ due: boolean }>(
        'SELECT next_attempt_at <= now() AS due FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(due.rows[0]?.due).toBe(true);
      const state = await runtimeStore.get(agentId);
      expect(state).toMatchObject({ desiredState: 'running', attempts: 0, lastError: null });
      expect(projectAgentStatus(state as LifecycleState)).toBe('starting');

      // The next tick acts on the new intent: applied 1 < generation 2 ->
      // one recreate step (the previous stop op stays the only stop).
      await loop.tickOnce();
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop', 'recreate']);
      const converged = await row(pool, agentId);
      expect(converged?.applied_generation).toBe(2);
      expect(converged?.observed_state).toBe('starting');
      expect(converged?.attempts).toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('discard/restore round-trip (the delete failure path)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        'UPDATE agent_runtime SET observed_state = $2, attempts = 3, last_error = $3 WHERE agent_id = $1',
        [agentId, 'running', 'agent_runtime_failed'],
      );
      const prior = await runtimeStore.discard(agentId);
      expect(prior).toMatchObject({
        agentId,
        desiredState: 'running',
        observedState: 'running',
        attempts: 3,
        lastError: 'agent_runtime_failed',
      });
      expect(await row(pool, agentId)).toBeUndefined();

      await runtimeStore.restore(prior as LifecycleState);
      const restored = await row(pool, agentId);
      expect(restored?.observed_state).toBe('off');
      expect(restored?.attempts).toBe(3);
      // A second restore is a no-op (ON CONFLICT DO NOTHING), never a reset.
      await runtimeStore.restore({ ...(prior as LifecycleState), attempts: 0 });
      expect((await row(pool, agentId))?.attempts).toBe(3);

      // A restore for a vanished agent row is silent (the parent KEY SHARE
      // finds no row before any child insert).
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      await runtimeStore.restore(prior as LifecycleState);
      expect(await row(pool, agentId)).toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('restore takes the agents row KEY SHARE first, so a concurrent Start cannot deadlock it', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const store = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await store.setDesiredState(agentId, 'stopped', actor);
      const prior = (await store.get(agentId)) as LifecycleState;
      expect(await store.discard(agentId)).toBeDefined();

      const pool2 = s.createPool(4);
      const restoreStore = bindAgentRuntimeStore(pool2);
      // The failed-DELETE path: the discard committed and restore runs
      // later. A concurrent Start holds its documented first lock — the
      // parent agents row FOR UPDATE — before touching agent_runtime.
      const start = await pool.connect();
      try {
        await start.query('BEGIN');
        await start.query('SELECT generation FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
        const restore = restoreStore.restore(prior);
        // Deterministic: wait until the restore backend is blocked on the
        // parent KEY SHARE lock. With the old child-first insert the blocked
        // query would be the INSERT (waiting on the FK's KEY SHARE) while
        // holding the new child row — and the Start's upsert below would
        // deadlock it (40P01).
        await vi.waitFor(
          async () => {
            const waiting = await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock'
                  AND query LIKE 'SELECT id FROM agents%FOR KEY SHARE%'`,
            );
            expect(waiting.rows[0]?.n).toBeGreaterThan(0);
          },
          { timeout: 5_000 },
        );
        await start.query(
          `INSERT INTO agent_runtime
             (agent_id, observed_state, applied_generation, attempts, last_error, next_attempt_at, updated_at)
           VALUES ($1, 'off', $2, $3, $4, now(), now())
           ON CONFLICT (agent_id) DO UPDATE SET updated_at = now()`,
          [agentId, prior.appliedGeneration, prior.attempts, prior.lastError],
        );
        await start.query('COMMIT');
        await expect(restore).resolves.toBeUndefined();
        const restored = await row(pool, agentId);
        expect(restored).toBeDefined();
        expect(restored?.attempts).toBe(prior.attempts);
      } finally {
        start.release();
      }
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed keeps running until its durable marker, filling agents a failed sweep left behind', async () => {
    const { s, pools, agentIds } = await setup(3);
    const pool = pools[0] as Pool;
    try {
      const [intentId, runningId, idleId] = agentIds as [string, string, string];
      const phases = new Map<string, AgentStatus>([
        [intentId, 'off'],
        [runningId, 'running'],
        [idleId, 'starting'],
      ]);
      const fake = makeFakeRuntime(phases);
      fake.runtime.statusMap = async () => {
        throw new Error('gateway unreachable');
      };
      const { loop } = makeLoop(pool, fake.runtime);
      await loop.tickOnce();
      const empty = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_runtime');
      expect(empty.rows[0]?.n).toBe(0);

      // A successful Stop intent while the gateway is still down inserts one
      // runtime row. The seed must not read that as "upgrade complete".
      await bindAgentRuntimeStore(pool).setDesiredState(intentId, 'stopped', {
        type: 'user',
        sub: 'alice',
      });

      // Gateway recovers: one sandbox runs, one is starting, one is absent.
      fake.runtime.statusMap = async () =>
        sandboxMap(pool, [
          { id: runningId, phase: 'ready' },
          { id: idleId, phase: 'provisioning' },
        ]);
      await loop.tickOnce();

      expect(await desiredState(pool, intentId)).toBe('stopped');
      expect(await desiredState(pool, runningId)).toBe('running');
      expect(await desiredState(pool, idleId)).toBe('running');
      for (const agentId of agentIds) {
        const seeded = await row(pool, agentId);
        expect(seeded).toBeDefined();
        expect(seeded?.lease_holder).toBeNull();
      }
      expect((await row(pool, runningId))?.observed_state).toBe('running');
      expect((await row(pool, idleId))?.observed_state).toBe('starting');
      // The sweep fills the rows and dispatches only the one starting
      // sandbox's claim recheck (#401: a current-generation `starting` row
      // re-enters the start step instead of a silent pending). The running
      // row is converged, the stopped intent only projects, and no row is
      // created or recreated by the sweep.
      expect(fake.mutating).toEqual([`start:${idleId}`]);
      const marker = await pool.query<{ done: boolean }>(
        'SELECT seed_completed_at IS NOT NULL AS done FROM reconciler_state WHERE singleton',
      );
      expect(marker.rows[0]?.done).toBe(true);

      // The marker is durable: a restarted process does not sweep again, and
      // an agent created after it is not a legacy agent to seed.
      const newId = randomUUID();
      await createAgent(pool, {
        id: newId,
        name: `later-${newId.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${newId}`,
        sharedVolumeName: null,
      });
      const { loop: restarted } = makeLoop(pool, fake.runtime);
      await restarted.tickOnce();
      expect(await row(pool, newId)).toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('a step longer than the old 180 s lease stays fenced: a second loop cannot claim it mid-step', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await bindAgentRuntimeStore(pool).setDesiredState(agentId, 'running', {
        type: 'user',
        sub: 'alice',
      });
      const gate = deferred();
      // The gateway call is held open: a recreate may legally spend 190 s on
      // two delete budgets plus a create, past the former 180 s TTL.
      const fake = makeFakeRuntime(new Map([[agentId, 'off']]), gate.promise);
      const { loop } = makeLoop(pool, fake.runtime, { holder: 'long-step' });
      const tick = loop.tickOnce();
      await vi.waitFor(() => expect(fake.intervals).toHaveLength(1), { timeout: 5_000 });
      expect(fake.intervals[0]?.op).toBe('start');

      // The claim parked the lease at the derived, envelope-sized TTL
      // (2160 s at the compiled fallback: well above the superseded 180 s
      // and 360 s values).
      const claimed = await pool.query<{ full: boolean }>(
        `SELECT lease_expires_at > now() + interval '2100 seconds' AS full
           FROM agent_runtime WHERE agent_id = $1`,
        [agentId],
      );
      expect(claimed.rows[0]?.full).toBe(true);

      // Simulate the step still running at the instant the old 180 s lease
      // would have expired: 180 s remain on the new lease. A route signal
      // makes next_attempt_at due, so only the lease fences the row.
      await pool.query(
        `UPDATE agent_runtime
            SET lease_expires_at = now() + interval '180 seconds', next_attempt_at = now()
          WHERE agent_id = $1`,
        [agentId],
      );
      const pool2 = s.createPool(4);
      expect(await claimDueAgents(pool2, { holder: 'second-loop' })).toEqual([]);

      gate.resolve();
      await tick;
      const after = await row(pool, agentId);
      expect(after?.lease_holder).toBeNull();
      expect(after?.observed_state).toBe('starting');
    } finally {
      await s.drop();
    }
  });

  it('the step heartbeat keeps a step that outlives its TTL exclusive across two pools', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await bindAgentRuntimeStore(pool).setDesiredState(agentId, 'running', {
        type: 'user',
        sub: 'alice',
      });
      const gate = deferred();
      const fake = makeFakeRuntime(new Map([[agentId, 'off']]), gate.promise);
      let renewals = 0;
      const countingLease: LeaseFns = {
        claim: claimDueAgents,
        renew: async (...args) => {
          renewals += 1;
          return renewLease(...args);
        },
        finish: finishClaim,
      };
      const { loop, logs } = makeLoop(pool, fake.runtime, {
        holder: 'heartbeat',
        lease: countingLease,
        leaseTtlMs: 1_200,
      });
      const tick = loop.tickOnce();
      await vi.waitFor(() => expect(fake.intervals).toHaveLength(1), { timeout: 5_000 });
      // The claim's own window is 2 s (the TTL is stored in whole seconds).
      const claimed = await pool.query<{ expires: string }>(
        `SELECT EXTRACT(EPOCH FROM (lease_expires_at - now())) * 1000 AS expires
           FROM agent_runtime WHERE agent_id = $1`,
        [agentId],
      );
      expect(Number(claimed.rows[0]?.expires)).toBeGreaterThan(1_500);
      // Real time on purpose: the lease is a wall-clock SQL fact, so a fake
      // timer cannot drive it. Outlive the claim's window; every heartbeat
      // renewal (TTL/3 = 400 ms) extends it again.
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      expect(renewals).toBeGreaterThanOrEqual(5);
      const leased = await pool.query<{ live: boolean; due: boolean }>(
        `SELECT lease_expires_at > now() AS live, next_attempt_at <= now() AS due
           FROM agent_runtime WHERE agent_id = $1`,
        [agentId],
      );
      expect(leased.rows[0]?.live).toBe(true);
      // The renew keeps the claim's earlier parked due time, so the live
      // lease — not next_attempt_at — is what fences the second pool.
      expect(leased.rows[0]?.due).toBe(true);
      const pool2 = s.createPool(4);
      expect(await claimDueAgents(pool2, { holder: 'second-loop' })).toEqual([]);
      gate.resolve();
      await tick;
      const after = await row(pool, agentId);
      expect(after?.lease_holder).toBeNull();
      expect(after?.observed_state).toBe('starting');
      expect(logs.some((line) => line.includes('lease renewal failed'))).toBe(false);
      // Settled: the heartbeat stops with the step (real time, as above).
      const settled = renewals;
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(renewals).toBe(settled);
    } finally {
      await s.drop();
    }
  });

  it('a recreate committed between claim and step replaces once; the marker prevents a second replacement', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      await pool.query(
        `UPDATE agent_runtime SET observed_state = 'running',
                applied_generation = (SELECT generation FROM agents WHERE id = $1)
          WHERE agent_id = $1`,
        [agentId],
      );
      const phases = new Map<string, AgentStatus>([[agentId, 'running']]);
      const fake = makeFakeRuntime(phases);
      let bumped = false;
      // The only route intent commits after the claim selected generation 1
      // but before the worker's fresh read: the step must run at generation
      // 2 and record that.
      const bumpLease: LeaseFns = {
        claim: async (db, opts) => {
          const claimed = await claimDueAgents(db, opts);
          if (!bumped && claimed.length > 0) {
            bumped = true;
            const recreated = await runtimeStore.requestRecreate(agentId, actor);
            expect(recreated?.agent.generation).toBe(2);
          }
          return claimed;
        },
        renew: renewLease,
        finish: finishClaim,
      };
      const { loop } = makeLoop(pool, fake.runtime, { lease: bumpLease });
      await loop.tickOnce();
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['recreate']);
      const after = await row(pool, agentId);
      expect(after?.applied_generation).toBe(2);
      expect(after?.lease_holder).toBeNull();
      expect(after?.observed_state).toBe('starting');

      // The replacement is starting at the generation the step applied: the
      // next tick is pending, never a second delete-and-create of it.
      phases.set(agentId, 'starting');
      await loop.tickOnce();
      expect(fake.intervals.filter((entry) => entry.op === 'recreate')).toHaveLength(1);
      expect((await row(pool, agentId))?.applied_generation).toBe(2);
    } finally {
      await s.drop();
    }
  });

  it('concurrent start and recreate intents lock agents first and do not deadlock', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const pool2 = s.createPool(4);
      const first = bindAgentRuntimeStore(pool);
      const second = bindAgentRuntimeStore(pool2);
      const actor = { type: 'user' as const, sub: 'alice' };
      await first.setDesiredState(agentId, 'stopped', actor);
      // A deadlock would reject one side with PostgreSQL 40P01.
      const rounds = 20;
      for (let i = 0; i < rounds; i += 1) {
        const results = await Promise.allSettled([
          first.setDesiredState(agentId, i % 2 === 0 ? 'running' : 'stopped', actor),
          second.requestRecreate(agentId, actor),
        ]);
        for (const result of results) {
          if (result.status === 'rejected') {
            throw result.reason;
          }
        }
      }
      const final = await first.get(agentId);
      expect(final?.generation).toBe(1 + rounds);
    } finally {
      await s.drop();
    }
  });

  it('#373: finishClaim persists channel_state under the intent guard', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await bindAgentRuntimeStore(pool).setDesiredState(agentId, 'running', {
        type: 'user',
        sub: 'alice',
      });
      const claimed = await claimDueAgents(pool, { holder: 'phase-holder' });
      const claim = claimed[0] as ClaimedRuntime;
      const intent = {
        desiredState: claim.desiredState,
        generation: claim.generation,
        attempts: claim.attempts,
        intentVersion: claim.intentVersion,
      };
      const written = await finishClaim(pool, agentId, 'phase-holder', intent, {
        observedState: 'running',
        attempts: 'reset',
        lastError: null,
        nextAttemptAt: new Date(Date.now() + 5_000),
        channelState: 'connecting',
      });
      expect(written.finished).toBe(true);
      expect(written.runningSince).toBeInstanceOf(Date);
      expect((await row(pool, agentId))?.channel_state).toBe('connecting');

      // A second finish from the same (now stale) holder writes nothing.
      const staleOutcome = await finishClaim(pool, agentId, 'phase-holder', intent, {
        observedState: 'running',
        attempts: 'increment',
        lastError: 'agent_runtime_failed',
        nextAttemptAt: new Date(Date.now() + 5_000),
        channelState: 'connected',
      });
      expect(staleOutcome.finished).toBe(false);
      expect(staleOutcome.runningSince).toBeNull();
      expect((await row(pool, agentId))?.channel_state).toBe('connecting');
    } finally {
      await s.drop();
    }
  });

  it('#374 fix r2: running_since records the observed -> running transition and clears on leave', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      // The create records `starting` before the sandbox reports running.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      });
      expect((await row(pool, agentId))?.running_since).toBeNull();

      const claimAndFinish = async (
        holder: string,
        observedState: 'running' | 'stopping',
      ): Promise<FinishResult> => {
        await pool.query(
          `UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second'
            WHERE agent_id = $1`,
          [agentId],
        );
        const claim = (await claimDueAgents(pool, { holder }))[0] as ClaimedRuntime;
        const finished = await finishClaim(
          pool,
          agentId,
          holder,
          {
            desiredState: claim.desiredState,
            generation: claim.generation,
            attempts: claim.attempts,
            intentVersion: claim.intentVersion,
          },
          {
            observedState,
            attempts: 'reset',
            lastError: null,
            nextAttemptAt: new Date(Date.now() + 5_000),
            channelState: undefined,
          },
        );
        expect(finished.finished).toBe(true);
        return finished;
      };

      // #603 — the transition's stamp comes back from the write itself
      // (RETURNING running_since), equal to the durable column.
      const first = await claimAndFinish('run-1', 'running');
      const running = (await row(pool, agentId))?.running_since;
      expect(running).toBeInstanceOf(Date);
      expect(first.runningSince).toEqual(running);

      // A repeated running outcome keeps the run's start, and says so.
      const repeated = await claimAndFinish('run-2', 'running');
      expect((await row(pool, agentId))?.running_since).toEqual(running);
      expect(repeated.runningSince).toEqual(running);

      // Leaving running clears it: the next start gets a fresh clock.
      const left = await claimAndFinish('run-3', 'stopping');
      expect((await row(pool, agentId))?.running_since).toBeNull();
      expect(left.runningSince).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('#373: the composition markers bracket an accepted create (fail-closed, atomic status)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      // The accepted create's record writes the durable composition in the
      // same statement as the runtime status of that create.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      });
      let after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();
      expect(after?.observed_state).toBe('starting');

      // The pre-create marker clears both the composition and the phase, so
      // a replacement whose record did not commit can never inherit chat.
      await runtimeStore.markCompositionUnknown(agentId);
      after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(false);
      expect(after?.channel_state).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('#373: a stale finish cannot erase a detected intent reset (phase, budget, generation)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      // The create recorded a chat composition: only the phase is resettable.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'connecting',
      });
      const claimed = await claimDueAgents(pool, { holder: 'reset-holder' });
      const claim = claimed[0] as ClaimedRuntime;
      const intent = {
        desiredState: claim.desiredState,
        generation: claim.generation,
        attempts: claim.attempts,
        intentVersion: claim.intentVersion,
      };
      // The user clicks Start while the claim is out: the intent resets the
      // budget and the phase and bumps the generation.
      const recreated = await runtimeStore.requestRecreate(agentId, actor);
      expect(recreated?.agent.generation).toBe(2);
      expect(recreated?.state.chatComposed).toBe(true);
      const reset = await row(pool, agentId);
      expect(reset?.chat_composed).toBe(true);
      expect(reset?.channel_state).toBeNull();
      expect(reset?.attempts).toBe(0);

      const written = await finishClaim(pool, agentId, 'reset-holder', intent, {
        observedState: 'running',
        attempts: 'increment',
        lastError: 'agent_runtime_failed',
        nextAttemptAt: new Date(Date.now() + 10_000),
        channelState: 'disconnected',
      });
      expect(written.finished).toBe(true);
      const after = await row(pool, agentId);
      // The stale finish keeps the intent's reset; only the observed phase
      // is recorded (that is not part of the intent), and the durable
      // composition is untouched.
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();
      expect(after?.attempts).toBe(0);
      expect(after?.last_error).toBeNull();
      const generation = await pool.query<{ generation: number }>(
        'SELECT generation FROM agents WHERE id = $1',
        [agentId],
      );
      expect(generation.rows[0]?.generation).toBe(2);
    } finally {
      await s.drop();
    }
  });

  it('#373: the durable composition gates supervision; NULL on a composed row spends the grace', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      const fake = makeFakeRuntime(new Map<string, AgentStatus>([[agentId, 'running']]));
      const { loop } = makeLoop(pool, fake.runtime, { channelGraceMs: 0, channelRecheckMs: 0 });
      const dueNow = async (): Promise<void> => {
        await pool.query(
          "UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second' WHERE agent_id = $1",
          [agentId],
        );
      };

      // A row with no recorded composition (a fail-closed seed result, a
      // restore): nothing execs.
      await loop.tickOnce();
      let after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(false);
      expect(after?.channel_state).toBe('none');
      expect(fake.ensures).toEqual([]);
      expect(after?.attempts).toBe(0);

      // A chat-composed create with a NULL phase (a fresh create or an
      // intent reset) is NOT observe-only: it spends the grace first.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      });
      await dueNow();
      await loop.tickOnce();
      after = await row(pool, agentId);
      expect(fake.ensures).toEqual([]);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBe('connecting');

      // Grace elapsed (0 ms in this loop): exactly one ensure.
      await dueNow();
      await loop.tickOnce();
      after = await row(pool, agentId);
      expect(fake.ensures).toEqual([agentId]);
      expect(after?.channel_state).toBe('disconnected');
      expect(after?.attempts).toBe(1);

      // A terminal-only composition is never exec'd — the durable flag is
      // the gate, not the live catalog row an admin may have edited since.
      await runtimeStore.setComposition(agentId, {
        chatComposed: false,
        hostStart: 'exec',
        channelState: 'none',
      });
      await dueNow();
      await loop.tickOnce();
      after = await row(pool, agentId);
      expect(fake.ensures).toHaveLength(1);
      expect(after?.chat_composed).toBe(false);
      expect(after?.channel_state).toBe('none');
    } finally {
      await s.drop();
    }
  });

  it('#373: a same-state Start during an in-flight ensure keeps the composition and phase reset', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      // The create recorded a chat composition and the first ensure failed
      // into the recheck phase with the budget at 0.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'disconnected',
      });
      const claimed = await claimDueAgents(pool, { holder: 'same-state-holder' });
      const claim = claimed[0] as ClaimedRuntime;
      const intent = {
        desiredState: claim.desiredState,
        generation: claim.generation,
        attempts: claim.attempts,
        intentVersion: claim.intentVersion,
      };

      // Start on the already-running agent: desired_state stays `running`,
      // the generation does not move, attempts are already 0 — only
      // `intent_version`, the reset phase/due time and the budget reset
      // move. The old three-field guard could not see this.
      const reset = await runtimeStore.setDesiredState(agentId, 'running', actor);
      expect(reset?.chatComposed).toBe(true);
      expect(reset?.channelState).toBeNull();

      // The pre-exec re-read sees the moved intent: the bump of
      // `intent_version` and the reset phase are what the loop compares
      // against its claim before it may dispatch an ensure.
      const snapshot = await readPreExecState(pool, agentId, 'same-state-holder');
      expect(snapshot?.intentVersion).toBeGreaterThan(claim.intentVersion);
      expect(snapshot?.channelState).toBeNull();
      expect(await readPreExecState(pool, agentId, 'stale-holder')).toBeUndefined();

      const written = await finishClaim(pool, agentId, 'same-state-holder', intent, {
        observedState: 'running',
        attempts: 'increment',
        lastError: 'agent_runtime_failed',
        nextAttemptAt: new Date(Date.now() + 10_000),
        channelState: 'disconnected',
      });
      expect(written.finished).toBe(true);
      const after = await row(pool, agentId);
      // The stale finish (attempt 1, `disconnected`, +10 s) does not undo
      // the reset: attempts stay 0, the composition survives, the phase
      // stays NULL, the code is cleared and the intent's due-now survives.
      expect(after?.attempts).toBe(0);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();
      expect(after?.last_error).toBeNull();
      expect(new Date(after?.next_attempt_at as string).getTime()).toBeLessThanOrEqual(
        Date.now() + 1_000,
      );

      // The reset is not observe-only: the SAME sandbox gets a fresh grace
      // and then an ensure — the acceptance regression.
      const fake = makeFakeRuntime(new Map<string, AgentStatus>([[agentId, 'running']]));
      const { loop } = makeLoop(pool, fake.runtime, { channelGraceMs: 0, channelRecheckMs: 0 });
      await loop.tickOnce();
      expect(fake.ensures).toEqual([]);
      expect((await row(pool, agentId))?.channel_state).toBe('connecting');
      await pool.query(
        "UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second' WHERE agent_id = $1",
        [agentId],
      );
      await loop.tickOnce();
      expect(fake.ensures).toEqual([agentId]);
      expect((await row(pool, agentId))?.channel_state).toBe('disconnected');
      expect(fake.intervals).toEqual([]);
    } finally {
      await s.drop();
    }
  });

  it('#373: a finish that has no phase outcome keeps the recorded composition', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'connecting',
      });
      const claimed = await claimDueAgents(pool, { holder: 'keep-phase-holder' });
      const claim = claimed[0] as ClaimedRuntime;
      const keptFinish = await finishClaim(
        pool,
        agentId,
        'keep-phase-holder',
        {
          desiredState: claim.desiredState,
          generation: claim.generation,
          attempts: claim.attempts,
          intentVersion: claim.intentVersion,
        },
        {
          observedState: 'starting',
          attempts: 'reset',
          lastError: null,
          nextAttemptAt: new Date(Date.now() + 2_000),
          channelState: undefined,
        },
      );
      expect(keptFinish.finished).toBe(true);
      // A lifecycle step (a start on a stopped sandbox) does not clobber the
      // phase or the composition the create recorded.
      const kept = await row(pool, agentId);
      expect(kept?.chat_composed).toBe(true);
      expect(kept?.channel_state).toBe('connecting');
    } finally {
      await s.drop();
    }
  });

  it('#373: a fresh chat create waits its grace, then one ensure; a connect suppresses it', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      // What an accepted create records: chat composed, no phase yet.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      });
      const fake = makeFakeRuntime(new Map<string, AgentStatus>([[agentId, 'running']]));
      const { loop } = makeLoop(pool, fake.runtime, {
        channelGraceMs: 60_000,
        channelRecheckMs: 10_000,
      });
      const dueNow = async (): Promise<void> => {
        await pool.query(
          "UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second' WHERE agent_id = $1",
          [agentId],
        );
      };

      // The first supervision read is inside the grace: no exec, the wait
      // is recorded and scheduled.
      await loop.tickOnce();
      let after = await row(pool, agentId);
      expect(fake.ensures).toEqual([]);
      expect(after?.channel_state).toBe('connecting');
      expect(after?.attempts).toBe(0);
      expect(new Date(after?.next_attempt_at as string).getTime()).toBeGreaterThan(
        Date.now() + 50_000,
      );

      // Still inside the grace: the row is not due, nothing runs.
      await loop.tickOnce();
      expect(fake.ensures).toEqual([]);

      // Grace elapsed: exactly one ensure, then the recheck.
      await dueNow();
      await loop.tickOnce();
      after = await row(pool, agentId);
      expect(fake.ensures).toEqual([agentId]);
      expect(after?.channel_state).toBe('disconnected');
      expect(after?.attempts).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('#505: the recorded image start takes the settle path end to end', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      // What an accepted chat create composes since #505: chat + the image
      // canonical main process, a fresh absence.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'image',
        channelState: null,
      });
      expect((await row(pool, agentId))?.host_start).toBe('image');

      // The durable fact reaches supervision through the claim.
      const claim = (await claimDueAgents(pool, { holder: 'image-holder' }))[0] as ClaimedRuntime;
      expect(claim.hostStart).toBe('image');
      await pool.query(
        `UPDATE agent_runtime
            SET lease_holder = NULL, lease_expires_at = NULL,
                next_attempt_at = now() - interval '1 second'
          WHERE agent_id = $1`,
        [agentId],
      );

      const fake = makeFakeRuntime(new Map<string, AgentStatus>([[agentId, 'running']]));
      const { loop } = makeLoop(pool, fake.runtime, {
        imageHostSettleMs: 30_000,
        channelGraceMs: 60_000,
        channelRecheckMs: 10_000,
      });

      // The short settle replaces the 20 s grace: no exec, `connecting`, and
      // the due time is the settle's (not the grace's).
      await loop.tickOnce();
      let after = await row(pool, agentId);
      expect(fake.ensures).toEqual([]);
      expect(after?.channel_state).toBe('connecting');
      expect(after?.attempts).toBe(0);
      const dueAt = new Date(after?.next_attempt_at as string).getTime();
      expect(dueAt).toBeGreaterThan(Date.now() + 20_000);
      expect(dueAt).toBeLessThan(Date.now() + 35_000);

      // Due: exactly one ensure — the fallback — then the ordinary recheck.
      await pool.query(
        "UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second' WHERE agent_id = $1",
        [agentId],
      );
      await loop.tickOnce();
      after = await row(pool, agentId);
      expect(fake.ensures).toEqual([agentId]);
      expect(after?.channel_state).toBe('disconnected');
      expect(after?.attempts).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('#373: a connect inside the fresh-create grace suppresses the ensure', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: null,
      });
      const fake = makeFakeRuntime(new Map<string, AgentStatus>([[agentId, 'running']]));
      const connected = new Set<string>();
      const { loop } = makeLoop(pool, fake.runtime, {
        channelGraceMs: 60_000,
        channelRecheckMs: 10_000,
        channels: {
          connectedSince: (id: string) => (connected.has(id) ? Date.now() : undefined),
          requestDrain: () => false,
        },
      });

      await loop.tickOnce();
      expect(fake.ensures).toEqual([]);
      expect((await row(pool, agentId))?.channel_state).toBe('connecting');

      // The host reconnects inside the grace: proof, no exec, budget reset.
      connected.add(agentId);
      await pool.query(
        "UPDATE agent_runtime SET next_attempt_at = now() - interval '1 second' WHERE agent_id = $1",
        [agentId],
      );
      await loop.tickOnce();
      const after = await row(pool, agentId);
      expect(fake.ensures).toEqual([]);
      expect(after?.channel_state).toBe('connected');
      expect(after?.attempts).toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('#373: intents reset the phase only — the durable composition survives', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };

      // Migration 028 applied: the column exists and defaults fail-closed.
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      let after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(false);
      expect(after?.channel_state).toBeNull();

      // The create records chat; every intent resets the phase, not the flag.
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'connecting',
      });
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();

      await runtimeStore.setDesiredState(agentId, 'stopped', actor);
      await runtimeStore.setDesiredState(agentId, 'running', actor);
      after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();

      // The wake and the recreate intents go through the same upsert.
      const wake = await runtimeStore.ensureRunning(agentId, actor, { attemptBound: 8 });
      expect(wake?.state.chatComposed).toBe(true);
      expect(wake?.state.channelState).toBeNull();
      const recreated = await runtimeStore.requestRecreate(agentId, actor);
      expect(recreated?.state.chatComposed).toBe(true);
      expect(recreated?.state.channelState).toBeNull();

      // A terminal-only composition resets to `none` and stays fail-closed.
      await runtimeStore.setComposition(agentId, {
        chatComposed: false,
        hostStart: 'exec',
        channelState: 'none',
      });
      const terminal = await runtimeStore.setDesiredState(agentId, 'running', actor);
      expect(terminal?.chatComposed).toBe(false);
      expect(terminal?.channelState).toBe('none');
    } finally {
      await s.drop();
    }
  });

  it('#373: a wake that WRITES on a composed row preserves it and resets a non-NULL phase', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      const actor = { type: 'user' as const, sub: 'alice' };

      // An idle-stopped, chat-composed sandbox left in the recheck phase: the
      // next wake takes the WRITE path (`wrote: true`), unlike the no-op wake
      // in the test above that found a current running intent.
      await runtimeStore.setDesiredState(agentId, 'stopped', actor);
      await runtimeStore.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'exec',
        channelState: 'disconnected',
      });
      let after = await row(pool, agentId);
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBe('disconnected');

      const wake = await runtimeStore.ensureRunning(agentId, actor, { attemptBound: 8 });
      expect(wake?.wrote).toBe(true);
      expect(wake?.state.chatComposed).toBe(true);
      expect(wake?.state.channelState).toBeNull();
      after = await row(pool, agentId);
      // The upsert rewrote the phase to the composed-absence waiting value
      // (NULL: a fresh grace, then ensure) and left the durable composition
      // untouched.
      expect(after?.chat_composed).toBe(true);
      expect(after?.channel_state).toBeNull();
      expect(after?.attempts).toBe(0);
      expect(after?.last_error).toBeNull();
    } finally {
      await s.drop();
    }
  });
});

describeWithDatabase('reconciler — stop-intent dispatch guard (#462)', () => {
  const SYSTEM = { type: 'system', reason: 'idle' } as const;

  /** Desired stopped over an observed-running sandbox, due for its stop. */
  async function stoppedRunning(pool: Pool, agentId: string): Promise<void> {
    const runtimeStore = bindAgentRuntimeStore(pool);
    await runtimeStore.setDesiredState(agentId, 'stopped', SYSTEM);
    await pool.query(
      `UPDATE agent_runtime
          SET observed_state = 'running', applied_generation = 1, attempts = 0,
              next_attempt_at = now(), stop_intent = NULL
        WHERE agent_id = $1`,
      [agentId],
    );
  }

  function channels(): {
    slice: ReconcileLoopDeps['channels'];
    drains: string[];
  } {
    const drains: string[] = [];
    return {
      drains,
      slice: {
        connectedSince: () => Date.now(),
        requestDrain: (agentId) => {
          drains.push(agentId);
          return true;
        },
      },
    };
  }

  it('a failed observation on a stop claim drains the queued wake prompt (#462 gap a)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await stoppedRunning(pool, agentId);
      const fake = makeFakeRuntime(new Map(), undefined, undefined, new Set([agentId]));
      const drain = channels();
      const { loop, logs } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // No stop dispatched (the observation failed); the live socket is the
      // prompt's executor, so the loop runs the ordered drain instead of
      // leaving the 202-accepted prompt for an unrelated hello.
      expect(fake.intervals).toEqual([]);
      expect(drain.drains).toEqual([agentId]);
      expect(logs.some((line) => line.includes('observation failed'))).toBe(true);
      expect((await row(pool, agentId))?.lease_holder).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('a prompt that landed after the claim aborts the stop and drains (#462 gap b)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await stoppedRunning(pool, agentId);
      const sessionId = randomUUID();
      await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
        sessionId,
        agentId,
        'alice',
      ]);
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'raced into the dispatch' },
        createdBy: 'alice',
      });
      const fake = makeFakeRuntime(new Map([[agentId, 'running']]));
      const drain = channels();
      const { loop, logs } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // The prompt's outbox row proves it may already be in the socket: no
      // stop runs, the prompt keeps its live execution path, and the row is
      // backed off instead of re-entering every two seconds.
      expect(fake.intervals).toEqual([]);
      expect(drain.drains).toEqual([agentId]);
      expect(
        logs.some((line) => line.includes('stop aborted') && line.includes('prompt_pending')),
      ).toBe(true);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.attempts).toBe(0);
      expect(new Date(after?.next_attempt_at as string).getTime()).toBeGreaterThan(
        Date.now() + 1_000,
      );
    } finally {
      await s.drop();
    }
  });

  it('a quiet stop writes the token before the step and the finish clears it (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await stoppedRunning(pool, agentId);
      const gate = deferred();
      const fake = makeFakeRuntime(new Map([[agentId, 'running']]), gate.promise);
      const { loop } = makeLoop(pool, fake.runtime);
      const tick = loop.tickOnce();
      // The step is parked: the marker the accept's projection reads must be
      // durable NOW, before `stopSandbox` runs.
      await vi.waitFor(
        async () => {
          expect((await row(pool, agentId))?.stop_intent).not.toBeNull();
        },
        { timeout: 5_000 },
      );
      gate.resolve();
      await tick;
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.observed_state).toBe('stopping');
      expect(after?.lease_holder).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('an observation failure keeps a stale stop token for the next resolve pass (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        `UPDATE agent_runtime ar
            SET observed_state = 'running',
                applied_generation = (SELECT generation FROM agents WHERE id = $1),
                attempts = 0, next_attempt_at = now(),
                lease_holder = NULL, lease_expires_at = NULL,
                stop_intent = 'stale'
          WHERE ar.agent_id = $1`,
        [agentId],
      );
      const failObserve = new Set([agentId]);
      const fake = makeFakeRuntime(
        new Map([[agentId, 'running']]),
        undefined,
        undefined,
        failObserve,
      );
      const drain = channels();
      const { loop } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // The claim could not observe the row: the token survives (the accept
      // keeps queueing), and no drain runs into an unknown sandbox.
      expect((await row(pool, agentId))?.stop_intent).toBe('stale');
      expect(drain.drains).toEqual([]);

      failObserve.clear();
      await pool.query('UPDATE agent_runtime SET next_attempt_at = now() WHERE agent_id = $1', [
        agentId,
      ]);
      await loop.tickOnce();
      // The next claim inherits the hint and resolves it with a stop (the
      // running observation is no proof); the finish clears the token.
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.observed_state).toBe('stopping');
      expect(drain.drains).toEqual([]);
    } finally {
      await s.drop();
    }
  });

  it('an inherited token resolves before a start step could run (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        `UPDATE agent_runtime ar
            SET observed_state = 'off',
                applied_generation = (SELECT generation FROM agents WHERE id = $1),
                attempts = 0, next_attempt_at = now(),
                lease_holder = NULL, lease_expires_at = NULL,
                stop_intent = 'stale'
          WHERE ar.agent_id = $1`,
        [agentId],
      );
      // Without the resolve step this row would `start`; a late stop from the
      // inherited dispatch could cut the host it starts.
      const fake = makeFakeRuntime(new Map([[agentId, 'off']]));
      const drain = channels();
      const { loop } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.observed_state).toBe('stopping');
    } finally {
      await s.drop();
    }
  });

  it('a resolve whose own read fails keeps an inherited token and never drains (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        `UPDATE agent_runtime ar
            SET observed_state = 'running',
                applied_generation = (SELECT generation FROM agents WHERE id = $1),
                attempts = 0, next_attempt_at = now(),
                lease_holder = NULL, lease_expires_at = NULL,
                stop_intent = 'stale'
          WHERE ar.agent_id = $1`,
        [agentId],
      );
      const fake = makeFakeRuntime(
        new Map([[agentId, 'running']]),
        undefined,
        undefined,
        undefined,
        'pre',
      );
      const drain = channels();
      const { loop } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // The resolve attempt failed before ITS dispatch, but the inherited
      // token still names an earlier unknown dispatch: the fence stays and no
      // prompt is sent into the possibly-retiring host.
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      expect(drain.drains).toEqual([]);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBe('stale');
      expect(after?.lease_holder).toBeNull();
      expect(after?.attempts).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('a stop that fails before dispatch finishes and drains the held prompt (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await stoppedRunning(pool, agentId);
      const fake = makeFakeRuntime(
        new Map([[agentId, 'running']]),
        undefined,
        undefined,
        undefined,
        'pre',
      );
      const drain = channels();
      const { loop, logs } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // Nothing reached the gateway: the old host is still the executor, so
      // the claim finishes (clearing the token) and drains.
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      expect(drain.drains).toEqual([agentId]);
      expect(logs.some((line) => line.includes('step failed'))).toBe(true);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.lease_holder).toBeNull();
      expect(after?.attempts).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('an unknown stop dispatch leaves the lease and token for the next claim (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      await stoppedRunning(pool, agentId);
      const fake = makeFakeRuntime(
        new Map([[agentId, 'running']]),
        undefined,
        undefined,
        undefined,
        'post',
      );
      const drain = channels();
      const { loop, logs } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // The admission may have been accepted: keep the projection `stopping`
      // (lease + token) until the lease expires; the next claim clears and
      // decides from the observed state.
      expect(drain.drains).toEqual([]);
      expect(logs.some((line) => line.includes('stop outcome unknown'))).toBe(true);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).not.toBeNull();
      expect(after?.lease_holder).not.toBeNull();
      expect(after?.attempts).toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('an inherited token over a running sandbox resolves with a stop, never a converge (#462)', async () => {
    const { s, pools, agentIds } = await setup(1);
    const pool = pools[0] as Pool;
    const agentId = agentIds[0] as string;
    try {
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agentId, 'running', { type: 'user', sub: 'alice' });
      await pool.query(
        `UPDATE agent_runtime ar
            SET observed_state = 'running',
                applied_generation = (SELECT generation FROM agents WHERE id = $1),
                attempts = 0, next_attempt_at = now(),
                lease_holder = NULL, lease_expires_at = NULL,
                stop_intent = 'stale'
          WHERE ar.agent_id = $1`,
        [agentId],
      );
      const fake = makeFakeRuntime(new Map([[agentId, 'running']]));
      const drain = channels();
      const { loop } = makeLoop(pool, fake.runtime, { channels: drain.slice });
      await loop.tickOnce();
      // The observation cannot prove the old stop will not land: the loop
      // re-runs the stop (phase-authoritative) instead of converging/draining.
      expect(fake.intervals.map((entry) => entry.op)).toEqual(['stop']);
      expect(drain.drains).toEqual([]);
      const after = await row(pool, agentId);
      expect(after?.stop_intent).toBeNull();
      expect(after?.observed_state).toBe('stopping');
    } finally {
      await s.drop();
    }
  });
});
