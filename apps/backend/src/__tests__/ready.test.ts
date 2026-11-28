import { Writable } from 'node:stream';

import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import { checkDbReady, createPool, loadDatabaseConfig } from '../db/index.js';
import { buildLoggerOptions } from '../logging.js';

function captureStream(): { stream: Writable; lines: () => unknown[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l)),
  };
}
describe('GET /api/ready', () => {
  it('returns 200 {status:"ready",checks:{db:"ok"}} when SELECT 1 resolves', async () => {
    const app = await createApp({
      db: {
        query: vi.fn().mockResolvedValue({ rows: [] }),
        end: vi.fn().mockResolvedValue(undefined),
      } as unknown as Pool,
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ready', checks: { db: 'ok' } });
    await app.close();
  });

  it('returns 503 not_ready with the CONSTANT body when the pool query rejects', async () => {
    const app = await createApp({
      db: {
        query: vi.fn().mockRejectedValue({
          code: '28P01',
          message: 'password authentication failed for user "u"',
        }),
        end: vi.fn().mockResolvedValue(undefined),
      } as unknown as Pool,
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });

    expect(res.statusCode).toBe(503);
    // The route is unauthenticated — the body carries no driver text
    // (neither the pg code nor the role name); operators read the detail
    // from the server log instead (the warn assertion below pins it).
    expect(await res.json()).toEqual({
      error: { code: 'not_ready', message: 'database check failed' },
    });
    await app.close();
  });

  it('logs the describeError detail server-side but never in the 503 body', async () => {
    const { stream, lines } = captureStream();
    const app = await createApp({
      db: {
        query: vi.fn().mockRejectedValue({
          code: '28P01',
          message: 'password authentication failed for user "u"',
        }),
        end: vi.fn().mockResolvedValue(undefined),
      } as unknown as Pool,
      logger: buildLoggerOptions('info', stream),
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    await app.close();

    expect(res.statusCode).toBe(503);
    const body = await res.json();
    expect(body.error.message).toBe('database check failed');
    expect(body.error.message).not.toContain('28P01');
    const text = JSON.stringify(lines());
    expect(text).toContain('readiness check failed');
    expect(text).toContain('28P01'); // the detail kept for operators, server-side
  });

  it('real Pool to a closed port: 503 with the constant body; ECONNREFUSED only in the log', async () => {
    const config = loadDatabaseConfig({
      DATABASE_URL: 'postgresql://u:s3cret@127.0.0.1:1/x',
      DATABASE_CONNECT_TIMEOUT_MS: '2000',
    });
    const pool = createPool(config);
    try {
      const { stream, lines } = captureStream();
      const app = await createApp({ db: pool, logger: buildLoggerOptions('info', stream) });
      const res = await app.inject({ method: 'GET', url: '/api/ready' });
      expect(res.statusCode).toBe(503);
      const body = await res.json();
      expect(body.error.code).toBe('not_ready');
      expect(body.error.message).toBe('database check failed');
      expect(body.error.message).not.toContain('s3cret');
      expect(body.error.message).not.toContain('ECONNREFUSED');
      const text = JSON.stringify(lines());
      expect(text).not.toContain('s3cret'); // password never leaks anywhere
      expect(text).toContain('ECONNREFUSED'); // topology detail, server-side only
      // No app.close() here: its onClose hook ends the pool, and the
      // finally below is the single end owner (the db-connection.test.ts
      // exemplar this case follows has no createApp, so no double end).
    } finally {
      await pool.end();
    }
  });

  it('times out: 503 with the constant body within the injected dbTimeoutMs', async () => {
    const app = await createApp({
      db: {
        query: vi.fn().mockReturnValue(new Promise(() => {})),
        end: vi.fn().mockResolvedValue(undefined),
      } as unknown as Pool,
      ready: { dbTimeoutMs: 50 },
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });

    expect(res.statusCode).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('not_ready');
    expect(body.error.message).toBe('database check failed');
    await app.close();
  });

  it('timer wins, then the late query rejects: constant 503 and no unhandledRejection', async () => {
    // Pins the query.catch(() => {}) handled-marker in checkDbReady: the
    // race's loser must never surface as an unhandledRejection (a
    // process-fatal default under Node) after the timer already answered.
    // The repo's ES2022 lib has no es2024.promise typings (see the local
    // withResolvers in db/connection.ts and the one in kube/request.ts), so a
    // captured deferred rides vi.fn()'s returned promise instead.
    let rejectQuery!: (err: unknown) => void;
    const app = await createApp({
      db: {
        query: vi.fn().mockReturnValue(
          new Promise<void>((resolve, reject) => {
            void resolve;
            rejectQuery = reject;
          }),
        ),
        end: vi.fn().mockResolvedValue(undefined),
      } as unknown as Pool,
      ready: { dbTimeoutMs: 20 },
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(503);
    expect((await res.json()).error.message).toBe('database check failed');

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      rejectQuery(new Error('late pool failure'));
      // Deterministic drain instead of a wall-clock sleep: two macrotask
      // ticks let the rejection reach (and be marked handled by) the
      // process-level handler before the assertion reads it.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    await app.close();
  });

  it('checkDbReady unit: wraps a SYNCHRONOUS query throw into the not-ready message', async () => {
    // The pool.query call sits inside the try (r1 review): a Queryable that
    // throws synchronously (an ended pool, a fake) must exit through the
    // same describeError wrapper as a rejection.
    await expect(
      checkDbReady(
        {
          query: () => {
            throw new Error('Cannot use a pool after calling end on the pool');
          },
        },
        20,
      ),
    ).rejects.toThrow('database not ready: Cannot use a pool after calling end on the pool');
  });

  it('checkDbReady unit: a non-Error rejection still yields a defined message', async () => {
    await expect(checkDbReady({ query: vi.fn().mockRejectedValue('boom') }, 20)).rejects.toThrow(
      'database not ready: boom',
    );
  });

  it('checkDbReady unit: real Pool to a closed port keeps the ECONNREFUSED detail and never leaks the password', async () => {
    const config = loadDatabaseConfig({
      DATABASE_URL: 'postgresql://u:s3cret@127.0.0.1:1/x',
      DATABASE_CONNECT_TIMEOUT_MS: '2000',
    });
    const pool = createPool(config);
    try {
      let message = '';
      try {
        await checkDbReady(pool, 2000);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('database not ready');
      expect(message).toContain('ECONNREFUSED');
      expect(message).not.toContain('s3cret');
    } finally {
      await pool.end();
    }
  });

  it('createApp() without db is trivially ready', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/ready' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ready', checks: {} });
    await app.close();
  });
});
