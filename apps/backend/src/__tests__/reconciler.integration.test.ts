// #372 — the reconciler against real PostgreSQL (the CI postgres:16 job
// provides TEST_DATABASE_URL; locally the suite skips when it is unset). Every
// case builds its own throwaway schema and drops it. This file is the SQL
// evidence: the migration applies on an empty schema, `FOR UPDATE SKIP
// LOCKED` + the time lease never let two pools step one agent concurrently,
// an expired lease is taken over, the upgrade seed starts nothing, and the
// holder-checked finish / discard+restore behave.
import { randomUUID } from 'node:crypto';
import type { Agent, AgentStatus } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

import { AgentRuntimeError, projectAgentStatus } from '../agents/runtime.js';
import { bindAgentStore } from '../agents/store.js';
import {
  bindAgentRuntimeStore,
  createAgent,
  type LifecycleState,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  type ClaimedRuntime,
  claimDueAgents,
  finishClaim,
  renewLease,
} from '../reconciler/lease.js';
import { createReconcileLoop, type LeaseFns, type ReconcileLoopDeps } from '../reconciler/loop.js';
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
 *  map, the steps record intervals (and may await a gate) without a gateway. */
function makeFakeRuntime(
  phases: Map<string, AgentStatus> = new Map(),
  gate?: Promise<void>,
  failOp?: StepInterval['op'],
) {
  const intervals: StepInterval[] = [];
  const mutating: string[] = [];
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
  };
  const runtime: ReconcileLoopDeps['runtime'] = {
    observe: async (agent: Agent) => phases.get(agent.id) ?? 'off',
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
  };
  return { runtime, intervals, mutating };
}

async function setup(
  agentCount = 0,
): Promise<{ s: TestSchema; pools: Pool[]; agentIds: string[] }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentIds: string[] = [];
  for (let i = 0; i < agentCount; i += 1) {
    const id = randomUUID();
    await createAgent(pool, {
      id,
      name: `agent-${i}-${id.slice(0, 8)}`,
      description: '',
      ownerSub: 'alice',
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${id}`,
      sharedVolumeName: null,
    });
    agentIds.push(id);
  }
  return { s, pools: [pool], agentIds };
}

function makeLoop(
  pool: Pool,
  runtime: ReconcileLoopDeps['runtime'],
  opts?: { holder?: string; lease?: LeaseFns },
): { loop: ReturnType<typeof createReconcileLoop>; logs: string[] } {
  const logs: string[] = [];
  const loop = createReconcileLoop({
    db: pool,
    agentStore: bindAgentStore(pool),
    runtimeStore: bindAgentRuntimeStore(pool),
    runtime,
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
      };
      expect(await renewLease(pool, agentId, 'holder-b')).toBe(false);
      expect(
        await finishClaim(pool, agentId, 'holder-b', intent, {
          observedState: 'running',
          attempts: 'increment',
          lastError: 'agent_runtime_failed',
          nextAttemptAt: new Date(Date.now() + 60_000),
        }),
      ).toBe(false);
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
      expect(
        await finishClaim(pool, agentId, 'holder-a', intent, {
          observedState: 'starting',
          appliedGeneration: 1,
          attempts: 'reset',
          lastError: null,
          nextAttemptAt: new Date(Date.now() - 1),
        }),
      ).toBe(true);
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

      // A restore for a vanished agent row is silent (FK 23503 swallowed).
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      await runtimeStore.restore(prior as LifecycleState);
      expect(await row(pool, agentId)).toBeUndefined();
    } finally {
      await s.drop();
    }
  });
});
