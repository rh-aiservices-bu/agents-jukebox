import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Pool } from 'pg';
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
