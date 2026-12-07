import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';

import { verifyConnection } from '../db/connection.js';
import { MIGRATION_LOCK_KEY, MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  createTestSchema,
  describeWithDatabase,
  TEST_DATABASE_URL,
} from './helpers/test-database.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

async function fixtureDir(): Promise<string> {
  const dir = await makeTempDir('mig-int-');
  await copyFile(
    join(MIGRATIONS_DIR, '001-schema-migrations.sql'),
    join(dir, '001-schema-migrations.sql'),
  );
  await writeFile(
    join(dir, '002-widgets.sql'),
    'CREATE TABLE widgets (id integer PRIMARY KEY);\nSELECT pg_sleep(0.2);\n',
  );
  return dir;
}

describeWithDatabase('runMigrations (integration)', () => {
  it('applies the shipped migrations to an empty schema', async () => {
    const s = await createTestSchema();
    try {
      const dir = await fixtureDir();
      const pool = s.createPool();
      const result = await runMigrations(pool, { dir, log: () => {} });
      expect(result.applied).toEqual(['001-schema-migrations.sql', '002-widgets.sql']);

      const rows = await pool.query('SELECT version, name FROM schema_migrations ORDER BY version');
      expect(rows.rows).toEqual([
        { version: 1, name: 'schema-migrations' },
        { version: 2, name: 'widgets' },
      ]);
    } finally {
      await s.drop();
    }
  });

  it('re-running is a no-op', async () => {
    const s = await createTestSchema();
    try {
      const dir = await fixtureDir();
      const pool = s.createPool();
      await runMigrations(pool, { dir, log: () => {} });
      const countBefore = await pool.query('SELECT count(*) FROM schema_migrations');

      const second = await runMigrations(pool, { dir, log: () => {} });
      expect(second.applied).toEqual([]);

      const countAfter = await pool.query('SELECT count(*) FROM schema_migrations');
      expect(countAfter.rows[0].count).toBe(countBefore.rows[0].count);
    } finally {
      await s.drop();
    }
  });

  it('two concurrent runners (separate pools = two replicas) apply each migration exactly once', async () => {
    const s = await createTestSchema();
    try {
      const dir = await fixtureDir();
      const [r1, r2] = await Promise.all([
        runMigrations(s.createPool(), { dir, log: () => {} }),
        runMigrations(s.createPool(), { dir, log: () => {} }),
      ]);

      const lengths = [r1.applied.length, r2.applied.length].sort((a, b) => a - b);
      expect(lengths).toEqual([0, 2]);

      const checkPool = s.createPool();
      const count = await checkPool.query('SELECT count(*) FROM schema_migrations');
      expect(Number(count.rows[0].count)).toBe(2);
      const widgets = await checkPool.query("SELECT to_regclass('widgets') AS t");
      expect(widgets.rows[0].t).not.toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('a failing migration rolls back and releases the lock', async () => {
    const s = await createTestSchema();
    try {
      const dir = await fixtureDir();
      await writeFile(
        join(dir, '003-broken.sql'),
        'CREATE TABLE gadgets (id integer);\nSELECT * FROM no_such_table;\n',
      );
      const pool = s.createPool();

      await expect(runMigrations(pool, { dir, log: () => {} })).rejects.toThrow(
        /003-broken\.sql failed/,
      );

      const gadgets = await pool.query("SELECT to_regclass('gadgets') AS t");
      expect(gadgets.rows[0].t).toBeNull();

      const versions = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
      expect(versions.rows.map((r: { version: number }) => r.version)).toEqual([1, 2]);

      const lockPool = s.createPool();
      // Another test file may be running a migration against the same database
      // right now (vitest workers share it, and the advisory lock is per
      // database). Retry for a bounded window: the assertion is that the FAILED
      // migration left the lock free, not that no other migration ever runs.
      let acquired = false;
      for (let attempt = 0; attempt < 40 && !acquired; attempt += 1) {
        const tryLock = await lockPool.query('SELECT pg_try_advisory_lock($1) AS ok', [
          MIGRATION_LOCK_KEY,
        ]);
        acquired = tryLock.rows[0].ok === true;
        if (!acquired) {
          await new Promise((resolve) => {
            setTimeout(resolve, 250);
          });
        }
      }
      expect(acquired).toBe(true);
      await lockPool.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    } finally {
      await s.drop();
    }
  });

  // #143 — the shipped 014 migration: applies to a fresh schema, re-runs as
  // a no-op, and its ALTER default lands on an install that already had the
  // quotas row (the pre-#143 table state) without touching admin values.
  it('014-kept-volumes.sql applies, re-runs as a no-op, and defaults the new column on an existing row', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('014-kept-volumes.sql');
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      // The pre-#143 shape: no kept column, an admin-set cap.
      await pool.query('ALTER TABLE quotas DROP COLUMN max_kept_volumes_per_user');
      await pool.query("UPDATE quotas SET max_agents_per_user = 7, updated_by = 'admin-sub'");
      const sql = readFileSync(join(MIGRATIONS_DIR, '014-kept-volumes.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      const row = await pool.query<{
        max_agents_per_user: number;
        max_kept_volumes_per_user: number;
        updated_by: string;
      }>('SELECT max_agents_per_user, max_kept_volumes_per_user, updated_by FROM quotas');
      expect(row.rows[0]).toEqual({
        max_agents_per_user: 7,
        max_kept_volumes_per_user: 5,
        updated_by: 'admin-sub',
      });

      // The ledger table/index are IF NOT EXISTS no-ops on the re-run.
      await expect(pool.query(sql)).resolves.toBeDefined();
      const tables = await pool.query<{ n: number }>(
        // current_schema(): the same-named table other integration files create in
        // their own schemas must not be counted (parallel vitest workers share the DB).
        "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'agent_kept_volumes' AND table_schema = current_schema()",
      );
      expect(tables.rows[0]?.n).toBe(1);
    } finally {
      await s.drop();
    }
  });

  // #101 — the shipped 016 migration: applies to a fresh schema, re-runs as
  // a no-op, and leaves an inert table/index (additive; no down-migration).
  it('016-term-tickets.sql applies, re-runs as a no-op, and creates the table and expiry index (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('016-term-tickets.sql');
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '016-term-tickets.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();

      const objects = await pool.query<{ table: string | null; index: string | null }>(
        `SELECT to_regclass('term_tickets')::text AS table,
                to_regclass('term_tickets_expires_at_idx')::text AS index`,
      );
      expect(objects.rows[0]?.table).toBe('term_tickets');
      expect(objects.rows[0]?.index).toBe('term_tickets_expires_at_idx');
    } finally {
      await s.drop();
    }
  });

  // #194 — the shipped 017 migration: applies to a fresh schema, re-runs as
  // a no-op, and leaves an existing row's updated_by NULL (additive column,
  // no backfill).
  it('017-harness-updated-by.sql applies, re-runs as a no-op, and leaves an existing row NULL (#194)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('017-harness-updated-by.sql');
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      await pool.query(
        "INSERT INTO harnesses (key, image, cpu, memory) VALUES ('ccbox', 'quay.io/x/y:1', '1', '1Gi')",
      );
      const sql = readFileSync(join(MIGRATIONS_DIR, '017-harness-updated-by.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();

      const row = await pool.query<{ updated_by: string | null }>(
        "SELECT updated_by FROM harnesses WHERE key = 'ccbox'",
      );
      expect(row.rows[0]?.updated_by).toBeNull();
      const columns = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.columns
         WHERE table_name = 'harnesses' AND column_name = 'updated_by'
           AND table_schema = current_schema()`,
      );
      expect(columns.rows[0]?.n).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('verifyConnection succeeds against TEST_DATABASE_URL', async () => {
    const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    try {
      await expect(verifyConnection(pool, 'test')).resolves.toBeUndefined();
    } finally {
      await pool.end();
    }
  });
});
