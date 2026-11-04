import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import { getGlobalNetworkPolicy, upsertGlobalNetworkPolicy } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

// #91 — DB integration for `global_network_policy` (migration 010) and its
// store. Runs against a real PostgreSQL when TEST_DATABASE_URL is set; skips
// in-container (no Postgres) — the PR's `postgres:16` CI job is the evidence.
// Starts from a bare `createTestSchema()` + `runMigrations` (never an
// already-migrated schema).
async function withPolicyDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool(2);
    await runMigrations(pool, { dir: MIGRATIONS_DIR });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('global network policy store (integration)', () => {
  it('migration 010 applies from a bare schema; re-runs are a no-op', async () => {
    await withPolicyDb(async (pool) => {
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR });
      expect(second.applied).toEqual([]);
      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM global_network_policy',
      );
      // No seed row: the env ceiling stays the fallback until the first save.
      expect(rows[0]?.count).toBe('0');
    });
  });

  it('absent before the first write; upsert round-trips and stays a singleton', async () => {
    await withPolicyDb(async (pool) => {
      expect(await getGlobalNetworkPolicy(pool)).toBeUndefined();

      const created = await upsertGlobalNetworkPolicy(pool, {
        mode: 'allowlist',
        allowedHosts: ['github.com', '*.example.com'],
        blockedHosts: ['evil.example.com'],
        updatedBy: 'admin-sub',
      });
      expect(created).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com', '*.example.com'],
        blockedHosts: ['evil.example.com'],
        updatedBy: 'admin-sub',
      });
      expect(created.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      const updated = await upsertGlobalNetworkPolicy(pool, {
        mode: 'open',
        allowedHosts: [],
        blockedHosts: ['telemetry.example.com'],
        updatedBy: 'other-admin',
      });
      expect(updated).toMatchObject({
        mode: 'open',
        allowedHosts: [],
        blockedHosts: ['telemetry.example.com'],
        updatedBy: 'other-admin',
      });

      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM global_network_policy',
      );
      expect(rows[0]?.count).toBe('1');
      expect(await getGlobalNetworkPolicy(pool)).toEqual(updated);
    });
  });

  it('the mode CHECK rejects a value outside allowlist/open', async () => {
    await withPolicyDb(async (pool) => {
      await expect(
        pool.query(
          `INSERT INTO global_network_policy (id, mode, updated_by) VALUES (1, 'denyall', 'admin-sub')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('the singleton CHECK rejects a second id', async () => {
    await withPolicyDb(async (pool) => {
      await expect(
        pool.query(
          `INSERT INTO global_network_policy (id, mode, updated_by) VALUES (2, 'open', 'admin-sub')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('read-time normalization throws on an unrepresentable stored entry (a manual INSERT)', async () => {
    await withPolicyDb(async (pool) => {
      // The API refuses these, so only a direct INSERT can produce them —
      // and the read must fail loud rather than silently widen/narrow.
      await pool.query(
        `INSERT INTO global_network_policy (id, mode, allowed_hosts, updated_by)
         VALUES (1, 'allowlist', ARRAY['8.8.8.8'], 'admin-sub')`,
      );
      await expect(getGlobalNetworkPolicy(pool)).rejects.toThrow(/allowed_hosts/);
    });
  });

  it('stored mixed-case entries are normalized on read (the composer compares lowercase)', async () => {
    await withPolicyDb(async (pool) => {
      await pool.query(
        `INSERT INTO global_network_policy (id, mode, allowed_hosts, blocked_hosts, updated_by)
         VALUES (1, 'allowlist', ARRAY['GitHub.com'], ARRAY['Evil.Example.com'], 'admin-sub')`,
      );
      expect(await getGlobalNetworkPolicy(pool)).toMatchObject({
        allowedHosts: ['github.com'],
        blockedHosts: ['evil.example.com'],
      });
    });
  });
});
