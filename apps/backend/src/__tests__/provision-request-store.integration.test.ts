// #367 — DB integration for the provisioning ledger (migration 027). Runs
// against a real PostgreSQL when TEST_DATABASE_URL is set; skips in-container
// (the PR's `postgres:16` CI job is the evidence). Starts from a bare
// `createTestSchema()` + `runMigrations`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  createAgent,
  getProvisionRequest,
  insertProvisionRequestIfAbsent,
  markProvisionRequestFailed,
  recordProvisionAgent,
  takeOverFailedProvisionRequest,
  takeOverStaleProvisionRequest,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

async function withSchema(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

async function seedAgent(pool: Pool, ownerSub: string): Promise<string> {
  await upsertUser(pool, { sub: ownerSub, username: 'owner', groups: [] });
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name: `ledger-${id.slice(0, 8)}`,
    description: '',
    ownerSub,
    harness: 'ocbox',
    storageMode: 'private',
    volumeName: `agent-${id.slice(0, 13)}`,
    sharedVolumeName: null,
  });
  return id;
}

const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);

describeWithDatabase('provision request ledger (integration)', () => {
  it('migration 027 applies, re-runs are a no-op, and its SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('027-provision-requests.sql');
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);
      const sql = readFileSync(join(MIGRATIONS_DIR, '027-provision-requests.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('the unique claim is insert-winner-first; the loser reads the winning hash', async () => {
    await withSchema(async (pool) => {
      const winner = await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-a',
        idempotencyKey: 'key-0001',
        requestHash: HASH,
        holder: 'holder-1',
      });
      expect(winner.inserted).toBe(true);
      expect(winner.row.state).toBe('pending');
      const loser = await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-a',
        idempotencyKey: 'key-0001',
        requestHash: OTHER_HASH,
        holder: 'holder-2',
      });
      expect(loser.inserted).toBe(false);
      expect(loser.row.requestHash).toBe(HASH);
      expect(loser.row.agentId).toBeNull();
      // Another owner's identical key is a separate row.
      const otherOwner = await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-b',
        idempotencyKey: 'key-0001',
        requestHash: HASH,
        holder: 'holder-1',
      });
      expect(otherOwner.inserted).toBe(true);
    });
  });

  it('recordAgent publishes created+agent_id atomically; deleting the agent leaves a tombstone', async () => {
    await withSchema(async (pool) => {
      const agentId = await seedAgent(pool, 'owner-a');
      await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-a',
        idempotencyKey: 'key-0002',
        requestHash: HASH,
        holder: 'holder-1',
      });
      await recordProvisionAgent(pool, 'owner-a', 'key-0002', agentId, 'holder-1');
      const published = await getProvisionRequest(pool, 'owner-a', 'key-0002');
      expect(published?.state).toBe('created');
      expect(published?.agentId).toBe(agentId);
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      const tombstone = await getProvisionRequest(pool, 'owner-a', 'key-0002');
      expect(tombstone?.state).toBe('created');
      expect(tombstone?.agentId).toBeNull();
    });
  });

  it('a stale pending row is taken over once; a fresh one is refused', async () => {
    await withSchema(async (pool) => {
      await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-a',
        idempotencyKey: 'key-0004',
        requestHash: HASH,
        holder: 'holder-1',
      });
      const freshCutoff = new Date(Date.now() - 60_000);
      await expect(
        takeOverStaleProvisionRequest(pool, 'owner-a', 'key-0004', freshCutoff, 'holder-2'),
      ).resolves.toBe(false);
      await pool.query(
        `UPDATE provision_requests SET updated_at = now() - interval '1 hour'
          WHERE owner_sub = 'owner-a' AND idempotency_key = 'key-0004'`,
      );
      await expect(
        takeOverStaleProvisionRequest(pool, 'owner-a', 'key-0004', freshCutoff, 'holder-2'),
      ).resolves.toBe(true);
      await expect(
        takeOverStaleProvisionRequest(pool, 'owner-a', 'key-0004', freshCutoff, 'holder-2'),
      ).resolves.toBe(false);
    });
  });

  it('failed rows are taken over exactly once; the state check refuses a bogus value', async () => {
    await withSchema(async (pool) => {
      await insertProvisionRequestIfAbsent(pool, {
        ownerSub: 'owner-a',
        idempotencyKey: 'key-0003',
        requestHash: HASH,
        holder: 'holder-1',
      });
      await markProvisionRequestFailed(pool, 'owner-a', 'key-0003', 'holder-1');
      expect((await getProvisionRequest(pool, 'owner-a', 'key-0003'))?.state).toBe('failed');
      await expect(
        takeOverFailedProvisionRequest(pool, 'owner-a', 'key-0003', 'holder-2'),
      ).resolves.toBe(true);
      await expect(
        takeOverFailedProvisionRequest(pool, 'owner-a', 'key-0003', 'holder-2'),
      ).resolves.toBe(false);
      expect((await getProvisionRequest(pool, 'owner-a', 'key-0003'))?.state).toBe('pending');
      await expect(
        pool.query(
          `INSERT INTO provision_requests (owner_sub, idempotency_key, request_hash, state)
           VALUES ('owner-a', 'key-bogus', $1, 'bogus')`,
          [HASH],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});
