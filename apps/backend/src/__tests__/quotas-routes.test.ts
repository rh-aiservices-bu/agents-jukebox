// #94 — quota route tests: `GET /api/quotas` (any session; the caller's own
// usage) and `PUT /api/admin/quotas` (`requireAdmin`). The authorization
// matrix follows `admin-routes.test.ts`: an admin session succeeds, an
// authenticated non-admin gets 403 on the write, an anonymous caller gets the
// global gate's 401. Every refusal pins the unified
// `{ error: { code, message } }` shape.

import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RECONCILE_MAX_ATTEMPTS, SESSION_CHANNEL_UNAVAILABLE } from '../agents/runtime.js';
import { createApp } from '../app.js';
import { buildLoggerOptions } from '../logging.js';
import {
  agentLifecycleStates,
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
} from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { createMemoryQuotasStore, type MemoryQuotasStore } from './helpers/quotas.js';

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

interface Ctx {
  app: FastifyInstance;
  quotas: MemoryQuotasStore;
  store: ReturnType<typeof createMemoryAgentStore>;
  runtime: ReturnType<typeof createFakeAgentRuntime>;
}

async function setup(opts?: { logStream?: Writable }): Promise<Ctx> {
  const quotas = createMemoryQuotasStore();
  const store = createMemoryAgentStore();
  const runtime = createFakeAgentRuntime();
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { app, quotas, store, runtime };
}

let ctx: Ctx;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.app.close();
});

describe('GET /api/quotas', () => {
  it('any session reads the limits plus their own usage (zero agents)', async () => {
    const res = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/quotas' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      maxAgentsPerUser: 5,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 5,
      idleStopMinutes: 30,
      idleStopTerminalMinutes: 120,
      maxKeepRunningMinutes: 480,
      ownedAgents: 0,
      runningAgents: 0,
      keptVolumes: 0,
    });
  });

  // Review r1 M3 / #372: the usage projection with data — ownership (not
  // visibility) drives ownedAgents, and the durable projection's
  // running/starting count as running (the ADR-018 status model).
  it('usage counts only OWNED rows, and only running/starting as running', async () => {
    const store = ctx.store;
    // Distinct 13-hex sandbox prefixes (a shared prefix collides on
    // `sandbox_name`, the agentSandboxName generated column).
    const runId = 'f0000001-0000-4000-8000-000000000001';
    const startId = 'f0000002-0000-4000-8000-000000000002';
    const stopId = 'f0000003-0000-4000-8000-000000000003';
    const errId = 'f0000004-0000-4000-8000-000000000004';
    const channelId = 'f0000006-0000-4000-8000-000000000006';
    for (const [id, name] of [
      [runId, 'owned-running'],
      [startId, 'owned-starting'],
      [stopId, 'owned-stopped'],
      [errId, 'owned-error'],
      [channelId, 'owned-channel-down'],
    ] as const) {
      await store.createAgent({
        id,
        name,
        description: '',
        ownerSub: TEST_USER.sub,
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${id}`,
        sharedVolumeName: null,
      });
    }
    // Shared TO the caller: visible, but never counted (ADR-010 #139 rule).
    const sharedId = 'f0000005-0000-4000-8000-000000000005';
    const shared = await store.createAgent({
      id: sharedId,
      name: 'shared-in',
      description: '',
      ownerSub: TEST_ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${sharedId}`,
      sharedVolumeName: null,
    });
    await store.replaceShares(
      shared.id,
      [{ principalType: 'user', principal: TEST_USER.sub }],
      TEST_ADMIN.sub,
      TEST_ADMIN.sub,
    );

    const states = agentLifecycleStates([
      { agent: { id: runId, generation: 1 }, status: 'running' },
      { agent: { id: startId, generation: 1 }, status: 'starting' },
      { agent: { id: stopId, generation: 1 }, status: 'off' },
      { agent: { id: errId, generation: 1 }, status: 'error' },
      { agent: { id: sharedId, generation: 1 }, status: 'running' },
    ]);
    // #373 — observed ready, 8 attempts burned, channel unavailable: the
    // display projects `error` but the sandbox still occupies the owner's
    // slot (the cap follows the physical sandbox, not the display word).
    states.set(channelId, {
      agentId: channelId,
      desiredState: 'running',
      observedState: 'running',
      appliedGeneration: 1,
      generation: 1,
      attempts: RECONCILE_MAX_ATTEMPTS,
      lastError: SESSION_CHANNEL_UNAVAILABLE,
      chatComposed: true,
      channelState: 'unavailable',
      stopReason: null,
      idleStopAt: null,
      keepRunningUntil: null,
    });
    ctx.runtime.setLifecycleStates(states);

    const res = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/quotas' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      maxAgentsPerUser: 5,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 5,
      idleStopMinutes: 30,
      idleStopTerminalMinutes: 120,
      maxKeepRunningMinutes: 480,
      ownedAgents: 5,
      // running + starting + the channel-down running sandbox; off/error do
      // not count, shared is not owned.
      runningAgents: 3,
      keptVolumes: 0,
    });
  });

  it('a failed durable projection read -> 500, never an invented usage number', async () => {
    const runtime = createFakeAgentRuntime({ lifecycleStatesThrows: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        quotas: ctx.quotas,
      },
    });
    try {
      const res = await withSession(app, TEST_USER)({ method: 'GET', url: '/api/quotas' });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
    } finally {
      await app.close();
    }
  });

  it('keptVolumes is the caller OWN ledger count (#143)', async () => {
    await ctx.store.recordKeptVolume({
      pvcName: 'agent-b0000001-0000-4000-8000-000000000001',
      ownerSub: TEST_USER.sub,
      agentId: 'b0000001-0000-4000-8000-000000000001',
      agentName: 'kept-one',
    });
    await ctx.store.recordKeptVolume({
      pvcName: 'agent-b0000002-0000-4000-8000-000000000002',
      ownerSub: TEST_USER.sub,
      agentId: 'b0000002-0000-4000-8000-000000000002',
      agentName: 'kept-two',
    });
    await ctx.store.recordKeptVolume({
      pvcName: 'agent-b0000003-0000-4000-8000-000000000003',
      ownerSub: TEST_ADMIN.sub,
      agentId: 'b0000003-0000-4000-8000-000000000003',
      agentName: 'kept-admin',
    });

    const asUser = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/quotas' });
    expect(asUser.statusCode).toBe(200);
    expect(asUser.json()).toMatchObject({ keptVolumes: 2 });

    const asAdmin = await withSession(ctx.app, TEST_ADMIN)({ method: 'GET', url: '/api/quotas' });
    expect(asAdmin.statusCode).toBe(200);
    expect(asAdmin.json()).toMatchObject({ keptVolumes: 1 });
  });

  it('an anonymous caller gets 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/quotas' });
    expect(res.statusCode).toBe(401);
    expectErrorBody(res.json(), 'unauthenticated');
  });
});

describe('PUT /api/admin/quotas', () => {
  it('the admin PUT emits one quotas.update line with the submitted field names only', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const { app } = await setup({ logStream: stream });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/quotas',
        payload: { maxAgentsPerUser: 7 },
      });
      expect(res.statusCode).toBe(200);
      const lines = chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const audit = lines.filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'quotas.update',
        fields: ['maxAgentsPerUser'],
      });
      // Field NAMES only — never the submitted value.
      expect(audit[0]).not.toHaveProperty('maxAgentsPerUser');
    } finally {
      await app.close();
    }
  });

  it('a refused PUT emits no audit line', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const { app } = await setup({ logStream: stream });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/quotas',
        payload: { maxAgentsPerUser: -1 },
      });
      expect(res.statusCode).toBe(400);
      const lines = chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.filter((line) => line.msg === 'audit')).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('an admin updates one field, the other is kept, and updatedBy is the session sub', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/quotas',
      payload: { maxAgentsPerUser: 8 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      maxAgentsPerUser: 8,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 5,
      idleStopMinutes: 30,
      idleStopTerminalMinutes: 120,
      maxKeepRunningMinutes: 480,
    });
    expect(ctx.quotas.row).toMatchObject({
      maxAgentsPerUser: 8,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 5,
      updatedBy: TEST_ADMIN.sub,
    });
    expect(ctx.quotas.updates).toEqual([
      { input: { maxAgentsPerUser: 8 }, updatedBy: TEST_ADMIN.sub },
    ]);
  });

  it('accepts the kept-volume limit and replies with all three (#143)', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/quotas',
      payload: { maxKeptVolumesPerUser: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      maxAgentsPerUser: 5,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 3,
      idleStopMinutes: 30,
      idleStopTerminalMinutes: 120,
      maxKeepRunningMinutes: 480,
    });
    // A field-only PUT keeps the other two (the partial-patch contract).
    expect(ctx.quotas.row).toMatchObject({
      maxAgentsPerUser: 5,
      maxRunningAgentsPerUser: 0,
      maxKeptVolumesPerUser: 3,
    });
    expect(ctx.quotas.updates).toEqual([
      { input: { maxKeptVolumesPerUser: 3 }, updatedBy: TEST_ADMIN.sub },
    ]);
  });

  it('accepts the three idle settings, keeps the others and names the submitted fields', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const { app, quotas } = await setup({ logStream: stream });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/quotas',
        payload: { idleStopMinutes: 0, idleStopTerminalMinutes: 45, maxKeepRunningMinutes: 120 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        maxAgentsPerUser: 5,
        maxRunningAgentsPerUser: 0,
        maxKeptVolumesPerUser: 5,
        idleStopMinutes: 0,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
      });
      expect(quotas.row).toMatchObject({
        idleStopMinutes: 0,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
      });
      const lines = chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const audit = lines.filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        event: 'quotas.update',
        fields: ['idleStopMinutes', 'idleStopTerminalMinutes', 'maxKeepRunningMinutes'],
      });

      // A later partial patch keeps the rest.
      const partial = await withSession(
        app,
        TEST_ADMIN,
      )({ method: 'PUT', url: '/api/admin/quotas', payload: { idleStopMinutes: 15 } });
      expect(partial.statusCode).toBe(200);
      expect(partial.json()).toMatchObject({
        idleStopMinutes: 15,
        idleStopTerminalMinutes: 45,
        maxKeepRunningMinutes: 120,
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    [{ idleStopMinutes: -1 }, 'invalid_idle_stop_minutes'],
    [{ idleStopTerminalMinutes: 1.5 }, 'invalid_idle_stop_terminal_minutes'],
    [{ maxKeepRunningMinutes: 10_001 }, 'invalid_max_keep_running_minutes'],
  ] as const)('rejects %j with %s (and no audit line)', async (payload, code) => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const { app } = await setup({ logStream: stream });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({ method: 'PUT', url: '/api/admin/quotas', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
      const lines = chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.filter((line) => line.msg === 'audit')).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('an authenticated non-admin gets 403', async () => {
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: 'PUT',
      url: '/api/admin/quotas',
      payload: { maxAgentsPerUser: 8 },
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'forbidden');
    expect(ctx.quotas.updates).toEqual([]);
  });

  it('an anonymous caller gets 401', async () => {
    const res = await ctx.app.inject({
      method: 'PUT',
      url: '/api/admin/quotas',
      payload: { maxAgentsPerUser: 8 },
    });
    expect(res.statusCode).toBe(401);
    expectErrorBody(res.json(), 'unauthenticated');
  });

  it('a foreign Origin is rejected with 403 origin_mismatch (unsafe method)', async () => {
    const { cookie } = sessionHeaders(ctx.app, TEST_ADMIN);
    const res = await ctx.app.inject({
      method: 'PUT',
      url: '/api/admin/quotas',
      headers: { cookie, origin: 'https://evil.example.com' },
      payload: { maxAgentsPerUser: 8 },
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'origin_mismatch');
  });

  it.each([
    [{}, 'invalid_body'],
    [{ maxAgentsPerUser: -1 }, 'invalid_max_agents_per_user'],
    [{ maxAgentsPerUser: 1.5 }, 'invalid_max_agents_per_user'],
    [{ maxAgentsPerUser: 10_001 }, 'invalid_max_agents_per_user'],
    [{ maxRunningAgentsPerUser: -3 }, 'invalid_max_running_agents_per_user'],
    [{ maxRunningAgentsPerUser: '5' }, 'invalid_max_running_agents_per_user'],
    [{ maxKeptVolumesPerUser: -1 }, 'invalid_max_kept_volumes_per_user'],
    [{ maxKeptVolumesPerUser: 1.5 }, 'invalid_max_kept_volumes_per_user'],
    [{ maxKeptVolumesPerUser: 10_001 }, 'invalid_max_kept_volumes_per_user'],
    [{ maxAgentsPerUser: 5, unknown: true }, 'invalid_body'],
  ] as const)('%j -> 400 %s', async (payload, code) => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/quotas',
      payload,
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), code);
    expect(ctx.quotas.updates).toEqual([]);
  });
});
