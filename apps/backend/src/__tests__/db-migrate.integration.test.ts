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
      const tryLock = await lockPool.query('SELECT pg_try_advisory_lock($1) AS ok', [
        MIGRATION_LOCK_KEY,
      ]);
      expect(tryLock.rows[0].ok).toBe(true);
      await lockPool.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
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
