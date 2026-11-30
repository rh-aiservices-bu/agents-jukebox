import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  listMigrations,
  MIGRATION_FILE_PATTERN,
  MIGRATION_LOCK_KEY,
  MIGRATIONS_DIR,
  runMigrations,
} from '../db/migrate.js';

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

describe('listMigrations', () => {
  it('orders by numeric version', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '010-c.sql'), 'SELECT 1;');
    await writeFile(join(dir, '001-a.sql'), 'SELECT 1;');
    await writeFile(join(dir, '002-b.sql'), 'SELECT 1;');

    const files = listMigrations(dir);
    expect(files.map((f) => f.version)).toEqual([1, 2, 10]);
    expect(files.map((f) => f.name)).toEqual(['a', 'b', 'c']);
    expect(files.every((f) => f.path.startsWith(dir))).toBe(true);
  });

  it('ignores non-.sql files', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'SELECT 1;');
    await writeFile(join(dir, 'README.md'), 'hello');

    const files = listMigrations(dir);
    expect(files).toHaveLength(1);
  });

  it.each(['1-foo.sql', '001_foo.sql', '001-Foo.sql'])(
    'rejects a malformed name: %s',
    async (filename) => {
      const dir = await makeTempDir('mig-');
      await writeFile(join(dir, filename), 'SELECT 1;');
      expect(() => listMigrations(dir)).toThrow('invalid migration filename');
    },
  );

  it('rejects duplicate versions', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'SELECT 1;');
    await writeFile(join(dir, '001-b.sql'), 'SELECT 1;');
    expect(() => listMigrations(dir)).toThrow('duplicate migration version');
  });

  it('missing directory throws "migrations directory not found"', () => {
    expect(() => listMigrations('/nonexistent/migrations/dir')).toThrow(
      'migrations directory not found',
    );
  });

  it('the shipped MIGRATIONS_DIR starts with 001-schema-migrations.sql', () => {
    const files = listMigrations(MIGRATIONS_DIR);
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]?.filename).toBe('001-schema-migrations.sql');
    for (const file of files) {
      expect(file.filename).toMatch(MIGRATION_FILE_PATTERN);
    }
  });
});

interface FakeClient {
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
}

function makeFakeClient(opts: { present: boolean; versions: number[]; failOnFile?: string }): {
  client: FakeClient;
  pool: Pick<Pool, 'connect'>;
} {
  const client: FakeClient = {
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('to_regclass')) {
        return { rows: [{ present: opts.present }] };
      }
      if (sql.startsWith('SELECT version FROM schema_migrations')) {
        return { rows: opts.versions.map((v) => ({ version: v })) };
      }
      if (opts.failOnFile && sql.includes(opts.failOnFile)) {
        throw new Error('syntax error');
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = { connect: async () => client } as unknown as Pick<Pool, 'connect'>;
  return { client, pool };
}

describe('runMigrations (fake client)', () => {
  it('empty DB: applies in order, locks and unlocks, releases(false) — exact call sequence', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id int);');
    await writeFile(join(dir, '002-b.sql'), 'CREATE TABLE b (id int);');
    const { client, pool } = makeFakeClient({ present: false, versions: [] });
    const log = vi.fn();

    const result = await runMigrations(pool, { dir, log });

    expect(result.applied).toEqual(['001-a.sql', '002-b.sql']);
    const calls = client.query.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toEqual([
      ['SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]],
      ["SELECT to_regclass('schema_migrations') IS NOT NULL AS present", undefined],
      ['BEGIN', undefined],
      ['CREATE TABLE a (id int);', undefined],
      ['INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [1, 'a']],
      ['COMMIT', undefined],
      ['BEGIN', undefined],
      ['CREATE TABLE b (id int);', undefined],
      ['INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [2, 'b']],
      ['COMMIT', undefined],
      ['SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]],
    ]);
    expect(client.release).toHaveBeenCalledWith(false);
    // release() must happen only after the lock has been released, i.e.
    // unlock cannot have moved before the per-file loop or after release.
    const unlockIndex = calls.findIndex((c) => c[0] === 'SELECT pg_advisory_unlock($1)');
    expect(unlockIndex).toBe(calls.length - 1);
    expect(client.release.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.query.mock.invocationCallOrder[unlockIndex] as number,
    );
  });

  it('skips already-applied versions', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id int);');
    await writeFile(join(dir, '002-b.sql'), 'CREATE TABLE b (id int);');
    const { pool } = makeFakeClient({ present: true, versions: [1] });

    const result = await runMigrations(pool, { dir, log: () => {} });
    expect(result.applied).toEqual(['002-b.sql']);
  });

  it('failing file: ROLLBACK then unlock then release(false), later files not run, error names the file', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id int);');
    await writeFile(join(dir, '002-bad.sql'), 'BROKEN SQL');
    await writeFile(join(dir, '003-c.sql'), 'CREATE TABLE c (id int);');
    const { client, pool } = makeFakeClient({
      present: false,
      versions: [],
      failOnFile: 'BROKEN SQL',
    });

    await expect(runMigrations(pool, { dir, log: () => {} })).rejects.toThrow(
      'migration 002-bad.sql failed',
    );
    const calls = client.query.mock.calls.map((c) => c[0] as string);
    expect(calls).toEqual([
      'SELECT pg_advisory_lock($1)',
      "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
      'BEGIN',
      'CREATE TABLE a (id int);',
      'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
      'COMMIT',
      'BEGIN',
      'BROKEN SQL',
      'ROLLBACK',
      'SELECT pg_advisory_unlock($1)',
    ]);
    // ROLLBACK must come strictly before the unlock, which must come
    // strictly before release() — a reordering would un-gate other
    // replicas while the failed transaction is still open.
    const rollbackIndex = calls.indexOf('ROLLBACK');
    const unlockIndex = calls.indexOf('SELECT pg_advisory_unlock($1)');
    expect(rollbackIndex).toBeLessThan(unlockIndex);
    expect(unlockIndex).toBe(calls.length - 1);
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it('migration SQL throws: ROLLBACK then unlock then release(false) (unlock itself succeeds)', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-bad.sql'), 'BROKEN SQL');
    const { client, pool } = makeFakeClient({
      present: false,
      versions: [],
      failOnFile: 'BROKEN SQL',
    });

    await expect(runMigrations(pool, { dir, log: () => {} })).rejects.toThrow(
      'migration 001-bad.sql failed',
    );
    const calls = client.query.mock.calls.map((c) => c[0] as string);
    expect(calls).toEqual([
      'SELECT pg_advisory_lock($1)',
      "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
      'BEGIN',
      'BROKEN SQL',
      'ROLLBACK',
      'SELECT pg_advisory_unlock($1)',
    ]);
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it('ROLLBACK throws too: release(true) destroys the session, error still names the file', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-bad.sql'), 'BROKEN SQL');
    const { client, pool } = makeFakeClient({ present: false, versions: [] });
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('to_regclass')) {
        return { rows: [{ present: false }] };
      }
      if (sql === 'BROKEN SQL') {
        throw new Error('syntax error');
      }
      if (sql === 'ROLLBACK') {
        throw new Error('connection reset');
      }
      return { rows: [] };
    });

    await expect(runMigrations(pool, { dir, log: () => {} })).rejects.toThrow(
      'migration 001-bad.sql failed',
    );
    // destroy = true was set by the failed ROLLBACK, so release must discard
    // the session even though the unlock itself succeeded.
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('unlock throws: release(true) destroys the session', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id int);');
    const { client, pool } = makeFakeClient({ present: false, versions: [] });
    client.query.mockImplementation(async (sql: string, _params?: unknown[]) => {
      if (sql === 'SELECT pg_advisory_unlock($1)') {
        throw new Error('connection reset');
      }
      if (sql.includes('to_regclass')) {
        return { rows: [{ present: false }] };
      }
      return { rows: [] };
    });

    const result = await runMigrations(pool, { dir, log: () => {} });

    expect(result.applied).toEqual(['001-a.sql']);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('bad filename fails before connecting', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '1-foo.sql'), 'SELECT 1;');
    const connect = vi.fn();
    const pool = { connect } as unknown as Pick<Pool, 'connect'>;

    await expect(runMigrations(pool, { dir, log: () => {} })).rejects.toThrow(
      'invalid migration filename',
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('log receives one line per applied file and a summary', async () => {
    const dir = await makeTempDir('mig-');
    await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id int);');
    const { pool } = makeFakeClient({ present: false, versions: [] });
    const log = vi.fn();

    await runMigrations(pool, { dir, log });

    expect(log).toHaveBeenCalledWith('[db] applying 001-a.sql');
    expect(log).toHaveBeenCalledWith('[db] migrations up to date (1 applied, 1 known)');
  });
});
