// #201 — the agent_status store against a real PostgreSQL (CI's
// postgres:16 job is the evidence; SKIPS in-container without
// TEST_DATABASE_URL). Migration 013 discipline, the CHECK mirrors, the
// FK cascade, the 12.5 stamp semantics, the clear semantics and the
// 12.3 column-scoped manifest guard.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  clearReportedTier,
  createAgent,
  deleteForAgent,
  getAgentStatus,
  touchSeen,
  upsertManifest,
  upsertReported,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

async function withAgentsDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

async function createTestAgent(pool: Pool, name: string): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
  });
  return id;
}

describeWithDatabase('agent status store (integration)', () => {
  it('migration 013 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('013-agent-status.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '013-agent-status.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('CHECK rejects a bad reported_state (23514) and out-of-range progress', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'check-guard');
      await expect(
        pool.query(
          `INSERT INTO agent_status (agent_id, reported_state, seen_at) VALUES ($1, 'napping', now())`,
          [id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `INSERT INTO agent_status (agent_id, reported_progress, seen_at) VALUES ($1, 101, now())`,
          [id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('FK cascade removes the row on agent delete', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'cascade');
      await upsertReported(pool, id, { state: 'working' });
      await expect(getAgentStatus(pool, id)).resolves.toMatchObject({ reportedState: 'working' });
      await pool.query('DELETE FROM agents WHERE id = $1', [id]);
      await expect(getAgentStatus(pool, id)).resolves.toBeUndefined();
    });
  });

  it('upsertReported stamps last_activity_at only on a state-word change (12.5)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'stamp');
      const first = await upsertReported(pool, id, { state: 'working', progress: 10 });
      expect(first?.lastActivityAt).not.toBeNull();
      const stamp1 = first?.lastActivityAt;
      // Same word: last_activity_at does NOT move. A REAL pause (not
      // fake timers) is required here: the stamp is written by Postgres
      // `now()` inside the store's SQL, which fake timers cannot drive —
      // the DB clock is the platform clock under test.
      await new Promise((r) => setTimeout(r, 5));
      const same = await upsertReported(pool, id, { state: 'working', progress: 40 });
      expect(same?.lastActivityAt).toBe(stamp1);
      // New word: the stamp moves.
      await new Promise((r) => setTimeout(r, 5));
      const changed = await upsertReported(pool, id, { state: 'blocked', kind: 'permission' });
      expect(changed?.lastActivityAt !== null && changed?.lastActivityAt !== stamp1).toBe(true);
      expect(changed?.reportedKind).toBe('permission');
    });
  });

  it('clearReportedTier nulls reported_* and keeps manifest_* + last_activity_at (Decision #10)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'clear');
      await upsertReported(pool, id, { state: 'blocked', kind: 'question', msg: 'hi', app: 'omp' });
      await upsertManifest(pool, id, { state: 'working' });
      await clearReportedTier(pool, id);
      const row = await getAgentStatus(pool, id);
      expect(row).toMatchObject({
        reportedState: null,
        reportedKind: null,
        reportedMsg: null,
        reportedProgress: null,
        reportedApp: null,
        reportedAt: null,
        manifestState: 'working',
      });
      expect(row?.manifestAt).not.toBeNull();
      expect(row?.lastActivityAt).not.toBeNull();
    });
  });

  it('upsertManifest touches only manifest_* — reported_* stay byte-identical (12.3 guard)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'manifest-guard');
      await upsertReported(pool, id, {
        state: 'working',
        progress: 7,
        msg: 'plodding',
        app: 'omp',
      });
      const before = await getAgentStatus(pool, id);
      await upsertManifest(pool, id, { state: 'idle' });
      const after = await getAgentStatus(pool, id);
      expect(after).toMatchObject({
        reportedState: before?.reportedState,
        reportedKind: before?.reportedKind,
        reportedMsg: before?.reportedMsg,
        reportedProgress: before?.reportedProgress,
        reportedApp: before?.reportedApp,
        reportedAt: before?.reportedAt,
        manifestState: 'idle',
      });
      expect(after?.manifestAt).not.toBeNull();
    });
  });

  it('deleteForAgent removes the row; touchSeen creates/stamps only seen_at', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'housekeeping');
      await touchSeen(pool, id);
      const stub = await getAgentStatus(pool, id);
      expect(stub).toMatchObject({ seenAt: expect.any(String), reportedState: null });
      await deleteForAgent(pool, id);
      await expect(getAgentStatus(pool, id)).resolves.toBeUndefined();
    });
  });

  it('unknown and malformed agent ids: get returns undefined, the writers no-op', async () => {
    await withAgentsDb(async (pool) => {
      for (const bad of ['not-a-uuid', '']) {
        await expect(getAgentStatus(pool, bad)).resolves.toBeUndefined();
        await expect(upsertReported(pool, bad, { state: 'idle' })).resolves.toBeUndefined();
        await expect(upsertManifest(pool, bad, { state: 'idle' })).resolves.toBeUndefined();
        await expect(clearReportedTier(pool, bad)).resolves.toBeUndefined();
        await expect(deleteForAgent(pool, bad)).resolves.toBeUndefined();
        await expect(touchSeen(pool, bad)).resolves.toBeUndefined();
      }
    });
  });
});
