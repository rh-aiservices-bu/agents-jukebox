import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, type Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import {
  createPool,
  describeError,
  loadDatabaseConfig,
  verifyConnection,
} from '../db/connection.js';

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

describe('loadDatabaseConfig', () => {
  it('DATABASE_URL only', () => {
    const config = loadDatabaseConfig({ DATABASE_URL: 'postgresql://u:p@db:5432/app' });
    expect(config.connectionString).toBe('postgresql://u:p@db:5432/app');
    expect(config.target).toBe('db:5432/app');
    expect(config.poolMax).toBe(10);
    expect(config.connectTimeoutMs).toBe(10000);
  });

  it('defaults port 5432 in target when the URL has none', () => {
    const config = loadDatabaseConfig({ DATABASE_URL: 'postgresql://u:p@db/app' });
    expect(config.target).toBe('db:5432/app');
  });

  it('DATABASE_URL_PATH reads the URL from the file (trimmed)', async () => {
    const dir = await makeTempDir('dburl-');
    const path = join(dir, 'url');
    await writeFile(path, '  postgresql://u:p@db:5432/app  \n');
    const config = loadDatabaseConfig({ DATABASE_URL_PATH: path });
    expect(config.connectionString).toBe('postgresql://u:p@db:5432/app');
  });

  it('DATABASE_PASSWORD_PATH sets the password; special characters round-trip', async () => {
    const dir = await makeTempDir('dbpw-');
    const path = join(dir, 'password');
    await writeFile(path, 'p@ss:w/rd%41 \n');
    const config = loadDatabaseConfig({
      DATABASE_URL: 'postgresql://u:oldpw@db:5432/app',
      DATABASE_PASSWORD_PATH: path,
    });
    const url = new URL(config.connectionString);
    expect(decodeURIComponent(url.password)).toBe('p@ss:w/rd%41');
  });

  it('both DATABASE_URL and DATABASE_URL_PATH throws "not both"', () => {
    expect(() =>
      loadDatabaseConfig({
        DATABASE_URL: 'postgresql://u:p@db:5432/app',
        DATABASE_URL_PATH: '/tmp/whatever',
      }),
    ).toThrow('not both');
  });

  it('neither throws "DATABASE_URL (or DATABASE_URL_PATH) is missing"', () => {
    expect(() => loadDatabaseConfig({})).toThrow('DATABASE_URL (or DATABASE_URL_PATH) is missing');
  });

  it('unreadable DATABASE_PASSWORD_PATH throws with the path', () => {
    const path = '/nonexistent/password-path';
    expect(() =>
      loadDatabaseConfig({
        DATABASE_URL: 'postgresql://u:p@db:5432/app',
        DATABASE_PASSWORD_PATH: path,
      }),
    ).toThrow(path);
  });

  it('invalid URL throws without echoing the value', () => {
    const value = 'postgresql://u:s3cret@[bad';
    let message = '';
    try {
      loadDatabaseConfig({ DATABASE_URL: value });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('s3cret');
    expect(message).toContain('is not a valid URL');
  });

  it('non-postgres scheme throws', () => {
    expect(() => loadDatabaseConfig({ DATABASE_URL: 'mysql://u:p@db:5432/app' })).toThrow(
      'must use the postgres:// or postgresql:// scheme',
    );
  });

  it('DATABASE_POOL_MAX=0 / abc throws positive-integer message; =25 → 25', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@db:5432/app' };
    expect(() => loadDatabaseConfig({ ...base, DATABASE_POOL_MAX: '0' })).toThrow(
      'not a valid positive integer',
    );
    expect(() => loadDatabaseConfig({ ...base, DATABASE_POOL_MAX: 'abc' })).toThrow(
      'not a valid positive integer',
    );
    expect(loadDatabaseConfig({ ...base, DATABASE_POOL_MAX: '25' }).poolMax).toBe(25);
  });
});

describe('loadDatabaseConfig timeouts (#181)', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@db:5432/app' };

  it('defaults when unset', () => {
    const config = loadDatabaseConfig({ ...base });
    expect(config.statementTimeoutMs).toBe(10_000);
    expect(config.idleInTxTimeoutMs).toBe(5_000);
    expect(config.queryTimeoutMs).toBe(30_000);
  });

  it('valid values parsed', () => {
    const config = loadDatabaseConfig({
      ...base,
      DATABASE_STATEMENT_TIMEOUT_MS: '2000',
      DATABASE_IDLE_TX_TIMEOUT_MS: '1000',
      DATABASE_QUERY_TIMEOUT_MS: '4000',
    });
    expect(config.statementTimeoutMs).toBe(2000);
    expect(config.idleInTxTimeoutMs).toBe(1000);
    expect(config.queryTimeoutMs).toBe(4000);
  });

  it.each([
    ['DATABASE_STATEMENT_TIMEOUT_MS'],
    ['DATABASE_IDLE_TX_TIMEOUT_MS'],
    ['DATABASE_QUERY_TIMEOUT_MS'],
  ])('%s=0 / abc throws positive-integer message naming the env', (envName) => {
    expect(() => loadDatabaseConfig({ ...base, [envName]: '0' })).toThrow(
      `${envName} value 0 is not a valid positive integer`,
    );
    expect(() => loadDatabaseConfig({ ...base, [envName]: 'abc' })).toThrow(
      `${envName} value abc is not a valid positive integer`,
    );
  });

  // #372 — pg parses URI parameters over the explicit Pool options, so a
  // URL could silently raise the deadlines the reconciler lease is priced
  // from. The loader drops the two timeout parameters; the effective pg
  // values are then exactly the priced env values.
  it('a URL statement_timeout/query_timeout cannot override the priced env bounds', async () => {
    const config = loadDatabaseConfig({
      DATABASE_URL:
        'postgresql://u:p@db:5432/app?statement_timeout=120000&query_timeout=120000&sslmode=require',
      DATABASE_STATEMENT_TIMEOUT_MS: '1000',
      DATABASE_QUERY_TIMEOUT_MS: '1000',
    });
    const url = new URL(config.connectionString);
    expect(url.searchParams.get('statement_timeout')).toBeNull();
    expect(url.searchParams.get('query_timeout')).toBeNull();
    expect(url.searchParams.get('sslmode')).toBe('require'); // other params survive

    // What pg actually resolves from the exact options `createPool` forwards:
    const pool = createPool(config);
    const client = new Client(pool.options);
    // `connectionParameters` is pg runtime state, absent from @types/pg;
    // read it reflectively and narrow the two fields instead of casting.
    const params: unknown = Reflect.get(client, 'connectionParameters');
    if (
      typeof params !== 'object' ||
      params === null ||
      !('statement_timeout' in params) ||
      !('query_timeout' in params)
    ) {
      throw new Error('pg Client exposes no connectionParameters');
    }
    expect(Number(params.statement_timeout)).toBe(config.statementTimeoutMs);
    expect(Number(params.query_timeout)).toBe(config.queryTimeoutMs);
    expect(config.statementTimeoutMs).toBe(1000);
    expect(config.queryTimeoutMs).toBe(1000);
    await pool.end();
  });
});

describe('createPool pool knobs (#181)', () => {
  // The static `pg` import at the top of this file must stay REAL (the
  // verifyConnection suite drives a live Pool to a closed port). This test
  // intentionally exercises the module-mock boundary — it re-imports the
  // module after `vi.doMock('pg')`, and a dynamic `import()` is the only
  // way vitest re-resolves the mocked module inside one file.
  it('forwards statement_timeout / idle_in_transaction_session_timeout / query_timeout to Pool', async () => {
    const PoolCtor = vi.fn().mockImplementation(() => ({ on: vi.fn() }));
    vi.resetModules();
    vi.doMock('pg', () => ({ Pool: PoolCtor }));
    try {
      const mod = await import('../db/connection.js');
      mod.createPool(
        loadDatabaseConfig({
          DATABASE_URL: 'postgresql://u:p@db:5432/app',
          DATABASE_POOL_MAX: '10',
        }),
      );
      expect(PoolCtor).toHaveBeenCalledWith(
        expect.objectContaining({
          max: 10,
          connectionTimeoutMillis: 10_000,
          statement_timeout: 10_000,
          idle_in_transaction_session_timeout: 5_000,
          query_timeout: 30_000,
        }),
      );
    } finally {
      vi.doUnmock('pg');
      vi.resetModules();
    }
  });

  // #181 round-1 review — the migration pool exempts the workload
  // statement_timeout so runMigrations' advisory-lock wait and DDL bodies
  // are unbounded (options startup GUC), and carries no client-side
  // query_timeout read timer; idle_in_transaction_session_timeout stays.
  // Dynamic import is required here: the module must re-resolve under
  // vi.doMock('pg'), which a static import cannot (same module-mock
  // boundary as the createPool test above).
  it('createMigrationPool passes options statement_timeout=0 and omits the workload timers', async () => {
    const PoolCtor = vi.fn().mockImplementation(() => ({ on: vi.fn() }));
    vi.resetModules();
    vi.doMock('pg', () => ({ Pool: PoolCtor }));
    try {
      const mod = await import('../db/connection.js');
      mod.createMigrationPool(
        loadDatabaseConfig({
          DATABASE_URL: 'postgresql://u:p@db:5432/app',
          DATABASE_POOL_MAX: '10',
        }),
      );
      expect(PoolCtor).toHaveBeenCalledTimes(1);
      const props = PoolCtor.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(props).toMatchObject({
        max: 10,
        connectionTimeoutMillis: 10_000,
        options: '-c statement_timeout=0',
        idle_in_transaction_session_timeout: 5_000,
      });
      expect(props).not.toHaveProperty('statement_timeout');
      expect(props).not.toHaveProperty('query_timeout');
    } finally {
      vi.doUnmock('pg');
      vi.resetModules();
    }
  });
});

describe('describeError', () => {
  it('AggregateError with code ECONNREFUSED and empty message', () => {
    const err = new AggregateError([], '');
    (err as unknown as { code?: string }).code = 'ECONNREFUSED';
    expect(describeError(err)).toBe('ECONNREFUSED');
  });

  it('pg-style error with code and message', () => {
    const err = { code: '28P01', message: 'password authentication failed for user "u"' };
    expect(describeError(err)).toBe('28P01: password authentication failed for user "u"');
  });

  it('non-Error falls back to String', () => {
    expect(describeError('boom')).toBe('boom');
  });
});

describe('verifyConnection', () => {
  it('resolves when SELECT 1 succeeds', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await expect(verifyConnection({ query }, 'db:5432/app')).resolves.toBeUndefined();
  });

  it('real Pool to a closed port rejects and never leaks the password', async () => {
    const config = loadDatabaseConfig({
      DATABASE_URL: 'postgresql://u:s3cret@127.0.0.1:1/x',
      DATABASE_CONNECT_TIMEOUT_MS: '2000',
    });
    const pool = createPool(config);
    try {
      let message = '';
      try {
        await verifyConnection(pool, config.target);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('database unreachable at 127.0.0.1:1/x');
      expect(message).toContain('ECONNREFUSED');
      expect(message).not.toContain('s3cret');
    } finally {
      await pool.end();
    }
  });
});

describe('createApp db option', () => {
  it('createApp() without db still serves /api/health', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
  });

  it('createApp({ db }) ends the pool on app.close()', async () => {
    const end = vi.fn().mockResolvedValue(undefined);
    const app = await createApp({ db: { end } as unknown as Pool });
    await app.close();
    expect(end).toHaveBeenCalledOnce();
  });
});
