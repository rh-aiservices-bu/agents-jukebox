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
  clearAllSessionTiers,
  clearManifestTier,
  clearReportedTier,
  clearSessionTier,
  createAgent,
  deleteForAgent,
  getAgentStatus,
  touchSeen,
  upsertManifest,
  upsertReported,
  upsertSession,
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
      // New word: the stamp moves — the row exists (not vacuous on
      // undefined) and its stamp is a NEW instant, not the old one
      // (r3 LOW: `not.toBeNull()` alone cannot tell "moved" from
      // "unchanged").
      await new Promise((r) => setTimeout(r, 5));
      const changed = await upsertReported(pool, id, { state: 'blocked', kind: 'permission' });
      expect(changed).toBeDefined();
      expect(changed?.lastActivityAt).toBeTruthy();
      expect(changed?.lastActivityAt).not.toBe(stamp1);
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

  // The manifest-tier clear mirrors clearReportedTier's end-of-life
  // (r2 LOW: it shipped with no store test, and the suite skips
  // in-container, so CI is the only gate on the column list).
  it('clearManifestTier nulls manifest_* only — reported_* + last_activity_at untouched', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'clear-manifest');
      await upsertReported(pool, id, { state: 'working', progress: 3 });
      await upsertManifest(pool, id, { state: 'blocked' });
      await clearManifestTier(pool, id);
      const row = await getAgentStatus(pool, id);
      expect(row).toMatchObject({
        manifestState: null,
        manifestAt: null,
        reportedState: 'working',
        reportedProgress: 3,
      });
      expect(row?.reportedAt).not.toBeNull();
      expect(row?.lastActivityAt).not.toBeNull();
      expect(row?.seenAt).not.toBeNull();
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
      expect(before?.lastActivityAt).not.toBeNull();
      // A REAL pause (not fake timers), same as the 12.5 test above: the
      // stamps are Postgres `now()` — the DB clock is the platform clock
      // under test, so the pause makes a wrongly-moved stamp visible.
      await new Promise((r) => setTimeout(r, 5));
      await upsertManifest(pool, id, { state: 'idle' });
      const after = await getAgentStatus(pool, id);
      // The manifest write must not move ANY reported_* column — they
      // stay byte-identical. (last_activity_at DOES move here: the word
      // changed, see the stamp test below — the 12.3 column scoping
      // guards reported_*, not the shared stamp.)
      expect(after).toEqual({
        ...before,
        manifestState: 'idle',
        manifestAt: expect.any(String),
        seenAt: expect.any(String),
        lastActivityAt: expect.any(String),
      });
      expect(after?.manifestAt).not.toBeNull();
    });
  });

  it('upsertManifest stamps last_activity_at only on a manifest state-word change (12.5, r2)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'manifest-stamp');
      // First manifest verdict: the insert leg stamps (a first verdict
      // IS a state entry), with NULL reported_* beside it.
      const first = await upsertManifest(pool, id, { state: 'working' });
      expect(first?.lastActivityAt).not.toBeNull();
      expect(first?.reportedState).toBeNull();
      const stamp1 = first?.lastActivityAt;
      // Same word re-sweep: the stamp does NOT move (a REAL pause makes
      // a wrongly-moved stamp visible — Postgres now() under test).
      await new Promise((r) => setTimeout(r, 5));
      const same = await upsertManifest(pool, id, { state: 'working' });
      expect(same?.lastActivityAt).toBe(stamp1);
      // A different manifest word moves the stamp — and never touches
      // the reported_* columns (the guard is word-scoped, not tier-blind).
      // The row must EXIST (not vacuous on undefined, r3 LOW) and the
      // stamp must be a NEW instant, not the first one.
      await new Promise((r) => setTimeout(r, 5));
      const changed = await upsertManifest(pool, id, { state: 'idle' });
      expect(changed).toBeDefined();
      expect(changed?.lastActivityAt).toBeTruthy();
      expect(changed?.lastActivityAt).not.toBe(stamp1);
      // Same-word again after the change: byte-identical to the new stamp.
      await new Promise((r) => setTimeout(r, 5));
      const same2 = await upsertManifest(pool, id, { state: 'idle' });
      expect(same2?.lastActivityAt).toBe(changed?.lastActivityAt);
      expect(same2?.reportedState).toBeNull();
      expect(same2?.reportedAt).toBeNull();
    });
  });

  it('upsertManifest on a stub-row-less agent creates the row with NULL reported_* (no fabricated columns)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'manifest-stub');
      // No upsertReported, no touchSeen — the manifest write is the
      // row's first existence: reported_* must be NULL, never
      // fabricated defaults. last_activity_at is NOT null anymore (r2):
      // a first manifest verdict IS a state entry, so the insert leg
      // stamps it.
      const row = await upsertManifest(pool, id, { state: 'working' });
      expect(row).toMatchObject({
        manifestState: 'working',
        reportedState: null,
        reportedKind: null,
        reportedMsg: null,
        reportedProgress: null,
        reportedApp: null,
        reportedAt: null,
      });
      expect(row?.lastActivityAt).not.toBeNull();
      expect(row?.manifestAt).not.toBeNull();
      // A later OSC report takes over cleanly from the manifest-only row.
      const stamped = await upsertReported(pool, id, { state: 'blocked', kind: 'permission' });
      expect(stamped?.reportedState).toBe('blocked');
      expect(stamped?.manifestState).toBe('working');
      expect(stamped?.lastActivityAt).not.toBeNull();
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

  it('upsertSession writes only session_*, stamps on the word change, and both clears are scoped (24.3)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'session-tier');
      await upsertReported(pool, id, { state: 'working' });
      const first = await upsertSession(pool, id, { state: 'blocked', kind: 'permission' });
      expect(first).toMatchObject({
        sessionState: 'blocked',
        sessionKind: 'permission',
        reportedState: 'working',
      });
      const stamp1 = first?.lastActivityAt;
      // REAL pauses, not fake timers: the stamp is Postgres `now()` inside
      // the SQL, which deterministic time control cannot drive (same
      // exception as the reported-tier test above).
      await new Promise((r) => setTimeout(r, 5));
      // Same word: the stamp does not move (12.5).
      const same = await upsertSession(pool, id, { state: 'blocked', kind: null });
      expect(same?.lastActivityAt).toBe(stamp1);
      expect(same?.sessionKind).toBeNull();
      // New word: it moves.
      await new Promise((r) => setTimeout(r, 5));
      const changed = await upsertSession(pool, id, { state: 'idle', kind: null });
      expect(changed?.lastActivityAt).not.toBe(stamp1);
      // The per-agent clear keeps reported_* (the OSC fallback) ...
      await clearSessionTier(pool, id);
      await expect(getAgentStatus(pool, id)).resolves.toMatchObject({
        sessionState: null,
        sessionKind: null,
        reportedState: 'working',
      });
      // ... and the boot clear is global.
      await upsertSession(pool, id, { state: 'working', kind: null });
      await expect(clearAllSessionTiers(pool)).resolves.toBeGreaterThanOrEqual(1);
      await expect(getAgentStatus(pool, id)).resolves.toMatchObject({
        sessionState: null,
        sessionKind: null,
      });
    });
  });

  it('024 CHECK rejects a bad session_state and a bad session_kind (23514)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'session-check');
      await expect(
        pool.query(
          `INSERT INTO agent_status (agent_id, session_state, seen_at) VALUES ($1, 'napping', now())`,
          [id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `INSERT INTO agent_status (agent_id, session_kind, seen_at) VALUES ($1, 'question', now())`,
          [id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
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
