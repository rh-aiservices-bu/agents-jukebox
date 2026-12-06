// #375 — the message wake's store guard against real PostgreSQL (the CI
// postgres:16 job provides TEST_DATABASE_URL; locally the suite skips when it
// is unset). New file so #372's reconciler suite is not edited while #373/#376
// are in flight. The cases pin the burst guard: one intent write and one
// failure-budget reset per transition, never per message.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { bindAgentRuntimeStore, createAgent, upsertUser } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const ACTOR = { type: 'user', sub: 'alice' } as const;

async function setup(): Promise<{ s: TestSchema; pool: Pool; agentId: string }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentId = randomUUID();
  await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  return { s, pool, agentId };
}

async function runtimeRow(
  pool: Pool,
  agentId: string,
): Promise<Record<string, unknown> | undefined> {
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

describeWithDatabase('agent runtime store — ensureRunning (#375)', () => {
  it('writes the running intent for a stopped agent, then a second call is a no-op', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      const first = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(first?.state.desiredState).toBe('running');
      expect(first?.state.observedState).toBe('off');
      expect(first?.state.attempts).toBe(0);
      expect(first?.wrote).toBe(true);
      expect(await desiredState(pool, agentId)).toBe('running');
      const inserted = await runtimeRow(pool, agentId);
      expect(inserted).toBeDefined();
      expect(inserted?.attempts).toBe(0);
      expect(inserted?.last_error).toBeNull();

      const before = await runtimeRow(pool, agentId);
      const second = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(second?.state.desiredState).toBe('running');
      // #375 — the burst guard's no-op: no write, so no audit marker.
      expect(second?.wrote).toBe(false);
      // The burst guard: no intent write, no budget/timestamp touch.
      const after = await runtimeRow(pool, agentId);
      expect(after?.attempts).toBe(before?.attempts);
      expect(after?.next_attempt_at).toEqual(before?.next_attempt_at);
      expect(after?.updated_at).toEqual(before?.updated_at);
    } finally {
      await s.drop();
    }
  });

  it('resets an exhausted failure budget once, then holds the no-op', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      // A row mid-run: desired running, the budget spent, the backoff at one
      // hour (the loop's ceiling).
      await store.setDesiredState(agentId, 'running', ACTOR);
      await pool.query(
        `UPDATE agent_runtime
            SET attempts = 8, last_error = 'agent_runtime_failed',
                next_attempt_at = now() + interval '1 hour'
          WHERE agent_id = $1`,
        [agentId],
      );
      const first = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(first?.state.attempts).toBe(0);
      expect(first?.state.lastError).toBeNull();
      expect(first?.wrote).toBe(true);
      const reset = await runtimeRow(pool, agentId);
      expect(reset?.attempts).toBe(0);
      expect(reset?.last_error).toBeNull();
      expect(new Date(reset?.next_attempt_at as string).getTime()).toBeLessThanOrEqual(Date.now());

      const before = await runtimeRow(pool, agentId);
      const second = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(second?.state.attempts).toBe(0);
      expect(second?.wrote).toBe(false);
      const after = await runtimeRow(pool, agentId);
      expect(after?.attempts).toBe(before?.attempts);
      expect(after?.next_attempt_at).toEqual(before?.next_attempt_at);
      expect(after?.updated_at).toEqual(before?.updated_at);
    } finally {
      await s.drop();
    }
  });

  it('returns undefined for an unknown agent id and writes nothing', async () => {
    const { s, pool } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await expect(
        store.ensureRunning(randomUUID(), ACTOR, { attemptBound: 8 }),
      ).resolves.toBeUndefined();
      const count = await pool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM agent_runtime',
      );
      expect(count.rows[0]?.n).toBe('0');
    } finally {
      await s.drop();
    }
  });

  it('two concurrent wakes on a stopped agent write one row, one intent', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      const results = await Promise.all([
        store.ensureRunning(agentId, ACTOR, { attemptBound: 8 }),
        store.ensureRunning(agentId, ACTOR, { attemptBound: 8 }),
      ]);
      expect(results.every((result) => result?.state.desiredState === 'running')).toBe(true);
      // #375 — exactly one of the two racing calls committed the intent.
      expect(results.filter((result) => result?.wrote === true)).toHaveLength(1);
      expect(await desiredState(pool, agentId)).toBe('running');
      const rows = await pool.query<{ attempts: number }>(
        'SELECT attempts FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.attempts).toBe(0);
    } finally {
      await s.drop();
    }
  });
});
