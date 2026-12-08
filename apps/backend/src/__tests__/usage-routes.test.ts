// #388 — the usage routes over the in-memory store and the real auth
// plugins (no database): the own route's session-sub scoping, the date-range
// parser, the admin group-by/default/403 ordering, and the internal ingest's
// 404/401/400/idempotency/no-audit contract. Every refusal pins the unified
// `{ error: { code, message } }` shape.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  USAGE_GROUP_BYS,
  USAGE_MAX_COUNT,
  USAGE_MAX_TURNS,
  type UsageRow,
} from '@agents-jukebox/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import { TEST_ADMIN, TEST_USER, testAuthDeps, withSession } from './helpers/auth.js';
import { createMemoryUsageStore, type MemoryUsageStore } from './helpers/usage.js';

const OTHER_USER: SessionClaims = {
  sub: 'other-sub',
  username: 'bob',
  email: 'bob@example.com',
  groups: [],
};

const INGEST_SECRET = 'test-usage-ingest-secret';
const RANGE = 'from=2026-03-01&to=2026-03-07';

function sessionRow(over: Partial<UsageRow> = {}): UsageRow {
  return {
    day: '2026-03-05',
    key: 'agent-1',
    source: 'session',
    model: 'model-a',
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    turns: 1,
    ...over,
  };
}

function countRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    day: '2026-03-05',
    model: 'model-a',
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    turns: 1,
    ...over,
  };
}

function ingestBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { batchId: randomUUID(), counts: [countRow()], ...over };
}

interface Ctx {
  app: FastifyInstance;
  store: MemoryUsageStore;
}

const apps: FastifyInstance[] = [];

async function setup(options?: {
  ingestSecret?: string | null;
  logStream?: Writable;
}): Promise<Ctx> {
  const store = createMemoryUsageStore();
  const secret = options?.ingestSecret === undefined ? INGEST_SECRET : options.ingestSecret;
  const app = await createApp({
    auth: await testAuthDeps(),
    usage: {
      store,
      ...(secret === null ? {} : { ingestSecret: secret }),
    },
    logger: options?.logStream ? buildLoggerOptions('info', options.logStream) : undefined,
  });
  apps.push(app);
  return { app, store };
}

afterEach(async () => {
  await Promise.all(apps.map((app) => app.close()));
  apps.length = 0;
});

function ingest(
  ctx: Ctx,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return ctx.app.inject({
    method: 'POST',
    url: '/internal/usage/maas',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(body),
  });
}

function captureStream(): {
  stream: Writable;
  raw: () => string;
  lines: () => Array<Record<string, unknown>>;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    raw: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('GET /api/usage (#388)', () => {
  it('anonymous -> 401 (invariant 4: the global gate, not the handler)', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: 'GET', url: `/api/usage?${RANGE}` });
    expect(res.statusCode).toBe(401);
  });

  it('returns the caller rows, the totals and the echoed range', async () => {
    const ctx = await setup();
    ctx.store.ownRowsByOwner.set(TEST_USER.sub, [
      sessionRow(),
      sessionRow({
        key: 'agent-1',
        model: 'model-b',
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
      }),
    ]);
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: `/api/usage?${RANGE}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      from: string;
      to: string;
      groupBy: string;
      rows: UsageRow[];
      totals: Record<string, number>;
    };
    expect(body.from).toBe('2026-03-01');
    expect(body.to).toBe('2026-03-07');
    expect(body.groupBy).toBe('agent');
    expect(body.rows).toHaveLength(2);
    expect(body.totals).toEqual({ inputTokens: 12, outputTokens: 6, totalTokens: 18, turns: 2 });
    // The store was asked for THIS caller's rows: scoping is the session sub,
    // never a client-supplied value.
    expect(ctx.store.calls).toEqual([
      { kind: 'own', ownerSub: TEST_USER.sub, from: '2026-03-01', to: '2026-03-07' },
    ]);
  });

  it('saturates the totals at the shared count bound, never a rounded sum', async () => {
    const ctx = await setup();
    ctx.store.ownRowsByOwner.set(TEST_USER.sub, [
      sessionRow({
        key: 'agent-1',
        inputTokens: USAGE_MAX_COUNT,
        outputTokens: USAGE_MAX_COUNT,
        totalTokens: USAGE_MAX_COUNT,
        turns: USAGE_MAX_COUNT,
      }),
      sessionRow({
        key: 'agent-2',
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 2,
        turns: 2,
      }),
    ]);
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: `/api/usage?${RANGE}`,
    });
    expect(res.statusCode).toBe(200);
    // MAX_SAFE_INTEGER + 2 is 2^53 + 1, above the bound: a plain `+` rounds
    // it. Landing exactly on the bound is what proves the response totals
    // use the store's saturating addition.
    const body = res.json() as { totals: Record<string, number> };
    expect(body.totals).toEqual({
      inputTokens: USAGE_MAX_COUNT,
      outputTokens: USAGE_MAX_COUNT,
      totalTokens: USAGE_MAX_COUNT,
      turns: USAGE_MAX_COUNT,
    });
  });

  it("never returns another user's rows", async () => {
    const ctx = await setup();
    ctx.store.ownRowsByOwner.set(OTHER_USER.sub, [sessionRow({ key: 'other-agent' })]);
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: `/api/usage?${RANGE}`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { rows: UsageRow[] }).rows).toEqual([]);
  });

  it.each([
    ['missing from', `to=2026-03-07`],
    ['missing to', `from=2026-03-01`],
    ['malformed', 'from=2026-2-3&to=2026-03-07'],
    ['impossible', 'from=2026-02-30&to=2026-03-07'],
    ['year zero', 'from=0000-01-01&to=0000-01-02'],
    ['reversed', 'from=2026-03-08&to=2026-03-07'],
    ['367-day span', 'from=2025-01-01&to=2026-01-02'],
    ['repeated param', 'from=2026-03-01&from=2026-03-02&to=2026-03-07'],
  ])('rejects a %s with 400 invalid_date_range (store untouched)', async (_label, query) => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({ method: 'GET', url: `/api/usage?${query}` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'invalid_date_range', message: expect.any(String) },
    });
    expect(ctx.store.calls).toEqual([]);
  });

  it('accepts the 366-day inclusive boundary', async () => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: '/api/usage?from=2025-01-01&to=2026-01-01',
    });
    expect(res.statusCode).toBe(200);
  });

  it("accepts the domain's upper extreme (9999-12-31)", async () => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: '/api/usage?from=9999-12-31&to=9999-12-31',
    });
    expect(res.statusCode).toBe(200);
    expect(ctx.store.calls).toEqual([
      { kind: 'own', ownerSub: TEST_USER.sub, from: '9999-12-31', to: '9999-12-31' },
    ]);
  });
});

describe('GET /api/admin/usage (#388)', () => {
  it('anonymous -> 401, authenticated non-admin -> 403', async () => {
    const ctx = await setup();
    const anonymous = await ctx.app.inject({ method: 'GET', url: `/api/admin/usage?${RANGE}` });
    expect(anonymous.statusCode).toBe(401);
    const nonAdmin = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: `/api/admin/usage?${RANGE}`,
    });
    expect(nonAdmin.statusCode).toBe(403);
  });

  it('403 precedes validation (a non-admin cannot probe the query surface)', async () => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'GET',
      url: '/api/admin/usage?from=nope&to=nope&groupBy=colour',
    });
    expect(res.statusCode).toBe(403);
    expect(ctx.store.calls).toEqual([]);
  });

  it('serves each of the five groupings with summed totals', async () => {
    const ctx = await setup();
    for (const groupBy of USAGE_GROUP_BYS) {
      ctx.store.adminRows[groupBy] = [
        sessionRow({ key: `key-${groupBy}`, day: undefined, model: undefined }),
      ];
      const res = await withSession(
        ctx.app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: `/api/admin/usage?${RANGE}&groupBy=${groupBy}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        groupBy: string;
        rows: UsageRow[];
        totals: Record<string, number>;
      };
      expect(body.groupBy).toBe(groupBy);
      expect(body.rows).toEqual([
        {
          key: `key-${groupBy}`,
          source: 'session',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
      ]);
      expect(body.totals).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15, turns: 1 });
    }
    expect(ctx.store.calls.map((call) => call.groupBy)).toEqual([...USAGE_GROUP_BYS]);
  });

  it('saturates the admin totals at the shared count bound', async () => {
    const ctx = await setup();
    ctx.store.adminRows.model = [
      sessionRow({
        key: 'model-a',
        day: undefined,
        model: undefined,
        inputTokens: USAGE_MAX_COUNT,
        outputTokens: USAGE_MAX_COUNT,
        totalTokens: USAGE_MAX_COUNT,
        turns: USAGE_MAX_COUNT,
      }),
      sessionRow({
        key: 'model-b',
        day: undefined,
        model: undefined,
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 2,
        turns: 2,
      }),
    ];
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: `/api/admin/usage?${RANGE}&groupBy=model`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { totals: Record<string, number> };
    expect(body.totals).toEqual({
      inputTokens: USAGE_MAX_COUNT,
      outputTokens: USAGE_MAX_COUNT,
      totalTokens: USAGE_MAX_COUNT,
      turns: USAGE_MAX_COUNT,
    });
  });

  it("defaults groupBy to 'day'", async () => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: `/api/admin/usage?${RANGE}`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { groupBy: string }).groupBy).toBe('day');
    expect(ctx.store.calls).toEqual([
      { kind: 'admin', groupBy: 'day', from: '2026-03-01', to: '2026-03-07' },
    ]);
  });

  it('rejects an unknown groupBy with 400 invalid_group_by', async () => {
    const ctx = await setup();
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: `/api/admin/usage?${RANGE}&groupBy=colour`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'invalid_group_by', message: expect.any(String) },
    });
    expect(ctx.store.calls).toEqual([]);
  });
});

describe('POST /internal/usage/maas (#388)', () => {
  it('answers a constant 404 when the secret is unconfigured', async () => {
    const ctx = await setup({ ingestSecret: null });
    const res = await ingest(ctx, ingestBody(), { authorization: `Bearer ${INGEST_SECRET}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
    expect(ctx.store.calls).toEqual([]);
  });

  it('401 without the exact bearer, before the body is parsed', async () => {
    const ctx = await setup();
    const cases: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer wrong' },
      { authorization: 'Basic x' },
    ];
    for (const headers of cases) {
      const res = await ingest(ctx, ingestBody(), headers);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        error: { code: 'unauthenticated', message: expect.any(String) },
      });
    }
    expect(ctx.store.calls).toEqual([]);
  });

  it('accepts the exact bearer without a session cookie and reports the count', async () => {
    const ctx = await setup();
    const body = ingestBody();
    const res = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: 1 });
    expect(ctx.store.calls).toEqual([
      {
        kind: 'ingest',
        batchId: body.batchId,
        counts: [countRow()],
      },
    ]);
  });

  it('a duplicate batch id is an idempotent success (accepted 0)', async () => {
    const ctx = await setup();
    const body = ingestBody();
    const first = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    const second = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    expect(first.json()).toEqual({ accepted: 1 });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ accepted: 0 });
  });

  it('clamps an int32-overflowing turns to the rollup column bound', async () => {
    const ctx = await setup();
    const body = ingestBody({ counts: [countRow({ turns: 2 ** 40 })] });
    const res = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: 1 });
    expect(ctx.store.calls).toEqual([
      {
        kind: 'ingest',
        batchId: body.batchId,
        counts: [countRow({ turns: USAGE_MAX_TURNS })],
      },
    ]);
  });

  it.each([
    ['non-object body', []],
    ['missing counts', { batchId: randomUUID() }],
    ['non-uuid batchId', { batchId: 'nope', counts: [] }],
    ['counts not an array', { batchId: randomUUID(), counts: 'x' }],
    [
      '257 counts',
      { batchId: randomUUID(), counts: Array.from({ length: 257 }, () => countRow()) },
    ],
    ['extra top-level key', ingestBody({ extra: 1 })],
    ['extra count key', { batchId: randomUUID(), counts: [countRow({ extra: 1 })] }],
    ['bad day', { batchId: randomUUID(), counts: [countRow({ day: '2026-02-30' })] }],
    ['empty model', { batchId: randomUUID(), counts: [countRow({ model: '' })] }],
    ['too-long model', { batchId: randomUUID(), counts: [countRow({ model: 'x'.repeat(201) })] }],
    ['negative counter', { batchId: randomUUID(), counts: [countRow({ inputTokens: -1 })] }],
    ['fractional counter', { batchId: randomUUID(), counts: [countRow({ turns: 1.5 })] }],
  ])('rejects %s with 400 invalid_usage_ingest_body', async (_label, body) => {
    const ctx = await setup();
    const res = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'invalid_usage_ingest_body', message: expect.any(String) },
    });
    expect(ctx.store.calls).toEqual([]);
  });

  it('writes no audit line and never logs the body', async () => {
    const captured = captureStream();
    const ctx = await setup({ logStream: captured.stream });
    const body = ingestBody();
    const res = await ingest(ctx, body, { authorization: `Bearer ${INGEST_SECRET}` });
    expect(res.statusCode).toBe(200);
    const raw = captured.raw();
    expect(raw).not.toContain(String(body.batchId));
    expect(captured.lines().some((line) => line.audit === true)).toBe(false);
  });
});
