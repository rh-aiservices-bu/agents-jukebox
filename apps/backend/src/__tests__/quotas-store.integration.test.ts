// #94 — DB integration for `quotas` (migration 009) and its store. Runs
// against a real PostgreSQL when TEST_DATABASE_URL is set; skips in-container
// (no Postgres) — the PR's `postgres:16` CI job is the evidence. Starts from a
// bare `createTestSchema()` + `runMigrations` (never an already-migrated
// schema, the 8.1 rule).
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
  DEFAULT_MAX_AGENTS_PER_USER,
  DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
} from '../agents/limits.js';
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
        maxKeptVolumesPerUser: DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
        idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES,
        idleStopTerminalMinutes: DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
        maxKeepRunningMinutes: DEFAULT_MAX_KEEP_RUNNING_MINUTES,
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
      // #143 — the 014 column's SQL DEFAULT pins the compiled constant.
      expect(row.maxKeptVolumesPerUser).toBe(DEFAULT_MAX_KEPT_VOLUMES_PER_USER);
      // #374 — the idle periods and the keep-running cap, on by default.
      expect(row.idleStopMinutes).toBe(DEFAULT_IDLE_STOP_MINUTES);
      expect(row.idleStopTerminalMinutes).toBe(DEFAULT_IDLE_STOP_TERMINAL_MINUTES);
      expect(row.maxKeepRunningMinutes).toBe(DEFAULT_MAX_KEEP_RUNNING_MINUTES);
      expect(row.updatedBy).toBeNull();
      expect(row.updatedAt).not.toBeNull();
    });
  });

  it('the SQL default for max_kept_volumes_per_user equals the compiled constant (#143)', async () => {
    await withSchema(async (pool) => {
      await pool.query('DELETE FROM quotas');
      const res = await pool.query<{ max_kept_volumes_per_user: number }>(
        'INSERT INTO quotas (id) VALUES (1) RETURNING max_kept_volumes_per_user',
      );
      expect(res.rows[0]?.max_kept_volumes_per_user).toBe(DEFAULT_MAX_KEPT_VOLUMES_PER_USER);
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
        // #143 — a partial patch keeps the third limit at its default.
        maxKeptVolumesPerUser: DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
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

  it('updateQuotas writes maxKeptVolumesPerUser and a partial kept patch keeps the others (#143)', async () => {
    await withSchema(async (pool) => {
      const row = await updateQuotas(pool, { maxKeptVolumesPerUser: 3 }, 'admin-sub');
      expect(row).toMatchObject({
        maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
        maxRunningAgentsPerUser: DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
        maxKeptVolumesPerUser: 3,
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
      await expect(
        pool.query('UPDATE quotas SET max_kept_volumes_per_user = -1 WHERE id = 1'),
      ).rejects.toThrow();
    });
  });

  it('seedQuotasFromEnv applies the env values while the row is unedited', async () => {
    await withSchema(async (pool) => {
      await seedQuotasFromEnv(pool, { maxAgentsPerUser: 9, maxKeptVolumesPerUser: 3 });
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 9,
        maxKeptVolumesPerUser: 3,
        updatedBy: null,
      });

      // A restart with unchanged values writes nothing; a different env
      // value still applies while the row is unedited.
      await seedQuotasFromEnv(pool, { maxAgentsPerUser: 4, maxKeptVolumesPerUser: 2 });
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 4,
        maxKeptVolumesPerUser: 2,
        updatedBy: null,
      });
    });
  });

  it('an admin edit survives the env seed; a later env change never clobbers it', async () => {
    await withSchema(async (pool) => {
      await seedQuotasFromEnv(pool, { maxAgentsPerUser: 3, maxKeptVolumesPerUser: 5 });
      await updateQuotas(pool, { maxAgentsPerUser: 12, maxKeptVolumesPerUser: 7 }, 'admin-sub');

      // The same env values now must NOT overwrite the admin's edit.
      await seedQuotasFromEnv(pool, { maxAgentsPerUser: 3, maxKeptVolumesPerUser: 5 });
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 12,
        maxKeptVolumesPerUser: 7,
        updatedBy: 'admin-sub',
      });

      // Nor changed env values.
      await seedQuotasFromEnv(pool, { maxAgentsPerUser: 20, maxKeptVolumesPerUser: 20 });
      await expect(getQuotas(pool)).resolves.toMatchObject({
        maxAgentsPerUser: 12,
        maxKeptVolumesPerUser: 7,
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

describeWithDatabase('quotas store — idle settings (#374)', () => {
  it('the SQL defaults for the idle columns equal the compiled constants', async () => {
    await withSchema(async (pool) => {
      await pool.query('DELETE FROM quotas');
      const res = await pool.query<{
        idle_stop_minutes: number;
        idle_stop_terminal_minutes: number;
        max_keep_running_minutes: number;
      }>(
        `INSERT INTO quotas (id) VALUES (1)
         RETURNING idle_stop_minutes, idle_stop_terminal_minutes, max_keep_running_minutes`,
      );
      expect(res.rows[0]?.idle_stop_minutes).toBe(DEFAULT_IDLE_STOP_MINUTES);
      expect(res.rows[0]?.idle_stop_terminal_minutes).toBe(DEFAULT_IDLE_STOP_TERMINAL_MINUTES);
      expect(res.rows[0]?.max_keep_running_minutes).toBe(DEFAULT_MAX_KEEP_RUNNING_MINUTES);
    });
  });

  it('updateQuotas writes the three idle settings and a partial patch keeps the rest', async () => {
    await withSchema(async (pool) => {
      const first = await updateQuotas(
        pool,
        { idleStopMinutes: 0, idleStopTerminalMinutes: 45, maxKeepRunningMinutes: 120 },
        'admin-sub',
      );
      expect(first).toMatchObject({
        idleStopMinutes: 0,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
        maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
      });
      const second = await updateQuotas(pool, { idleStopMinutes: 15 }, 'admin-2');
      expect(second).toMatchObject({
        idleStopMinutes: 15,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
      });
      await expect(getQuotas(pool)).resolves.toMatchObject({
        idleStopMinutes: 15,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
      });
    });
  });
});
