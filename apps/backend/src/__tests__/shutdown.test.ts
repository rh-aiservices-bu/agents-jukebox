// #180 — the graceful-shutdown handler: bounded drain, force-exit paths,
// the presence stop-before-close order and the onClose (pool end) leg.
// Inject-based and DB-free: the handler is built directly over a plain
// `createApp()` with an injected `exit` spy (the factory never touches
// `process.on` — the registration itself is index.ts's, exercised only
// live).
//
// No wall-clock sleeps: every synchronization point is a real event — the
// in-flight request signals the test when its handler STARTS (an
// `arrived` gate), and a test-registered `preClose` hook signals that
// Fastify has begun closing (closing=true is set synchronously BEFORE the
// preClose runners, fastify@5.12.5 lib/fastify.js:385-389, so the hook
// firing proves the 503-on-closing window is open). The one real-time
// element is the overrun case's graceMs 50 — that IS the production race
// timer under test (a real setTimeout inside the handler); the gated
// route never resolves before it fires, so the outcome is deterministic
// without any test-side pacing.
//
// Harness note: the term.test.ts `apps[]` afterEach is NOT reused — the
// handler already closed the app (fastify close is idempotent, verified)
// and each test owns its app in try/finally.
import http from 'node:http';
import net from 'node:net';
import { Writable } from 'node:stream';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { buildLoggerOptions } from '../logging.js';
import { createShutdownHandler, loadShutdownConfig } from '../shutdown.js';
import { type TestAuthDeps, testAuthDeps } from './helpers/auth.js';

interface LogRecord {
  msg?: string;
}

/** Pino debug log capture (the term.test.ts #122 pattern): one parsed
 *  record per JSON line. */
function captureLogs(): { stream: Writable; records: () => LogRecord[] } {
  const records: LogRecord[] = [];
  let partial = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) records.push(JSON.parse(line) as LogRecord);
      }
      cb();
    },
  });
  return { stream, records: () => [...records] };
}

async function makeApp(logs?: { stream: Writable; records: () => LogRecord[] }) {
  const auth: TestAuthDeps = await testAuthDeps();
  return createApp({
    auth,
    ...(logs === undefined ? {} : { logger: buildLoggerOptions('debug', logs.stream) }),
  });
}

/** GET /api/health over a real socket; resolves with the status code. */
function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
  });
}

/** A /api/health route that blocks on `gate` and signals the test the
 *  moment its handler starts (the deterministic "in-flight" proof). */
function gateHealthRoute(app: Awaited<ReturnType<typeof makeApp>>): {
  gate: Promise<void>;
  release(): void;
  arrived: Promise<void>;
} {
  let release!: () => void;
  let arrivedResolve!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    arrivedResolve = resolve;
  });
  // Registered post-construction, before listen (verified: a route added
  // after createApp serves normally). Deliberately OUTSIDE /api — the
  // auth gate only guards /api/* paths (auth/plugin.ts isApiPath), so
  // this route serves anonymously without touching PUBLIC_API_ROUTES (a
  // fresh /api URL would 401 before the handler; re-registering
  // /api/health is a Fastify duplicate-route error). No staticDir is
  // wired in these test apps, so nothing else claims the path.
  app.get('/gated', async () => {
    arrivedResolve();
    await gate;
    return { status: 'ok' };
  });
  return { gate, release, arrived };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadShutdownConfig (SHUTDOWN_GRACE_MS)', () => {
  it('defaults to 30000 when unset or empty', () => {
    expect(loadShutdownConfig({}).graceMs).toBe(30_000);
    expect(loadShutdownConfig({ SHUTDOWN_GRACE_MS: '' }).graceMs).toBe(30_000);
  });

  it('accepts the 1000-120000 integer range', () => {
    expect(loadShutdownConfig({ SHUTDOWN_GRACE_MS: '1000' }).graceMs).toBe(1000);
    expect(loadShutdownConfig({ SHUTDOWN_GRACE_MS: '45000' }).graceMs).toBe(45_000);
    expect(loadShutdownConfig({ SHUTDOWN_GRACE_MS: '120000' }).graceMs).toBe(120_000);
  });

  it('fails loud naming the env var, the raw value and the range', () => {
    for (const raw of ['abc', '999', '120001', '30000.5', '-1000', '03000', '0x1f4']) {
      expect(() => loadShutdownConfig({ SHUTDOWN_GRACE_MS: raw }), raw).toThrow(
        /SHUTDOWN_GRACE_MS/,
      );
    }
    expect(() => loadShutdownConfig({ SHUTDOWN_GRACE_MS: '120001' })).toThrow(
      'SHUTDOWN_GRACE_MS value 120001 is not an integer between 1000 and 120000',
    );
  });
});

describe('createShutdownHandler', () => {
  it('happy: an in-flight slow request completes, the drain resolves, exit 0 once', async () => {
    const app = await makeApp();
    try {
      const { release, arrived } = gateHealthRoute(app);
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        graceMs: 500,
        exit: exitSpy,
      });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const port = Number(address.split(':').pop());
      const inflight = get(port, '/gated');
      await arrived; // the handler is running — the request is in flight
      const draining = onShutdown('SIGTERM');
      release();
      expect(await inflight).toBe(200);
      await draining;
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      await app.close();
    }
  });

  it('happy: a request pipelined during the drain is answered 503 on the wire', async () => {
    const app = await makeApp();
    try {
      const { release, arrived } = gateHealthRoute(app);
      // The exact "closing has begun" signal: closing=true is set in the
      // same synchronous block immediately before the preClose runners.
      let closingStartedResolve!: () => void;
      const closingStarted = new Promise<void>((resolve) => {
        closingStartedResolve = resolve;
      });
      app.addHook('preClose', () => {
        closingStartedResolve();
      });
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        graceMs: 500,
        exit: exitSpy,
      });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const port = Number(address.split(':').pop());
      // A NEW connection during the drain is refused (server.close stops
      // the listener immediately); the 503-on-closing short-circuit is
      // observable only on an ALREADY-OPEN socket — a pipelined request
      // behind the in-flight one (the probe-verified wire behavior).
      const sock = net.connect(port, '127.0.0.1');
      await new Promise((resolve) => sock.once('connect', resolve));
      sock.write('GET /gated HTTP/1.1\r\nHost: x\r\n\r\n');
      await arrived;
      const draining = onShutdown('SIGTERM');
      await closingStarted;
      sock.write('GET /gated HTTP/1.1\r\nHost: x\r\n\r\n');
      const statuses: string[] = [];
      const bothStatuses = new Promise<void>((resolve) => {
        sock.on('data', (chunk: Buffer) => {
          for (const match of chunk.toString('utf8').matchAll(/HTTP\/1\.1 (\d{3})/g)) {
            if (match[1] !== undefined) statuses.push(match[1]);
          }
          if (statuses.length >= 2) resolve();
        });
      });
      release();
      await bothStatuses;
      expect(statuses).toEqual(['200', '503']);
      await draining;
      expect(exitSpy).toHaveBeenCalledWith(0);
      sock.destroy();
    } finally {
      await app.close();
    }
  });

  it('edge: db wired → onClose ran (pool ended exactly once)', async () => {
    const end = vi.fn().mockResolvedValue(undefined);
    // The db-connection.test.ts precedent: a fake pool shaped as `Pool`
    // keeps the test DB-free; the cast is the seam.
    const fakePool = { end } as unknown as Pool;
    const app = await createApp({ auth: await testAuthDeps(), db: fakePool });
    try {
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        graceMs: 500,
        exit: exitSpy,
      });
      await onShutdown('SIGTERM');
      expect(end).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      await app.close();
    }
  });

  it('failure: grace overrun force-exits 1 and logs what did not drain', async () => {
    const logs = captureLogs();
    const app = await makeApp(logs);
    const { release, arrived } = gateHealthRoute(app);
    try {
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        // The production race timer IS the mechanism under test: 50 ms of
        // real time, with the gated route deterministically still blocked.
        graceMs: 50,
        exit: exitSpy,
      });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const port = Number(address.split(':').pop());
      const inflight = get(port, '/gated');
      await arrived;
      const draining = onShutdown('SIGTERM');
      await draining; // the race's timeout branch wins after 50 ms
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(exitSpy).not.toHaveBeenCalledWith(0);
      const messages = logs
        .records()
        .map((record) => record.msg ?? '')
        .join('\n');
      expect(messages).toContain('grace period expired');
      release();
      await inflight;
    } finally {
      release();
    }
  });

  it('failure: a second signal during shutdown force-exits 1, app.close once', async () => {
    const app = await makeApp();
    try {
      const closeSpy = vi.spyOn(app, 'close');
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        graceMs: 500,
        exit: exitSpy,
      });
      const first = onShutdown('SIGTERM');
      // shuttingDown was set synchronously by the first invocation, so the
      // second signal takes the guard branch — the once-semantics live in
      // the guard, not in `process.once`.
      await onShutdown('SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(1);
      await first;
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('failure: app.close() rejecting force-exits 1', async () => {
    const app = await makeApp();
    try {
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app,
        reconciler: { stop: vi.fn() },
        presenceCollector: { stop: vi.fn() },
        permissionSweeper: { stop: vi.fn() },
        retentionSweeper: { stop: vi.fn() },
        graceMs: 500,
        exit: exitSpy,
      });
      vi.spyOn(app, 'close').mockRejectedValueOnce(new Error('close boom'));
      await onShutdown('SIGTERM');
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(exitSpy).not.toHaveBeenCalledWith(0);
    } finally {
      await app.close();
    }
  });

  it('presence: stop() is called exactly once, before app.close()', async () => {
    const app = await makeApp();
    try {
      const order: string[] = [];
      const reconcilerStopSpy = vi.fn(() => order.push('reconciler-stop'));
      const stopSpy = vi.fn(() => order.push('stop'));
      const sweepStopSpy = vi.fn(() => order.push('sweep-stop'));
      const retentionStopSpy = vi.fn(() => order.push('retention-stop'));
      const closeOriginal = app.close.bind(app);
      const appWithSpy = Object.assign(app, {
        close: async (): Promise<undefined> => {
          order.push('close');
          await closeOriginal();
          return undefined;
        },
      }) as typeof app;
      const exitSpy = vi.fn();
      const onShutdown = createShutdownHandler({
        app: appWithSpy,
        reconciler: { stop: reconcilerStopSpy },
        presenceCollector: { stop: stopSpy },
        permissionSweeper: { stop: sweepStopSpy },
        retentionSweeper: { stop: retentionStopSpy },
        graceMs: 500,
        exit: exitSpy,
      });
      await onShutdown('SIGTERM');
      expect(reconcilerStopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(sweepStopSpy).toHaveBeenCalledTimes(1);
      expect(retentionStopSpy).toHaveBeenCalledTimes(1);
      // #372 — the reconciler stops FIRST: no new claim/step during the drain.
      expect(order).toEqual(['reconciler-stop', 'stop', 'sweep-stop', 'retention-stop', 'close']);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      await app.close();
    }
  });
});
