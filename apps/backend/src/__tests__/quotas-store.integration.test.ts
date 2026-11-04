// #94 — DB integration for `quotas` (migration 009) and its store. Runs
// against a real PostgreSQL when TEST_DATABASE_URL is set; skips in-container
// (no Postgres) — the PR's `postgres:16` CI job is the evidence. Starts from a
// bare `createTestSchema()` + `runMigrations` (never an already-migrated
// schema, the 8.1 rule).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import { DEFAULT_MAX_AGENTS_PER_USER } from '../agents/limits.js';
import {
  DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
  getQuotas,
  seedQuotasFromEnv,
  updateQuotas,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

/** A migrated schema (the migration seeded the singleton row). */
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

describeWithDatabase('quotas store (integration)', () => {
  it('migration 009 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('009-quotas.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '009-quotas.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('getQuotas with no row returns the compiled defaults with a null updatedBy', async () => {
    await withSchema(async (pool) => {
      await pool.query('DELETE FROM quotas');
      await expect(getQuotas(pool)).resolves.toEqual({
        maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
        maxRunningAgentsPerUser: DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
        updatedBy: null,
        updatedAt: null,
      });
    });
  });

  it('the migration seeds the singleton row with the compiled defaults', async () => {
    await withSchema(async (pool) => {
      const row = await getQuotas(pool);
      expect(row.maxAgentsPerUser).toBe(DEFAULT_MAX_AGENTS_PER_USER);
      expect(row.maxRunningAgentsPerUser).toBe(DEFAULT_MAX_RUNNING_AGENTS_PER_USER);
      expect(row.updatedBy).toBeNull();
      expect(row.updatedAt).not.toBeNull();
    });
  });

  it('updateQuotas writes updated_by/updated_at, keeps the untouched column, and persists across reads', async () => {
    await withSchema(async (pool) => {
      const first = await updateQuotas(pool, { maxAgentsPerUser: 7 }, 'admin-sub');
      expect(first).toMatchObject({
        maxAgentsPerUser: 7,
        maxRunningAgentsPerUser: 0,
        updatedBy: 'admin-sub',
      });

      const second = await updateQuotas(pool, { maxRunningAgentsPerUser: 3 }, 'admin-2');
      expect(second).toMatchObject({
        maxAgentsPerUser: 7,
        maxRunningAgentsPerUser: 3,
        updatedBy: 'admin-2',
      });
      expect(new Date(second.updatedAt ?? '').getTime()).toBeGreaterThanOrEqual(
        new Date(first.updatedAt ?? '').getTime(),
      );

      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 7,
        maxRunningAgentsPerUser: 3,
        updatedBy: 'admin-2',
      });
    });
  });

  it('the CHECK constraints reject a negative limit', async () => {
    await withSchema(async (pool) => {
      await expect(
        pool.query('UPDATE quotas SET max_agents_per_user = -1 WHERE id = 1'),
      ).rejects.toThrow();
      await expect(
        pool.query('UPDATE quotas SET max_running_agents_per_user = -2 WHERE id = 1'),
      ).rejects.toThrow();
    });
  });

  it('seedQuotasFromEnv applies the env value while the row is unedited', async () => {
    await withSchema(async (pool) => {
      await seedQuotasFromEnv(pool, 9);
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 9,
        updatedBy: null,
      });

      // A restart with an unchanged env writes nothing (the value is already
      // there; the statement is a no-op), and a different env value still
      // applies while the row is unedited.
      await seedQuotasFromEnv(pool, 4);
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 4,
        updatedBy: null,
      });
    });
  });

  it('an admin edit survives the env seed; a later env change never clobbers it', async () => {
    await withSchema(async (pool) => {
      await seedQuotasFromEnv(pool, 3);
      await updateQuotas(pool, { maxAgentsPerUser: 12 }, 'admin-sub');

      // The same env value now must NOT overwrite the admin's 12.
      await seedQuotasFromEnv(pool, 3);
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 12,
        updatedBy: 'admin-sub',
      });

      // Nor a changed env value.
      await seedQuotasFromEnv(pool, 20);
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 12,
        updatedBy: 'admin-sub',
      });
    });
  });

  it('updateQuotas creates the row if it was removed', async () => {
    await withSchema(async (pool) => {
      await pool.query('DELETE FROM quotas');
      const row = await updateQuotas(pool, { maxRunningAgentsPerUser: 1 }, 'admin-sub');
      expect(row).toMatchObject({
        maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
        maxRunningAgentsPerUser: 1,
        updatedBy: 'admin-sub',
      });
    });
  });
});
