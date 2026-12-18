// #193 — route tests for `GET /api/agents/:id/approved-rules` and
// `DELETE /api/agents/:id/approved-rules/:host/:port`. Real route
// registration through `createApp` over the memory store fakes; the
// recording mechanisms are named per test (`runtime.calls`, `order`, the
// wrapped store delete) per the M13 lesson.
import { Writable } from 'node:stream';
import type { Agent } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharedRegistryStore } from '../admin/index.js';
import type { AgentStore } from '../agents/store.js';
import { createApp } from '../app.js';
import { buildLoggerOptions } from '../logging.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import { sessionHeaders, TEST_ADMIN, testAuthDeps, withSession } from './helpers/auth.js';
import { deferred } from './helpers/deferred.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';

const ADMIN = TEST_ADMIN;
const UNKNOWN_ID = 'a0000000-0000-4000-8000-999999999999';

interface Ctx {
  store: AgentStore;
  app: FastifyInstance;
  runtime: ReturnType<typeof createFakeAgentRuntime>;
  agentA: Agent;
}

// Every setup opens a real Fastify app; the afterEach hook closes them all
// so no listener outlives a test.
const openApps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

async function setup(opts?: {
  statusOf?: 'running' | 'off';
  failApplyNetworkPolicy?: 'agent_runtime_failed';
  sharedRegistry?: SharedRegistryStore;
  lockWaitMs?: number;
  logStream?: Writable;
}): Promise<Ctx> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  const runtime = createFakeAgentRuntime({
    statusOf: opts?.statusOf ?? 'running',
    ...(opts?.failApplyNetworkPolicy !== undefined
      ? {
          failApplyNetworkPolicy: opts.failApplyNetworkPolicy,
          failCause: new Error('setPolicy denied'),
        }
      : {}),
  });
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime,
      ...(opts?.sharedRegistry !== undefined ? { sharedRegistry: opts.sharedRegistry } : {}),
      ...(opts?.lockWaitMs !== undefined ? { lockWaitMs: opts.lockWaitMs } : {}),
    },
    logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  openApps.push(app);
  return { store, app, runtime, agentA };
}

async function seedRule(
  store: AgentStore,
  agentId: string,
  host: string,
  port: number,
  over?: { chunkId?: string; approvedBy?: string; origin?: 'denial' | 'advisor' },
): Promise<void> {
  await store.recordApprovedNetworkRule({
    agentId,
    chunkId: over?.chunkId ?? `chunk_${host.replaceAll('.', '_')}_${port}`,
    ruleName: `allow_${host.replaceAll('.', '_')}_${port}`,
    endpoints: [{ host, port }],
    binaries: ['/usr/bin/curl'],
    approvedBy: over?.approvedBy ?? 'owner-sub',
    origin: over?.origin ?? 'denial',
  });
}

/** A prior create/recreate stamped the config row fully applied. */
async function seedAppliedConfig(
  store: AgentStore,
  agentId: string,
  hosts: readonly string[] = [],
): Promise<void> {
  await store.replaceConfig(agentId, { allowedHosts: [...hosts], env: {} });
  await store.markConfigApplied(agentId, 1, 1);
}

function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

const revokeUrl = (agentId: string, host: string, port: number | string): string =>
  `/api/agents/${agentId}/approved-rules/${host}/${port}`;

describe('GET /api/agents/:id/approved-rules', () => {
  it('OWNER 200: chunk-scoped rows ordered by host and port, approver and date present', async () => {
    const { store, app, agentA } = await setup();
    // Insert out of order; the store's ORDER BY host, port must win.
    await seedRule(store, agentA.id, 'z.example.com', 8443, { approvedBy: 'admin-sub' });
    await seedRule(store, agentA.id, 'a.example.com', 443, {
      chunkId: 'chunk_advisor',
      approvedBy: 'advisor-sub',
      origin: 'advisor',
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'GET', url: `/api/agents/${agentA.id}/approved-rules` });
    expect(res.statusCode).toBe(200);
    const rules = res.json().rules;
    expect(rules.map((r: { host: string; port: number }) => `${r.host}:${r.port}`)).toEqual([
      'a.example.com:443',
      'z.example.com:8443',
    ]);
    expect(rules[0]).toMatchObject({
      chunkId: 'chunk_advisor',
      ruleName: 'allow_a_example_com_443',
      host: 'a.example.com',
      port: 443,
      binaries: ['/usr/bin/curl'],
      origin: 'advisor',
      approvedBy: 'advisor-sub',
    });
    expect(typeof rules[0].approvedAt).toBe('string');
    expect(Number.isNaN(Date.parse(rules[0].approvedAt))).toBe(false);
    expect(rules[1]).toMatchObject({ origin: 'denial', approvedBy: 'admin-sub' });
  });

  it.each([
    ['ADMIN', ADMIN],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s -> 200 (the config-read matrix)', async (_label, principal) => {
    const { store, app, agentA } = await setup();
    await seedRule(store, agentA.id, 'api.example.com', 443);
    const res = await withSession(
      app,
      principal,
    )({ method: 'GET', url: `/api/agents/${agentA.id}/approved-rules` });
    expect(res.statusCode).toBe(200);
    expect(res.json().rules).toHaveLength(1);
  });

  it('STRANGER -> 404 agent_not_found', async () => {
    const { app, agentA } = await setup();
    const res = await withSession(
      app,
      STRANGER,
    )({ method: 'GET', url: `/api/agents/${agentA.id}/approved-rules` });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated -> 401', async () => {
    const { app, agentA } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: `/api/agents/${agentA.id}/approved-rules`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('malformed and unknown ids -> 404 agent_not_found', async () => {
    const { app } = await setup();
    for (const id of ['not-a-uuid', UNKNOWN_ID]) {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${id}/approved-rules` });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
    }
  });

  it('an agent with no approvals answers { rules: [] }', async () => {
    const { app, agentA } = await setup();
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'GET', url: `/api/agents/${agentA.id}/approved-rules` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rules: [] });
  });
});

describe('DELETE /api/agents/:id/approved-rules/:host/:port', () => {
  it('OWNER, running: 200 {removed:true, applied:live}; the row is gone and ONE apply excludes it', async () => {
    const { store, app, runtime, agentA } = await setup({ statusOf: 'running' });
    await seedAppliedConfig(store, agentA.id, ['own.example.com']);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, applied: 'live' });
    expect(await store.listApprovedRuleRows(agentA.id)).toEqual([]);
    // runtime.calls is the fake's recording array: exactly one apply, whose
    // rules lost the revoked endpoint but kept the typed host and baseline.
    const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
    expect(applies).toHaveLength(1);
    const rules = applies[0]?.rules ?? [];
    expect(rules.find((r) => r.host === 'api.example.com')).toBeUndefined();
    expect(rules.find((r) => r.host === 'own.example.com')).toMatchObject({ port: 443 });
    expect(rules.find((r) => r.host === 'api.anthropic.com')).toMatchObject({ port: 443 });
    // The config marker was not bumped by a successful live revoke.
    const config = await store.getConfig(agentA.id);
    expect(config.restartRequired).toBe(false);
    expect(config.configVersion).toBe(1);
  });

  it('ADMIN (non-owner) -> 200 with the identical effect', async () => {
    const { store, app, runtime, agentA } = await setup({ statusOf: 'running' });
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      ADMIN,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, applied: 'live' });
    expect(await store.listApprovedRuleRows(agentA.id)).toEqual([]);
    expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toHaveLength(1);
  });

  it('SHARED_USER -> 403 agent_owner_required, row kept, zero runtime calls', async () => {
    const { store, app, runtime, agentA } = await setup();
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      SHARED_USER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
    expect(await store.listApprovedRuleRows(agentA.id)).toHaveLength(1);
    expect(runtime.calls).toEqual([]);
  });

  it('STRANGER -> 404 agent_not_found, row kept, zero runtime calls', async () => {
    const { store, app, runtime, agentA } = await setup();
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      STRANGER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(await store.listApprovedRuleRows(agentA.id)).toHaveLength(1);
    expect(runtime.calls).toEqual([]);
  });

  it('unauthenticated -> 401', async () => {
    const { app, agentA } = await setup();
    const res = await app.inject({
      method: 'DELETE',
      url: revokeUrl(agentA.id, 'api.example.com', 8443),
    });
    expect(res.statusCode).toBe(401);
  });

  it('malformed and unknown ids -> 404 agent_not_found', async () => {
    const { app } = await setup();
    for (const id of ['not-a-uuid', UNKNOWN_ID]) {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: revokeUrl(id, 'api.example.com', 8443) });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
    }
  });

  it('foreign and absent Origin -> 403 origin_mismatch (the global gate)', async () => {
    const { store, app, agentA } = await setup();
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const { cookie } = sessionHeaders(app, OWNER);
    const foreign = await app.inject({
      method: 'DELETE',
      url: revokeUrl(agentA.id, 'api.example.com', 8443),
      headers: { cookie, origin: 'https://evil.example.com' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('origin_mismatch');
    const absent = await app.inject({
      method: 'DELETE',
      url: revokeUrl(agentA.id, 'api.example.com', 8443),
      headers: { cookie },
    });
    expect(absent.statusCode).toBe(403);
    expect(absent.json().error.code).toBe('origin_mismatch');
    expect(await store.listApprovedRuleRows(agentA.id)).toHaveLength(1);
  });

  it.each([
    ['wildcard host', '/%2A.example.com/443'],
    ['IP literal', '/1.2.3.4/443'],
    ['empty host', '//443'],
    ['port 0', '/api.example.com/0'],
    ['port 70000', '/api.example.com/70000'],
    ['non-numeric port', '/api.example.com/abc'],
  ] as const)(
    '%s -> 400 invalid_approved_rule with zero deletes and zero runtime calls',
    async (_label, suffix) => {
      const { store, app, runtime, agentA } = await setup();
      await seedRule(store, agentA.id, 'api.example.com', 443);
      // Recording mechanism: the wrapped delete counts store writes; the fake
      // runtime's `calls` proves no gateway work.
      let deletes = 0;
      const realDelete = store.deleteApprovedNetworkRules.bind(store);
      store.deleteApprovedNetworkRules = async (id, host, port) => {
        deletes += 1;
        return realDelete(id, host, port);
      };
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}/approved-rules${suffix}` });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_approved_rule');
      expect(deletes).toBe(0);
      expect(runtime.calls).toEqual([]);
      expect(await store.listApprovedRuleRows(agentA.id)).toHaveLength(1);
    },
  );

  it('an uppercase host matches the stored lowercase row', async () => {
    const { store, app, agentA } = await setup();
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'API.Example.com', 8443) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, applied: 'live' });
    expect(await store.listApprovedRuleRows(agentA.id)).toEqual([]);
  });

  it('the second DELETE is idempotent: removed:false, one more apply with the same rules', async () => {
    const { store, app, runtime, agentA } = await setup({ statusOf: 'running' });
    await seedAppliedConfig(store, agentA.id, ['own.example.com']);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const first = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(first.json()).toEqual({ removed: true, applied: 'live' });
    const second = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ removed: false, applied: 'live' });
    const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
    expect(applies).toHaveLength(2);
    expect(applies[1]?.rules).toEqual(applies[0]?.rules);
  });

  it('not running: 200 {removed:true, applied:pending}, one bump, zero apply calls; a retry does not bump again', async () => {
    const { store, app, runtime, agentA } = await setup({ statusOf: 'off' });
    await seedAppliedConfig(store, agentA.id, []);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: true, applied: 'pending' });
    expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toEqual([]);
    const after = await store.getConfig(agentA.id);
    expect(after.restartRequired).toBe(true);
    expect(after.configVersion).toBe(2);
    // The row is gone, so the retry recomposes/applies nothing live and must
    // leave the version untouched (no double-count).
    const retry = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ removed: false, applied: 'pending' });
    expect((await store.getConfig(agentA.id)).configVersion).toBe(2);
  });

  it('apply failure: 502 agent_runtime_failed (no cause), row gone, restartRequired true', async () => {
    const { store, app, agentA } = await setup({
      statusOf: 'running',
      failApplyNetworkPolicy: 'agent_runtime_failed',
    });
    await seedAppliedConfig(store, agentA.id, []);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'agent_runtime_failed');
    expect(JSON.stringify(res.json())).not.toContain('setPolicy denied');
    expect(await store.listApprovedRuleRows(agentA.id)).toEqual([]);
    const after = await store.getConfig(agentA.id);
    expect(after.restartRequired).toBe(true);
    expect(after.configVersion).toBe(2);
  });

  it('compose failure after the delete: 502, row gone, bump applied (the retry converges)', async () => {
    const registry = createMemorySharedRegistryStore();
    // R5 — a `*.` shared host makes compose throw before any apply.
    registry.listAttachedSharedProviders = async () => [
      {
        providerName: 'bad-one',
        displayName: 'Bad one',
        harness: null,
        hosts: ['*.bad'],
        envVar: 'BAD_TOKEN',
        platformEnvConflicts: [],
        bindingRefs: [],
        accessRule: { kind: 'everyone' },
      },
    ];
    const { store, app, agentA } = await setup({ sharedRegistry: registry });
    await seedAppliedConfig(store, agentA.id, []);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'agent_runtime_failed');
    expect(await store.listApprovedRuleRows(agentA.id)).toEqual([]);
    const after = await store.getConfig(agentA.id);
    expect(after.restartRequired).toBe(true);
    expect(after.configVersion).toBe(2);
  });

  it('revoke emits one network.revoke line in all three committed outcomes without revokedBy', async () => {
    const capture = () => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(chunk.toString('utf8'));
          cb();
        },
      });
      const lines = () =>
        chunks
          .join('')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((line) => line.msg === 'audit');
      return { stream, lines };
    };

    // 1. Running: the live apply succeeded.
    {
      const { stream, lines } = capture();
      const { store, app, agentA } = await setup({ statusOf: 'running', logStream: stream });
      await seedAppliedConfig(store, agentA.id, []);
      await seedRule(store, agentA.id, 'api.example.com', 8443);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ removed: true, applied: 'live' });
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'network.revoke',
        agentId: agentA.id,
        host: 'api.example.com',
        port: 8443,
        removedRows: 1,
        applied: 'applied',
      });
      expect(audit[0]).not.toHaveProperty('revokedBy');
    }

    // 2. Not running: the revocation is committed, the live apply is pending.
    {
      const { stream, lines } = capture();
      const { store, app, agentA } = await setup({ statusOf: 'off', logStream: stream });
      await seedAppliedConfig(store, agentA.id, []);
      await seedRule(store, agentA.id, 'api.example.com', 8443);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ removed: true, applied: 'pending' });
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ event: 'network.revoke', applied: 'not-running' });
      expect(audit[0]).not.toHaveProperty('revokedBy');
    }

    // 3. The live apply failed — still a committed revoke (the documented
    //    success-only exception).
    {
      const { stream, lines } = capture();
      const { store, app, agentA } = await setup({
        statusOf: 'running',
        failApplyNetworkPolicy: 'agent_runtime_failed',
        logStream: stream,
      });
      await seedAppliedConfig(store, agentA.id, []);
      await seedRule(store, agentA.id, 'api.example.com', 8443);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
      expect(res.statusCode).toBe(502);
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ event: 'network.revoke', applied: 'apply-failed' });
      expect(audit[0]).not.toHaveProperty('revokedBy');
    }

    // 4. The composition threw after the delete — also committed.
    {
      const { stream, lines } = capture();
      const registry = createMemorySharedRegistryStore();
      registry.listAttachedSharedProviders = async () => [
        {
          providerName: 'bad-one',
          displayName: 'Bad one',
          harness: null,
          hosts: ['*.bad'],
          envVar: 'BAD_TOKEN',
          platformEnvConflicts: [],
          bindingRefs: [],
          accessRule: { kind: 'everyone' },
        },
      ];
      const { store, app, agentA } = await setup({ sharedRegistry: registry, logStream: stream });
      await seedAppliedConfig(store, agentA.id, []);
      await seedRule(store, agentA.id, 'api.example.com', 8443);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
      expect(res.statusCode).toBe(502);
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ event: 'network.revoke', applied: 'compose-failed' });
      expect(audit[0]).not.toHaveProperty('revokedBy');
    }
  });

  it('attribution: a shared provider declaring the revoked host keeps its own 443 rule', async () => {
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'shared-one',
      displayName: 'Shared one',
      harness: null,
      hosts: ['api.example.com'],
      envVar: 'SHARED_TOKEN',
      createdBy: 'admin-sub',
    });
    const { store, app, runtime, agentA } = await setup({
      statusOf: 'running',
      sharedRegistry: registry,
    });
    await registry.replaceAgentSharedProviders(agentA.id, ['shared-one']);
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(200);
    const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
    expect(applies).toHaveLength(1);
    const rules = applies[0]?.rules ?? [];
    // The revoke removed the approved 8443 rule; the shared provider's own
    // 443 grant survives (asserted on the composed rules, not a body field).
    expect(rules.find((r) => r.host === 'api.example.com')).toMatchObject({ port: 443 });
    expect(rules.some((r) => r.host === 'api.example.com' && r.port === 8443)).toBe(false);
  });

  it('order: the store delete strictly precedes the live apply', async () => {
    const { store, app, runtime, agentA } = await setup({ statusOf: 'running' });
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    // Recording mechanism: one local `order` array; both wrappers call the
    // bound original first, so the route's behaviour is unchanged.
    const order: string[] = [];
    const realDelete = store.deleteApprovedNetworkRules.bind(store);
    store.deleteApprovedNetworkRules = async (id, host, port) => {
      order.push('delete');
      return realDelete(id, host, port);
    };
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      order.push('apply');
      return realApply(agent, rules);
    };
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(res.statusCode).toBe(200);
    expect(order).toEqual(['delete', 'apply']);
  });

  it('lock contention: a queued revoke is cancelled with 409 agent_busy and never deletes', async () => {
    const { store, app, runtime, agentA } = await setup({
      statusOf: 'running',
      lockWaitMs: 200,
    });
    await seedRule(store, agentA.id, 'api.example.com', 8443);
    const gate = deferred();
    let blocked = false;
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      if (!blocked) {
        blocked = true;
        await gate.promise;
      }
      return realApply(agent, rules);
    };
    // Recording mechanism: the wrapped store delete records every delete.
    const deletes: string[] = [];
    const realDelete = store.deleteApprovedNetworkRules.bind(store);
    store.deleteApprovedNetworkRules = async (id, host, port) => {
      deletes.push(`${host}:${port}`);
      return realDelete(id, host, port);
    };
    const first = withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    await vi.waitFor(() => expect(blocked).toBe(true));
    const second = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: revokeUrl(agentA.id, 'api.example.com', 8443) });
    expect(second.statusCode).toBe(409);
    expectErrorBody(second.json(), 'agent_busy');
    gate.resolve();
    const firstRes = await first;
    expect(firstRes.statusCode).toBe(200);
    // The cancelled caller's closure never ran: exactly one delete happened.
    expect(deletes).toEqual(['api.example.com:8443']);
  });
});
