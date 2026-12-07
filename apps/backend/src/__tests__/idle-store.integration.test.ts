// #374 — the idle sweep's SQL against real PostgreSQL (the PR's postgres:16
// CI job is the evidence; the suite skips in-container when TEST_DATABASE_URL
// is unset). Covers migration 029's additive defaults and the candidate
// query's filters, evidence booleans and idempotent deadline write. The
// guarded intent itself is covered in agent-runtime-store.integration.test.ts.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_IDLE_STOP_MINUTES,
  DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
  DEFAULT_MAX_KEEP_RUNNING_MINUTES,
} from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  bindIdleStore,
  createAgent,
  enqueueOutbox,
  getQuotas,
  runMigrations,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR } from '../db/migrate.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const IDLE_SINCE = new Date(Date.now() - 120_000);

async function setup(): Promise<{ s: TestSchema; pool: Pool }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  return { s, pool };
}

async function makeAgent(pool: Pool, label: string): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name: `${label}-${id.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
  });
  return id;
}

async function arrange(
  pool: Pool,
  id: string,
  opts: {
    desired?: 'running' | 'stopped';
    observed?: 'off' | 'starting' | 'running' | 'stopping' | 'error';
    applied?: number | null;
    attempts?: number;
    keepRunningUntil?: Date | null;
    offering?: number | null;
    status?: { sessionState?: string | null; reportedState?: string | null } | null;
  } = {},
): Promise<void> {
  const desired = opts.desired ?? 'running';
  const observed = opts.observed ?? 'running';
  const applied = opts.applied === undefined ? 1 : opts.applied;
  const attempts = opts.attempts ?? 0;
  await pool.query(
    `UPDATE agents
        SET desired_state = $2, keep_running_until = $3, offering_idle_stop_minutes = $4
      WHERE id = $1`,
    [id, desired, opts.keepRunningUntil ?? null, opts.offering ?? null],
  );
  await pool.query(
    `INSERT INTO agent_runtime
       (agent_id, observed_state, applied_generation, attempts, next_attempt_at, updated_at)
     VALUES ($1, $2, $3, $4, now(), now())
     ON CONFLICT (agent_id) DO UPDATE
       SET observed_state = EXCLUDED.observed_state,
           applied_generation = EXCLUDED.applied_generation,
           attempts = EXCLUDED.attempts`,
    [id, observed, applied, attempts],
  );
  if (opts.status !== null) {
    await pool.query(
      `INSERT INTO agent_status
         (agent_id, session_state, reported_state, seen_at, last_activity_at)
       VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (agent_id) DO UPDATE
         SET session_state = EXCLUDED.session_state,
             reported_state = EXCLUDED.reported_state,
             last_activity_at = EXCLUDED.last_activity_at`,
      [id, opts.status?.sessionState ?? null, opts.status?.reportedState ?? null, IDLE_SINCE],
    );
  }
}

describeWithDatabase('idle store (integration, #374)', () => {
  it('migration 029 applies from a bare schema, re-runs as a no-op, and pins the shared defaults', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('029-idle-stop.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '029-idle-stop.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();

      const quotas = await getQuotas(pool);
      expect(quotas.idleStopMinutes).toBe(DEFAULT_IDLE_STOP_MINUTES);
      expect(quotas.idleStopTerminalMinutes).toBe(DEFAULT_IDLE_STOP_TERMINAL_MINUTES);
      expect(quotas.maxKeepRunningMinutes).toBe(DEFAULT_MAX_KEEP_RUNNING_MINUTES);

      // The new agents/agent_runtime columns accept their values.
      const agentId = randomUUID();
      await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
      await createAgent(pool, {
        id: agentId,
        name: 'migration-probe',
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      await pool.query(
        `UPDATE agents SET keep_running_until = now() + interval '1 hour',
                offering_idle_stop_minutes = 15 WHERE id = $1`,
        [agentId],
      );
      await pool.query(
        `INSERT INTO agent_runtime (agent_id, idle_stop_at) VALUES ($1, now())
         ON CONFLICT (agent_id) DO UPDATE SET idle_stop_at = EXCLUDED.idle_stop_at`,
        [agentId],
      );
    } finally {
      await s.drop();
    }
  });

  it('listIdleCandidates filters to running/current/not-errored rows with the evidence', async () => {
    const { s, pool } = await setup();
    try {
      const current = await makeAgent(pool, 'current');
      await arrange(pool, current, {
        keepRunningUntil: new Date(Date.now() + 600_000),
        offering: 15,
        status: { sessionState: 'working', reportedState: 'idle' },
      });
      const stopped = await makeAgent(pool, 'stopped');
      await arrange(pool, stopped, { desired: 'stopped' });
      const offObserved = await makeAgent(pool, 'off-observed');
      await arrange(pool, offObserved, { observed: 'off' });
      const starting = await makeAgent(pool, 'starting');
      await arrange(pool, starting, { observed: 'starting' });
      const errored = await makeAgent(pool, 'errored');
      await arrange(pool, errored, { observed: 'error' });
      const stale = await makeAgent(pool, 'stale-generation');
      await arrange(pool, stale, { applied: 0 });
      const exhausted = await makeAgent(pool, 'exhausted');
      await arrange(pool, exhausted, { attempts: 8 });

      // A requested permission and an undelivered prompt on the current row.
      const sessionId = randomUUID();
      await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
        sessionId,
        current,
        'alice',
      ]);
      await enqueueOutbox(pool, {
        agentId: current,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'undelivered' },
        createdBy: 'alice',
      });
      await pool.query(
        `INSERT INTO session_permission_requests
           (session_id, request_id, agent_id, options, expires_at)
         VALUES ($1, 'r1', $2, '{allow_once}'::text[], now() + interval '5 minutes')`,
        [sessionId, current],
      );

      const store = bindIdleStore(pool);
      const candidates = await store.listIdleCandidates(8);
      expect(candidates.map((c) => c.agentId)).toEqual([current]);
      const row = candidates[0];
      expect(row?.harness).toBe('ccbox');
      expect(row?.observedState).toBe('running');
      expect(row?.appliedGeneration).toBe(1);
      expect(row?.offeringIdleStopMinutes).toBe(15);
      expect(row?.keepRunningUntil).toBeInstanceOf(Date);
      expect(row?.sessionState).toBe('working');
      expect(row?.reportedState).toBe('idle');
      expect(row?.lastActivityAt).toEqual(IDLE_SINCE);
      expect(row?.hasPendingPermission).toBe(true);
      expect(row?.hasUndeliveredPrompt).toBe(true);
    } finally {
      await s.drop();
    }
  });

  it('setDeadline is idempotent and clears', async () => {
    const { s, pool } = await setup();
    try {
      const agentId = await makeAgent(pool, 'deadline');
      await arrange(pool, agentId);
      const store = bindIdleStore(pool);
      const deadline = new Date(Date.now() + 30 * 60_000);
      await store.setDeadline(agentId, deadline);
      const first = await pool.query<{ idle_stop_at: Date; xmin: string }>(
        'SELECT idle_stop_at, xmin::text AS xmin FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      await store.setDeadline(agentId, deadline);
      const second = await pool.query<{ idle_stop_at: Date; xmin: string }>(
        'SELECT idle_stop_at, xmin::text AS xmin FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(second.rows[0]?.idle_stop_at).toEqual(first.rows[0]?.idle_stop_at);
      // The no-op write leaves the row version untouched (`IS DISTINCT FROM`).
      expect(second.rows[0]?.xmin).toBe(first.rows[0]?.xmin);

      await store.setDeadline(agentId, null);
      const cleared = await pool.query<{ idle_stop_at: Date | null }>(
        'SELECT idle_stop_at FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(cleared.rows[0]?.idle_stop_at).toBeNull();
    } finally {
      await s.drop();
    }
  });
});
