import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import {
  AGENTS_LIST_MAX,
  type Agent,
  type AgentOfferingRelease,
  HARNESS_BINARIES,
  SHARED_PROVIDERS_MAX,
} from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECONCILE_MAX_ATTEMPTS, SESSION_CHANNEL_UNAVAILABLE } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { parseListLimit, parseOwnerFilter } from '../agents/validation.js';
import type { AgentVolumeErrorCode, AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { DEFAULT_PROVIDERS } from '../config.js';
import { credentialProviderName } from '../credentials/profiles.js';
import type { CredentialStore } from '../credentials/store.js';
import { AgentNotFoundError } from '../db/index.js';
import { type ProfileLive, ProviderProfileCategory } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import type { CeilingState, NetworkCeilingProvider } from '../policy/network-ceiling.js';
import {
  agentLifecycleStates,
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  lifecycleStateFor,
  type MemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import { sessionHeaders, TEST_ADMIN, testAuthDeps, withSession } from './helpers/auth.js';
import { createFakeCredentialGateway, createMemoryCredentialStore } from './helpers/credentials.js';
import { deferred } from './helpers/deferred.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';
import { createMemoryQuotasStore, type MemoryQuotasStore } from './helpers/quotas.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';
import { createFailingTicketStore } from './helpers/ticket-store.js';
import { createFakeUserDirectory, type FakeUserDirectory } from './helpers/users.js';

const ADMIN: SessionClaims = TEST_ADMIN;

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

/**
 * Narrows a possibly-undefined lookup, failing the test with `message`.
 * Keeps the follow-up assertions strong, unlike optional chaining.
 */
function must<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

/** #342 r1 — one live platform profile carrying exactly `envVars`: the
 *  attach guard's live read resolves provider instance → `type` → this
 *  profile and judges every credential env var on it. */
function liveProfile(id: string, envVars: string[]): ProfileLive {
  return {
    id,
    displayName: id,
    description: '',
    category: ProviderProfileCategory.INFERENCE,
    credentials: envVars.map((envVar) => ({
      name: envVar,
      description: '',
      envVars: [envVar],
      required: true,
      authStyle: 'bearer',
      headerName: 'authorization',
      queryParam: '',
      pathTemplate: '',
    })),
    endpoints: [],
    binaries: [],
    inferenceCapable: false,
    discovery: { credentials: [] },
    resourceVersion: 1n,
  };
}

interface Ctx {
  store: AgentStore;
  app: FastifyInstance;
  // #90 — the harness catalog the create guard reads.
  harnessStore: ReturnType<typeof createMemoryHarnessStore>;
  agentA: Agent;
  agentB: Agent;
  // #79 round-1: exposed so negative-path tests can assert zero volume
  // side effects (invariant 4/8 tripwire — blueprint-79 §4, review
  // findings conformance M1 / quality M3 / security L3).
  volumes: AgentVolumes & { calls: Array<{ op: string; volumeName: string; agentId?: string }> };
  // #80 round-1 cq-r1 M4 fix: exposed so item 20 (create answers `off`
  // with zero gateway/runtime calls, D3) can assert it directly instead
  // of only the status code.
  runtime: ReturnType<typeof createFakeAgentRuntime>;
}

async function setup(opts?: { logStream?: Writable }): Promise<Ctx> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const volumes = createFakeAgentVolumes();
  const runtime = createFakeAgentRuntime();
  const harnessStore = createMemoryHarnessStore();
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes,
      limits: NO_AGENT_LIMIT,
      runtime,
      harnessStore,
      // #135 — wired with an empty seed: every existing fixture's owner has
      // no users row, so no name field appears and the wire stays identical.
      users: createFakeUserDirectory(),
    },
    logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { store, app, harnessStore, agentA, agentB, volumes, runtime };
}

let ctx: Ctx;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.app.close();
});

describe('GET /api/agents', () => {
  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s sees agent A with the right role', async (_label, principal) => {
    const res = await withSession(ctx.app, principal)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json().agents;
    const a = body.find((x: { id: string }) => x.id === ctx.agentA.id);
    expect(a).toBeDefined();
    expect(a.role).toBe(principal === OWNER ? 'owner' : 'shared');
  });

  it('ADMIN sees every agent, role owner on their own and admin on the rest', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json().agents;
    const a = body.find((x: { id: string }) => x.id === ctx.agentA.id);
    const b = body.find((x: { id: string }) => x.id === ctx.agentB.id);
    expect(a.role).toBe('admin');
    expect(b.role).toBe('admin');
  });

  it('STRANGER sees only agent B, not agent A', async () => {
    const res = await withSession(ctx.app, STRANGER)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json().agents;
    expect(body.some((x: { id: string }) => x.id === ctx.agentA.id)).toBe(false);
    expect(body.some((x: { id: string }) => x.id === ctx.agentB.id)).toBe(true);
    const b = body.find((x: { id: string }) => x.id === ctx.agentB.id);
    expect(b.role).toBe('owner');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(401);
  });

  // #195 — the admin-only `owner` filter: exact Keycloak sub, list + total.
  it("ADMIN + ?owner=owner-sub -> exactly that owner's agent, role admin, total 1", async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?owner=owner-sub',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents.map((a: { id: string }) => a.id)).toEqual([ctx.agentA.id]);
    expect(body.agents[0].role).toBe('admin');
    expect(body.total).toBe(1);
    expect(body.truncated).toBe(false);
  });

  it('ADMIN + an unknown sub and a sub owning nothing -> identical empty envelopes', async () => {
    const unknown = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?owner=no-such-sub',
    });
    const own = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: `/api/agents?owner=${encodeURIComponent(ADMIN.sub)}`,
    });
    expect(unknown.statusCode).toBe(200);
    expect(own.statusCode).toBe(200);
    expect(unknown.json()).toEqual({ agents: [], total: 0, truncated: false });
    expect(own.json()).toEqual(unknown.json());
  });

  it('OWNER sending owner -> ignored, own scope unchanged (no narrowing, no widening)', async () => {
    const baseline = await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    for (const owner of [OWNER.sub, STRANGER.sub]) {
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents?owner=${encodeURIComponent(owner)}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(baseline.json());
      expect(res.json().agents.some((a: { id: string }) => a.id === ctx.agentB.id)).toBe(false);
    }
  });

  it('SHARED_USER sending owner -> unchanged visible set', async () => {
    const baseline = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: '/api/agents',
    });
    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: '/api/agents?owner=owner-sub',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(baseline.json());
    const a = res.json().agents.find((x: { id: string }) => x.id === ctx.agentA.id);
    expect(a.role).toBe('shared');
  });

  it('GROUP_MEMBER sending owner -> unchanged visible set', async () => {
    const baseline = await withSession(
      ctx.app,
      GROUP_MEMBER,
    )({
      method: 'GET',
      url: '/api/agents',
    });
    const res = await withSession(
      ctx.app,
      GROUP_MEMBER,
    )({
      method: 'GET',
      url: '/api/agents?owner=owner-sub',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(baseline.json());
    expect(res.json().agents.map((x: { id: string }) => x.id)).toEqual([ctx.agentA.id]);
  });

  it('STRANGER sending owner -> only their own agent, unchanged', async () => {
    const baseline = await withSession(ctx.app, STRANGER)({ method: 'GET', url: '/api/agents' });
    const widened = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'GET',
      url: '/api/agents?owner=owner-sub',
    });
    expect(widened.statusCode).toBe(200);
    expect(widened.json()).toEqual(baseline.json());
    expect(widened.json().agents.some((a: { id: string }) => a.id === ctx.agentA.id)).toBe(false);
    const narrowed = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'GET',
      url: `/api/agents?owner=${encodeURIComponent(STRANGER.sub)}`,
    });
    expect(narrowed.json()).toEqual(baseline.json());
  });

  it('unauthenticated + ?owner=x -> 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/agents?owner=x' });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /api/agents', () => {
  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
    ['ADMIN', ADMIN],
    ['STRANGER', STRANGER],
  ] as const)('%s can create their own agent', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'new-agent', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.ownerSub).toBe(principal.sub);
    expect(body.role).toBe('owner');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'new-agent', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/agents/:id', () => {
  it.each([
    ['OWNER', OWNER, 200, 'owner'],
    ['SHARED_USER', SHARED_USER, 200, 'shared'],
    ['GROUP_MEMBER', GROUP_MEMBER, 200, 'shared'],
    ['ADMIN', ADMIN, 200, 'admin'],
  ] as const)('%s -> status/role as expected', async (_label, principal, status, role) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(res.statusCode).toBe(status);
    const body = res.json();
    expect(body.role).toBe(role);
    // D13: every role that can GET /:id sees the full shares list, not
    // just the owner — pin it so #82 doesn't silently narrow it per role.
    expect(body.shares).toHaveLength(2);
  });

  it('STRANGER -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('agent_not_found');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: `/api/agents/${ctx.agentA.id}` });
    expect(res.statusCode).toBe(401);
  });
});

describe('PATCH /api/agents/:id', () => {
  it('OWNER -> 200, description updated', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().description).toBe('x');
  });

  it('ADMIN -> 200', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('ADMIN -> the store receives the row owner, not the caller (#133)', async () => {
    const updateSpy = vi.spyOn(ctx.store, 'updateAgent');
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'admin-edit' },
    });
    expect(res.statusCode).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(ctx.agentA.id, { description: 'admin-edit' }, OWNER.sub);
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s -> 403 agent_owner_required, agent unchanged', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('agent_owner_required');
    const stored = await ctx.store.getAgentWithShares(ctx.agentA.id);
    expect(stored?.agent.description).toBe('');
  });

  it('STRANGER -> 404, agent unchanged', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('agent_not_found');
    const stored = await ctx.store.getAgentWithShares(ctx.agentA.id);
    expect(stored?.agent.description).toBe('');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('DELETE /api/agents/:id', () => {
  it('OWNER -> 204, then a GET by owner is 404', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(204);
    const after = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(after.statusCode).toBe(404);
  });

  it('ADMIN -> 204', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(204);
  });

  it('ADMIN -> the store receives the row owner, not the caller (#133)', async () => {
    const deleteSpy = vi.spyOn(ctx.store, 'deleteAgent');
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(204);
    expect(deleteSpy).toHaveBeenCalledWith(ctx.agentA.id, OWNER.sub);
  });

  it('a zero-row delete answers the existing 404 and keeps the row (#133)', async () => {
    vi.spyOn(ctx.store, 'deleteAgent').mockResolvedValueOnce(false);
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(await ctx.store.getAgentWithShares(ctx.agentA.id)).toBeDefined();
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s -> 403, agent still there', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
    expect(await ctx.store.getAgentWithShares(ctx.agentA.id)).toBeDefined();
    expect(ctx.volumes.calls).toEqual([]);
  });

  it('STRANGER -> 404, agent still there', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(await ctx.store.getAgentWithShares(ctx.agentA.id)).toBeDefined();
    expect(ctx.volumes.calls).toEqual([]);
  });

  it('unauthenticated -> 401, zero volume calls', async () => {
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=false`,
    });
    expect(res.statusCode).toBe(401);
    expect(ctx.volumes.calls).toEqual([]);
  });

  it('OWNER, invalid deleteData -> 400, zero volume calls', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=maybe`,
    });
    expect(res.statusCode).toBe(400);
    expect(ctx.volumes.calls).toEqual([]);
  });

  it('deleteData=true -> removes the volume; deleteData=false -> orphans it', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const resTrue = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(resTrue.statusCode).toBe(204);

      const resFalse = await withSession(
        app,
        STRANGER,
      )({ method: 'DELETE', url: `/api/agents/${agentB.id}?deleteData=false` });
      expect(resFalse.statusCode).toBe(204);

      expect(volumes.calls).toEqual([
        { op: 'remove', volumeName: agentA.volumeName },
        { op: 'orphan', volumeName: agentB.volumeName },
      ]);
    } finally {
      await app.close();
    }
  });

  it('volume delete failure -> 502, agent row kept', async () => {
    const volumes = createFakeAgentVolumes({ failRemove: true });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_delete_failed');
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('volume orphan failure -> 502, agent row kept', async () => {
    const volumes = createFakeAgentVolumes({ failOrphan: true });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_delete_failed');
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
      // #143 — the ledger insert sits after the volume step: an orphan
      // failure writes no row (nothing to converge from).
      expect(store.keptVolumes.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  // #148 — the memory store mirrored every row, except that `bySandboxName`
  // (the unique sandbox_name index) kept the deleted agent's name, so a
  // re-seeded fixture id failed with AgentSandboxNameTakenError. A fresh-id
  // create never collides (sandboxName derives from the id), which is why
  // only a same-id re-create exposes the leak.
  it('the memory store frees the sandbox name on delete: the same id can be re-created (#148)', async () => {
    const store = createMemoryAgentStore();
    const input = {
      id: 'c0000000-0000-4000-8000-000000000003',
      name: 'reuse-me',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox' as const,
      storageMode: 'private' as const,
      volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
      sharedVolumeName: null,
    };
    await store.createAgent(input);
    await expect(store.deleteAgent(input.id, OWNER.sub)).resolves.toBe(true);
    await expect(store.createAgent(input)).resolves.toMatchObject({
      id: input.id,
      name: 'reuse-me',
    });
  });
});

describe('DELETE /api/agents/:id kept-volume bound (#143)', () => {
  async function setupKept(
    opts: {
      keptLimit?: number; // env fallback (no quotas store)
      quotas?: MemoryQuotasStore;
      store?: Parameters<typeof createMemoryAgentStore>[0];
      volumes?: Parameters<typeof createFakeAgentVolumes>[0];
    } = {},
  ) {
    const store = createMemoryAgentStore(opts.store);
    const { agentA, agentB } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes(opts.volumes);
    const runtime = createFakeAgentRuntime();
    const gateway = createFakeCredentialGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        runtime,
        limits: { maxAgentsPerUser: 0, maxKeptVolumesPerUser: opts.keptLimit ?? 0 },
        quotas: opts.quotas,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
        listCredentialProviderNames: async () => ['aj-kept-143'],
      },
    });
    return { store, app, volumes, runtime, gateway, agentA, agentB };
  }

  async function seedRow(
    store: MemoryAgentStore,
    ownerSub: string,
    agentName = 'kept',
  ): Promise<string> {
    const pvcName = `agent-${randomUUID()}`;
    await store.recordKeptVolume({
      pvcName,
      ownerSub,
      agentId: randomUUID(),
      agentName,
    });
    return pvcName;
  }

  it('at the bound (quotas store): 409 before anything is destroyed', async () => {
    const quotas = createMemoryQuotasStore({ maxKeptVolumesPerUser: 1 });
    const { store, app, volumes, runtime, gateway, agentA, agentB } = await setupKept({ quotas });
    try {
      await seedRow(store, OWNER.sub);
      const before = must(await store.getAgentWithShares(agentA.id), 'agent A seeded');
      const deleteSpy = vi.spyOn(store, 'deleteAgent');
      const recordSpy = vi.spyOn(store, 'recordKeptVolume');

      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        error: {
          code: 'kept_volume_limit_reached',
          message: expect.stringContaining('maximum of 1 volumes'),
        },
      });
      expect(res.json().error.message).toContain('purge a kept volume');
      // The whole guarantee: zero gateway, runtime or Kubernetes work and
      // no row/ledger write — the row is byte-identical (no stamp).
      expect(runtime.calls).toEqual([]);
      expect(volumes.calls).toEqual([]);
      expect(gateway.calls).toEqual([]);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(recordSpy).not.toHaveBeenCalled();
      expect(store.keptVolumes.size).toBe(1);
      const after = must(await store.getAgentWithShares(agentA.id), 'agent A still there');
      expect(after.agent.updatedAt).toBe(before.agent.updatedAt);
      const read = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}` });
      expect(read.statusCode).toBe(200);
      // Agent B (unrelated) untouched too.
      expect(await store.getAgentWithShares(agentB.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('below the bound: 204 and the K8s-first order orphan -> ledger -> row', async () => {
    const { store, app, volumes, agentA } = await setupKept({ keptLimit: 2 });
    try {
      await seedRow(store, OWNER.sub);
      const order: string[] = [];
      const origOrphan = volumes.orphan.bind(volumes);
      volumes.orphan = async (name: string) => {
        order.push('orphan');
        return origOrphan(name);
      };
      const origRecord = store.recordKeptVolume.bind(store);
      store.recordKeptVolume = async (input) => {
        order.push('recordKeptVolume');
        return origRecord(input);
      };
      const origDelete = store.deleteAgent.bind(store);
      store.deleteAgent = async (id, ownerSub) => {
        order.push('deleteAgent');
        return origDelete(id, ownerSub);
      };

      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(204);
      expect(order).toEqual(['orphan', 'recordKeptVolume', 'deleteAgent']);
      expect(volumes.calls).toEqual([{ op: 'orphan', volumeName: agentA.volumeName }]);
      const row = await store.getKeptVolume(agentA.volumeName);
      expect(row).toMatchObject({
        pvcName: agentA.volumeName,
        ownerSub: OWNER.sub,
        agentId: agentA.id,
        agentName: agentA.name,
      });
      expect(store.keptVolumes.size).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('deleteData=true at the bound: 204, the PVC removed, no ledger row', async () => {
    const quotas = createMemoryQuotasStore({ maxKeptVolumesPerUser: 1 });
    const { store, app, volumes, agentA } = await setupKept({ quotas });
    try {
      await seedRow(store, OWNER.sub);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(volumes.calls).toEqual([{ op: 'remove', volumeName: agentA.volumeName }]);
      expect(store.keptVolumes.has(agentA.volumeName)).toBe(false);
      expect(store.keptVolumes.size).toBe(1);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('0 = no bound: 204 with 50 seeded ledger rows', async () => {
    const { store, app, agentA } = await setupKept({ keptLimit: 0 });
    try {
      for (let i = 0; i < 50; i += 1) {
        await seedRow(store, OWNER.sub);
      }
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(204);
      expect(store.keptVolumes.size).toBe(51);
    } finally {
      await app.close();
    }
  });

  it('admin is exempt for their OWN agent at the bound', async () => {
    const quotas = createMemoryQuotasStore({ maxKeptVolumesPerUser: 1 });
    const { store, app, agentA } = await setupKept({ quotas });
    try {
      const ownId = randomUUID();
      const own = await store.createAgent({
        id: ownId,
        name: 'admin-owned',
        description: '',
        ownerSub: ADMIN.sub,
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${ownId}`,
        sharedVolumeName: null,
      });
      await seedRow(store, ADMIN.sub, 'admin-kept');
      const res = await withSession(
        app,
        ADMIN,
      )({ method: 'DELETE', url: `/api/agents/${own.id}?deleteData=false` });
      expect(res.statusCode).toBe(204);
      expect(store.keptVolumes.size).toBe(2);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("admin deleting ANOTHER user's agent at that owner's bound: 409", async () => {
    const quotas = createMemoryQuotasStore({ maxKeptVolumesPerUser: 1 });
    const { store, app, volumes, agentA } = await setupKept({ quotas });
    try {
      await seedRow(store, OWNER.sub);
      const res = await withSession(
        app,
        ADMIN,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('kept_volume_limit_reached');
      expect(volumes.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('fail-closed: a rejected quotas read is 500 with nothing touched', async () => {
    const quotas = createMemoryQuotasStore({ maxKeptVolumesPerUser: 1 });
    quotas.failReads = true;
    const { store, app, volumes, runtime, gateway, agentA } = await setupKept({ quotas });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
      expect(volumes.calls).toEqual([]);
      expect(runtime.calls).toEqual([]);
      expect(gateway.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('fail-closed: a rejected kept count is 500 with nothing touched', async () => {
    const { store, app, volumes, runtime, agentA } = await setupKept({
      keptLimit: 1,
      store: { failCountKeptVolumes: true },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
      expect(volumes.calls).toEqual([]);
      expect(runtime.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('no quotas store: the env fallback refuses at its bound', async () => {
    const { store, app, agentA } = await setupKept({ keptLimit: 1 });
    try {
      await seedRow(store, OWNER.sub);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('kept_volume_limit_reached');
    } finally {
      await app.close();
    }
  });

  it('ledger-insert failure: 500 with the agent intact, the retry converges', async () => {
    const { store, app, volumes, agentA } = await setupKept({
      keptLimit: 5,
      store: { failRecordKeptVolumeOnce: true },
    });
    try {
      const first = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(first.statusCode).toBe(500);
      // Exactly the fixed body — no DB error text leaks.
      expect(first.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
      expect(store.keptVolumes.size).toBe(0);
      expect(volumes.calls).toEqual([{ op: 'orphan', volumeName: agentA.volumeName }]);

      const retry = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(retry.statusCode).toBe(204);
      expect(store.keptVolumes.size).toBe(1);
      expect(store.keptVolumes.get(agentA.volumeName)?.agentId).toBe(agentA.id);
      expect(volumes.calls).toEqual([
        { op: 'orphan', volumeName: agentA.volumeName },
        { op: 'orphan', volumeName: agentA.volumeName },
      ]);
    } finally {
      await app.close();
    }
  });

  it('deleteAgent failure after the ledger insert: the retry converges at the bound', async () => {
    // limit 2 with 1 row already held: attempt 1 is legal, its insert reaches
    // the bound, then deleteAgent throws. The retry must not be refused by
    // the row attempt 1 wrote — its insert is a no-op and the delete raises
    // the owner's count by nothing.
    const { store, app, volumes, agentA } = await setupKept({ keptLimit: 2 });
    try {
      await seedRow(store, OWNER.sub, 'earlier');
      const origDelete = store.deleteAgent.bind(store);
      let failDelete = true;
      store.deleteAgent = async (id, ownerSub) => {
        if (failDelete) {
          failDelete = false;
          throw new Error('fake deleteAgent failure');
        }
        return origDelete(id, ownerSub);
      };

      const first = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(first.statusCode).toBe(500);
      expect(first.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
      expect(store.keptVolumes.size).toBe(2);
      expect(store.keptVolumes.get(agentA.volumeName)?.agentId).toBe(agentA.id);

      const retry = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(retry.statusCode).toBe(204);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
      // Exactly one row for this PVC (the retry's insert was a no-op) and the
      // owner's count is exactly the limit: the failed attempt's row holds
      // the slot it earned, nothing more.
      expect(store.keptVolumes.size).toBe(2);
      expect(store.keptVolumes.get(agentA.volumeName)?.agentId).toBe(agentA.id);
      expect(await store.countKeptVolumes(OWNER.sub)).toBe(2);
      expect(volumes.calls).toEqual([
        { op: 'orphan', volumeName: agentA.volumeName },
        { op: 'orphan', volumeName: agentA.volumeName },
      ]);

      // The exclusion is per OWN PVC: a different agent of the same owner at
      // the bound is still refused.
      const otherId = randomUUID();
      const other = await store.createAgent({
        id: otherId,
        name: 'owner-second',
        description: '',
        ownerSub: OWNER.sub,
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${otherId}`,
        sharedVolumeName: null,
      });
      const genuine = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${other.id}?deleteData=false` });
      expect(genuine.statusCode).toBe(409);
      expect(genuine.json().error.code).toBe('kept_volume_limit_reached');
      expect(await store.getAgentWithShares(other.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });
});

describe('kept volumes routes (#143)', () => {
  async function setupKept(
    opts: {
      keptLimit?: number;
      store?: Parameters<typeof createMemoryAgentStore>[0];
      volumes?: Parameters<typeof createFakeAgentVolumes>[0];
    } = {},
  ) {
    const store = createMemoryAgentStore(opts.store);
    const { agentA, agentB } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes(opts.volumes);
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        runtime,
        limits: { maxAgentsPerUser: 0, maxKeptVolumesPerUser: opts.keptLimit ?? 0 },
      },
    });
    return { store, app, volumes, agentA, agentB };
  }

  async function seedRow(
    store: MemoryAgentStore,
    ownerSub: string,
    agentName = 'kept',
  ): Promise<string> {
    const pvcName = `agent-${randomUUID()}`;
    await store.recordKeptVolume({
      pvcName,
      ownerSub,
      agentId: randomUUID(),
      agentName,
    });
    return pvcName;
  }

  it('GET /api/kept-volumes: own rows only; admin sees only their own; anonymous 401', async () => {
    const { store, app } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub, 'mine');
      await seedRow(store, STRANGER.sub, 'theirs');
      const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/kept-volumes' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        volumes: [expect.objectContaining({ pvcName: own })],
        truncated: false,
      });
      // No admin branch on the owner list: an admin sees their own (none).
      const asAdmin = await withSession(app, ADMIN)({ method: 'GET', url: '/api/kept-volumes' });
      expect(asAdmin.statusCode).toBe(200);
      expect(asAdmin.json()).toEqual({ volumes: [], truncated: false });
      const anon = await app.inject({ method: 'GET', url: '/api/kept-volumes' });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('GET /api/kept-volumes: ?limit= under/at/over the cap, exact truncated, 400/401', async () => {
    const { store, app } = await setupKept();
    try {
      const first = await seedRow(store, OWNER.sub, 'first');
      const second = await seedRow(store, OWNER.sub, 'second');
      await seedRow(store, STRANGER.sub, 'theirs');

      // Under the cap: every own row, newest first, not truncated.
      const under = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: '/api/kept-volumes?limit=5' });
      expect(under.statusCode).toBe(200);
      expect(under.json().volumes.map((v: { pvcName: string }) => v.pvcName)).toEqual([
        second,
        first,
      ]);
      expect(under.json().truncated).toBe(false);

      // Exactly at the cap: the list is complete, so no notice.
      const atCap = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: '/api/kept-volumes?limit=2' });
      expect(atCap.statusCode).toBe(200);
      expect(atCap.json().volumes).toHaveLength(2);
      expect(atCap.json().truncated).toBe(false);

      // One over the cap: exactly `limit` entries and truncated exactly.
      const over = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: '/api/kept-volumes?limit=1' });
      expect(over.statusCode).toBe(200);
      expect(over.json().volumes).toHaveLength(1);
      expect(over.json().volumes[0].pvcName).toBe(second);
      expect(over.json().truncated).toBe(true);

      const bad = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: '/api/kept-volumes?limit=abc' });
      expect(bad.statusCode).toBe(400);
      expectErrorBody(bad.json(), 'invalid_limit');

      const anon = await app.inject({ method: 'GET', url: '/api/kept-volumes' });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['owner', OWNER, 204],
    ['admin', ADMIN, 204],
    ['shared user', SHARED_USER, 404],
    ['group member', GROUP_MEMBER, 404],
    ['stranger', STRANGER, 404],
  ] as const)('purge matrix: %s -> %i', async (_label, principal, status) => {
    const { store, app, volumes } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub, 'mine');
      await seedRow(store, OWNER.sub, 'second');
      const res = await withSession(
        app,
        principal,
      )({ method: 'DELETE', url: `/api/kept-volumes/${own}` });
      expect(res.statusCode).toBe(status);
      if (status === 204) {
        expect(volumes.calls).toEqual([{ op: 'remove', volumeName: own }]);
        expect(await store.getKeptVolume(own)).toBeUndefined();
      } else {
        expectErrorBody(res.json(), 'kept_volume_not_found');
        expect(volumes.calls).toEqual([]);
        expect(await store.getKeptVolume(own)).toBeDefined();
      }
    } finally {
      await app.close();
    }
  });

  it('anonymous purge -> 401, row intact, zero Kubernetes calls', async () => {
    const { store, app, volumes } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub);
      const res = await app.inject({ method: 'DELETE', url: `/api/kept-volumes/${own}` });
      expect(res.statusCode).toBe(401);
      expect(volumes.calls).toEqual([]);
      expect(await store.getKeptVolume(own)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('existence leak: a stranger and an unknown name get byte-identical bodies', async () => {
    const { store, app, volumes } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub);
      const stranger = await withSession(
        app,
        STRANGER,
      )({ method: 'DELETE', url: `/api/kept-volumes/${own}` });
      expect(stranger.statusCode).toBe(404);
      const unknownName = `agent-${randomUUID()}`;
      const unknown = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/kept-volumes/${unknownName}` });
      expect(unknown.statusCode).toBe(404);
      expect(stranger.body).toBe(unknown.body);
      expect(volumes.calls).toEqual([]);
      expect(await store.getKeptVolume(own)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('malformed names are the same 404 with zero Kubernetes calls', async () => {
    const { app, volumes } = await setupKept();
    try {
      const upper = `agent-${'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'}`;
      for (const name of ['not-a-volume', upper, 'agent-']) {
        const res = await withSession(
          app,
          OWNER,
        )({ method: 'DELETE', url: `/api/kept-volumes/${encodeURIComponent(name)}` });
        expect(res.statusCode).toBe(404);
        expectErrorBody(res.json(), 'kept_volume_not_found');
      }
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('a failed PVC delete is 502 kept_volume_delete_failed and the row stays listed', async () => {
    const { store, app } = await setupKept({ volumes: { failRemove: true } });
    try {
      const own = await seedRow(store, OWNER.sub);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/kept-volumes/${own}` });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'kept_volume_delete_failed');
      const list = await withSession(app, OWNER)({ method: 'GET', url: '/api/kept-volumes' });
      expect(list.json().volumes.map((v: { pvcName: string }) => v.pvcName)).toEqual([own]);
    } finally {
      await app.close();
    }
  });

  it('an already-gone PVC (404-as-success) purges the stale row', async () => {
    // The default fake remove resolves, which is exactly what `remove`
    // does on a Kubernetes 404 (pinned in agent-volumes.test.ts).
    const { store, app, volumes } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub);
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/kept-volumes/${own}` });
      expect(res.statusCode).toBe(204);
      expect(volumes.calls).toEqual([{ op: 'remove', volumeName: own }]);
      expect(await store.getKeptVolume(own)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('GET /api/admin/kept-volumes: all owners, exact truncated, 403/400/401', async () => {
    const { store, app } = await setupKept();
    try {
      await seedRow(store, OWNER.sub, 'owned');
      await seedRow(store, STRANGER.sub, 'theirs');
      const all = await withSession(app, ADMIN)({ method: 'GET', url: '/api/admin/kept-volumes' });
      expect(all.statusCode).toBe(200);
      expect(all.json().volumes).toHaveLength(2);
      expect(all.json().truncated).toBe(false);
      expect(new Set(all.json().volumes.map((v: { agentName: string }) => v.agentName))).toEqual(
        new Set(['owned', 'theirs']),
      );

      const limited = await withSession(
        app,
        ADMIN,
      )({ method: 'GET', url: '/api/admin/kept-volumes?limit=1' });
      expect(limited.statusCode).toBe(200);
      expect(limited.json().volumes).toHaveLength(1);
      expect(limited.json().truncated).toBe(true);

      const bad = await withSession(
        app,
        ADMIN,
      )({ method: 'GET', url: '/api/admin/kept-volumes?limit=abc' });
      expect(bad.statusCode).toBe(400);
      expectErrorBody(bad.json(), 'invalid_limit');

      const nonAdmin = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: '/api/admin/kept-volumes' });
      expect(nonAdmin.statusCode).toBe(403);
      expectErrorBody(nonAdmin.json(), 'forbidden');

      const anon = await app.inject({ method: 'GET', url: '/api/admin/kept-volumes' });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('a foreign Origin on purge -> 403 origin_mismatch, zero Kubernetes calls', async () => {
    const { store, app, volumes } = await setupKept();
    try {
      const own = await seedRow(store, OWNER.sub);
      const { cookie } = sessionHeaders(app, OWNER);
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/kept-volumes/${own}`,
        headers: { cookie, origin: 'https://evil.example.com' },
      });
      expect(res.statusCode).toBe(403);
      expectErrorBody(res.json(), 'origin_mismatch');
      expect(volumes.calls).toEqual([]);
      expect(await store.getKeptVolume(own)).toBeDefined();
    } finally {
      await app.close();
    }
  });
});

describe('PUT /api/agents/:id/shares', () => {
  const payload = { shares: [{ principalType: 'user', principal: 'x-sub' }] };

  it('OWNER -> 200, grantedBy owner-sub', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().shares[0].grantedBy).toBe(OWNER.sub);
  });

  it('ADMIN -> 200, grantedBy admin-sub', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().shares[0].grantedBy).toBe(ADMIN.sub);
  });

  it('ADMIN -> grantedBy is the caller, the scope is the row owner (#133)', async () => {
    const sharesSpy = vi.spyOn(ctx.store, 'replaceShares');
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(sharesSpy).toHaveBeenCalledWith(ctx.agentA.id, payload.shares, ADMIN.sub, OWNER.sub);
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s -> 403', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
  });

  it('STRANGER -> 404', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('existence-leak cases', () => {
  it('stranger and a nonexistent id get identical responses', async () => {
    const randomId = randomUUID();
    const routes: Array<{ method: 'GET' | 'PATCH' | 'DELETE' | 'PUT'; suffix: string }> = [
      { method: 'GET', suffix: '' },
      { method: 'PATCH', suffix: '' },
      { method: 'DELETE', suffix: '?deleteData=true' },
      { method: 'PUT', suffix: '/shares' },
    ];
    for (const route of routes) {
      const onA = await withSession(
        ctx.app,
        STRANGER,
      )({
        method: route.method,
        url: `/api/agents/${ctx.agentA.id}${route.suffix}`,
        payload:
          route.method === 'PATCH'
            ? { description: 'x' }
            : route.method === 'PUT'
              ? { shares: [] }
              : undefined,
      });
      const onRandom = await withSession(
        ctx.app,
        STRANGER,
      )({
        method: route.method,
        url: `/api/agents/${randomId}${route.suffix}`,
        payload:
          route.method === 'PATCH'
            ? { description: 'x' }
            : route.method === 'PUT'
              ? { shares: [] }
              : undefined,
      });
      expect(onA.statusCode, route.method).toBe(onRandom.statusCode);
      expect(onA.json(), route.method).toEqual(onRandom.json());
    }
  });

  it('malformed and uppercase ids are 404', async () => {
    const malformed = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: '/api/agents/not-a-uuid',
    });
    expect(malformed.statusCode).toBe(404);
    expect(malformed.json().error.code).toBe('agent_not_found');

    const upper = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id.toUpperCase()}`,
    });
    expect(upper.statusCode).toBe(404);
    expect(upper.json().error.code).toBe('agent_not_found');
  });

  it('authorization precedes validation', async () => {
    const strangerPatch = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'BAD NAME' },
    });
    expect(strangerPatch.statusCode).toBe(404);

    const sharedPatch = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'BAD NAME' },
    });
    expect(sharedPatch.statusCode).toBe(403);

    const strangerDelete = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(strangerDelete.statusCode).toBe(404);

    const sharedDelete = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(sharedDelete.statusCode).toBe(403);

    const strangerShares = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: 'x' },
    });
    expect(strangerShares.statusCode).toBe(404);
  });

  it('share changes take effect', async () => {
    const put = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: [{ principalType: 'group', principal: '/team-b' }] },
    });
    expect(put.statusCode).toBe(200);

    const strangerGet = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(strangerGet.statusCode).toBe(200);
    expect(strangerGet.json().role).toBe('shared');

    const sharedGet = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(sharedGet.statusCode).toBe(404);
  });

  // #196 — a group share is stored and matched as the exact full path: the
  // response shows `/team-b` verbatim, that path matches, and a nested path
  // a delegated group manager could mint does not.
  it('a group share lists and matches only its full path (#196)', async () => {
    const put = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: [{ principalType: 'group', principal: '/team-b' }] },
    });
    expect(put.statusCode).toBe(200);
    expect(
      put
        .json()
        .shares.map((s: { principalType: string; principal: string }) => [
          s.principalType,
          s.principal,
        ]),
    ).toEqual([['group', '/team-b']]);

    const ownerGet = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(ownerGet.statusCode).toBe(200);
    expect(ownerGet.json().shares.map((s: { principal: string }) => s.principal)).toEqual([
      '/team-b',
    ]);

    const member = await withSession(ctx.app, {
      sub: 'team-b-member',
      username: 'team-b-member',
      groups: ['/team-b'],
    })({ method: 'GET', url: `/api/agents/${ctx.agentA.id}` });
    expect(member.statusCode).toBe(200);
    expect(member.json().role).toBe('shared');

    const nested = await withSession(ctx.app, {
      sub: 'nested-member',
      username: 'nested-member',
      groups: ['/team-x/team-b'],
    })({ method: 'GET', url: `/api/agents/${ctx.agentA.id}` });
    expect(nested.statusCode).toBe(404);
  });
});

describe('CSRF', () => {
  // withSession always sets its own same-origin header, so a foreign Origin
  // must be injected directly (same pattern as auth-gate.test.ts), reusing
  // only the signed session cookie.
  function evilHeaders(): { cookie: string; origin: string } {
    const { cookie } = sessionHeaders(ctx.app, OWNER);
    return { cookie, origin: 'https://evil.example.com' };
  }

  it('POST /api/agents with a foreign Origin -> 403 origin_mismatch, store unchanged', async () => {
    const before = await ctx.store.listAllAgents();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: evilHeaders(),
      payload: { name: 'new-agent', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_mismatch');
    const after = await ctx.store.listAllAgents();
    expect(after).toHaveLength(before.length);
    expect(after.some((a) => a.name === 'new-agent')).toBe(false);
  });

  it('PATCH with a foreign Origin -> 403, agent unchanged', async () => {
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      headers: evilHeaders(),
      payload: { description: 'x' },
    });
    expect(res.statusCode).toBe(403);
    const stored = await ctx.store.getAgentWithShares(ctx.agentA.id);
    expect(stored?.agent.description).toBe('');
  });

  it('DELETE with a foreign Origin -> 403, agent unchanged', async () => {
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=true`,
      headers: evilHeaders(),
    });
    expect(res.statusCode).toBe(403);
    expect(await ctx.store.getAgentWithShares(ctx.agentA.id)).toBeDefined();
  });

  it('PUT shares with a foreign Origin -> 403, shares unchanged', async () => {
    const res = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      headers: evilHeaders(),
      payload: { shares: [] },
    });
    expect(res.statusCode).toBe(403);
    const stored = await ctx.store.getAgentWithShares(ctx.agentA.id);
    expect(stored?.shares).toHaveLength(2);
  });
});

describe('POST /api/agents validation', () => {
  it('no body -> 400 invalid_body', async () => {
    const res = await withSession(ctx.app, OWNER)({ method: 'POST', url: '/api/agents' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('array body -> 400 invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: [],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('malformed JSON -> 400 invalid_body (unified shape via the route errorHandler)', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('unknown field -> 400 invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'ok', harness: 'ccbox', ownerSub: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it.each([[undefined], [''], ['Upper'], ['-x'], ['x'.repeat(64)], [42]])(
    'invalid name %j -> invalid_name',
    async (name) => {
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name, harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('invalid_name');
    },
  );

  it('63-char name -> 201', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'x'.repeat(63), harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('description 501 chars -> invalid_description', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'desc-test', harness: 'ccbox', description: 'x'.repeat(501) },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_description');
  });

  it('description 500 chars -> 201', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'desc-test2', harness: 'ccbox', description: 'x'.repeat(500) },
    });
    expect(res.statusCode).toBe(201);
  });

  it('description a number -> invalid_description', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'desc-test3', harness: 'ccbox', description: 42 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_description');
  });

  it('description with a NUL byte -> invalid_description', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'desc-test4', harness: 'ccbox', description: 'x\u0000y' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_description');
  });

  it.each([['foo'], [undefined]])('harness %j -> invalid_harness', async (harness) => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'harness-test', harness },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_harness');
  });

  it('storageMode x -> invalid_storage_mode', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'storage-test', harness: 'ccbox', storageMode: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_storage_mode');
  });

  it('private + sharedVolumeName set -> invalid_shared_volume', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'sv-test', harness: 'ccbox', sharedVolumeName: 'v' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shared_volume');
  });

  it('private + sharedVolumeName null -> 201', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'sv-test2', harness: 'ccbox', sharedVolumeName: null },
    });
    expect(res.statusCode).toBe(201);
  });

  it('shared without a name -> invalid_shared_volume', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'sv-test3', harness: 'ccbox', storageMode: 'shared' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shared_volume');
  });

  it('shared with an invalid name -> invalid_shared_volume', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: {
        name: 'sv-test4',
        harness: 'ccbox',
        storageMode: 'shared',
        sharedVolumeName: 'Bad Name',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shared_volume');
  });

  it('shared + a valid name -> 400 shared_volume_not_registered, list unchanged', async () => {
    const before = await ctx.store.listAllAgents();
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: {
        name: 'sv-test5',
        harness: 'ccbox',
        storageMode: 'shared',
        sharedVolumeName: 'team-data',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('shared_volume_not_registered');
    expect(await ctx.store.listAllAgents()).toEqual(before);
    expect(ctx.volumes.calls).toEqual([]);
  });

  it('duplicate name for the same owner -> 409, same name by a stranger -> 201', async () => {
    const dup = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'agent-a', harness: 'ccbox' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('agent_name_taken');
    expect(ctx.volumes.calls).toEqual([]);

    const other = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'owner-only-name', harness: 'ccbox' },
    });
    expect(other.statusCode).toBe(201);
  });

  it('the 201 body has the full expected shape', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'shape-test', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(body.volumeName).toBe(`agent-${body.id}`);
    expect(body.status).toBe('off');
    expect(body.role).toBe('owner');
    expect(body.shares).toEqual([]);
    expect(body.generation).toBe(1);
    expect(body.description).toBe('');
    expect(body.storageMode).toBe('private');
    expect(body.sharedVolumeName).toBeNull();
    // D3: create never calls the gateway/runtime — the sandbox is created
    // lazily on the first start.
    expect(ctx.runtime.calls).toEqual([]);
  });

  it('a sandbox-name collision on the first attempt retries once with a fresh id', async () => {
    const store = createMemoryAgentStore({ collideSandboxNameOnce: true });
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: '/api/agents', payload: { name: 'collide-once', harness: 'ccbox' } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    // `volumes.provision` is called exactly once, with the SECOND
    // (post-regeneration) id/volumeName — the colliding first attempt
    // never reached the volume step.
    expect(volumes.calls).toEqual([
      { op: 'provision', volumeName: body.volumeName, agentId: body.id },
    ]);
    await app.close();
  });

  it('provisions the agent volume under the name the 201 body reports', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'volume-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(volumes.calls).toEqual([
        { op: 'provision', volumeName: body.volumeName, agentId: body.id },
      ]);
    } finally {
      await app.close();
    }
  });

  it('volume provisioning failure -> 502, rolls back the volume and the agent row', async () => {
    const volumes = createFakeAgentVolumes({ failProvision: true });
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'volume-fail-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_provision_failed');
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision', 'remove']);
      const agents = await store.listAllAgents();
      expect(agents.find((a) => a.name === 'volume-fail-test')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('volume provisioning failure, rollback remove ALSO fails -> still 502, agent absent', async () => {
    const volumes = createFakeAgentVolumes({ failProvision: true, failRemove: true });
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'volume-fail-rollback-fail-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_provision_failed');
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision', 'remove']);
      const agents = await store.listAllAgents();
      expect(agents.find((a) => a.name === 'volume-fail-rollback-fail-test')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('volume create 409 -> 502, skips the rollback remove (quality/security L1, boundary F3)', async () => {
    const volumes = createFakeAgentVolumes({ failProvision: true, failProvisionStatus: 409 });
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'volume-409-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_provision_failed');
      // Only the provision call — no rollback remove for a 409 (nothing
      // was created by this request).
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision']);
      const agents = await store.listAllAgents();
      expect(agents.find((a) => a.name === 'volume-409-test')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('stale session (owner unknown to the store) -> 401 unauthenticated, zero volume calls', async () => {
    const store = createMemoryAgentStore({ knownOwners: [] });
    const volumes = createFakeAgentVolumes();
    const staleApp = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        staleApp,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'stale-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
      expect(volumes.calls).toEqual([]);
    } finally {
      await staleApp.close();
    }
  });

  it('store failure -> 500 internal, body does not leak the error text', async () => {
    const spy = vi
      .spyOn(ctx.store, 'createAgent')
      .mockRejectedValueOnce(new Error('postgres://u:pw@db/x boom'));
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'fail-test', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
    expect(res.body).not.toContain('boom');
    spy.mockRestore();
  });
});

describe('POST /api/agents per-user cap (#139)', () => {
  it('OWNER owns agentA, cap 1 -> 409 agent_limit_reached, zero volume calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: '/api/agents', payload: { name: 'over-cap', harness: 'ccbox' } });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_limit_reached');
      expect(volumes.calls).toEqual([]);
      const all = await store.listAllAgents();
      expect(all.find((a) => a.name === 'over-cap')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('OWNER, cap 2 -> 201, 201, then 409; exactly two provision calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 2, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      const r1 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'c1', harness: 'ccbox' },
      });
      const r2 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'c2', harness: 'ccbox' },
      });
      const r3 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'c3', harness: 'ccbox' },
      });
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
      expect(r3.statusCode).toBe(409);
      expectErrorBody(r3.json(), 'agent_limit_reached');
      expect(volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('shared agents do not count toward the cap', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    await seedAgentFixture(store); // agentA shared with SHARED_USER, who owns 0
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        SHARED_USER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'shared-create', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('admin is exempt from the cap: two creates both 201, two provision calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, ADMIN);
      const r1 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'admin-c1', harness: 'ccbox' },
      });
      const r2 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'admin-c2', harness: 'ccbox' },
      });
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
      expect(volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('cap 0 = unlimited: OWNER creates 3 agents, all 201', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 0, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      for (const name of ['u1', 'u2', 'u3']) {
        const res = await sess({
          method: 'POST',
          url: '/api/agents',
          payload: { name, harness: 'ccbox' },
        });
        expect(res.statusCode).toBe(201);
      }
    } finally {
      await app.close();
    }
  });

  it('validation precedes the cap: invalid name -> 400 invalid_name, zero volume calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'first', harness: 'ccbox' },
      });
      const res = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: '', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_name');
      expect(volumes.calls).toHaveLength(1); // only the first, successful create
    } finally {
      await app.close();
    }
  });

  it('validation precedes the cap: shared storageMode -> 400 shared_volume_not_registered, zero volume calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'first', harness: 'ccbox' },
      });
      const res = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'second',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_registered');
      expect(volumes.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('at the cap, a taken name still answers agent_limit_reached (pins the check order)', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'taken', harness: 'ccbox' },
      });
      const res = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'taken', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_limit_reached');
    } finally {
      await app.close();
    }
  });

  it('stale session (owner unknown), cap 1 -> 401 unauthenticated, zero volume calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore({ knownOwners: [] });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: '/api/agents', payload: { name: 'ghost', harness: 'ccbox' } });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('delete frees a slot: at cap 1, DELETE then POST succeeds', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const sess = withSession(app, OWNER);
      const del = await sess({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}?deleteData=true`,
      });
      expect(del.statusCode).toBe(204);
      const res = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'after-delete', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('failed provision frees the slot: cap 1, second POST on a healthy store succeeds', async () => {
    const failingVolumes = createFakeAgentVolumes({ failProvision: true });
    const store = createMemoryAgentStore();
    const limits = { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 };
    const failingApp = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: failingVolumes, limits, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        failingApp,
        SHARED_USER,
      )({ method: 'POST', url: '/api/agents', payload: { name: 'will-fail', harness: 'ccbox' } });
      expect(res.statusCode).toBe(502);
    } finally {
      await failingApp.close();
    }

    const healthyVolumes = createFakeAgentVolumes();
    const healthyApp = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: healthyVolumes, limits, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        healthyApp,
        SHARED_USER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'will-succeed', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await healthyApp.close();
    }
  });

  it('quota exceeded -> 507 storage_quota_exceeded, no rollback remove, agent absent', async () => {
    const volumes = createFakeAgentVolumes({
      failProvision: true,
      failProvisionCode: 'quota_exceeded',
      failProvisionStatus: 403,
    });
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: '/api/agents', payload: { name: 'quota-test', harness: 'ccbox' } });
      expect(res.statusCode).toBe(507);
      expectErrorBody(res.json(), 'storage_quota_exceeded');
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision']);
      const all = await store.listAllAgents();
      expect(all.find((a) => a.name === 'quota-test')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('plain 403 create_failed still -> 502 volume_provision_failed with rollback remove (regression guard)', async () => {
    const volumes = createFakeAgentVolumes({ failProvision: true, failProvisionStatus: 403 });
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: '/api/agents', payload: { name: '403-test', harness: 'ccbox' } });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_provision_failed');
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision', 'remove']);
    } finally {
      await app.close();
    }
  });

  it('unauthenticated with cap 1 -> 401, zero volume calls', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'unauthenticated-test', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(401);
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('PUT /api/agents/:id/shares validation', () => {
  it('array body -> invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: [],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('empty object -> invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('shares not an array -> invalid_shares', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shares');
  });

  it('101 entries -> invalid_shares', async () => {
    const shares = Array.from({ length: 101 }, (_, i) => ({
      principalType: 'user',
      principal: `u${i}`,
    }));
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shares');
  });

  it.each([
    [{ principalType: 'role', principal: 'x' }],
    [{ principalType: 'user', principal: '' }],
    [{ principalType: 'user', principal: ' bob' }],
    [{ principalType: 'user', principal: 'x'.repeat(256) }],
    [{ principalType: 'user', principal: 'a\u0001b' }],
    [{ principalType: 'user', principal: 'x', extra: 'y' }],
    // #196 — a group share must be a full Keycloak path; no normalization.
    [{ principalType: 'group', principal: 'devs' }],
    [{ principalType: 'group', principal: '/devs/' }],
  ])('invalid entry %j -> invalid_shares', async (entry) => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: [entry] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_shares');
  });

  it('duplicate entries collapse to one share', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: {
        shares: [
          { principalType: 'user', principal: 'x' },
          { principalType: 'user', principal: 'x' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().shares).toHaveLength(1);
  });

  it('empty shares -> 200 [], and SHARED_USER GET A is now 404', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: [] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().shares).toEqual([]);

    const after = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(after.statusCode).toBe(404);
  });

  it('replaceShares rejecting with AgentNotFoundError -> 404', async () => {
    vi.spyOn(ctx.store, 'replaceShares').mockRejectedValueOnce(new AgentNotFoundError());
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/shares`,
      payload: { shares: [] },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('agent_not_found');
  });
});

describe('GET /api/agents list behavior', () => {
  it('every item has status off', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    for (const item of res.json().agents) {
      expect(item.status).toBe('off');
    }
  });

  it('ordering follows insertion', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    const ids = res.json().agents.map((a: { id: string }) => a.id);
    expect(ids).toEqual([ctx.agentA.id, ctx.agentB.id]);
  });

  it('listVisibleAgents throwing -> 500 internal', async () => {
    vi.spyOn(ctx.store, 'listVisibleAgents').mockRejectedValueOnce(new Error('boom'));
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
  });

  // #183 — the { agents, total, truncated } envelope (decision 2026-11-12).
  it('no limit param -> 200 envelope with total = listed count and truncated false', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['agents', 'total', 'truncated']);
    expect(body.agents).toHaveLength(2);
    expect(body.total).toBe(2);
    expect(body.truncated).toBe(false);
  });

  it('limit=1 -> 200 with one agent, total 2, truncated true', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?limit=1',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents).toHaveLength(1);
    expect(body.total).toBe(2);
    expect(body.truncated).toBe(true);
  });

  it.each(['abc', '0', '-1', ''])('limit=%s -> 400 invalid_limit', async (raw) => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: `/api/agents?limit=${encodeURIComponent(raw)}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_limit');
    expect(res.json().error.message).toBe('limit must be a positive integer');
  });

  it('limit above the cap clamps (999999 behaves as the cap)', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?limit=999999',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents).toHaveLength(2);
    expect(body.total).toBe(2);
    expect(body.truncated).toBe(false);
  });

  // #195 — the filter must reach the count: an unfiltered `total` beside a
  // filtered list is the defect this pair prevents.
  it('admin filter + limit=1 -> filtered total and truncated', async () => {
    await ctx.store.createAgent({
      id: 'c0000000-0000-4000-8000-000000000003',
      name: 'agent-c',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
      sharedVolumeName: null,
    });
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?owner=owner-sub&limit=1',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents).toHaveLength(1);
    expect(body.total).toBe(2);
    expect(body.truncated).toBe(true);
  });

  it('admin filter for the stranger + limit=1 -> total 1, truncated false', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?owner=stranger-sub&limit=1',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents.map((a: { id: string }) => a.id)).toEqual([ctx.agentB.id]);
    expect(body.total).toBe(1);
    expect(body.truncated).toBe(false);
  });

  it.each(['', 'x'.repeat(256)])(
    'admin ?owner=%s -> 400 invalid_owner before any store read',
    async (raw) => {
      const listAll = vi.spyOn(ctx.store, 'listAllAgents');
      const byOwner = vi.spyOn(ctx.store, 'listAgentsByOwner');
      const res = await withSession(
        ctx.app,
        ADMIN,
      )({
        method: 'GET',
        url: `/api/agents?owner=${encodeURIComponent(raw)}`,
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_owner');
      expect(listAll).not.toHaveBeenCalled();
      expect(byOwner).not.toHaveBeenCalled();
    },
  );

  it('admin ?owner=a&owner=b (repeated) -> 400 invalid_owner before any store read', async () => {
    const listAll = vi.spyOn(ctx.store, 'listAllAgents');
    const byOwner = vi.spyOn(ctx.store, 'listAgentsByOwner');
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: '/api/agents?owner=a&owner=b',
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_owner');
    expect(listAll).not.toHaveBeenCalled();
    expect(byOwner).not.toHaveBeenCalled();
  });

  it('non-admin malformed owner -> 200, body unchanged', async () => {
    for (const principal of [OWNER, SHARED_USER] as const) {
      const baseline = await withSession(ctx.app, principal)({ method: 'GET', url: '/api/agents' });
      const urls = [
        '/api/agents?owner=',
        '/api/agents?owner=a&owner=b',
        `/api/agents?owner=${'x'.repeat(256)}`,
      ];
      for (const url of urls) {
        const res = await withSession(ctx.app, principal)({ method: 'GET', url });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual(baseline.json());
      }
    }
  });

  describe('parseListLimit (direct)', () => {
    it('absent -> the AGENTS_LIST_MAX cap', () => {
      const v = parseListLimit({});
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.value).toBe(AGENTS_LIST_MAX);
    });

    it('a value above the cap clamps to it', () => {
      const v = parseListLimit({ limit: '501' });
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.value).toBe(AGENTS_LIST_MAX);
    });

    it('a valid value passes through', () => {
      const v = parseListLimit({ limit: '1' });
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.value).toBe(1);
    });

    it('zero -> invalid_limit', () => {
      const v = parseListLimit({ limit: '0' });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.body.error.code).toBe('invalid_limit');
    });
  });

  describe('parseOwnerFilter (direct)', () => {
    it('absent -> undefined (the unfiltered admin list)', () => {
      const v = parseOwnerFilter({});
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.value).toBeUndefined();
    });

    it('a string passes through verbatim (no trimming)', () => {
      const v = parseOwnerFilter({ owner: ' a ' });
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.value).toBe(' a ');
    });

    it.each([[''], [['a', 'b']], ['x'.repeat(256)]] as const)('%s -> invalid_owner', (raw) => {
      const v = parseOwnerFilter({ owner: raw });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.body.error.code).toBe('invalid_owner');
    });
  });

  // #183 r1 MED — the LIMIT path on the NON-admin branch (the cases above
  // all run as ADMIN, i.e. listAllAgents): `?limit=1` as a non-admin
  // truncates the visible list too. SHARED_USER sees both agents (the
  // fixture shares agentA with them; agentB gets a user share here).
  it('limit=1 as a non-admin -> one visible agent, total 2, truncated true', async () => {
    await ctx.store.replaceShares(
      ctx.agentB.id,
      [{ principalType: 'user', principal: SHARED_USER.sub }],
      STRANGER.sub,
      STRANGER.sub,
    );
    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: '/api/agents?limit=1',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents).toHaveLength(1);
    expect(body.total).toBe(2);
    expect(body.truncated).toBe(true);
  });
});

describe('GET /api/agents badge fill (#111)', () => {
  it('fills pendingNetworkRequests for an agent the sweep read, absent for one it omitted', async () => {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    // agentA's sandbox has two pending chunks; agentB's read fails → the
    // counts map omits it → the field must stay ABSENT (JSON-shape contract).
    const drafts = {
      getDraftPolicy: async (sandbox: string) => {
        if (sandbox === agentA.sandboxName) {
          return { chunks: [{} as never, {} as never], rollingSummary: '' };
        }
        throw new SdkError('rpc', 'gateway down');
      },
      approveDraftChunk: async () => ({ policyVersion: 1, policyHash: 'h' }),
      rejectDraftChunk: async () => undefined,
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        drafts,
      },
    });
    try {
      const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      const list = res.json().agents as Array<Record<string, unknown>>;
      const a = list.find((item) => item.id === agentA.id);
      const b = list.find((item) => item.id === agentB.id);
      expect(a?.pendingNetworkRequests).toBe(2);
      expect(b !== undefined && 'pendingNetworkRequests' in b).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('no agent carries the field when the counts dep is not wired', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    for (const item of res.json().agents as Array<Record<string, unknown>>) {
      expect('pendingNetworkRequests' in item).toBe(false);
    }
  });

  // #183 r1 MED — the DELETE route's `pendingNetworkRequestCounts.invalidate`
  // hook. The injected counts seam (the `networkCeiling` pattern) spies the
  // hook directly: the hook line itself is wire-unobservable (the sweep
  // prune backstops it in every reachable scenario — a deleted agent is
  // never listed again), so a read-count test cannot discriminate; the
  // badge-cache shape below still pins the list → DELETE → list ordering.
  it('DELETE invalidates the deleted agent badge entry (the counts hook fires with the id)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const invalidated = vi.fn();
    const countsFor = vi.fn(async () => new Map<string, number>());
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        drafts: {
          getDraftPolicy: async () => ({ chunks: [], rollingSummary: '' }),
          approveDraftChunk: async () => ({ policyVersion: 1, policyHash: 'h' }),
          rejectDraftChunk: async () => undefined,
        },
        pendingNetworkRequestCounts: { countsFor, invalidate: invalidated },
      },
    });
    try {
      // List once (the badge sweep counted), then DELETE.
      await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(countsFor).toHaveBeenCalledTimes(1);
      expect(invalidated).not.toHaveBeenCalled();
      const del = await withSession(
        app,
        ADMIN,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(del.statusCode).toBe(204);
      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(invalidated).toHaveBeenCalledWith(agentA.id);
    } finally {
      await app.close();
    }
  });

  // #201 — presence on the list/detail routes: three-state wire contract
  // (absent = layer unwired/read failed, null = polled-no-presence,
  // object = live), per-role reads, and the 200-with-warn degradation.
  describe('presence on the agent routes (#201)', () => {
    function storeWithPresence(
      base: AgentStore,
      presence: Record<string, Record<string, unknown>>,
      failIds: readonly string[] = [],
    ): AgentStore {
      return {
        ...base,
        getAgentStatus: async (id: string) => {
          if (failIds.includes(id)) throw new Error('presence read failed');
          const row = presence[id];
          return row === undefined
            ? undefined
            : (row as unknown as Awaited<ReturnType<AgentStore['getAgentStatus']>>);
        },
      };
    }

    function liveRow(agentId: string): Record<string, unknown> {
      // blocked is volatile: the timestamp must be FRESH or the resolver
      // flags `stale: true`. `new Date().toISOString()` at fixture time.
      const iso = new Date().toISOString();
      return {
        agentId,
        reportedState: 'blocked',
        reportedKind: 'permission',
        reportedMsg: 'Allow /usr/bin/curl?',
        reportedProgress: null,
        reportedApp: 'omp',
        reportedAt: iso,
        manifestState: null,
        manifestAt: null,
        lastActivityAt: iso,
        seenAt: iso,
      };
    }

    function makeApp(store: AgentStore, runtime: ReturnType<typeof createFakeAgentRuntime>) {
      return createApp({
        auth: authPromise,
        agents: {
          store,
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime,
          presencePollMs: 5000,
        },
      });
    }

    let authPromise: Awaited<ReturnType<typeof testAuthDeps>>;

    beforeEach(async () => {
      authPromise = await testAuthDeps();
      // The file-level beforeEach already seeded ctx.store (agentA/agentB);
      // the tests wrap it with storeWithPresence and a running runtime.
    });

    it('list carries a live presence object for an owner view', async () => {
      const { agentA } = ctx;
      const store = storeWithPresence(ctx.store, { [agentA.id]: liveRow(agentA.id) });
      const runtime = createFakeAgentRuntime({
        lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
      });
      const app = await makeApp(store, runtime);
      try {
        const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/agents' });
        expect(res.statusCode).toBe(200);
        const a = (res.json().agents as Array<Record<string, unknown>>).find(
          (x) => x.id === agentA.id,
        );
        expect(a?.presence).toEqual({
          state: 'blocked',
          kind: 'permission',
          msg: 'Allow /usr/bin/curl?',
          lastActivityAt: expect.any(String),
        });
      } finally {
        await app.close();
      }
    });

    it('list carries explicit null when the row is absent (polled, nothing fresh)', async () => {
      const { agentA } = ctx;
      const store = storeWithPresence(ctx.store, {});
      const runtime = createFakeAgentRuntime({
        lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
      });
      const app = await makeApp(store, runtime);
      try {
        const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/agents' });
        expect(res.statusCode).toBe(200);
        for (const item of res.json().agents as Array<Record<string, unknown>>) {
          expect(item.presence).toBeNull();
        }
      } finally {
        await app.close();
      }
    });

    it('list omits presence when the read fails (200 + one warn)', async () => {
      const { agentA } = ctx;
      const lines: string[] = [];
      const stream = new Writable({
        write(chunk, _enc, cb) {
          lines.push(chunk.toString('utf8'));
          cb();
        },
      });
      const store = storeWithPresence(ctx.store, {}, [agentA.id]);
      const runtime = createFakeAgentRuntime({
        lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
      });
      const app = await createApp({
        auth: authPromise,
        agents: {
          store,
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime,
          presencePollMs: 5000,
        },
        logger: buildLoggerOptions('info', stream),
      });
      try {
        const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
        expect(res.statusCode).toBe(200);
        for (const item of res.json().agents as Array<Record<string, unknown>>) {
          expect('presence' in item).toBe(false);
        }
        expect(lines.filter((l) => l.includes('presence read failed'))).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it('list omits the field entirely when the dep is not wired (DB-free apps)', async () => {
      const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      for (const item of res.json().agents as Array<Record<string, unknown>>) {
        expect('presence' in item).toBe(false);
      }
    });

    it('detail carries the same three-state contract; stranger still 404', async () => {
      const { agentA, agentB } = ctx;
      const store = storeWithPresence(ctx.store, { [agentA.id]: liveRow(agentA.id) });
      const runtime = createFakeAgentRuntime({ statusOf: 'running' });
      const app = await makeApp(store, runtime);
      try {
        const ok = await withSession(
          app,
          SHARED_USER,
        )({
          method: 'GET',
          url: `/api/agents/${agentA.id}`,
        });
        expect(ok.statusCode).toBe(200);
        expect((ok.json() as Record<string, unknown>).presence).toMatchObject({ state: 'blocked' });

        // agentB belongs to STRANGER (no shares): its owner reads it, and
        // the absence of a presence row reads as explicit `null`.
        const none = await withSession(
          app,
          STRANGER,
        )({
          method: 'GET',
          url: `/api/agents/${agentB.id}`,
        });
        expect(none.statusCode).toBe(200);
        expect((none.json() as Record<string, unknown>).presence).toBeNull();
        const stranger = await withSession(
          app,
          STRANGER,
        )({
          method: 'GET',
          url: `/api/agents/${agentA.id}`,
        });
        expect(stranger.statusCode).toBe(404);

        const unauth = await app.inject({ method: 'GET', url: `/api/agents/${agentA.id}` });
        expect(unauth.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it('detail omits presence and keeps the 200 when the read fails', async () => {
      const { agentA } = ctx;
      const lines: string[] = [];
      const stream = new Writable({
        write(chunk, _enc, cb) {
          lines.push(chunk.toString('utf8'));
          cb();
        },
      });
      const store = storeWithPresence(ctx.store, {}, [agentA.id]);
      const runtime = createFakeAgentRuntime({
        lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
      });
      const app = await createApp({
        auth: authPromise,
        agents: {
          store,
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime,
          presencePollMs: 5000,
        },
        logger: buildLoggerOptions('info', stream),
      });
      try {
        const res = await withSession(
          app,
          OWNER,
        )({
          method: 'GET',
          url: `/api/agents/${agentA.id}`,
        });
        expect(res.statusCode).toBe(200);
        expect('presence' in (res.json() as Record<string, unknown>)).toBe(false);
        expect(lines.filter((l) => l.includes('presence read failed'))).toHaveLength(1);
      } finally {
        await app.close();
      }
    });
  });
});

describe('PATCH /api/agents/:id validation', () => {
  it('empty body -> invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('unknown field -> invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { ownerSub: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it('invalid name -> invalid_name', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'BAD' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_name');
  });

  it('rename to a name the owner already uses -> 409', async () => {
    await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'second-agent', harness: 'ccbox' },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'second-agent' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('agent_name_taken');
  });

  it('a valid rename -> 200 with the new name and a changed updatedAt', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'renamed-agent' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('renamed-agent');
    expect(res.json().updatedAt).not.toBe(ctx.agentA.updatedAt);
  });

  it('description 501 chars -> invalid_description', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x'.repeat(501) },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_description');
  });

  it('description with a control char -> invalid_description', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'x\x1by' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_description');
  });

  it('ADMIN rename -> 200', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { name: 'admin-renamed' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('updateAgent returning undefined -> 404', async () => {
    vi.spyOn(ctx.store, 'updateAgent').mockResolvedValueOnce(undefined);
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PATCH',
      url: `/api/agents/${ctx.agentA.id}`,
      payload: { description: 'y' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('agent_not_found');
  });
});

describe('DELETE /api/agents/:id validation', () => {
  it('no deleteData -> 400 invalid_delete_data', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_delete_data');
  });

  it('deleteData=yes -> 400', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=yes`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_delete_data');
  });

  it('deleteData repeated -> 400', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=true&deleteData=false`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_delete_data');
  });

  it('deleteData=true -> 204 and the row is gone; a second DELETE -> 404', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=true`,
    });
    expect(first.statusCode).toBe(204);
    expect(await ctx.store.getAgentWithShares(ctx.agentA.id)).toBeUndefined();

    const second = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `/api/agents/${ctx.agentA.id}?deleteData=true`,
    });
    expect(second.statusCode).toBe(404);
  });
});

// #80 — the §5 access matrix for start/stop/recreate (Q4-A: owner, admin
// AND shared/group may all trigger them; only a stranger or anonymous
// caller is turned away). The fake runtime defaults to a quiescent 'off'
// agent everywhere, so the happy-path assertions below only need to check
// the HTTP shape, not a particular transition.
describe.each([
  ['start', 'start'] as const,
  ['stop', 'stop'] as const,
  ['recreate', 'recreate'] as const,
])('POST /api/agents/:id/%s', (opName, segment) => {
  const suffix = `/${segment}`;
  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
    ['ADMIN', ADMIN],
  ] as const)('%s -> 200 with the projected AgentDetail', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({ method: 'POST', url: `/api/agents/${ctx.agentA.id}${suffix}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(ctx.agentA.id);
  });

  it('STRANGER -> 404 agent_not_found, zero runtime calls', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      STRANGER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}${suffix}` });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(runtime.calls).toEqual([]);
    await app.close();
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${ctx.agentA.id}${suffix}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('an unknown id -> 404, no gateway/runtime call beyond the lookup', async () => {
    const store = createMemoryAgentStore();
    await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${randomUUID()}${suffix}` });
    expect(res.statusCode).toBe(404);
    expect(runtime.calls).toEqual([]);
    await app.close();
  });

  it('a malformed id -> 404', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/not-a-uuid${suffix}` });
    expect(res.statusCode).toBe(404);
  });

  // #372 — the routes never call the gateway: a route-level runtime failure
  // class no longer exists (the reconciler records `last_error` and the
  // projection surfaces `error` after the attempt bound). The old
  // failStart/failStop/failRecreate -> 502/504/agent_busy matrix is covered by
  // agent-runtime.test.ts (the facade) and reconciler.test.ts (step
  // outcomes).

  it('every lifecycle request records only the intent op, never a step', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}${suffix}` });
      expect(res.statusCode).toBe(200);
      const ops = runtime.calls.map((call) => call.op);
      expect(ops).toContain(`request${opName[0]?.toUpperCase()}${opName.slice(1)}`);
      expect(ops).not.toContain(opName);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/agents/:id/recreate response shape', () => {
  it('generation is bumped by one in the response', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({
      recreateAgent: { ...agentA, generation: agentA.generation + 1 },
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` });
    expect(res.statusCode).toBe(200);
    expect(res.json().generation).toBe(agentA.generation + 1);
    await app.close();
  });

  // #372 — a row that vanished between the auth read and the intent write
  // answers 404 (the store's write returns undefined); nothing was audited.
  it.each([
    ['start', 'requestStartUndefined'],
    ['stop', 'requestStopUndefined'],
    ['recreate', 'requestRecreateUndefined'],
  ] as const)('%s on a vanished row -> 404 agent_not_found', async (segment, option) => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ [option]: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/${segment}` });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
    } finally {
      await app.close();
    }
  });
});

// #212/#334 — the create-leg refusals (credential_rule_l4_only,
// credential_env_var_conflict) are produced by the reconciler's create step
// now, never by a route: their fixed bodies and cause containment are pinned
// in agent-runtime.test.ts (the facade) and reconciler.test.ts.

describe('GET /api/agents status projection (#80/#372)', () => {
  it('list: every row carries its durable projection, not a hardcoded one', async () => {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    // Only agentA has a lifecycle row (desired running, observed running);
    // agentB's absence must project 'off', not share agentA's status.
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json().agents;
    expect(body.find((a: { id: string }) => a.id === agentA.id)?.status).toBe('running');
    expect(body.find((a: { id: string }) => a.id === agentB.id)?.status).toBe('off');
    await app.close();
  });

  it('list: a desired-running/observed-off row projects starting', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'starting' }]),
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const row = (res.json().agents as Array<{ id: string; status: string }>).find(
      (a) => a.id === agentA.id,
    );
    expect(row?.status).toBe('starting');
    await app.close();
  });

  it('list: a failed durable read degrades every row to error and warns', async () => {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ lifecycleStatesThrows: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json().agents;
    expect(body.find((a: { id: string }) => a.id === agentA.id)?.status).toBe('error');
    expect(body.find((a: { id: string }) => a.id === agentB.id)?.status).toBe('error');
    await app.close();
  });

  it('detail: status comes from the durable projection', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(app, OWNER)({ method: 'GET', url: `/api/agents/${agentA.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('running');
    await app.close();
  });

  it('detail: a failed projection read degrades to error rather than failing the request', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ projectionThrows: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(app, OWNER)({ method: 'GET', url: `/api/agents/${agentA.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('error');
    await app.close();
  });

  it('#373: the list exposes the durable code word only — never last_error text', async () => {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const states = agentLifecycleStates([
      { agent: agentA, status: 'running' },
      { agent: agentB, status: 'running' },
    ]);
    states.set(agentA.id, {
      ...lifecycleStateFor(agentA, 'running'),
      attempts: RECONCILE_MAX_ATTEMPTS,
      lastError: SESSION_CHANNEL_UNAVAILABLE,
      channelState: 'unavailable',
    });
    // A corrupted/legacy row carrying text must be dropped, not echoed.
    states.set(agentB.id, {
      ...lifecycleStateFor(agentB, 'running'),
      lastError: 'gateway said: boom at /tmp/secret',
    });
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      const body = res.json().agents as Array<{ id: string; status: string; errorCode: unknown }>;
      const bound = body.find((a) => a.id === agentA.id);
      expect(bound?.status).toBe('error');
      expect(bound?.errorCode).toBe(SESSION_CHANNEL_UNAVAILABLE);
      const text = body.find((a) => a.id === agentB.id);
      expect(text?.errorCode).toBeNull();
      expect(JSON.stringify(body)).not.toContain('boom');
    } finally {
      await app.close();
    }
  });

  it('#373: the detail exposes the durable code word only — never last_error text', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const states = agentLifecycleStates([{ agent: agentA, status: 'running' }]);
    states.set(agentA.id, {
      ...lifecycleStateFor(agentA, 'running'),
      attempts: RECONCILE_MAX_ATTEMPTS,
      lastError: SESSION_CHANNEL_UNAVAILABLE,
      channelState: 'unavailable',
    });
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('error');
      expect(res.json().errorCode).toBe(SESSION_CHANNEL_UNAVAILABLE);
      // Codes only: the fixed human message never rides the wire.
      expect(JSON.stringify(res.json())).not.toContain('did not connect');

      // The same route drops a legacy text value.
      states.set(agentA.id, {
        ...lifecycleStateFor(agentA, 'running'),
        lastError: 'gateway said: boom at /tmp/secret',
      });
      const textRes = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(textRes.statusCode).toBe(200);
      expect(textRes.json().errorCode).toBeNull();
      expect(JSON.stringify(textRes.json())).not.toContain('boom');
    } finally {
      await app.close();
    }
  });

  it('#508: the list projects the chat channel phase — allow-listed, unknown drops to null', async () => {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const states = agentLifecycleStates([
      { agent: agentA, status: 'running' },
      { agent: agentB, status: 'running' },
    ]);
    states.set(agentA.id, {
      ...lifecycleStateFor(agentA, 'running'),
      channelState: 'connecting',
    });
    // A stored value outside the five words must never ride the wire.
    states.set(agentB.id, {
      ...lifecycleStateFor(agentB, 'running'),
      channelState: 'gateway said: boom at /tmp/secret',
    });
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      const body = res.json().agents as Array<{
        id: string;
        status: string;
        channelState: unknown;
      }>;
      const connecting = body.find((a) => a.id === agentA.id);
      expect(connecting?.status).toBe('running');
      expect(connecting?.channelState).toBe('connecting');
      expect(body.find((a) => a.id === agentB.id)?.channelState).toBeNull();
      expect(JSON.stringify(body)).not.toContain('boom');
    } finally {
      await app.close();
    }
  });

  it('#508: the detail projects the chat channel phase beside errorCode', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const states = agentLifecycleStates([{ agent: agentA, status: 'running' }]);
    states.set(agentA.id, {
      ...lifecycleStateFor(agentA, 'running'),
      channelState: 'connected',
    });
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('running');
      expect(res.json().channelState).toBe('connected');

      // The 20 s grace: the DB's NULL (an absence just began) answers null.
      states.set(agentA.id, {
        ...lifecycleStateFor(agentA, 'running'),
        channelState: null,
      });
      const grace = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(grace.json().channelState).toBeNull();

      // The same route drops a legacy/text value to null.
      states.set(agentA.id, {
        ...lifecycleStateFor(agentA, 'running'),
        channelState: 'not a phase word',
      });
      const textRes = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(textRes.statusCode).toBe(200);
      expect(textRes.json().channelState).toBeNull();
      expect(JSON.stringify(textRes.json())).not.toContain('not a phase word');
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/agents/:id runtime removal ordering (#80, D10)', () => {
  it('runtime.remove is called before the volume step', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const calls: string[] = [];
    const volumes: AgentVolumes = {
      async provision() {},
      async awaitBound() {},
      async remove() {
        calls.push('volume-remove');
      },
      async orphan() {
        calls.push('volume-orphan');
      },
      // #92 — unused by the delete path (a shared PVC is never touched).
      async getPvc() {
        return {
          exists: false,
          attachable: false,
          workspaceLabel: undefined,
          accessModes: [],
          agentLabel: undefined,
        };
      },
    };
    const runtime = createFakeAgentRuntime();
    runtime.remove = async () => {
      calls.push('runtime-remove');
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
    expect(res.statusCode).toBe(204);
    expect(calls).toEqual(['runtime-remove', 'volume-remove']);
    await app.close();
  });

  // #372 — the reconciler must stop touching an agent under deletion: the
  // runtime row is cleared after `remove` succeeds and before the volume.
  it('discards the lifecycle row after remove and keeps it discarded on success', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const order: string[] = [];
    const volumes = createFakeAgentVolumes();
    volumes.remove = async () => {
      order.push('volume-remove');
    };
    const runtime = createFakeAgentRuntime();
    runtime.remove = async () => {
      order.push('runtime-remove');
    };
    const originalDiscard = runtime.discardLifecycleState;
    runtime.discardLifecycleState = async (agentId) => {
      order.push('discard');
      return originalDiscard(agentId);
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(order).toEqual(['runtime-remove', 'discard', 'volume-remove']);
      expect(runtime.calls.some((call) => call.op === 'restoreLifecycleState')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('a delete with no prior runtime row discards undefined and restores nothing', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime();
    const originalDiscard = runtime.discardLifecycleState;
    runtime.discardLifecycleState = async (agentId) => {
      await originalDiscard(agentId); // record the call, then report no row
      return undefined;
    };
    // A later delete step fails: the finally must not restore an absent row.
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes({ failRemove: true }),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(runtime.calls.some((call) => call.op === 'discardLifecycleState')).toBe(true);
      expect(runtime.calls.some((call) => call.op === 'restoreLifecycleState')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('a remove failure discards nothing', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ failRemove: 'agent_runtime_failed' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(runtime.calls.some((call) => call.op === 'discardLifecycleState')).toBe(false);
      expect(runtime.calls.some((call) => call.op === 'restoreLifecycleState')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['volume', { failVolume: true }],
    ['credential teardown', { failTeardown: true }],
    ['ledger', { failLedger: true }],
  ] as const)(
    'a %s failure after the discard restores the prior lifecycle state',
    async (_kind, opts) => {
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const credStore = createMemoryCredentialStore();
      const credId = randomUUID();
      await credStore.insert({
        id: credId,
        agentId: agentA.id,
        name: 'key',
        providerName: credentialProviderName(credId),
        hosts: ['maas.example.com'],
        envVar: 'OPENAI_API_KEY',
      });
      if ('failLedger' in opts) {
        vi.spyOn(store, 'recordKeptVolume').mockRejectedValueOnce(new Error('ledger down'));
      }
      const runtime = createFakeAgentRuntime({
        discardState: {
          agentId: agentA.id,
          desiredState: 'running',
          observedState: 'running',
          appliedGeneration: agentA.generation,
          generation: agentA.generation,
          attempts: 3,
          lastError: 'agent_runtime_failed',
          chatComposed: false,
          channelState: null,
          stopReason: null,
          idleStopAt: null,
          keepRunningUntil: null,
        },
      });
      const app = await createApp({
        auth: await testAuthDeps(),
        agents: {
          store,
          volumes: createFakeAgentVolumes('failVolume' in opts ? { failRemove: true } : undefined),
          limits: NO_AGENT_LIMIT,
          runtime,
          credentials: {
            store: credStore,
            gateway: createFakeCredentialGateway(
              'failTeardown' in opts ? { failDeleteProvider: true } : undefined,
            ),
            credentialMaxPerAgent: 20,
          },
          listCredentialProviderNames: (agentId) =>
            credStore
              .list(agentId)
              .then((rows) => rows.map((row) => credentialProviderName(row.id))),
        },
      });
      try {
        const res = await withSession(
          app,
          OWNER,
        )({
          method: 'DELETE',
          url: `/api/agents/${agentA.id}?deleteData=${'failLedger' in opts ? 'false' : 'true'}`,
        });
        // A volume/teardown failure answers its fixed 502; the ledger write
        // rethrows to the generic handler (500 internal). All leave the row.
        expect(res.statusCode).toBe('failLedger' in opts ? 500 : 502);
        const restored = runtime.calls.find((call) => call.op === 'restoreLifecycleState');
        expect(restored?.state).toMatchObject({
          agentId: agentA.id,
          desiredState: 'running',
          observedState: 'running',
          attempts: 3,
          lastError: 'agent_runtime_failed',
        });
      } finally {
        await app.close();
      }
    },
  );

  it('a runtime.remove failure -> 502, the row and volume are untouched', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ failRemove: 'agent_runtime_failed' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
    expect(res.statusCode).toBe(502);
    expect(volumes.calls).toEqual([]);
    const rowAfterFailure = must(
      await store.getAgentWithShares(agentA.id),
      'agent row missing after a failed removal',
    );
    // #224 — a failed removal stamps the attempt.
    expect(Date.parse(rowAfterFailure.agent.updatedAt)).toBeGreaterThan(
      Date.parse(agentA.updatedAt),
    );
    // review-80-r2 Low: DELETE's 502 body is the *_ON_DELETE variant
    // ("… the agent was not deleted"), not the generic RUNTIME_ERROR_BODY
    // shared with start/stop/recreate — assert the body, not just the
    // status, so a later edit that drops `forDelete` fails here.
    expect(res.json()).toMatchObject({
      error: {
        code: 'agent_runtime_failed',
        message: 'the agent runtime operation failed; the agent was not deleted',
      },
    });
    await app.close();
  });

  it('a runtime.remove timeout -> 504', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ failRemove: 'agent_runtime_timeout' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({
      error: {
        code: 'agent_runtime_timeout',
        message: 'the agent runtime operation timed out; the agent was not deleted',
      },
    });
    // #224 — the failed removal's attempt stamp.
    const rowAfterTimeout = must(
      await store.getAgentWithShares(agentA.id),
      'agent row missing after a timed-out removal',
    );
    expect(Date.parse(rowAfterTimeout.agent.updatedAt)).toBeGreaterThan(
      Date.parse(agentA.updatedAt),
    );
    await app.close();
  });
});

// #224 — the DELETE-only outcome-unknown classification and the ordered
// provider-name load that precedes the sandbox removal (#176 inserts the
// provider deletion at the marked seam).
describe('DELETE /api/agents/:id lifecycle outcome (#224)', () => {
  it('a runtime.remove failure classified lifecycle_outcome_unknown -> 409 with the fixed body, row and volume untouched', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const sentinel = 'SENTINEL-deadline-cause-should-not-leak';
    const runtime = createFakeAgentRuntime({
      failRemove: 'lifecycle_outcome_unknown',
      failCause: new Error(sentinel),
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        error: {
          code: 'lifecycle_outcome_unknown',
          message:
            'the agent was not deleted: the sandbox removal reached its deadline and its outcome is uncertain; reload the agent before retrying',
        },
      });
      expect(JSON.stringify(res.json())).not.toContain(sentinel);
      expect(volumes.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('the delete loads credential provider names before runtime.remove', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const calls: string[] = [];
    const volumes: AgentVolumes = {
      async provision() {},
      async awaitBound() {},
      async remove() {
        calls.push('volume-remove');
      },
      async orphan() {
        calls.push('volume-orphan');
      },
      // #92 — unused by the delete path (a shared PVC is never touched).
      async getPvc() {
        return {
          exists: false,
          attachable: false,
          workspaceLabel: undefined,
          accessModes: [],
          agentLabel: undefined,
        };
      },
    };
    const runtime = createFakeAgentRuntime();
    runtime.remove = async () => {
      calls.push('runtime-remove');
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        listCredentialProviderNames: async () => {
          calls.push('credential-names');
          return ['prov-1', 'prov-2'];
        },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(calls).toEqual(['credential-names', 'runtime-remove', 'volume-remove']);
    } finally {
      await app.close();
    }
  });

  it('a rejecting listCredentialProviderNames -> 500 and runtime.remove is not called', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        listCredentialProviderNames: async () => {
          throw new Error('db down');
        },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(500);
      expect(runtime.calls.some((c) => c.op === 'remove')).toBe(false);
      expect(volumes.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('the 204 emits one agent.delete audit line carrying the provider count', async () => {
    const records: Array<Record<string, unknown>> = [];
    let partial = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        listCredentialProviderNames: async () => ['prov-1', 'prov-2'],
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      const deleteLines = records.filter((r) => r.msg === 'audit' && r.event === 'agent.delete');
      expect(deleteLines).toHaveLength(1);
      expect(deleteLines[0]).toMatchObject({
        audit: true,
        agentId: agentA.id,
        deleteData: true,
        credentialProviders: 2,
      });
    } finally {
      await app.close();
    }
  });
});

// #176 — the DELETE releases each credential row's gateway provider and
// profile between the sandbox removal and the volume step; a teardown failure
// answers a fixed 502 with the row, the volume and the credential rows
// intact. The memory credential store does NOT model the FK cascade
// (`006-agent-config.sql:31`), so these cases never assert the credential
// rows are gone — the real cascade is pinned by the integration test.
describe('DELETE /api/agents/:id credential teardown (#176)', () => {
  const TEARDOWN_BODY = {
    error: {
      code: 'credential_teardown_failed',
      message: "the agent's credential providers could not be released; the agent was not deleted",
    },
  };

  function namesFromRows(credStore: CredentialStore) {
    return (agentId: string) =>
      credStore.list(agentId).then((rows) => rows.map((row) => credentialProviderName(row.id)));
  }

  async function seedCredential(
    credStore: CredentialStore,
    agentId: string,
    name: string,
  ): Promise<string> {
    const id = randomUUID();
    const providerName = credentialProviderName(id);
    await credStore.insert({
      id,
      agentId,
      name,
      providerName,
      hosts: ['maas.example.com'],
      envVar: 'OPENAI_API_KEY',
    });
    return providerName;
  }

  async function seedTwo(credStore: CredentialStore, agentId: string): Promise<[string, string]> {
    const first = await seedCredential(credStore, agentId, 'first-key');
    const second = await seedCredential(credStore, agentId, 'second-key');
    return [first, second];
  }

  it('two credentials -> provider/profile deleted per row in order, 204, row gone', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first, second] = await seedTwo(credStore, agentA.id);
    const gateway = createFakeCredentialGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(gateway.calls.map((c) => c.op)).toEqual([
        'deleteProvider',
        'deleteProviderProfile',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      // #248 — the sandbox is removed before the teardown, so this path
      // passes no sandbox name and must never detach.
      expect(gateway.detachCalls).toEqual([]);
      expect(gateway.providerDeletes).toEqual([first, second]);
      expect(gateway.profileDeletes).toEqual([first, second]);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('cross-step order: runtime-remove, then provider/profile pairs, then volume-remove', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first, second] = await seedTwo(credStore, agentA.id);
    const calls: string[] = [];
    const gateway = createFakeCredentialGateway();
    const baseDeleteProvider = gateway.deleteProvider.bind(gateway);
    gateway.deleteProvider = async (name) => {
      calls.push(`provider:${name}`);
      await baseDeleteProvider(name);
    };
    const baseDeleteProfile = gateway.deleteProviderProfile.bind(gateway);
    gateway.deleteProviderProfile = async (id) => {
      calls.push(`profile:${id}`);
      await baseDeleteProfile(id);
    };
    const runtime = createFakeAgentRuntime();
    runtime.remove = async () => {
      calls.push('runtime-remove');
    };
    const volumes: AgentVolumes = {
      async provision() {},
      async awaitBound() {},
      async remove() {
        calls.push('volume-remove');
      },
      async orphan() {
        calls.push('volume-orphan');
      },
      async getPvc() {
        return {
          exists: false,
          attachable: false,
          workspaceLabel: undefined,
          accessModes: [],
          agentLabel: undefined,
        };
      },
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(calls).toEqual([
        'runtime-remove',
        `provider:${first}`,
        `profile:${first}`,
        `provider:${second}`,
        `profile:${second}`,
        'volume-remove',
      ]);
    } finally {
      await app.close();
    }
  });

  it('the credential names are read before runtime.remove', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first, second] = await seedTwo(credStore, agentA.id);
    const calls: string[] = [];
    const gateway = createFakeCredentialGateway();
    const baseDeleteProvider = gateway.deleteProvider.bind(gateway);
    gateway.deleteProvider = async (name) => {
      calls.push(`provider:${name}`);
      await baseDeleteProvider(name);
    };
    const baseDeleteProfile = gateway.deleteProviderProfile.bind(gateway);
    gateway.deleteProviderProfile = async (id) => {
      calls.push(`profile:${id}`);
      await baseDeleteProfile(id);
    };
    const runtime = createFakeAgentRuntime();
    runtime.remove = async () => {
      calls.push('runtime-remove');
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        credentials: {
          store: credStore,
          gateway,
          credentialMaxPerAgent: 20,
        },
        listCredentialProviderNames: async (agentId) => {
          calls.push('list');
          return namesFromRows(credStore)(agentId);
        },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      // The names are read before the sandbox goes away, and the teardown
      // runs after it — the ordering this case exists to pin.
      expect(calls).toEqual([
        'list',
        'runtime-remove',
        `provider:${first}`,
        `profile:${first}`,
        `provider:${second}`,
        `profile:${second}`,
      ]);
    } finally {
      await app.close();
    }
  });

  it('no credentials -> 204 and zero gateway calls', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const gateway = createFakeCredentialGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(gateway.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('deleteData=false still releases providers; only the volume is orphaned', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first] = await seedTwo(credStore, agentA.id);
    const gateway = createFakeCredentialGateway();
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=false` });
      expect(res.statusCode).toBe(204);
      expect(gateway.providerDeletes).toContain(first);
      expect(gateway.profileDeletes).toContain(first);
      expect(volumes.calls).toEqual([{ op: 'orphan', volumeName: agentA.volumeName }]);
    } finally {
      await app.close();
    }
  });

  it('a provider delete failure -> 502 credential_teardown_failed, row kept, volume untouched, fail fast', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first] = await seedTwo(credStore, agentA.id);
    const gateway = createFakeCredentialGateway({ failDeleteProvider: true });
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(TEARDOWN_BODY);
      expect(volumes.calls).toEqual([]);
      // Fail fast: only the first name's provider was attempted, and its
      // profile step never ran.
      expect(gateway.providerDeletes).toEqual([first]);
      expect(gateway.profileDeletes).toEqual([]);
      const rowAfterFailure = await store.getAgentWithShares(agentA.id);
      expect(rowAfterFailure).toBeDefined();
      expect(Date.parse(rowAfterFailure?.agent.updatedAt ?? '')).toBeGreaterThan(
        Date.parse(agentA.updatedAt),
      );
    } finally {
      await app.close();
    }
  });

  it('a profile delete failure -> 502, provider already attempted, row kept', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const [first] = await seedTwo(credStore, agentA.id);
    const gateway = createFakeCredentialGateway({ failDeleteProviderProfile: true });
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(TEARDOWN_BODY);
      expect(gateway.providerDeletes).toEqual([first]);
      expect(gateway.profileDeletes).toEqual([first]);
      expect(volumes.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('the credentials block absent -> 204 with the pre-#176 delete (rows cascade)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    await seedTwo(credStore, agentA.id);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        listCredentialProviderNames: namesFromRows(credStore),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  // #236 — the credential teardown is bounded by the request's one deadline
  // (`deleteBudget`, driven by the `now` clock seam here): a row whose two
  // gateway calls the remaining budget cannot fund makes NEITHER call and
  // answers the same fixed 502 with the row, the volume and the credential
  // rows kept, so a retry converges.
  it('#236 an exhausted budget answers 502 before any gateway call, row kept, volume untouched', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    await seedCredential(credStore, agentA.id, 'first-key');
    const gateway = createFakeCredentialGateway();
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
        // One millisecond under the 10 000 + 2 x 15 000 gate.
        deleteBudget: { totalMs: 39_999, callBoundMs: 15_000, now: () => 0 },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(TEARDOWN_BODY);
      expect(gateway.calls).toEqual([]);
      expect(volumes.calls).toEqual([]);
      const rowAfterRefusal = await store.getAgentWithShares(agentA.id);
      expect(rowAfterRefusal).toBeDefined();
      expect(Date.parse(rowAfterRefusal?.agent.updatedAt ?? '')).toBeGreaterThan(
        Date.parse(agentA.updatedAt),
      );
      // The credential row survives too (the memory store models no cascade).
      expect(await credStore.list(agentA.id)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('#236 a mid-teardown exhaustion releases whole rows, then 502 with the row kept', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const names: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      names.push(await seedCredential(credStore, agentA.id, `key-${index}`));
    }
    let clock = 0;
    const gateway = createFakeCredentialGateway();
    // One credential row costs its 30 s worst case: both gateway calls.
    const baseDeleteProvider = gateway.deleteProvider.bind(gateway);
    gateway.deleteProvider = async (name) => {
      clock += 15_000;
      await baseDeleteProvider(name);
    };
    const baseDeleteProfile = gateway.deleteProviderProfile.bind(gateway);
    gateway.deleteProviderProfile = async (id) => {
      clock += 15_000;
      await baseDeleteProfile(id);
    };
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
        deleteBudget: { totalMs: 125_000, callBoundMs: 15_000, now: () => clock },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(TEARDOWN_BODY);
      // Rows 1-3 pass the gate at remaining 125/95/65 s; row 4 refuses at
      // 35 s and makes neither call (pair atomicity).
      expect(gateway.providerDeletes).toEqual(names.slice(0, 3));
      expect(gateway.profileDeletes).toEqual(names.slice(0, 3));
      expect(gateway.calls).toHaveLength(6);
      expect(volumes.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('#236 the same delete converges on retry (allowMissing)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const names: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      names.push(await seedCredential(credStore, agentA.id, `key-${index}`));
    }
    let clock = 0;
    // The `allowMissing` no-op model: a step pays its 15 s only the FIRST
    // time it runs; a released step is free on every later attempt.
    const released = new Set<string>();
    const gateway = createFakeCredentialGateway();
    const baseDeleteProvider = gateway.deleteProvider.bind(gateway);
    gateway.deleteProvider = async (name) => {
      if (!released.has(`provider:${name}`)) {
        clock += 15_000;
        released.add(`provider:${name}`);
      }
      await baseDeleteProvider(name);
    };
    const baseDeleteProfile = gateway.deleteProviderProfile.bind(gateway);
    gateway.deleteProviderProfile = async (id) => {
      if (!released.has(`profile:${id}`)) {
        clock += 15_000;
        released.add(`profile:${id}`);
      }
      await baseDeleteProfile(id);
    };
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
        deleteBudget: { totalMs: 125_000, callBoundMs: 15_000, now: () => clock },
      },
    });
    try {
      const first = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(first.statusCode).toBe(502);
      const second = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(second.statusCode).toBe(204);
      // Attempt 2 re-runs the three released rows as free no-ops, then
      // finishes rows 4-5.
      expect(gateway.providerDeletes).toEqual([...names.slice(0, 3), ...names]);
      expect(volumes.calls).toEqual([{ op: 'remove', volumeName: agentA.volumeName }]);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('#236 the refusal logs one warn with ids and the reason, no credential value', async () => {
    const records: Array<Record<string, unknown>> = [];
    let partial = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const first = await seedCredential(credStore, agentA.id, 'first-key');
    const gateway = createFakeCredentialGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
        deleteBudget: { totalMs: 39_999, callBoundMs: 15_000, now: () => 0 },
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      const refusals = records.filter(
        (record) =>
          record.msg ===
          'agent delete failed: the credential teardown ran out of the request budget',
      );
      expect(refusals).toHaveLength(1);
      const refusal = must(refusals[0], 'the budget refusal must log one warn record');
      expect(refusal).toMatchObject({
        agentId: agentA.id,
        providerName: first,
        reason: 'budget_exhausted',
        budgetMs: 39_999,
        remainingMs: 39_999,
      });
      // No application field beyond the five above (pino's own
      // level/time/pid/hostname/msg, Fastify's reqId and the #194 gate's
      // actor/actorName/admin binding aside): ids and codes only.
      const applicationKeys = Object.keys(refusal).filter(
        (key) =>
          ![
            'level',
            'time',
            'pid',
            'hostname',
            'msg',
            'reqId',
            'actor',
            'actorName',
            'admin',
          ].includes(key),
      );
      expect(applicationKeys.sort()).toEqual([
        'agentId',
        'budgetMs',
        'providerName',
        'reason',
        'remainingMs',
      ]);
    } finally {
      await app.close();
    }
  });

  it('#236 no credentials -> the budget is never consulted', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credStore = createMemoryCredentialStore();
    const gateway = createFakeCredentialGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
        listCredentialProviderNames: namesFromRows(credStore),
        // The gate lives INSIDE the loop: a zero budget with no credential
        // rows never refuses.
        deleteBudget: { totalMs: 0, callBoundMs: 15_000, now: () => 0 },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(204);
      expect(gateway.calls).toEqual([]);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('#236 the #176 failure cases still hold through the helper', async () => {
    // The helper's `TeardownFailure[]` -> the two shipped messages: a
    // provider failure logs `step: 'provider'` and skips the profile
    // (fail-fast without `continueOnFailure`); a profile failure logs
    // `step: 'profile'` after the provider succeeded. `code` is the SDK's
    // `errorCode` verbatim (null for these code-less fake errors).
    async function runFailureCase(
      options: { failDeleteProvider?: boolean; failDeleteProviderProfile?: boolean },
      expected: {
        profileAttempted: boolean;
        message: string;
        step: 'provider' | 'profile';
      },
    ): Promise<void> {
      const records: Array<Record<string, unknown>> = [];
      let partial = '';
      const stream = new Writable({
        write(chunk, _enc, cb) {
          const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
          partial = lines.pop() ?? '';
          for (const line of lines) {
            if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
          }
          cb();
        },
      });
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const credStore = createMemoryCredentialStore();
      const [first] = await seedTwo(credStore, agentA.id);
      const gateway = createFakeCredentialGateway(options);
      const volumes = createFakeAgentVolumes();
      const app = await createApp({
        auth: await testAuthDeps(),
        agents: {
          store,
          volumes,
          limits: NO_AGENT_LIMIT,
          runtime: createFakeAgentRuntime(),
          credentials: { store: credStore, gateway, credentialMaxPerAgent: 20 },
          listCredentialProviderNames: namesFromRows(credStore),
        },
        logger: buildLoggerOptions('info', stream),
      });
      try {
        const res = await withSession(
          app,
          OWNER,
        )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
        expect(res.statusCode).toBe(502);
        expect(res.json()).toEqual(TEARDOWN_BODY);
        expect(gateway.providerDeletes).toEqual([first]);
        expect(gateway.profileDeletes).toEqual(expected.profileAttempted ? [first] : []);
        // #248 — the agent DELETE never detaches.
        expect(gateway.detachCalls).toEqual([]);
        expect(volumes.calls).toEqual([]);
        expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
        const errors = records.filter((record) => record.msg === expected.message);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({
          agentId: agentA.id,
          providerName: first,
          step: expected.step,
          code: null,
        });
      } finally {
        await app.close();
      }
    }

    await runFailureCase(
      { failDeleteProvider: true },
      {
        profileAttempted: false,
        message: 'agent delete failed: the credential provider could not be deleted',
        step: 'provider',
      },
    );
    await runFailureCase(
      { failDeleteProviderProfile: true },
      {
        profileAttempted: true,
        message: 'agent delete failed: the credential provider profile could not be deleted',
        step: 'profile',
      },
    );
  });
});

// #224/#372 — `updatedAt` means the last lifecycle ATTEMPT; the intent write
// is the attempt now (there is no synchronous gateway call left to fail).
describe('lifecycle attempts stamp updatedAt (#224)', () => {
  it('start success -> the 200 body carries a newer updatedAt and the row moved', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(200);
      expect(res.json().updatedAt).not.toBe(agentA.updatedAt);
      expect(Date.parse(res.json().updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
      const row = must(
        await store.getAgentWithShares(agentA.id),
        'agent row missing after the lifecycle attempt',
      );
      expect(Date.parse(row.agent.updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
    } finally {
      await app.close();
    }
  });

  it('stop success -> the 200 body carries a newer updatedAt and the row moved', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/stop` });
      expect(res.statusCode).toBe(200);
      expect(res.json().updatedAt).not.toBe(agentA.updatedAt);
      expect(Date.parse(res.json().updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
      const row = must(
        await store.getAgentWithShares(agentA.id),
        'agent row missing after the lifecycle attempt',
      );
      expect(Date.parse(row.agent.updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
    } finally {
      await app.close();
    }
  });

  it('a volume failure on DELETE -> 502 volume_delete_failed and the row moved', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes({ failRemove: true }),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(502);
      expect(res.json().error.code).toBe('volume_delete_failed');
      const row = must(
        await store.getAgentWithShares(agentA.id),
        'agent row missing after the lifecycle attempt',
      );
      expect(Date.parse(row.agent.updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
    } finally {
      await app.close();
    }
  });

  it('a row-gone start (the intent write answers undefined) -> 404 and no stamp', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const stamp = vi.spyOn(store, 'stampUpdatedAt');
    const runtime = createFakeAgentRuntime({ requestStartUndefined: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(404);
      expect(stamp).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('a lookup 404 -> no stamp', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const stamp = vi.spyOn(store, 'stampUpdatedAt');
    vi.spyOn(store, 'getAgentWithShares').mockResolvedValueOnce(undefined);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(404);
      expect(stamp).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('a lock-wait 409 on DELETE stamps the row (best effort)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const gate = deferred();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      await realApply(agent, rules);
      await gate.promise;
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        lockWaitMs: 200,
      },
    });
    let putPromise!: Promise<LightMyRequestResponse>;
    try {
      putPromise = withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      await vi.waitFor(async () => {
        expect(runtime.calls.some((c) => c.op === 'applyNetworkPolicy')).toBe(true);
      });
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_busy');
      const row = must(
        await store.getAgentWithShares(agentA.id),
        'agent row missing after the lifecycle attempt',
      );
      expect(Date.parse(row.agent.updatedAt)).toBeGreaterThan(Date.parse(agentA.updatedAt));
    } finally {
      gate.resolve();
      await putPromise.catch(() => undefined);
      await app.close();
    }
  });
});

// #81 — the terminal ticket mint: authorization before anything agent-
// dependent (D2), 409 when not running, 502 on a status projection
// failure. The upgrade's own re-authorization is exercised in term.test.ts
// (a real http+ws server is needed there, not fastify.inject).
describe('POST /api/agents/:id/term/ticket', () => {
  async function setupRunning(): Promise<
    Omit<Ctx, 'harnessStore'> & { runtime: ReturnType<typeof createFakeAgentRuntime> }
  > {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    return { store, app, agentA, agentB, volumes, runtime };
  }

  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('%s mints a ticket for a running agent', async (_label, principal) => {
    const c = await setupRunning();
    const res = await withSession(
      c.app,
      principal,
    )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket` });
    expect(res.statusCode).toBe(200);
    expect(res.json().ticket).toBeTypeOf('string');
    // ~30 s ahead, not just "sometime in the future" — would miss a TTL
    // typo (quality review L7).
    const expiresAt = Date.parse(res.json().expiresAt);
    expect(expiresAt).toBeGreaterThan(Date.now() + 25_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 31_000);
    await c.app.close();
  });

  it('ADMIN (non-owner) is refused 403 admin_metadata_only before the runtime (#581)', async () => {
    const c = await setupRunning();
    const res = await withSession(
      c.app,
      ADMIN,
    )({ method: 'POST', url: `/api/agents/${c.agentB.id}/term/ticket` });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'admin_metadata_only');
    expect(c.runtime.calls.filter((call) => call.op === 'statusOf')).toEqual([]);
    await c.app.close();
  });

  it('a stranger gets 404 agent_not_found, never reaching the runtime', async () => {
    const c = await setupRunning();
    const res = await withSession(
      c.app,
      STRANGER,
    )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket` });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(c.runtime.calls.filter((call) => call.op === 'statusOf')).toEqual([]);
    await c.app.close();
  });

  it('a malformed id gets 404, never reaching the runtime', async () => {
    const c = await setupRunning();
    const res = await withSession(
      c.app,
      OWNER,
    )({ method: 'POST', url: '/api/agents/not-a-uuid/term/ticket' });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    expect(c.runtime.calls.filter((call) => call.op === 'statusOf')).toEqual([]);
    await c.app.close();
  });

  it('an unauthenticated caller gets 401', async () => {
    const c = await setupRunning();
    const res = await c.app.inject({
      method: 'POST',
      url: `/api/agents/${c.agentA.id}/term/ticket`,
    });
    expect(res.statusCode).toBe(401);
    await c.app.close();
  });

  it.each(['off', 'starting', 'stopping', 'error'] as const)(
    'status %s -> 409 agent_not_running, no ticket issued',
    async (status) => {
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const volumes = createFakeAgentVolumes();
      const runtime = createFakeAgentRuntime({ statusOf: status });
      const auth = await testAuthDeps();
      const issueSpy = vi.spyOn(auth.tickets, 'issue');
      const app = await createApp({
        auth,
        agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
      });
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/term/ticket` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_not_running');
      expect(issueSpy).not.toHaveBeenCalled();
      await app.close();
    },
  );

  it('a status projection failure -> 502 agent_runtime_failed, message never leaked', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOfThrows: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/term/ticket` });
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'agent_runtime_failed');
    expect(JSON.stringify(res.json())).not.toContain('fake statusOf failure');
    await app.close();
  });

  it('no Origin header -> 403 origin_mismatch (the global gate)', async () => {
    const c = await setupRunning();
    const { cookie } = sessionHeaders(c.app, OWNER);
    const res = await c.app.inject({
      method: 'POST',
      url: `/api/agents/${c.agentA.id}/term/ticket`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(403);
    await c.app.close();
  });

  it.each([
    ['no body', 200, {}],
    ['an empty object', 200, { payload: {} }],
    ['an extra key', 400, { payload: { x: 1 } }],
    ['an array', 400, { payload: [] }],
    ['a JSON string', 400, { payload: 'hello', headers: { 'content-type': 'application/json' } }],
  ] satisfies Array<[string, number, InjectOptions]>)(
    'mint body %s -> %i (#105)',
    async (_label, status, body) => {
      const c = await setupRunning();
      const res = await withSession(
        c.app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${c.agentA.id}/term/ticket`,
        ...body,
      });
      expect(res.statusCode).toBe(status);
      if (status === 400) {
        expectErrorBody(res.json(), 'invalid_body');
      }
      await c.app.close();
    },
  );

  it('the minted ticket binds the agent id and the caller principal', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const auth = await testAuthDeps();
    const app = await createApp({
      auth,
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });

    const sharedRes = await withSession(
      app,
      SHARED_USER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/term/ticket` });
    expect(sharedRes.statusCode).toBe(200);
    expect(await auth.tickets.consume(sharedRes.json().ticket)).toEqual({
      kind: 'agent',
      agentId: agentA.id,
      principal: { sub: SHARED_USER.sub, groups: [], admin: false },
      expiresAt: expect.any(Number),
    });

    await app.close();
  });

  // #101 — the store is async and can fail: a database outage is a transient
  // auth dependency failure (503 auth_unavailable, the same code the unwired
  // store answers), never a 500 `internal`, and the ticket never appears in
  // a log line or a response body (invariant 4).
  it('a store write failure answers 503 auth_unavailable, logs once, and never a ticket (#101)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const auth = await testAuthDeps();
    auth.tickets = createFailingTicketStore(new Error('db unavailable'));
    // The default test logger is off; capture the app's real logger options
    // so the route's one error record is observable as pino emits it.
    const records: Array<Record<string, unknown>> = [];
    let partial = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });
    const app = await createApp({
      auth,
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/term/ticket`, payload: {} });
      expect(res.statusCode).toBe(503);
      expectErrorBody(res.json(), 'auth_unavailable');
      expect(res.json().ticket).toBeUndefined();
      expect(res.json().expiresAt).toBeUndefined();

      const errorRecords = records.filter((record) => record.level === 50);
      expect(errorRecords).toHaveLength(1);
      expect(errorRecords[0]?.msg).toBe('term ticket: store write failed');
      // Neither the response nor any record carries a 43-char base64url
      // ticket-shaped value or an `err`-carried one.
      const serialized = JSON.stringify({ body: res.json(), records });
      expect(serialized).not.toMatch(/[A-Za-z0-9_-]{43}/);
    } finally {
      await app.close();
    }
  });
});

// #184 — sub-keyed per-route rate limits on the four lifecycle/mint
// routes (60 s buckets; start/stop/recreate 10/min, mint 30/min; D3).
// Each describe builds its own app: the limiter store is per-app, so
// bucket state cannot leak between describes.
describe('rate limits (#184)', () => {
  async function setupRateApp(): Promise<{ app: FastifyInstance; agentA: Agent }> {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    return { app, agentA };
  }

  it('the 31st mint within the window answers 429 rate_limited with a retry-after header', async () => {
    const c = await setupRateApp();
    try {
      for (let i = 0; i < 30; i++) {
        const res = await withSession(
          c.app,
          OWNER,
        )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
        expect(res.statusCode).toBe(200);
      }
      const over = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      expect(over.statusCode).toBe(429);
      expectErrorBody(over.json(), 'rate_limited');
      expect(over.headers['retry-after']).toBeDefined();
    } finally {
      await c.app.close();
    }
  });

  it('two subs never share a bucket (keyGenerator = req.user.sub)', async () => {
    const c = await setupRateApp();
    try {
      for (let i = 0; i < 30; i++) {
        const res = await withSession(
          c.app,
          OWNER,
        )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
        expect(res.statusCode).toBe(200);
      }
      // The SAME sub is now over the bucket; a DIFFERENT sub is not.
      const other = await withSession(
        c.app,
        SHARED_USER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      expect(other.statusCode).toBe(200);
      const over = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      expect(over.statusCode).toBe(429);
    } finally {
      await c.app.close();
    }
  });

  it('two authenticated users keep independent buckets after the registerRoutes extraction (#105)', async () => {
    const c = await setupRateApp();
    try {
      const mint = (principal: SessionClaims) =>
        withSession(
          c.app,
          principal,
        )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      for (let i = 0; i < 30; i++) {
        expect((await mint(OWNER)).statusCode, `OWNER ${i}`).toBe(200);
      }
      // A shared bucket would have answered SHARED_USER's first request
      // (the 31st in the window) with 429, so this proves the per-sub keying
      // survived the extraction.
      for (let i = 0; i < 30; i++) {
        expect((await mint(SHARED_USER)).statusCode, `SHARED_USER ${i}`).toBe(200);
      }
      // Decisive limiter-order check: a route registered before
      // app.register(rateLimit) is silently unlimited and would answer 200.
      const over = await mint(OWNER);
      expect(over.statusCode).toBe(429);
      expectErrorBody(over.json(), 'rate_limited');
      expect(over.headers['retry-after']).toBeDefined();
      // Exhausting OWNER's bucket did not touch another user's.
      expect((await mint(GROUP_MEMBER)).statusCode).toBe(200);
    } finally {
      await c.app.close();
    }
  });

  it('refusals count against the bucket: 30 admin refusals, then 429 (D3)', async () => {
    const c = await setupRateApp();
    try {
      for (let i = 0; i < 30; i++) {
        const res = await withSession(
          c.app,
          ADMIN,
        )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
        // #581 — refused before the runtime, after the limiter.
        expect(res.statusCode).toBe(403);
      }
      const over = await withSession(
        c.app,
        ADMIN,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      expect(over.statusCode).toBe(429);
      expectErrorBody(over.json(), 'rate_limited');
    } finally {
      await c.app.close();
    }
  });

  it('below the window all four routes behave unchanged (one 200/200/200 + 200, no 429)', async () => {
    const c = await setupRateApp();
    try {
      const start = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/start`, payload: {} });
      expect(start.statusCode).toBe(200);
      const stop = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/stop`, payload: {} });
      expect(stop.statusCode).toBe(200);
      const recreate = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/recreate`, payload: {} });
      expect(recreate.statusCode).toBe(200);
      const mint = await withSession(
        c.app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${c.agentA.id}/term/ticket`, payload: {} });
      expect(mint.statusCode).toBe(200);
    } finally {
      await c.app.close();
    }
  });
});

describe('GET /api/agents/:id/config', () => {
  const DEFAULT_CONFIG = {
    allowedHosts: [],
    env: {},
    configVersion: 0,
    appliedGeneration: 0,
    restartRequired: false,
    updatedAt: null,
  };

  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
    ['ADMIN', ADMIN],
  ] as const)('%s -> 200 with the default body shape', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/config` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(DEFAULT_CONFIG);
  });

  it('STRANGER -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/config` });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/config` });
    expect(res.statusCode).toBe(401);
  });
});

describe('PUT /api/agents/:id/config', () => {
  const payload = { allowedHosts: ['example.com'], env: { FOO: 'bar' } };

  it('OWNER -> 200 with configVersion 1 and restartRequired true', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      allowedHosts: ['example.com'],
      env: { FOO: 'bar' },
      configVersion: 1,
      restartRequired: true,
    });
  });

  it('ADMIN -> 200', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(res.statusCode).toBe(200);
    expect(res.json().configVersion).toBe(1);
  });

  it('SHARED_USER -> 403 agent_owner_required, store unchanged', async () => {
    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
    const config = await ctx.store.getConfig(ctx.agentA.id);
    expect(config.configVersion).toBe(0);
    expect(config.env).toEqual({});
  });

  it('STRANGER -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload,
    });
    expect(res.statusCode).toBe(401);
  });

  it('malformed id -> 404', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'PUT', url: '/api/agents/not-a-uuid/config', payload });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('foreign Origin -> 403 origin_mismatch, store unchanged', async () => {
    const { cookie } = sessionHeaders(ctx.app, OWNER);
    const res = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      headers: { cookie, origin: 'https://evil.example.com' },
      payload,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_mismatch');
    const config = await ctx.store.getConfig(ctx.agentA.id);
    expect(config.configVersion).toBe(0);
  });

  it('no Origin header -> 403 (the global gate)', async () => {
    const { cookie } = sessionHeaders(ctx.app, OWNER);
    const res = await ctx.app.inject({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      headers: { cookie },
      payload,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_mismatch');
  });

  it('#354 refuses the console channel host and persists nothing', async () => {
    for (const host of ['console.test', 'CONSOLE.test']) {
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${ctx.agentA.id}/config`,
        payload: { allowedHosts: [host], env: {} },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'console_host_reserved');
    }
    const config = await ctx.store.getConfig(ctx.agentA.id);
    expect(config.configVersion).toBe(0);
    expect(config.allowedHosts).toEqual([]);
  });
});

describe('PUT /api/agents/:id/config validation', () => {
  it.each([
    ['no body', undefined],
    ['array body', [1, 2]],
    ['unknown key', { allowedHosts: [], env: {}, extra: 1 }],
    ['missing env', { allowedHosts: [] }],
    ['allowedHosts not an array', { allowedHosts: 'x', env: {} }],
    [
      'too many hosts',
      { allowedHosts: Array.from({ length: 101 }, (_, i) => `h${i}.example.com`), env: {} },
    ],
  ])('%s -> 400 invalid_body', async (_label, body) => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload: body });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_body');
  });

  it.each([
    ['a URL', ['https://x']],
    ['an IP literal', ['1.2.3.4']],
  ])('allowedHosts with %s -> 400 invalid_host', async (_label, hosts) => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: hosts, env: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_host');
  });

  it('env with a lowercase key -> 400 invalid_env_name', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: [], env: { foo: 'x' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_env_name');
  });

  it('env with a reserved key -> 400 reserved_env_name', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: [], env: { HOME: '/x' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('reserved_env_name');
  });

  it.each([
    ['a non-string value', { FOO: 1 }],
    ['a 5000-char value', { FOO: 'x'.repeat(5000) }],
    ['an openshell: placeholder value', { FOO: 'openshell:resolve:env:x' }],
  ])('env with %s -> 400 invalid_env_value', async (_label, env) => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: [], env },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_env_value');
  });
});

describe('PUT /api/agents/:id/config secret-value rejection (invariant 3)', () => {
  it('credential-shaped value -> 400 secret_value_rejected, logged keys-only', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
    // The default app logger is off (test silence); capture through the
    // app's real logger options at info so the route's one info line is
    // observable as pino emits it (one JSON record per line).
    const records: Array<Record<string, unknown>> = [];
    let partial = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: [], env: { GITHUB_TOKEN: secret } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('secret_value_rejected');
      // Neither the response body nor any captured log record carries the value.
      expect(JSON.stringify(res.json())).not.toContain(secret);
      expect(JSON.stringify(records)).not.toContain(secret);
      // The one info line names the key and the agent id, never the value.
      const configLine = records.find(
        (r) => r.msg === 'agent config PUT: credential-shaped env entries rejected',
      );
      expect(configLine).toMatchObject({ agentId: agentA.id, keys: ['GITHUB_TOKEN'] });
    } finally {
      await app.close();
    }
  });
});

describe('PUT /api/agents/:id/config semantics', () => {
  it('authorization precedes validation: a stranger invalid body -> 404, not 400', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: 'x', env: {} },
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('two identical PUTs: configVersion stays 1 (the no-op case)', async () => {
    const payload = { allowedHosts: ['example.com'], env: { FOO: 'bar' } };
    const first = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(first.json().configVersion).toBe(1);
    const updatedAt = first.json().updatedAt;
    const second = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'PUT', url: `/api/agents/${ctx.agentA.id}/config`, payload });
    expect(second.statusCode).toBe(200);
    expect(second.json().configVersion).toBe(1);
    expect(second.json().updatedAt).toBe(updatedAt);
  });

  it('reordered hosts PUT (same set, different order): configVersion stays 1', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: ['a.example.com', 'b.example.com'], env: { FOO: 'bar' } },
    });
    expect(first.json().configVersion).toBe(1);
    const updatedAt = first.json().updatedAt;
    // The parser canonicalizes each send (sorted ascending), so a
    // reordered resend is a true no-op under the store compare.
    const second = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: ['b.example.com', 'a.example.com'], env: { FOO: 'bar' } },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().configVersion).toBe(1);
    expect(second.json().updatedAt).toBe(updatedAt);
    expect(second.json().allowedHosts).toEqual(['a.example.com', 'b.example.com']);
  });

  it('hosts-only PUT on a stored row with changed hosts: configVersion bumps (F1 pending signal), restartRequired true, stored hosts updated', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: ['a.example.com'], env: { FOO: 'bar' } },
    });
    expect(first.json().configVersion).toBe(1);
    const updatedAt = first.json().updatedAt;

    const second = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'PUT',
      url: `/api/agents/${ctx.agentA.id}/config`,
      payload: { allowedHosts: ['a.example.com', 'b.example.com'], env: { FOO: 'bar' } },
    });
    expect(second.statusCode).toBe(200);
    // #86 round 2 (F1): the hosts changed and the live apply did not
    // happen (no sandbox in route tests), so the route bumps the version
    // — the honest pending signal (an 'off' projection covers a stopped
    // sandbox, which `start()` resumes WITHOUT recomposing; the next
    // start's createSandbox for an absent sandbox clears the flag via
    // markConfigApplied). The bump also rewrites updated_at.
    expect(second.json().configVersion).toBe(2);
    expect(second.json().updatedAt).not.toBe(updatedAt);
    expect(second.json().restartRequired).toBe(true);
    expect(second.json().allowedHosts).toEqual(['a.example.com', 'b.example.com']);
  });
});

// #86 — the effective-policy report: authorization matrix identical to
// GET-by-id (invariants 4/8), a read-only composition with provenance.
describe('GET /api/agents/:id/effective-policy', () => {
  let store: AgentStore;
  let agentA: Agent;
  beforeEach(async () => {
    store = createMemoryAgentStore();
    ({ agentA } = await seedAgentFixture(store));
  });

  async function setupWithCeiling(networkGlobalAllow: readonly string[]) {
    return createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow,
      },
    });
  }

  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
    ['ADMIN', ADMIN],
  ] as const)('%s -> 200', async (_label, principal) => {
    const app = await setupWithCeiling(['*']);
    try {
      const res = await withSession(
        app,
        principal,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('STRANGER -> 404 agent_not_found', async () => {
    const app = await setupWithCeiling(['*']);
    try {
      const res = await withSession(
        app,
        STRANGER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
    } finally {
      await app.close();
    }
  });

  it('unauthenticated -> 401', async () => {
    const app = await setupWithCeiling(['*']);
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/agents/${agentA.id}/effective-policy`,
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('body: ceiling-blocked host carries provenance and no rule; apply block pinned', async () => {
    await store.replaceConfig(agentA.id, { allowedHosts: ['pypi.org'], env: {} });
    const app = await setupWithCeiling(['github.com']);
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.harness).toBe('ccbox');
      expect(body.network.mode).toBe('allowlist');
      expect(body.network.globalAllow).toEqual(['github.com']);
      const pypi = body.network.hosts.find((h: { host: string }) => h.host === 'pypi.org');
      expect(pypi).toMatchObject({
        sources: ['baseline', 'agent'],
        allowed: false,
        blockedByAdmin: true,
      });
      expect(
        body.network.rules.find((r: { host: string }) => r.host === 'pypi.org'),
      ).toBeUndefined();
      const github = body.network.hosts.find((h: { host: string }) => h.host === 'github.com');
      expect(github).toMatchObject({ allowed: true });
      expect(
        body.network.rules.find((r: { host: string }) => r.host === 'github.com'),
      ).toBeDefined();
      expect(body.apply).toEqual({ mode: 'live', runningHarnessPicksUp: 'immediately' });
    } finally {
      await app.close();
    }
  });

  it('a stored approved rule feeds the composer with its approved provenance (#111)', async () => {
    // The record the approve route writes: the console's copy of the
    // gateway's decision. A reverted read (`approvedRules: []`) would drop
    // the host from the composed policy while every other assertion here
    // stayed green (round-2 M1 / boundary N2).
    await store.recordApprovedNetworkRule({
      agentId: agentA.id,
      chunkId: 'allow_api_example_8443',
      ruleName: 'allow_api_example_8443',
      endpoints: [{ host: 'api.example.com', port: 8443 }],
      binaries: ['/usr/bin/gh'],
      approvedBy: 'user-1',
      origin: 'denial',
    });
    const app = await setupWithCeiling(['*']);
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const row = body.network.hosts.find((h: { host: string }) => h.host === 'api.example.com');
      expect(row).toMatchObject({ sources: ['approved'], allowed: true });
      const rule = body.network.rules.find((r: { host: string }) => r.host === 'api.example.com');
      expect(rule).toMatchObject({
        host: 'api.example.com',
        port: 8443,
        binaries: ['/usr/bin/gh'],
      });
    } finally {
      await app.close();
    }
  });

  // #171 acceptance case 1: a bad stored row (host 8.8.8.8, the shape a
  // direct INSERT can produce — the column CHECK is port-only) no longer
  // breaks the report: 200, the row absent from the composed policy, and
  // one warn naming the agentId + host. The memory store's
  // `recordApprovedNetworkRule` filters bad endpoints itself, so the
  // fixture overrides `listApprovedNetworkRules` (a one-line spread).
  it('a bad stored row (8.8.8.8) is dropped with a warn, not a 502 (#171)', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const badStore: AgentStore = {
      ...store,
      listApprovedNetworkRules: async (agentId: string) =>
        agentId === agentA.id
          ? [{ host: '8.8.8.8', port: 53, binaries: ['/usr/bin/curl'], origin: 'denial' as const }]
          : store.listApprovedNetworkRules(agentId),
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: badStore,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(
        body.network.hosts.find((h: { host: string }) => h.host === '8.8.8.8'),
      ).toBeUndefined();
      expect(
        body.network.rules.find((r: { host: string }) => r.host === '8.8.8.8'),
      ).toBeUndefined();
      // One warn naming the agentId + host — log-only, no wire surface
      // (the OQ1 decision): the response carries no dropped count.
      expect(JSON.stringify(body)).not.toContain('dropped');
      const warns = lines.filter(
        (l) => l.includes('network rule dropped') && l.includes('8.8.8.8'),
      );
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(agentA.id);
    } finally {
      await app.close();
    }
  });
});

// #354 — the platform console-channel rule in the report: only a
// chat-declared harness gets the console host; the terminal row does not.
describe('GET /api/agents/:id/effective-policy session channel (#354)', () => {
  it('a chat-declared harness reports console.test as source [platform] with the session-host binary only', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/effective-policy` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.network.hosts.find((h: { host: string }) => h.host === 'console.test')).toEqual({
      host: 'console.test',
      sources: ['platform'],
      allowed: true,
      blockedByAdmin: false,
    });
    expect(body.network.rules.filter((r: { host: string }) => r.host === 'console.test')).toEqual([
      { host: 'console.test', port: 443, binaries: ['/usr/local/bin/jukebox-session-host'] },
    ]);
  });

  it('the default terminal row reports no console host and no console rule', async () => {
    // ccbox is chat-declared by default (#385): reset it to a terminal row.
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/effective-policy` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(
      body.network.hosts.find((h: { host: string }) => h.host === 'console.test'),
    ).toBeUndefined();
    expect(
      body.network.rules.find((r: { host: string }) => r.host === 'console.test'),
    ).toBeUndefined();
  });
});

// #86 — the PUT live apply: ordered fail-closed (compose before persist,
// live apply for a running sandbox, bump-on-failure, nothing stamped
// pending), and `markConfigApplied` only when the write left nothing to
// apply at create time (an env change is never live).
describe('PUT /api/agents/:id/config live apply (#86)', () => {
  let store: AgentStore;
  let agentA: Agent;
  beforeEach(async () => {
    store = createMemoryAgentStore();
    ({ agentA } = await seedAgentFixture(store));
  });

  async function setup(opts?: {
    statusOf?: 'running' | 'off';
    statusOfThrows?: boolean;
    failApplyNetworkPolicy?: 'agent_runtime_failed';
    ceiling?: readonly string[];
  }) {
    const runtime = createFakeAgentRuntime({
      statusOf: opts?.statusOf ?? 'off',
      ...(opts?.statusOfThrows ? { statusOfThrows: true } : {}),
      ...(opts?.failApplyNetworkPolicy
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
        networkGlobalAllow: opts?.ceiling ?? ['*'],
      },
    });
    return { app, runtime };
  }

  /** A prior create/recreate stamped the row fully applied. */
  async function seedAppliedConfig(): Promise<void> {
    await store.replaceConfig(agentA.id, { allowedHosts: ['old.example.com'], env: {} });
    await store.markConfigApplied(agentA.id, agentA.generation, 1);
  }

  it('a wildcard body -> 400 invalid_host, store unchanged', async () => {
    const { app } = await setup();
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['*.example.com'], env: {} },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_host');
      // The rejection names the real rule (exact hostnames only) rather
      // than #85's "or *.domain pattern" text, which advertises the very
      // value the composer refuses.
      expect(res.json().error.message).toContain('exact hostnames');
      expect(res.json().error.message).not.toContain('*.domain pattern');
      const config = await store.getConfig(agentA.id);
      expect(config.configVersion).toBe(0);
      expect(config.allowedHosts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('running + fully applied: hosts-only PUT -> 200, applied live, restartRequired stays false', async () => {
    await seedAppliedConfig();
    const { app, runtime } = await setup({ statusOf: 'running' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().allowedHosts).toEqual(['example.com']);
      expect(res.json().restartRequired).toBe(false);
      // Pin the live apply itself: one call, carrying the composed rule
      // set (host 443 + the harness binaries) — a deleted apply would
      // otherwise still pass the response assertions above.
      const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
      expect(applies).toHaveLength(1);
      expect(applies[0]?.agentId).toBe(agentA.id);
      const rules = applies[0]?.rules ?? [];
      expect(rules.find((r) => r.host === 'example.com')).toMatchObject({
        host: 'example.com',
        port: 443,
      });
      expect(rules.find((r) => r.host === 'example.com')?.binaries).toEqual(
        [...HARNESS_BINARIES.ccbox].sort(),
      );
    } finally {
      await app.close();
    }
  });

  it('a bump landing between the config re-read and the stamp leaves the marker at the written version', async () => {
    // An out-of-process/legacy bumper (the shared-providers PUT now takes
    // this lock, #342 r1 — simulated here at the store level) lands inside
    // the residual one-round-trip window: the gate's re-read still sees the
    // write fully applied, but the conditional stamp refuses the moved
    // version. Order matters — seed first, THEN wrap: a wrapper installed
    // before `seedAppliedConfig` would eat the seed's own mark.
    await seedAppliedConfig();
    const markCalls: Array<{ generation: number; composedVersion: number }> = [];
    const realMark = store.markConfigApplied.bind(store);
    store.markConfigApplied = async (id, generation, composedVersion) => {
      if (markCalls.length === 0) {
        // The concurrent bump lands inside the residual window.
        await store.bumpConfigVersion(id);
      }
      markCalls.push({ generation, composedVersion });
      return realMark(id, generation, composedVersion);
    };
    const { app, runtime } = await setup({ statusOf: 'running' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      // A refused stamp never 5xxes; the response reports the honest state.
      expect(res.statusCode).toBe(200);
      expect(res.json().configVersion).toBe(2);
      expect(res.json().restartRequired).toBe(true);
      // The row-level proof the marker did not advance: applied stays at the
      // version this request wrote (the fake's getConfig spreads its row, so
      // the response carries the store-internal appliedConfigVersion; a fake
      // that stamped unconditionally would fail here).
      expect(res.json().appliedConfigVersion).toBe(1);
      // markCalls (the wrapper's array) records the third argument: the
      // version this request wrote, never the re-read's substituted value.
      expect(markCalls).toEqual([{ generation: agentA.generation, composedVersion: 1 }]);
      // runtime.calls proves the live apply preceded the stamp.
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('running: the PUT live apply carries the stored approved rules (#111)', async () => {
    await seedAppliedConfig();
    // The curated `setPolicy` REPLACES the whole policy, so a live apply
    // composed without the approved rows wipes them off the running
    // sandbox (round-2 M1 / boundary N2). Reverting the read at
    // `routes.ts` (or passing `req.params.id`) fails this assertion.
    await store.recordApprovedNetworkRule({
      agentId: agentA.id,
      chunkId: 'allow_api_example_8443',
      ruleName: 'allow_api_example_8443',
      endpoints: [{ host: 'api.example.com', port: 8443 }],
      binaries: ['/usr/bin/gh'],
      approvedBy: 'user-1',
      origin: 'denial',
    });
    const { app, runtime } = await setup({ statusOf: 'running' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
      expect(applies).toHaveLength(1);
      const rules = applies[0]?.rules ?? [];
      expect(rules.find((r) => r.host === 'api.example.com')).toMatchObject({
        host: 'api.example.com',
        port: 8443,
        binaries: ['/usr/bin/gh'],
      });
    } finally {
      await app.close();
    }
  });

  it('running: a restrictive ceiling filters the applied set (baseline host blocked, agent host in)', async () => {
    await seedAppliedConfig();
    // github.com and pypi.org are ccbox baseline hosts (the composer
    // collects them); github.com is listed IN the ceiling (admitted by
    // equality) so its baseline subdomains (api.github.com etc.) are the
    // meaningful exclusions, and pypi.org is admitted as the agent's own
    // host. The applied rule set must carry only the ceiling-admitted
    // hosts (the round-1 HIGH's live consequence, pinned at the site
    // that pushes the policy).
    const { app, runtime } = await setup({
      statusOf: 'running',
      ceiling: ['github.com', 'pypi.org', 'files.pythonhosted.org'],
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['pypi.org'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
      expect(applies).toHaveLength(1);
      const rules = applies[0]?.rules ?? [];
      const hosts = rules.map((r) => r.host);
      // In the ceiling: the agent's own host and the baseline's
      // files.pythonhosted.org. Out (provenance-only, never rules):
      // github.com itself is the ceiling entry — the baseline's
      // api.github.com/objects.githubusercontent.com subdomains are NOT
      // admitted (the apex must be listed), nor npmjs/anthropic/sentry.
      expect(hosts).toContain('pypi.org');
      expect(hosts).toContain('files.pythonhosted.org');
      expect(hosts).not.toContain('api.github.com');
      expect(hosts).not.toContain('objects.githubusercontent.com');
      expect(hosts).not.toContain('registry.npmjs.org');
      expect(hosts).not.toContain('api.anthropic.com');
    } finally {
      await app.close();
    }
  });

  it('running + fresh row: hosts-only PUT leaves restartRequired true (the insert leg is version 1 — safe direction)', async () => {
    // No prior config row: the first write lands at config_version 1 over
    // applied 0, so the change stays pending even though the hosts applied
    // live (the pre-#85-row / first-PUT case; the next create stamps it).
    const { app, runtime } = await setup({ statusOf: 'running' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().configVersion).toBe(1);
      expect(res.json().restartRequired).toBe(true);
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a v0 applied row (create→start→stop): hosts-changing PUT on a stopped sandbox bumps and stays pending', async () => {
    // markAgentConfigApplied INSERTs a row at the schema-default
    // config_version 0 (updated_at NOT NULL), so a real, previously
    // applied row can sit at v0 — the bump gate is ROW EXISTENCE
    // (`before.updatedAt !== null`), never the version. A hosts-changing
    // PUT while stopped must bump: start() RESUMES the sandbox without
    // recomposing, so without the bump the removed host stays allowed
    // behind restartRequired: false (fail-open).
    await store.markConfigApplied(agentA.id, agentA.generation, 0);
    const seeded = await store.getConfig(agentA.id);
    expect(seeded.configVersion).toBe(0);
    expect(seeded.updatedAt).not.toBeNull();
    const { app, runtime } = await setup({ statusOf: 'off' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      // The bump fired over the v0 row (version 0 → 1) even though the
      // row is not a fresh insert (no hosts/env write happened before).
      expect(res.json().configVersion).toBe(1);
      expect(res.json().restartRequired).toBe(true);
      expect(res.json().allowedHosts).toEqual(['example.com']);
      // No live apply — the sandbox is stopped; the recreate applies it.
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toEqual([]);
      const reget = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(reget.json().configVersion).toBe(1);
      expect(reget.json().restartRequired).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('running: an env-change PUT applies the hosts live but leaves restartRequired true (env is create-time only)', async () => {
    await seedAppliedConfig();
    const { app, runtime } = await setup({ statusOf: 'running' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: { FOO: 'bar' } },
      });
      expect(res.statusCode).toBe(200);
      // The env bumped configVersion and was NOT applied to the running
      // sandbox (the create spec is the only carrier) — the honest
      // pending signal must survive the successful network apply.
      expect(res.json().configVersion).toBe(2);
      expect(res.json().restartRequired).toBe(true);
      expect(res.json().env).toEqual({ FOO: 'bar' });
      // The hosts DID apply live (the env skip must not skip the network).
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('running: a failed live apply -> 502 agent_runtime_failed, configVersion bumped, hosts kept', async () => {
    await seedAppliedConfig();
    const { app } = await setup({
      statusOf: 'running',
      failApplyNetworkPolicy: 'agent_runtime_failed',
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'agent_runtime_failed');
      expect(JSON.stringify(res.json())).not.toContain('setPolicy denied');
      const reget = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(reget.json().configVersion).toBe(2);
      expect(reget.json().restartRequired).toBe(true);
      expect(reget.json().allowedHosts).toEqual(['example.com']);
    } finally {
      await app.close();
    }
  });

  it('a degraded status projection -> 200 with the change marked pending (no silent drift)', async () => {
    await seedAppliedConfig();
    const { app } = await setup({ statusOfThrows: true });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      // The sandbox state is unproven (the projection failed), so the
      // hosts-only write is not claimed applied: the version is bumped
      // and restartRequired reports the pending change.
      expect(res.json().restartRequired).toBe(true);
      expect(res.json().allowedHosts).toEqual(['example.com']);
    } finally {
      await app.close();
    }
  });

  it('off: no applyNetworkPolicy call, 200 with the stored config', async () => {
    const { app, runtime } = await setup({ statusOf: 'off' });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().allowedHosts).toEqual(['example.com']);
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/agents harness catalog guard (#90)', () => {
  it('a disabled harness -> 400 harness_disabled, zero volume calls (invariant 8)', async () => {
    await ctx.harnessStore.updateHarness('qcbox', { enabled: false });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'demo', harness: 'qcbox' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'harness_disabled');
    expect(ctx.volumes.calls).toHaveLength(0);
  });

  it('an enabled harness still creates', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'demo', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('a harness row deleted entirely refuses the create (a delete must not un-disable)', async () => {
    await ctx.harnessStore.deleteHarness('ccbox');
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'demo', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'harness_disabled');
    expect(ctx.volumes.calls).toHaveLength(0);
  });

  it('an unknown key -> 400 invalid_harness (the fixed five stays the API rule)', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      payload: { name: 'demo', harness: 'foobox' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_harness');
    expect(ctx.volumes.calls).toHaveLength(0);
  });
});

// #91 — the live admin ceiling (the TTL provider over the DB-backed policy).
// Sites 1 (effective-policy report) and 2 (PUT config live apply) read it
// through the SAME provider instance, so a state change is visible on the
// next request without re-registering routes.
describe('admin network ceiling (#91)', () => {
  let store: AgentStore;
  let agentA: Agent;

  beforeEach(async () => {
    store = createMemoryAgentStore();
    ({ agentA } = await seedAgentFixture(store));
  });

  /** A mutable provider: `state` can be swapped between calls (the unit
   *  suite covers the TTL/invalidation mechanics; these tests pin that the
   *  routes consume the provider rather than a captured value). */
  function mutableProvider(initial: CeilingState) {
    let state = initial;
    return {
      provider: { get: async () => state, invalidate: () => {} },
      set(next: CeilingState) {
        state = next;
      },
    };
  }

  async function setupApp(opts: {
    provider?: CeilingState;
    networkCeiling?: NetworkCeilingProvider;
    statusOf?: 'running' | 'off';
  }) {
    const runtime = createFakeAgentRuntime({ statusOf: opts.statusOf ?? 'off' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        networkGlobalAllow: ['*'],
        networkCeiling: opts.networkCeiling,
      },
    });
    return { app, runtime };
  }

  it('site 1: the report follows the provider (blocklist flip, provenance database)', async () => {
    const mutable = mutableProvider({ globalAllow: ['*'], globalBlock: [], source: 'env' });
    const { app } = await setupApp({ networkCeiling: mutable.provider });
    try {
      const first = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(first.statusCode).toBe(200);
      expect(first.json().network.globalAllowSource).toBe('env');
      expect(first.json().network.globalBlock).toEqual([]);
      expect(
        first.json().network.rules.find((r: { host: string }) => r.host === 'pypi.org'),
      ).toBeDefined();

      // The admin saves a blocklist: no route re-registration, no restart.
      mutable.set({ globalAllow: ['*'], globalBlock: ['pypi.org'], source: 'database' });
      const second = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(second.statusCode).toBe(200);
      const body = second.json();
      expect(body.network.globalAllowSource).toBe('database');
      expect(body.network.globalBlock).toEqual(['pypi.org']);
      expect(body.network.hosts.find((h: { host: string }) => h.host === 'pypi.org')).toMatchObject(
        { allowed: false, blockedByAdmin: true },
      );
      expect(
        body.network.rules.find((r: { host: string }) => r.host === 'pypi.org'),
      ).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('site 2: PUT config composes against the fresh ceiling for the live apply', async () => {
    const { app, runtime } = await setupApp({
      statusOf: 'running',
      networkCeiling: {
        get: async () => ({ globalAllow: ['*'], globalBlock: ['example.com'], source: 'database' }),
        invalidate: () => {},
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com', 'allowed.example.org'], env: {} },
      });
      expect(res.statusCode).toBe(200);
      const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
      expect(applies).toHaveLength(1);
      const rules = applies[0]?.rules ?? [];
      // The blocked host never reaches the sandbox; the sibling does.
      expect(rules.find((r) => r.host === 'example.com')).toBeUndefined();
      expect(rules.find((r) => r.host === 'allowed.example.org')).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('a cold provider failure -> 502 on the report (fail-closed, sanitized)', async () => {
    const { app } = await setupApp({
      networkCeiling: {
        get: async () => {
          throw new Error('db down');
        },
        invalidate: () => {},
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'agent_runtime_failed');
    } finally {
      await app.close();
    }
  });

  it('a cold provider failure on the PUT config persists nothing (fail-closed)', async () => {
    const { app, runtime } = await setupApp({
      statusOf: 'running',
      networkCeiling: {
        get: async () => {
          throw new Error('db down');
        },
        invalidate: () => {},
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'agent_runtime_failed');
      expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toEqual([]);
      // The pre-persist compose failed, so the stored config is untouched.
      expect((await store.getConfig(agentA.id)).allowedHosts).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

// #94 — the DB quotas singleton as the cap source: the create cap reads
// `max_agents_per_user` from the store (the env loader stays the fallback for
// a DB-free app, pinned by the #139 cases above), and the start route
// enforces `max_running_agents_per_user` against the AGENT OWNER's live
// running count.
describe('per-user caps over the DB quotas singleton (#94)', () => {
  it('create cap reads the DB singleton, not the env loader', async () => {
    const volumes = createFakeAgentVolumes();
    const store = createMemoryAgentStore();
    const quotas = createMemoryQuotasStore({ maxAgentsPerUser: 2 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        // A TIGHTER env value that must be ignored while the store is wired.
        limits: { maxAgentsPerUser: 1, maxKeptVolumesPerUser: 0 },
        runtime: createFakeAgentRuntime(),
        quotas,
      },
    });
    try {
      const sess = withSession(app, OWNER);
      const r1 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'q1', harness: 'ccbox' },
      });
      const r2 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'q2', harness: 'ccbox' },
      });
      const r3 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'q3', harness: 'ccbox' },
      });
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
      expect(r3.statusCode).toBe(409);
      expectErrorBody(r3.json(), 'agent_limit_reached');
    } finally {
      await app.close();
    }
  });

  it('admin exemption survives the DB cap: two creates both 201', async () => {
    const store = createMemoryAgentStore();
    const quotas = createMemoryQuotasStore({ maxAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        quotas,
      },
    });
    try {
      const sess = withSession(app, ADMIN);
      const r1 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'a1', harness: 'ccbox' },
      });
      const r2 = await sess({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'a2', harness: 'ccbox' },
      });
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('start under the running limit -> 200', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 2 });
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(200);
      expect(runtime.calls.some((c) => c.op === 'requestStart' && c.agentId === agentA.id)).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  it('start at the running limit -> 409 running_limit_reached, zero runtime calls', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    // The owner already has ONE running agent (a second owned row); the cap
    // is 1, so starting agentA must refuse BEFORE the gateway call.
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#373: a channel-down sandbox still consumes its owner’s slot at the cap', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    // The #373 exhaustion row: the sandbox is observed ready but the session
    // host never connected and the 8-attempt budget is burned — the display
    // projects `error` while the sandbox keeps running. It must keep
    // occupying the owner's only slot, or a second agent's start would pass.
    const states = agentLifecycleStates([{ agent: agentA, status: 'off' }]);
    states.set(running.id, {
      ...lifecycleStateFor(running, 'running'),
      attempts: RECONCILE_MAX_ATTEMPTS,
      lastError: SESSION_CHANNEL_UNAVAILABLE,
      channelState: 'unavailable',
    });
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("#373: the channel-down agent's own start is still allowed at the cap", async () => {
    const store = createMemoryAgentStore();
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    // The display error must not deadlock the remedy: the agent's own slot
    // is the one it already occupies, so its start adds no new slot.
    const states = new Map([
      [
        running.id,
        {
          ...lifecycleStateFor(running, 'running'),
          attempts: RECONCILE_MAX_ATTEMPTS,
          lastError: SESSION_CHANNEL_UNAVAILABLE,
          channelState: 'unavailable',
        },
      ],
    ]);
    const runtime = createFakeAgentRuntime({ lifecycleStates: states });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${running.id}/start` });
      expect(res.statusCode).toBe(200);
      expect(runtime.calls.some((c) => c.op === 'requestStart' && c.agentId === running.id)).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  it("a shared user starting the owner's agent consumes the OWNER's quota (L6)", async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store); // agentA: owner OWNER, shared with SHARED_USER
    // The OWNER's second agent, really in the store, projects `ready`.
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    // The CALLER (SHARED_USER) owns nothing; the OWNER is at the cap.
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({
          lifecycleStates: agentLifecycleStates([
            { agent: agentA, status: 'off' },
            { agent: running, status: 'running' },
          ]),
        }),
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        SHARED_USER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
    } finally {
      await app.close();
    }
  });

  it("an admin starting someone else's agent is subject to the owner's cap; an admin's own agent is exempt", async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store); // owner OWNER
    // The OWNER's second agent, really in the store, projects `ready`.
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({
          lifecycleStates: agentLifecycleStates([
            { agent: agentA, status: 'off' },
            { agent: running, status: 'running' },
          ]),
        }),
        quotas,
      },
    });
    try {
      // Someone else's agent at the owner's cap -> 409 even for an admin.
      const other = await withSession(
        app,
        ADMIN,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(other.statusCode).toBe(409);
      expectErrorBody(other.json(), 'running_limit_reached');
    } finally {
      await app.close();
    }
  });

  it("an admin's own agent is exempt from the running cap (discriminating: the admin is at cap)", async () => {
    const store = createMemoryAgentStore();
    // The admin owns TWO agents: one already running, the stopped one under
    // start. At cap 1 the count is 1 — a non-admin owner is refused, the
    // admin is exempt. The old version's empty statusMap (count 0) could
    // not discriminate (review r1 M4).
    const stoppedId = randomUUID();
    const adminAgent = await store.createAgent({
      id: stoppedId,
      name: 'admin-stopped',
      description: '',
      ownerSub: ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${stoppedId}`,
      sharedVolumeName: null,
    });
    const runningId = randomUUID();
    const running = await store.createAgent({
      id: runningId,
      name: 'admin-running',
      description: '',
      ownerSub: ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({
          lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
        }),
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        ADMIN,
      )({ method: 'POST', url: `/api/agents/${adminAgent.id}/start` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('the SAME shape without the exemption refuses (non-admin owner at cap)', async () => {
    const store = createMemoryAgentStore();
    const stoppedId = randomUUID();
    const stopped = await store.createAgent({
      id: stoppedId,
      name: 'owner-stopped',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${stoppedId}`,
      sharedVolumeName: null,
    });
    const runningId = randomUUID();
    const running = await store.createAgent({
      id: runningId,
      name: 'owner-running',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({
          lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
        }),
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${stopped.id}/start` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
    } finally {
      await app.close();
    }
  });

  it('max_running = 0 disables the cap', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 0 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('a failed quotas read -> 500, never an uncapped start', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime();
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    quotas.failReads = true;
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // "never an uncapped start": the quota read fails BEFORE the gateway.
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('a failed durable projection read -> 500, never an uncapped start', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ lifecycleStatesThrows: true });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('recreate of a stopped agent at the running cap -> 409 running_limit_reached (review r1 HIGH)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    // The owner already has one running agent; recreate would end in
    // createSandbox, so it must be charged like a start.
    const runningId = randomUUID();
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
      expect(runtime.calls.some((c) => c.op === 'requestRecreate')).toBe(false);
      expect(runtime.calls.some((c) => c.op === 'remove')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("a shared user recreating the stopped agent consumes the OWNER's quota too", async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runningId = randomUUID();
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        SHARED_USER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
      expect(runtime.calls.some((c) => c.op === 'requestRecreate')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("a running agent's recreate is still allowed at the cap (no new slot)", async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("a running agent's redundant start is allowed at the cap (no new slot)", async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({
          lifecycleStates: agentLifecycleStates([{ agent: agentA, status: 'running' }]),
        }),
        quotas,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

// #92 — the shared registries over the agent surface: the create-path
// registry lookup (the pre-#92 stub's code kept), the any-session volume
// list and the per-agent attachment matrix. The fake gateway's fake
// profiles mirror admin-shared-registry-routes.test.ts.
describe('#92 POST /api/agents storageMode shared', () => {
  // #214 — the fake's PVC map / failGetPvc pass through so a test picks the
  // registry row's existence (absent name = the fake answers exists: false)
  // or the lookup failure (the fail-closed 500), like the admin registry
  // test file's setup({ pvcs }).
  async function setupWithRegistry(opts?: {
    pvcs?: Record<string, boolean>;
    failGetPvc?: boolean;
  }) {
    const store = createMemoryAgentStore();
    const volumes = createFakeAgentVolumes({
      pvcs: opts?.pvcs,
      failGetPvc: opts?.failGetPvc,
    });
    const runtime = createFakeAgentRuntime();
    const registry = createMemorySharedRegistryStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        sharedRegistry: registry,
      },
    });
    return { app, store, volumes, registry };
  }

  it('a registered volume name -> 201; the row carries sharedVolumeName; only the agent PVC provisions', async () => {
    const { app, store, registry, volumes } = await setupWithRegistry({
      pvcs: { 'team-data': true },
    });
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-mode',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().sharedVolumeName).toBe('team-data');
      expect(res.json().storageMode).toBe('shared');
      expect(volumes.calls).toEqual([
        {
          op: 'provision',
          volumeName: `agent-${res.json().id}`,
          agentId: res.json().id,
        },
      ]);
      const row = (await store.listAllAgents()).find((a) => a.id === res.json().id);
      expect(row?.sharedVolumeName).toBe('team-data');
    } finally {
      await app.close();
    }
  });

  it('#214: a registered volume whose PVC is gone -> 400 shared_volume_pvc_missing, no agent row, zero volume calls', async () => {
    const { app, store, registry, volumes } = await setupWithRegistry();
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      const before = await store.listAllAgents();
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-pvc-gone',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_pvc_missing');
      // The registration route's exact message (one vocabulary, one copy).
      expect(res.json().error.message).toBe(
        'no PersistentVolumeClaim with this name exists in the sandbox namespace',
      );
      expect(await store.listAllAgents()).toEqual(before);
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('#214: a PVC lookup failure -> 500 fail-closed internal, no agent row, zero volume calls', async () => {
    const { app, store, registry, volumes } = await setupWithRegistry({ failGetPvc: true });
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      const before = await store.listAllAgents();
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-pvc-lookup-fail',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      // The fixed body only — the cause goes to the server log, never the wire.
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      expect(await store.listAllAgents()).toEqual(before);
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('an unregistered name through the wired store -> 400 shared_volume_not_registered, list unchanged, zero volume calls', async () => {
    const { app, store, volumes } = await setupWithRegistry();
    try {
      const before = await store.listAllAgents();
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-miss',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_registered');
      expect(await store.listAllAgents()).toEqual(before);
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('unwired store keeps the pre-#92 behavior (400 shared_volume_not_registered)', async () => {
    const store = createMemoryAgentStore();
    const volumes = createFakeAgentVolumes();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime: createFakeAgentRuntime() },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-legacy',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_registered');
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('delete safety: DELETE with deleteData=true removes only the agent PVC, never the shared claim', async () => {
    const { app, registry, volumes } = await setupWithRegistry({
      pvcs: { 'team-data': true },
    });
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      await registry.insertSharedProvider({
        providerName: 'm8-ccbox-claude-maas',
        displayName: 'Claude shared',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
        createdBy: 'admin-sub',
      });
      const created = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'shared-del',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      const id = created.json().id as string;
      registry.agentSharedProviders.set(id, ['m8-ccbox-claude-maas']);
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${id}?deleteData=true`,
      });
      expect(res.statusCode).toBe(204);
      // Only the agent's own PVC (agent-<id>) is removed/orphaned.
      const volumeOps = volumes.calls.filter((call) => call.op !== 'provision');
      expect(volumeOps).toEqual([{ op: 'remove', volumeName: `agent-${id}` }]);
      // The registry row for the volume still exists. The attachment rows
      // are gone via the FK CASCADE (migration 012: the SQL side; the
      // integration suite pins it — the memory mirror deletes explicitly).
      expect(await registry.getSharedVolume('team-data')).toBeDefined();
      registry.agentSharedProviders.delete(id);
    } finally {
      await app.close();
    }
  });
});

describe('#92 GET /api/shared-volumes', () => {
  async function setupWithRegistry() {
    const store = createMemoryAgentStore();
    const registry = createMemorySharedRegistryStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
      },
    });
    return { app, registry };
  }

  it('any session -> 200 with the summary projection only (no createdBy/createdAt)', async () => {
    const { app, registry } = await setupWithRegistry();
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: 'shared',
        createdBy: 'admin-sub',
      });
      for (const principal of [OWNER, SHARED_USER, TEST_ADMIN]) {
        const res = await withSession(
          app,
          principal,
        )({ method: 'GET', url: '/api/shared-volumes' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual([
          { pvcName: 'team-data', displayName: 'Team data', description: 'shared' },
        ]);
      }
      const anon = await app.inject({ method: 'GET', url: '/api/shared-volumes' });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('unwired store -> 503 shared_registry_unavailable', async () => {
    const store = createMemoryAgentStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/shared-volumes' });
      expect(res.statusCode).toBe(503);
      expectErrorBody(res.json(), 'shared_registry_unavailable');
    } finally {
      await app.close();
    }
  });
});

describe('#92 per-agent shared providers', () => {
  async function setupWithRegistry() {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
      },
    });
    await registry.insertSharedProvider({
      providerName: 'ccbox-only',
      displayName: 'CCbox provider',
      harness: 'ccbox',
      hosts: ['maas.example.com'],
      envVar: 'ANTHROPIC_AUTH_TOKEN',
      createdBy: 'admin-sub',
    });
    await registry.insertSharedProvider({
      providerName: 'any-harness',
      displayName: 'Any provider',
      harness: null,
      hosts: ['ocbox.example.com'],
      envVar: 'OPENCODE_API_KEY',
      createdBy: 'admin-sub',
    });
    await registry.insertSharedProvider({
      providerName: 'ocbox-only',
      displayName: 'OCbox provider',
      harness: 'ocbox',
      hosts: ['ocbox.example.com'],
      envVar: 'OPENCODE_API_KEY',
      createdBy: 'admin-sub',
    });
    return { app, store, registry, agentA };
  }

  const url = (id: string) => `/api/agents/${id}/shared-providers`;

  it('GET matrix: owner/admin/shared -> 200; stranger -> 404; unauthenticated -> 401; available is harness-filtered and excludes attached', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      for (const principal of [OWNER, TEST_ADMIN, SHARED_USER, GROUP_MEMBER]) {
        const res = await withSession(app, principal)({ method: 'GET', url: url(agentA.id) });
        expect(res.statusCode).toBe(200);
        expect(res.json().attached).toEqual([]);
        // agentA is ccbox: the NULL-harness provider and the ccbox-locked
        // one are available; nothing else registers a mismatch here.
        // Ordered by provider_name (the store's ORDER BY); the ocbox-locked
        // provider is filtered out (harness mismatch).
        expect(res.json().available.map((p: { providerName: string }) => p.providerName)).toEqual([
          'any-harness',
          'ccbox-only',
        ]);
        expect(
          res.json().available.map((p: { providerName: string }) => p.providerName),
        ).not.toContain('ocbox-only');
        // #342 — the registration warning rides every summary row.
        const available = res.json().available as Array<{
          providerName: string;
          platformEnvConflicts: string[];
        }>;
        expect(
          available.find((p) => p.providerName === 'ccbox-only')?.platformEnvConflicts,
        ).toEqual(['ccbox']);
        expect(
          available.find((p) => p.providerName === 'any-harness')?.platformEnvConflicts,
        ).toEqual(['ocbox']);
      }
      const stranger = await withSession(app, STRANGER)({ method: 'GET', url: url(agentA.id) });
      expect(stranger.statusCode).toBe(404);
      expectErrorBody(stranger.json(), 'agent_not_found');
      const anon = await app.inject({ method: 'GET', url: url(agentA.id) });
      expect(anon.statusCode).toBe(401);
      // Attach one; it disappears from available (ccbox-only remains).
      registry.agentSharedProviders.set(agentA.id, ['any-harness']);
      const after = await withSession(app, OWNER)({ method: 'GET', url: url(agentA.id) });
      expect(after.json().attached.map((p: { providerName: string }) => p.providerName)).toEqual([
        'any-harness',
      ]);
      expect(after.json().available.map((p: { providerName: string }) => p.providerName)).toEqual([
        'ccbox-only',
      ]);
    } finally {
      await app.close();
    }
  });

  it('GET unwired store -> 503', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });
    try {
      const res = await withSession(app, OWNER)({ method: 'GET', url: url(agentA.id) });
      expect(res.statusCode).toBe(503);
      expectErrorBody(res.json(), 'shared_registry_unavailable');
    } finally {
      await app.close();
    }
  });

  it('PUT matrix: owner/admin -> 200 and the set replaced; shared user -> 403 agent_owner_required; shared group member -> 403 agent_owner_required; stranger -> 404 (authorization precedes validation); unauthenticated -> 401', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      const ownerRes = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness'] },
      });
      expect(ownerRes.statusCode).toBe(200);
      expect(ownerRes.json().attached.map((p: { providerName: string }) => p.providerName)).toEqual(
        ['any-harness'],
      );
      // #342 — the PUT response is a fresh read, warnings included.
      expect(ownerRes.json().attached[0].platformEnvConflicts).toEqual(['ocbox']);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);
      // restartRequired flipped true (the always-bump).
      const config = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/config`,
      });
      expect(config.json().restartRequired).toBe(true);

      const sharedRes = await withSession(
        app,
        SHARED_USER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: [] },
      });
      expect(sharedRes.statusCode).toBe(403);
      expectErrorBody(sharedRes.json(), 'agent_owner_required');

      // TEST_ADMIN — admins pass `requireOwner` (invariant 8's admin leg;
      // the quality review r1 L7 gap). The set replaces like the owner's.
      const adminRes = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness'] },
      });
      expect(adminRes.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);

      // GROUP_MEMBER — a shared-**group** principal is still not an owner
      // (invariant 8's group leg; the GET matrix above already covers it).
      const groupRes = await withSession(
        app,
        GROUP_MEMBER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: [] },
      });
      expect(groupRes.statusCode).toBe(403);
      expectErrorBody(groupRes.json(), 'agent_owner_required');

      const strangerRes = await withSession(
        app,
        STRANGER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: 'not-an-array' },
      });
      expect(strangerRes.statusCode).toBe(404);
      expectErrorBody(strangerRes.json(), 'agent_not_found');

      const anon = await app.inject({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: [] },
      });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('PUT failures: unregistered name -> 400 nothing written; harness mismatch -> 400; duplicates dedupe; empty array detaches all; replace semantics; response equals a fresh GET', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      const owner = withSession(app, OWNER);
      const missing = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['not-registered'] },
      });
      expect(missing.statusCode).toBe(400);
      expectErrorBody(missing.json(), 'shared_provider_not_registered');
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);

      const mismatch = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['ocbox-only'] },
      });
      expect(mismatch.statusCode).toBe(400);
      expectErrorBody(mismatch.json(), 'shared_provider_harness_mismatch');

      const dup = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness', 'any-harness'] },
      });
      expect(dup.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);

      // Replace semantics: attach A, then PUT [B] -> A gone. The response
      // body equals a fresh GET.
      await registry.insertSharedProvider({
        providerName: 'second-any',
        displayName: 'Second any',
        harness: null,
        hosts: ['second.example.com'],
        envVar: 'OPENAI_API_KEY',
        createdBy: 'admin-sub',
      });
      const put = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['second-any'] },
      });
      expect(put.statusCode).toBe(200);
      const fresh = await owner({ method: 'GET', url: url(agentA.id) });
      expect(put.json()).toEqual(fresh.json());

      const detach = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: [] },
      });
      expect(detach.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('#354 refuses a shared provider whose host is the console channel host, attaching nothing', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      await registry.insertSharedProvider({
        providerName: 'console-squatter',
        displayName: 'Console squatter',
        harness: null,
        hosts: ['console.test'],
        envVar: 'OPENAI_API_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['console-squatter'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'console_host_reserved');
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
      // The config was not bumped either (the refusal precedes the write).
      const config = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(config.json().restartRequired).toBe(false);
    } finally {
      await app.close();
    }
  });

  // #342 (M30 30.3) — the attachment guard: a shared provider whose env var
  // is already taken on the agent can never attach (the gateway would answer
  // the next create with a duplicate-env 502). Each source is one test; the
  // refusal precedes the write and the config bump.
  it('#342 refuses a candidate whose env var the agent harness platform provider supplies, attaching nothing', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['ccbox-only'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider ccbox-only sets ANTHROPIC_AUTH_TOKEN, which the platform provider m8-ccbox-claude-maas already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
      // The refusal precedes the write and the bump.
      const config = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(config.json().restartRequired).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 attaches the same variable to an agent of a harness it does not collide with', async () => {
    const { app, store, registry } = await setupWithRegistry();
    try {
      const ocboxAgent = await store.createAgent({
        id: 'c0000000-0000-4000-8000-000000000003',
        name: 'agent-c',
        description: '',
        ownerSub: OWNER.sub,
        harness: 'ocbox',
        storageMode: 'private',
        volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
        sharedVolumeName: null,
      });
      // A null-harness row: `ccbox-only` is harness-scoped and would stop at
      // the harness-compatibility check before the env guard runs.
      await registry.insertSharedProvider({
        providerName: 'any-auth-token',
        displayName: 'Any auth token',
        harness: null,
        hosts: ['any.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(ocboxAgent.id),
        payload: { providerNames: ['any-auth-token'] },
      });
      expect(res.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(ocboxAgent.id)).toEqual(['any-auth-token']);
    } finally {
      await app.close();
    }
  });

  it('#342 refuses two candidates that set the same env var, naming both provider names', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      for (const [providerName, host] of [
        ['dup-one', 'one.example.com'],
        ['dup-two', 'two.example.com'],
      ] as const) {
        await registry.insertSharedProvider({
          providerName,
          displayName: `Dup ${providerName}`,
          harness: null,
          hosts: [host],
          envVar: 'OPENAI_API_KEY',
          createdBy: 'admin-sub',
        });
      }
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['dup-one', 'dup-two'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider dup-two sets OPENAI_API_KEY, which the shared provider dup-one in the same set already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 refuses a candidate whose env var an existing relayed credential uses, naming the credential', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const credStore = createMemoryCredentialStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: credStore,
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      const seededId = randomUUID();
      await credStore.insert({
        id: seededId,
        agentId: agentA.id,
        name: 'relayed-key',
        providerName: credentialProviderName(seededId),
        hosts: ['maas.example.com'],
        envVar: 'MY_MAAS_KEY',
      });
      await registry.insertSharedProvider({
        providerName: 'squatting',
        displayName: 'Squatting provider',
        harness: null,
        hosts: ['squat.example.com'],
        envVar: 'MY_MAAS_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['squatting'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider squatting sets MY_MAAS_KEY, which the agent credential relayed-key already uses; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 refuses a candidate that squats the reserved session-channel variable on a chat harness', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const harnessStore = createMemoryHarnessStore();
    await harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        harnessStore,
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'channel-squatter',
        displayName: 'Channel squatter',
        harness: null,
        hosts: ['chan.example.com'],
        envVar: 'JUKEBOX_CHANNEL_TOKEN',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['channel-squatter'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        "the shared provider channel-squatter sets JUKEBOX_CHANNEL_TOKEN, which the console reserves for the agent's session channel; choose a different environment variable name",
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  // #342 r1 — the guard's LIVE env-var read: a custom platform provider's
  // keys beyond the committed tables, a multi-key candidate instance, and
  // the fail-closed 502. The dep is wired from the credential gateway in
  // app.ts, so these apps carry the credential block.
  it('#342 r1 refuses a candidate colliding with a live platform key beyond the committed tables', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway();
    gateway.providers.push({
      name: 'custom-platform',
      type: 'custom-profile',
      credentialKeys: ['CUSTOM_LIVE_KEY'],
    });
    gateway.liveProfiles.push(liveProfile('custom-profile', ['CUSTOM_LIVE_KEY']));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
          platformProviders: { ...DEFAULT_PROVIDERS, ccbox: 'custom-platform' },
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'custom-squatter',
        displayName: 'Custom squatter',
        harness: null,
        hosts: ['custom.example.com'],
        envVar: 'CUSTOM_LIVE_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['custom-squatter'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider custom-squatter sets CUSTOM_LIVE_KEY, which the platform provider custom-platform already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 r1 judges a multi-key candidate instance on every env var it injects', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway();
    gateway.providers.push(
      {
        name: 'm8-ccbox-claude-maas',
        type: 'ccbox-platform-profile',
        credentialKeys: ['ANTHROPIC_AUTH_TOKEN'],
      },
      { name: 'two-key', type: 'two-key-profile', credentialKeys: ['SAFE_KEY'] },
    );
    gateway.liveProfiles.push(
      liveProfile('ccbox-platform-profile', ['ANTHROPIC_AUTH_TOKEN']),
      // The registry row records SAFE_KEY; the live instance injects a
      // second, colliding key the row does not name.
      liveProfile('two-key-profile', ['SAFE_KEY', 'ANTHROPIC_AUTH_TOKEN']),
    );
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'two-key',
        displayName: 'Two key provider',
        harness: null,
        hosts: ['two.example.com'],
        envVar: 'SAFE_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['two-key'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      // The recorded SAFE_KEY passes; the live instance's second key is the
      // refusal, naming the candidate and that variable.
      expect(res.json().error.message).toBe(
        'the shared provider two-key sets ANTHROPIC_AUTH_TOKEN, which the platform provider m8-ccbox-claude-maas already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 r1 a failed live env-var read answers 502 shared_provider_env_check_unavailable and writes nothing', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway({ failListProviders: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'safe-provider',
        displayName: 'Safe provider',
        harness: null,
        hosts: ['safe.example.com'],
        envVar: 'SAFE_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['safe-provider'] },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'shared_provider_env_check_unavailable');
      expect(res.json().error.message).toBe(
        "the platform provider's environment variables could not be read; retry",
      );
      // Fail closed: nothing attached, no config bump.
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
      const config = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(config.json().restartRequired).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('#342 r2 an unresolved or drifted live profile never drops the recorded key (the check is a union)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway();
    gateway.providers.push(
      {
        name: 'm8-ccbox-claude-maas',
        type: 'ccbox-platform-profile',
        credentialKeys: ['ANTHROPIC_AUTH_TOKEN'],
      },
      { name: 'drifted', type: 'drifted-profile', credentialKeys: ['SAFE_KEY'] },
    );
    gateway.liveProfiles.push(
      liveProfile('ccbox-platform-profile', ['ANTHROPIC_AUTH_TOKEN']),
      // The instance's profile was edited and no longer lists the key the
      // registry row recorded; the old instance may still inject it, so the
      // recorded key stays in the checked set.
      liveProfile('drifted-profile', ['SAFE_KEY']),
    );
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'drifted',
        displayName: 'Drifted provider',
        harness: null,
        hosts: ['drift.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['drifted'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider drifted sets ANTHROPIC_AUTH_TOKEN, which the platform provider m8-ccbox-claude-maas already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  // #342 r4 — the STORED credential key names are authoritative: the live
  // instance keeps a key its current profile no longer declares, and the
  // attach guard must still refuse a collision on it (the stored keys come
  // from `listProviders`, values redacted by the gateway).
  it('#342 r4 refuses a collision on a stored key the current profile no longer declares', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway();
    gateway.providers.push(
      {
        name: 'm8-ccbox-claude-maas',
        type: 'ccbox-platform-profile',
        credentialKeys: ['ANTHROPIC_AUTH_TOKEN'],
      },
      // The instance still stores ANTHROPIC_AUTH_TOKEN; the current profile
      // declares only SAFE_KEY (a drift the profile read alone would miss).
      {
        name: 'stored-drift',
        type: 'stored-drift-profile',
        credentialKeys: ['SAFE_KEY', 'ANTHROPIC_AUTH_TOKEN'],
      },
    );
    gateway.liveProfiles.push(
      liveProfile('ccbox-platform-profile', ['ANTHROPIC_AUTH_TOKEN']),
      liveProfile('stored-drift-profile', ['SAFE_KEY']),
    );
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'stored-drift',
        displayName: 'Stored drift provider',
        harness: null,
        hosts: ['stored.example.com'],
        envVar: 'SAFE_KEY',
        createdBy: 'admin-sub',
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['stored-drift'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_provider_env_var_conflict');
      expect(res.json().error.message).toBe(
        'the shared provider stored-drift sets ANTHROPIC_AUTH_TOKEN, which the platform provider m8-ccbox-claude-maas already supplies; choose a different environment variable name',
      );
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  // #342 r2 — a pure detach has no candidate to check: it performs no live
  // env read at all, so a gateway outage cannot turn the empty replace into
  // a 502. The normal replace path (bump) still runs.
  it('#342 r2 an empty replace performs no live env read and succeeds during a gateway outage', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const gateway = createFakeCredentialGateway({ failListProviders: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
        credentials: {
          store: createMemoryCredentialStore(),
          gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'attached-before',
        displayName: 'Attached before',
        harness: null,
        hosts: ['attached.example.com'],
        envVar: 'OPENCODE_API_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(agentA.id, ['attached-before']);
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: [] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().attached).toEqual([]);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual([]);
      // No gateway read at all — not even for the configured platform
      // provider.
      expect(
        gateway.calls.filter(
          (call) => call.op === 'listProviders' || call.op === 'listPlatformProfiles',
        ),
      ).toEqual([]);
      // The normal replace path still bumped the config version.
      const config = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/config` });
      expect(config.json().restartRequired).toBe(true);
    } finally {
      await app.close();
    }
  });

  // #342 r1 — the per-agent lock: two replace-sets cannot interleave their
  // DELETE-then-INSERT transactions. A lock held by another operation makes
  // this PUT answer 409 agent_busy with nothing written (the config-PUT
  // contention pattern).
  it('#342 r1 a held per-agent lock answers 409 agent_busy with nothing written', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'any-harness',
      displayName: 'Any provider',
      harness: null,
      hosts: ['any.example.com'],
      envVar: 'OPENCODE_API_KEY',
      createdBy: 'admin-sub',
    });
    const gate = deferred();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      await realApply(agent, rules);
      await gate.promise;
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        sharedRegistry: registry,
        lockWaitMs: 200,
      },
    });
    let putPromise!: Promise<LightMyRequestResponse>;
    try {
      putPromise = withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      await vi.waitFor(() => {
        expect(runtime.calls.some((c) => c.op === 'applyNetworkPolicy')).toBe(true);
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness'] },
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_busy');
      // The queued fn was cancelled on timeout: no replace ran.
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
    } finally {
      gate.resolve();
      await putPromise.catch(() => undefined);
      await app.close();
    }
  });

  it('effective-policy provenance: an attached provider\u2019s ceiling-admitted host shows sources [\u2018shared-provider\u2019]', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      await registry.insertSharedProvider({
        providerName: 'shared-host',
        displayName: 'Shared host provider',
        harness: null,
        hosts: ['api.example.com'],
        envVar: 'OPENAI_API_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(agentA.id, ['shared-host']);
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/effective-policy`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { network: { hosts: Array<{ host: string; sources: string[] }> } };
      const host = body.network.hosts.find((entry) => entry.host === 'api.example.com');
      expect(host).toMatchObject({ sources: ['shared-provider'], allowed: true });
    } finally {
      await app.close();
    }
  });

  // #177 — the user report carries the relayed credentials' hosts as
  // source 'credential' (provenance only; the narrow-ceiling case stamps
  // blockedByAdmin). The credential block rides the SAME createApp.
  it('effective-policy provenance: a stored credential row shows source [credential], blockedByAdmin under a narrow ceiling', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const credentials = createMemoryCredentialStore();
    await credentials.insert({
      id: randomUUID(),
      agentId: agentA.id,
      name: 'cred-key',
      providerName: 'aj-cred-177',
      hosts: ['cred.example.com'],
      envVar: 'OPENAI_API_KEY',
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        networkCeiling: {
          get: async () => ({ globalAllow: ['github.com'], globalBlock: [], source: 'database' }),
          invalidate: () => {},
        },
        credentials: {
          store: credentials,
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/effective-policy`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        network: {
          hosts: Array<{ host: string; sources: string[]; blockedByAdmin?: boolean }>;
          rules: Array<{ host: string }>;
        };
      };
      const host = body.network.hosts.find((entry) => entry.host === 'cred.example.com');
      expect(host).toMatchObject({ sources: ['credential'], blockedByAdmin: true });
      // Hosts-only provenance: never a composed rule.
      expect(body.network.rules.find((entry) => entry.host === 'cred.example.com')).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  // #177 r1 (spec low) — report identity when the credential block is NOT
  // wired (`listCredentialHosts` undefined): the hosts array must be
  // length-equal to the same composition with a wired-but-empty store, and
  // no host may carry a 'credential' source — a stray credential host from
  // a future default-on wiring cannot pass a `find`-only assertion.
  it('no credentials block wired -> report hosts identical to a wired-but-empty store, no credential source', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const unwired = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
      },
    });
    const wiredEmpty = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        credentials: {
          store: createMemoryCredentialStore(),
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      const bodies: Array<{
        network: { hosts: Array<{ host: string; sources: string[] }> };
      }> = [];
      for (const app of [unwired, wiredEmpty]) {
        const res = await withSession(
          app,
          OWNER,
        )({ method: 'GET', url: `/api/agents/${agentA.id}/effective-policy` });
        expect(res.statusCode).toBe(200);
        bodies.push(res.json());
      }
      const [unwiredBody, wiredBody] = bodies;
      expect(unwiredBody).toBeDefined();
      expect(wiredBody).toBeDefined();
      expect(unwiredBody?.network.hosts).toEqual(wiredBody?.network.hosts);
      expect(unwiredBody?.network.hosts.every((h) => !h.sources.includes('credential'))).toBe(true);
    } finally {
      await unwired.close();
      await wiredEmpty.close();
    }
  });

  // #92 r1 M1 — the replace-set parser's array bound (`SHARED_PROVIDERS_MAX`,
  // the sibling-array discipline of `AGENT_SHARES_MAX`/`AGENT_HOSTS_MAX`):
  // over-bound -> 400, duplicates collapse in one pass (Set dedupe, first
  // occurrence wins — the set is a PK pair), unknown keys still rejected.
  it('PUT body bound: more than SHARED_PROVIDERS_MAX names -> 400 invalid_shared_providers, nothing written', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      // 51 distinct names over the bound of 50; only 3 exist in the
      // registry, but the parser's bound fires before any store read.
      const names = Array.from({ length: SHARED_PROVIDERS_MAX + 1 }, (_, i) => `prov-${i}`);
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: names },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_shared_providers');
      expect(registry.agentSharedProviders.has(agentA.id)).toBe(false);
      // Exactly at the bound parses (the names then fail the registry
      // check instead — a distinct 400).
      const atBound = Array.from({ length: SHARED_PROVIDERS_MAX }, (_, i) => `prov-${i}`);
      const res2 = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: atBound },
      });
      expect(res2.statusCode).toBe(400);
      expectErrorBody(res2.json(), 'shared_provider_not_registered');
    } finally {
      await app.close();
    }
  });

  it('PUT body dedupe: duplicate entries collapse to the first occurrence (Set dedupe) and unknown keys are still rejected', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      // Many duplicates of one name collapse to one attachment — and the
      // parse is linear (the review's O(n²) concern is closed by the same
      // Set). The surviving set is exactly ['any-harness'].
      const dupes = Array.from({ length: SHARED_PROVIDERS_MAX }, () => 'any-harness');
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: dupes },
      });
      expect(res.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);
      // Unknown keys still rejected (the parser's single-key contract).
      const unknownKey = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness'], extra: 1 },
      });
      expect(unknownKey.statusCode).toBe(400);
      expectErrorBody(unknownKey.json(), 'invalid_body');
    } finally {
      await app.close();
    }
  });

  // #92 r1 M5 — the PUT rule-budget guard: the candidate hosts enter the
  // composed allowlist at the next recreate, so the ceiling-blind
  // projection must count them BEFORE the write. Over budget -> 409
  // shared_provider_rule_budget_exceeded, the stored set unchanged; a
  // fitting set is accepted.
  it('PUT over the rule budget -> 409 shared_provider_rule_budget_exceeded, stored set unchanged; a fitting set is accepted', async () => {
    const { app, registry, agentA } = await setupWithRegistry();
    try {
      const owner = withSession(app, OWNER);
      // A first attach inside the budget — the stored set this test then
      // proves unchanged after the over-budget refusal.
      const first = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['any-harness'] },
      });
      expect(first.statusCode).toBe(200);
      // 505 fresh hosts push the projection over MAX_RULES (512): the
      // ccbox baseline is 14, + 1 attached provider host = 15, + 505
      // candidate hosts = 520 distinct (host, port) rules.
      await registry.insertSharedProvider({
        providerName: 'budget-buster',
        displayName: 'Budget buster',
        harness: null,
        hosts: Array.from({ length: 505 }, (_, i) => `h${i}.example.com`),
        envVar: 'OPENAI_API_KEY',
        createdBy: 'admin-sub',
      });
      const over = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['budget-buster'] },
      });
      expect(over.statusCode).toBe(409);
      expectErrorBody(over.json(), 'shared_provider_rule_budget_exceeded');
      // The stored set is unchanged (the guard runs before the write).
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);
      // A fitting set is still accepted after the refusal. `ccbox-only`
      // supplies ANTHROPIC_AUTH_TOKEN, which the ccbox platform provider
      // already supplies — #342 refuses that attachment, so this case uses
      // a provider whose variable does not collide on ccbox.
      await registry.insertSharedProvider({
        providerName: 'budget-fit',
        displayName: 'Budget fit',
        harness: null,
        hosts: ['fit.example.com'],
        envVar: 'OPENAI_API_KEY',
        createdBy: 'admin-sub',
      });
      const fit = await owner({
        method: 'PUT',
        url: url(agentA.id),
        payload: { providerNames: ['budget-fit'] },
      });
      expect(fit.statusCode).toBe(200);
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['budget-fit']);
    } finally {
      await app.close();
    }
  });
});

// #179 — per-agent lifecycle/config serialization at the route layer:
// the DELETE and config PUT spans hold the keyed mutex; a contended op
// answers 409 agent_busy with the shipped body; the in-lock row re-check
// answers 404 with zero side effects when the row vanished mid-wait.
describe('per-agent operation serialization (#179)', () => {
  // T7 (spec case 5): DELETE while a config PUT is in flight -> one 409,
  // no partial write, no runtime.remove from the loser. With
  // cancel-on-timeout (fix round 1) the 409ed DELETE's queued fn is
  // CANCELLED — the wait bound refuses the mutation outright instead of
  // deferring it (agent-lock.ts): the delete never runs, so a retried
  // DELETE succeeds (the row is still there).
  it('DELETE while a config PUT holds the lock -> 409 agent_busy, no partial write', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const gate = deferred();
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      await realApply(agent, rules);
      await gate.promise;
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, lockWaitMs: 200 },
    });
    let putPromise!: Promise<LightMyRequestResponse>;
    try {
      putPromise = withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      await vi.waitFor(async () => {
        expect(runtime.calls.some((c) => c.op === 'applyNetworkPolicy')).toBe(true);
      });
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}?deleteData=true`,
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'agent_busy');
      // The loser never touched the runtime or the row.
      expect(runtime.calls.some((c) => c.op === 'remove')).toBe(false);
      // The winner's config write is complete (not half of A/B).
      const config = await store.getConfig(agentA.id);
      expect(config.allowedHosts).toEqual(['example.com']);
      // Release; the PUT completes. The 409ed DELETE's fn was CANCELLED
      // (cancel-on-timeout) — the row is still there, the delete never
      // ran, and the retried DELETE therefore succeeds: a 409 means
      // "refused", not "deferred".
      gate.resolve();
      const putRes = await putPromise;
      expect(putRes.statusCode).toBe(200);
      // Flush so the cancelled tail's slot has settled before the retry.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(await store.getAgentWithShares(agentA.id)).toBeDefined();
      const retry = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}?deleteData=true`,
      });
      expect(retry.statusCode).toBe(204);
      expect(await store.getAgentWithShares(agentA.id)).toBeUndefined();
    } finally {
      // Never leave the gate pending: an unresolved holder would keep the
      // shared-key lock tail queued past this test (the fixture ids are
      await putPromise.catch(() => undefined);
      await app.close();
    }
  });

  // T9 (spec case 7, route half): the DELETE span's in-lock re-check —
  // the row vanished between the auth read and the lock -> 404 with ZERO
  // volume/runtime side effects.
  it('DELETE with the row vanished in-lock -> 404, no volume step, no 204', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    // Hook the re-check's own read: the DELETE span's in-lock
    // getAgentWithShares (its SECOND call — the first is the pre-lock
    // auth read) reports the row gone, exactly what a concurrent
    // delete's commit produces between the auth read and the lock.
    const realGet = store.getAgentWithShares.bind(store);
    let reads = 0;
    store.getAgentWithShares = async (id: string) => {
      reads += 1;
      return reads >= 2 ? undefined : realGet(id);
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, lockWaitMs: 200 },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}?deleteData=true`,
      });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
      expect(volumes.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // T9b: the same in-lock vanish on the config PUT -> 404, nothing written.
  it('config PUT with the row vanished in-lock -> 404, nothing written', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const runtime = createFakeAgentRuntime();
    // Hook the re-check's own read: the PUT span's in-lock
    // getAgentWithShares (its SECOND call — the first is the pre-lock
    // auth read) reports the row gone, exactly what a concurrent
    // delete's commit produces between the auth read and the lock.
    const realGet = store.getAgentWithShares.bind(store);
    let reads = 0;
    store.getAgentWithShares = async (id: string) => {
      reads += 1;
      return reads >= 2 ? undefined : realGet(id);
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, lockWaitMs: 200 },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      // The in-lock re-check (not the pre-lock auth read, which saw the
      // row) answers 404 before anything is composed, written or applied.
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
      expect(runtime.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // T8 (spec case 6): two overlapping PUTs — the second queues; the LAST
  // applied rules equal the composition of the final row.
  it('two overlapping config PUTs serialize; the last applied matches the final row', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const gate = deferred();
    let firstArrived = false;
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const realApply = runtime.applyNetworkPolicy.bind(runtime);
    runtime.applyNetworkPolicy = async (agent, rules) => {
      if (!firstArrived) {
        firstArrived = true;
        await gate.promise;
      }
      await realApply(agent, rules);
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, lockWaitMs: 5_000 },
    });
    let putA!: Promise<LightMyRequestResponse>;
    let putB!: Promise<LightMyRequestResponse>;
    try {
      putA = withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['a.example.com'], env: {} },
      });
      await vi.waitFor(() => expect(firstArrived).toBe(true));
      putB = withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['b.example.com'], env: {} },
      });
      gate.resolve();
      const [resA, resB] = await Promise.all([putA, putB]);
      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
      // B's apply strictly follows A's (no interleave).
      const aIdx = applies.findIndex((c) =>
        (c.rules ?? []).some((r) => r.host === 'a.example.com'),
      );
      const bIdx = applies.findIndex((c) =>
        (c.rules ?? []).some((r) => r.host === 'b.example.com'),
      );
      expect(aIdx).toBeGreaterThanOrEqual(0);
      expect(bIdx).toBeGreaterThan(aIdx);
      // The last applied set matches the final row's hosts.
      const lastRules = applies[applies.length - 1]?.rules ?? [];
      expect(lastRules.some((r) => r.host === 'b.example.com')).toBe(true);
      const config = await store.getConfig(agentA.id);
      expect(config.allowedHosts).toEqual(['b.example.com']);
    } finally {
      // Same leak-proofing as T7: never leave the holder or the queued
      // PUTs unresolved past this test (shared module-stable fixture key).
      gate.resolve();
      await Promise.all([putA, putB]).catch(() => undefined);
      await app.close();
    }
  });
});

// #180 — start/recreate self-heal: a rollout cut between the create row
// commit and the PVC provision left a row whose claim can never bind; the
// next start/recreate re-provisions the agent's OWN claim (create-path
// size derivation) before the runtime call. Shared claims are NEVER
// re-provisioned here (#214/#92-registry invariant).
describe('#180 start/recreate PVC self-heal', () => {
  /** The seeded agent A's own claim name (agentVolumeName shape). */
  const AGENT_CLAIM = 'agent-a0000000-0000-4000-8000-000000000001';

  /** #366 — a recorded offering release with its own volume size. */
  function offeringFixture(volumeSize = '7Gi'): AgentOfferingRelease {
    return {
      id: 'example-offering',
      version: '1.0.0',
      source: { source: 'unverified', sha256: 'a'.repeat(64) },
      image: `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0-9@sha256:${'b'.repeat(64)}`,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      skillRevisions: [],
      runtime: {
        cpu: '1',
        memory: '2Gi',
        volumeSize,
        interface: { primary: 'terminal', supported: ['terminal'] },
      },
      policyBaseline: {
        version: 1,
        filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox'] },
        landlock: { compatibility: 'hard_requirement' },
        networkPolicies: {},
      },
    };
  }

  async function setup(opts?: {
    missingAgentPvc?: boolean;
    failGetPvc?: boolean;
    failProvision?: boolean;
    failProvisionCode?: AgentVolumeErrorCode;
    failProvisionStatus?: number;
    harnessVolumeSize?: string | null;
    sharedMode?: boolean;
  }) {
    const store = createMemoryAgentStore();
    let agentA: Agent;
    if (opts?.sharedMode === true) {
      agentA = await store.createAgent({
        id: 'a0000000-0000-4000-8000-000000000001',
        name: 'shared-agent',
        description: '',
        ownerSub: OWNER.sub,
        harness: 'ccbox',
        storageMode: 'shared',
        volumeName: AGENT_CLAIM,
        sharedVolumeName: 'team-data',
      });
    } else {
      agentA = (await seedAgentFixture(store)).agentA;
    }
    const volumes = createFakeAgentVolumes({
      missingAgentPvc: opts?.missingAgentPvc,
      failGetPvc: opts?.failGetPvc,
      failProvision: opts?.failProvision,
      failProvisionCode: opts?.failProvisionCode,
      failProvisionStatus: opts?.failProvisionStatus,
    });
    const runtime = createFakeAgentRuntime();
    // The per-harness catalog row: the create-path size source. Seeded
    // rows carry volumeSize null (helpers/harnesses.ts) — updateHarness
    // pins the admin-validated override the case needs.
    const harnessStore = createMemoryHarnessStore();
    if (opts?.harnessVolumeSize !== undefined) {
      await harnessStore.updateHarness('ccbox', { volumeSize: opts.harnessVolumeSize });
    }
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, harnessStore },
    });
    return { app, store, volumes, runtime, agentA, harnessStore };
  }

  it('happy: start heals a missing PVC with the catalog volume_size', async () => {
    const { app, volumes, runtime, agentA } = await setup({
      missingAgentPvc: true,
      harnessVolumeSize: '20Gi',
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.provisionCalls).toEqual([
        { agentId: agentA.id, volumeName: AGENT_CLAIM, size: '20Gi' },
      ]);
      expect(runtime.calls.some((c) => c.op === 'requestStart' && c.agentId === agentA.id)).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  // #366 — the recorded release pins the volume size; the catalog row is the
  // fallback for an agent created the old way only.
  it('happy: an offering agent heals with the RECORDED volume size, not the catalog row', async () => {
    const { app, store, volumes, runtime } = await setup({
      missingAgentPvc: true,
      harnessVolumeSize: '20Gi',
    });
    const id = 'c0000000-0000-4000-8000-000000000003';
    const agent = await store.createAgent({
      id,
      name: 'offering-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${id}`,
      sharedVolumeName: null,
      offering: offeringFixture('7Gi'),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agent.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.provisionCalls).toEqual([
        { agentId: agent.id, volumeName: `agent-${id}`, size: '7Gi' },
      ]);
      expect(runtime.calls.some((c) => c.op === 'requestStart' && c.agentId === agent.id)).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  // #366 — an offering agent NEVER falls back to the catalog volume size: a
  // missing or invalid recorded runtime is the typed sanitized refusal before
  // any PVC call (create/recreate would refuse it later at composition too).
  it('an offering agent with a missing/invalid recorded size is refused before provisioning', async () => {
    const { app, store, volumes, runtime } = await setup({
      missingAgentPvc: true,
      harnessVolumeSize: '20Gi',
    });
    const corruptions: Array<{ id: string; runtime: unknown }> = [
      {
        id: 'd0000000-0000-4000-8000-000000000004',
        runtime: {
          cpu: '1',
          memory: '2Gi',
          interface: { primary: 'terminal', supported: ['terminal'] },
        },
      },
      {
        id: 'e0000000-0000-4000-8000-000000000005',
        runtime: {
          cpu: '1',
          memory: '2Gi',
          volumeSize: '7GB',
          interface: { primary: 'terminal', supported: ['terminal'] },
        },
      },
      // A whole-column JSON null (jsonb 'null', not SQL NULL): the store read
      // passes it through and the route refuses it typed, never a 500.
      { id: 'f0000000-0000-4000-8000-000000000006', runtime: null },
    ];
    try {
      for (const corruption of corruptions) {
        const offering = offeringFixture();
        offering.runtime = corruption.runtime as unknown as AgentOfferingRelease['runtime'];
        const agent = await store.createAgent({
          id: corruption.id,
          name: `offering-${corruption.id.slice(-1)}`,
          description: '',
          ownerSub: OWNER.sub,
          harness: 'ccbox',
          storageMode: 'private',
          volumeName: `agent-${corruption.id}`,
          sharedVolumeName: null,
          offering,
        });
        const res = await withSession(
          app,
          OWNER,
        )({
          method: 'POST',
          url: `/api/agents/${agent.id}/start`,
        });
        expect(res.statusCode).toBe(502);
        expectErrorBody(res.json(), 'agent_runtime_failed');
      }
      // No catalog fallback, no PVC call, no runtime start.
      expect(volumes.calls).toEqual([]);
      expect(volumes.provisionCalls).toEqual([]);
      expect(runtime.calls.some((c) => c.op === 'start')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('edge: an existing PVC never provisions (the pre-#180 tripwire)', async () => {
    const { app, volumes, runtime, agentA } = await setup();
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.calls).toEqual([]);
      expect(volumes.provisionCalls).toEqual([]);
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('edge: a shared-mode agent never provisions its shared claim', async () => {
    const { app, volumes, runtime, agentA } = await setup({
      missingAgentPvc: true, // BOTH claims absent from the fake registry
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      // Only the agent's OWN claim was provisioned — `team-data` (the
      // shared claim, absent from the fake's map) is never named.
      expect(volumes.provisionCalls).toEqual([{ agentId: agentA.id, volumeName: AGENT_CLAIM }]);
      expect(JSON.stringify(volumes.provisionCalls)).not.toContain('team-data');
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('failure: PVC lookup fails -> 500 internal, no runtime start', async () => {
    const { app, volumes, runtime, agentA } = await setup({ failGetPvc: true });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      expect(volumes.calls).toEqual([]);
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('failure: a heal failure is answered once while an onSend hook waits (#632)', async () => {
    const { app, runtime, agentA } = await setup({ failGetPvc: true });
    try {
      let sent = 0;
      app.addHook('onSend', async (_request, _reply, payload) => {
        sent += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return payload;
      });
      for (const [action, op] of [
        ['start', 'requestStart'],
        ['recreate', 'requestRecreate'],
      ] as const) {
        sent = 0;
        const res = await withSession(
          app,
          OWNER,
        )({
          method: 'POST',
          url: `/api/agents/${agentA.id}/${action}`,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(res.statusCode, action).toBe(500);
        expectErrorBody(res.json(), 'internal');
        expect(sent, action).toBe(1);
        expect(
          runtime.calls.some((c) => c.op === op),
          action,
        ).toBe(false);
      }
    } finally {
      await app.close();
    }
  });

  it('failure: re-provision fails -> 502, the row is kept (no rollback)', async () => {
    const { app, store, volumes, runtime, agentA } = await setup({
      missingAgentPvc: true,
      failProvision: true,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'volume_provision_failed');
      // The anti-create-path pin: the row PREDATES this request, so a
      // failed re-provision rolls back NOTHING.
      expect((await store.listAllAgents()).some((a) => a.id === agentA.id)).toBe(true);
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision']);
      expect(runtime.calls.some((c) => c.op === 'requestStart')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('failure: quota rejection -> 507 storage_quota_exceeded, row kept', async () => {
    const { app, store, volumes, agentA } = await setup({
      missingAgentPvc: true,
      failProvision: true,
      failProvisionCode: 'quota_exceeded',
      failProvisionStatus: 403,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(507);
      expectErrorBody(res.json(), 'storage_quota_exceeded');
      expect((await store.listAllAgents()).some((a) => a.id === agentA.id)).toBe(true);
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision']);
    } finally {
      await app.close();
    }
  });

  it('edge: a 409 create_failed is treated as healed-by-racer -> 200', async () => {
    const { app, volumes, runtime, agentA } = await setup({
      missingAgentPvc: true,
      failProvision: true,
      failProvisionCode: 'create_failed',
      failProvisionStatus: 409,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision']);
      expect(runtime.calls.some((c) => c.op === 'requestStart' && c.agentId === agentA.id)).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  it('edge: a null catalog volume_size falls back (size undefined = AGENT_VOLUME_SIZE inside provision)', async () => {
    const { app, volumes, agentA } = await setup({
      missingAgentPvc: true,
      harnessVolumeSize: null,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.provisionCalls).toEqual([{ agentId: agentA.id, volumeName: AGENT_CLAIM }]);
    } finally {
      await app.close();
    }
  });

  it('happy: recreate heals too', async () => {
    const { app, volumes, runtime, agentA } = await setup({
      missingAgentPvc: true,
      harnessVolumeSize: '20Gi',
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/recreate`,
      });
      expect(res.statusCode).toBe(200);
      expect(volumes.provisionCalls).toEqual([
        { agentId: agentA.id, volumeName: AGENT_CLAIM, size: '20Gi' },
      ]);
      expect(runtime.calls.some((c) => c.op === 'requestRecreate')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('ordering: the running-cap refusal answers before ANY volume call', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    // The owner already has one running agent; the cap is 1.
    const runningId = 'c0000000-0000-4000-8000-000000000003';
    const running = await store.createAgent({
      id: runningId,
      name: 'running-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${runningId}`,
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({
      lifecycleStates: agentLifecycleStates([{ agent: running, status: 'running' }]),
    });
    const volumes = createFakeAgentVolumes({ missingAgentPvc: true });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime, quotas },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/recreate`,
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'running_limit_reached');
      // A capped refusal must stay zero-volume (the ensure runs AFTER the
      // cap block).
      expect(volumes.calls).toEqual([]);
      expect(volumes.provisionCalls).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

// #194 — every agent write route emits exactly one structured `audit` line
// on success, with the target fields and no payload; a refusal emits none.
describe('#194 audit lines', () => {
  function capture(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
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
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((line) => line.msg === 'audit'),
    };
  }

  it('the lifecycle and management routes each emit one audit line with the expected fields', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        harnessStore: createMemoryHarnessStore(),
        // The #92 registry the shared-providers PUT needs (unwired = 503).
        sharedRegistry: createMemorySharedRegistryStore(),
        // #224 — the delete's provider-name load (the count proves it ran).
        listCredentialProviderNames: async () => ['prov-1', 'prov-2'],
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const owner = withSession(app, OWNER);

      const created = await owner({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'new-agent', harness: 'ccbox' },
      });
      expect(created.statusCode).toBe(201);
      const createdId = (created.json() as { id: string }).id;

      expect(
        (
          await owner({
            method: 'PATCH',
            url: `/api/agents/${agentA.id}`,
            payload: { name: 'renamed' },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await owner({
            method: 'PUT',
            url: `/api/agents/${agentA.id}/config`,
            payload: { allowedHosts: ['example.com'], env: {} },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await owner({
            method: 'PUT',
            url: `/api/agents/${agentA.id}/shares`,
            payload: { shares: [{ principalType: 'user', principal: 'shared-sub' }] },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await owner({
            method: 'PUT',
            url: `/api/agents/${agentA.id}/shared-providers`,
            payload: { providerNames: [] },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await owner({ method: 'POST', url: `/api/agents/${agentA.id}/start` })).statusCode,
      ).toBe(200);
      expect(
        (await owner({ method: 'POST', url: `/api/agents/${agentA.id}/stop` })).statusCode,
      ).toBe(200);
      expect(
        (await owner({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` })).statusCode,
      ).toBe(200);

      const pvcName = `agent-${randomUUID()}`;
      await store.recordKeptVolume({
        pvcName,
        ownerSub: OWNER.sub,
        agentId: randomUUID(),
        agentName: 'kept',
      });
      expect(
        (await owner({ method: 'DELETE', url: `/api/kept-volumes/${pvcName}` })).statusCode,
      ).toBe(204);

      expect(
        (await owner({ method: 'DELETE', url: `/api/agents/${agentA.id}?deleteData=true` }))
          .statusCode,
      ).toBe(204);

      const audit = lines();
      expect(audit).toHaveLength(10);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'agent.create',
        agentId: createdId,
        harness: 'ccbox',
      });
      expect(audit[1]).toMatchObject({
        audit: true,
        event: 'agent.update',
        agentId: agentA.id,
        fields: ['name'],
      });
      expect(audit[2]).toMatchObject({
        audit: true,
        event: 'agent.config',
        agentId: agentA.id,
        allowedHosts: 1,
      });
      // #263 — the success lines keep their exact field set: `outcome` rides
      // only the committed-then-502 lines.
      expect(audit[2]).not.toHaveProperty('outcome');
      expect(audit[3]).toMatchObject({
        audit: true,
        event: 'agent.shares',
        agentId: agentA.id,
        userShares: 1,
        groupShares: 0,
      });
      expect(audit[4]).toMatchObject({
        audit: true,
        event: 'agent.shared-providers',
        agentId: agentA.id,
        count: 0,
      });
      expect(audit[5]).toMatchObject({
        audit: true,
        event: 'agent.start',
        agentId: agentA.id,
        status: 'starting',
      });
      expect(audit[6]).toMatchObject({
        audit: true,
        event: 'agent.stop',
        agentId: agentA.id,
        status: 'stopping',
      });
      // #372 — the recreate line carries the committed generation.
      expect(audit[7]).toMatchObject({
        audit: true,
        event: 'agent.recreate',
        agentId: agentA.id,
        generation: agentA.generation + 1,
        status: 'starting',
      });
      expect(audit[7]).not.toHaveProperty('outcome');
      expect(audit[8]).toMatchObject({
        audit: true,
        event: 'volume.purge',
        pvcName,
        ownerSub: OWNER.sub,
      });
      expect(audit[9]).toMatchObject({
        audit: true,
        event: 'agent.delete',
        agentId: agentA.id,
        deleteData: true,
        credentialProviders: 2,
      });
      // The actor rides the gate's binding, not the call site.
      for (const line of audit) {
        expect(line).toMatchObject({ actor: OWNER.sub, actorName: OWNER.username });
      }
    } finally {
      await app.close();
    }
  });

  it('a refused mutation emits no audit line', async () => {
    const { stream, lines } = capture();
    const { app, agentA, agentB } = await setup({ logStream: stream });
    try {
      const owner = withSession(app, OWNER);
      // 400: an unknown PATCH key is refused at the boundary.
      const badPatch = await owner({
        method: 'PATCH',
        url: `/api/agents/${agentA.id}`,
        payload: { nope: 1 },
      });
      expect(badPatch.statusCode).toBe(400);
      // 404: agentB belongs to a stranger.
      const startB = await owner({ method: 'POST', url: `/api/agents/${agentB.id}/start` });
      expect(startB.statusCode).toBe(404);
      // 400: a wildcard host is refused before composing or writing, so the
      // config PUT's committed-then-502 line must not fire either.
      const wildcard = await owner({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['*.example.com'], env: {} },
      });
      expect(wildcard.statusCode).toBe(400);
      expect(lines()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // #263 — a mutation that commits and then answers 502 still emits its one
  // line, with the failure in `outcome`, after the commit and before the
  // error answer; a pre-commit 502 stays silent.
  it('a config apply failure emits one agent.config line with outcome live-apply-failed', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    // The applied baseline `seedAppliedConfig` establishes at :5811-5814.
    await store.replaceConfig(agentA.id, { allowedHosts: ['old.example.com'], env: {} });
    await store.markConfigApplied(agentA.id, agentA.generation, 1);
    const runtime = createFakeAgentRuntime({
      statusOf: 'running',
      failApplyNetworkPolicy: 'agent_runtime_failed',
      failCause: new Error('setPolicy denied'),
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com', 'api.example.com'], env: {} },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'agent_runtime_failed');
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'agent.config',
        agentId: agentA.id,
        allowedHosts: 2,
        outcome: 'live-apply-failed',
        actor: OWNER.sub,
        actorName: OWNER.username,
      });
      // Invariant 3: the committed count only — never the hosts array, the
      // env object or the request body.
      expect(audit[0]).not.toHaveProperty('env');
      expect(audit[0]).not.toHaveProperty('body');
    } finally {
      await app.close();
    }
  });

  it('a config PUT which fails composition before the commit emits no audit line', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({ statusOf: 'running' }),
        networkGlobalAllow: ['*'],
        // A cold ceiling read fails the composition BEFORE `replaceConfig`:
        // nothing committed, so the 502 is not an audit event.
        networkCeiling: {
          get: async () => {
            throw new Error('db down');
          },
          invalidate: () => {},
        },
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'agent_runtime_failed');
      expect(lines()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // #275 — a committed config PUT whose final read (the response body's
  // source) fails still emits its one success-shaped line, with the
  // committed count already in hand, and answers today's 500.
  it('a config PUT whose final read fails after the commit emits one agent.config line and keeps the 500', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const realGetConfig = store.getConfig.bind(store);
    // Call 1 is the pre-write `before` read; call 2 is the response read.
    vi.spyOn(store, 'getConfig')
      .mockImplementationOnce((id) => realGetConfig(id))
      .mockRejectedValueOnce(new Error('db down'));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com', 'api.example.com'], env: {} },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // The write committed: the row carries the request's hosts.
      expect((await realGetConfig(agentA.id)).allowedHosts).toEqual([
        'api.example.com',
        'example.com',
      ]);
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'agent.config',
        agentId: agentA.id,
        allowedHosts: 2,
        actor: OWNER.sub,
        actorName: OWNER.username,
      });
      // The success shape, not the committed-then-502 shape.
      expect(audit[0]).not.toHaveProperty('outcome');
    } finally {
      await app.close();
    }
  });

  // #275 review r1 — the running (applied) branch's re-read and conditional
  // stamp run after the commit too: a failed stamp emits the same single
  // success-shaped line with the committed count and keeps today's 500.
  it('a config PUT whose applied-branch stamp fails after the commit emits one agent.config line and keeps the 500', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    // The applied baseline: config_version 1, applied 1, restartRequired
    // false, so the route's successful live apply reaches the stamp.
    await store.replaceConfig(agentA.id, { allowedHosts: ['old.example.com'], env: {} });
    await store.markConfigApplied(agentA.id, agentA.generation, 1);
    vi.spyOn(store, 'markConfigApplied').mockRejectedValueOnce(new Error('db down'));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({ statusOf: 'running' }),
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com', 'api.example.com'], env: {} },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // The write committed before the stamp failed.
      expect((await store.getConfig(agentA.id)).allowedHosts).toEqual([
        'api.example.com',
        'example.com',
      ]);
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'agent.config',
        agentId: agentA.id,
        allowedHosts: 2,
        actor: OWNER.sub,
        actorName: OWNER.username,
      });
      expect(audit[0]).not.toHaveProperty('outcome');
    } finally {
      await app.close();
    }
  });

  // #275 review r1 — the guard starts after the commit: a throw from the
  // committing write itself is not an audit event.
  it('a config PUT whose replace fails before the commit emits no audit line', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    vi.spyOn(store, 'replaceConfig').mockRejectedValueOnce(new Error('db down'));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/config`,
        payload: { allowedHosts: ['example.com'], env: {} },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // Nothing committed.
      expect((await store.getConfig(agentA.id)).allowedHosts).toEqual([]);
      expect(lines()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // #275 — the shared-providers line follows the committed replace and
  // precedes the `config_version` bump, so a failed bump cannot pre-empt it;
  // the answer is today's 500.
  it('a shared-providers PUT whose bump fails after the commit emits one agent.shared-providers line and keeps the 500', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'any-harness',
      displayName: 'Any provider',
      harness: null,
      hosts: ['ocbox.example.com'],
      envVar: 'OPENCODE_API_KEY',
      createdBy: 'admin-sub',
    });
    vi.spyOn(store, 'bumpConfigVersion').mockRejectedValueOnce(new Error('db down'));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/shared-providers`,
        payload: { providerNames: ['any-harness'] },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // The replace committed before the bump failed.
      expect(registry.agentSharedProviders.get(agentA.id)).toEqual(['any-harness']);
      const audit = lines();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'agent.shared-providers',
        agentId: agentA.id,
        count: 1,
        actor: OWNER.sub,
        actorName: OWNER.username,
      });
      // Invariant 3: the count only — never the names or the request body.
      expect(audit[0]).not.toHaveProperty('providerNames');
      expect(audit[0]).not.toHaveProperty('body');
    } finally {
      await app.close();
    }
  });

  it('a shared-providers PUT whose replace fails before the commit emits no audit line', async () => {
    const { stream, lines } = capture();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'any-harness',
      displayName: 'Any provider',
      harness: null,
      hosts: ['ocbox.example.com'],
      envVar: 'OPENCODE_API_KEY',
      createdBy: 'admin-sub',
    });
    vi.spyOn(registry, 'replaceAgentSharedProviders').mockRejectedValueOnce(new Error('db down'));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        sharedRegistry: registry,
      },
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/shared-providers`,
        payload: { providerNames: ['any-harness'] },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // Nothing committed.
      expect(registry.agentSharedProviders.get(agentA.id)).toBeUndefined();
      expect(lines()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // #372 — the audit line is the COMMITTED INTENT; the reconciler's retries
  // never audit. A vanished row (undefined intent) emits nothing.
  it.each([
    ['start', 'requestStartUndefined'],
    ['stop', 'requestStopUndefined'],
    ['recreate', 'requestRecreateUndefined'],
  ] as const)(
    'a %s whose intent write finds no row emits no audit line',
    async (segment, option) => {
      const { stream, lines } = capture();
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const app = await createApp({
        auth: await testAuthDeps(),
        agents: {
          store,
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime: createFakeAgentRuntime({ [option]: true }),
        },
        logger: buildLoggerOptions('info', stream),
      });
      try {
        const res = await withSession(
          app,
          OWNER,
        )({ method: 'POST', url: `/api/agents/${agentA.id}/${segment}` });
        expect(res.statusCode).toBe(404);
        expectErrorBody(res.json(), 'agent_not_found');
        expect(lines()).toEqual([]);
      } finally {
        await app.close();
      }
    },
  );
});

describe('#113 appPath is server-owned', () => {
  it('a failed harness read degrades to appPath null and keeps the 200', async () => {
    vi.spyOn(ctx.harnessStore, 'getHarness').mockRejectedValueOnce(new Error('db down'));
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    // The page's primary data route must survive a decorative read failure.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: ctx.agentA.id, appPath: null });
  });

  it('the detail route answers appPath null when the harness declares no exposure', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('appPath', null);
  });

  it('the detail route answers /apps/<id>/ when the row declares the pair', async () => {
    await ctx.harnessStore.updateHarness('ccbox', { exposedPort: 3000, serviceName: 'web' });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/agents/${ctx.agentA.id}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().appPath).toBe(`/apps/${ctx.agentA.id}/`);
  });

  it('the list route carries appPath only for a web-primary agent (#380)', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'web'],
      exposedPort: 3000,
      serviceName: 'web',
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { agents: Array<Record<string, unknown>> };
    const agent = body.agents.find((entry) => entry.id === ctx.agentA.id);
    expect(agent).toBeDefined();
    expect(agent).toMatchObject({ primaryInterface: 'web', appPath: `/apps/${ctx.agentA.id}/` });
  });

  it.each([
    ['PATCH', 'PATCH'],
    ['start', 'POST'],
    ['stop', 'POST'],
    ['recreate', 'POST'],
  ] as const)('%s omits appPath (the other five toAgentDetail sites)', async (action, method) => {
    await ctx.harnessStore.updateHarness('ccbox', { exposedPort: 3000, serviceName: 'web' });
    const url =
      action === 'PATCH'
        ? `/api/agents/${ctx.agentA.id}`
        : `/api/agents/${ctx.agentA.id}/${action}`;
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method,
      url,
      payload: action === 'PATCH' ? { description: 'renamed' } : {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('appPath');
  });
});

// #380 — the Agents home card's `Open` target, computed by the list route
// from the recorded offering primary or the harness catalog declaration; an
// unknown/read failure omits the field and keeps the 200.
describe('#380 list primaryInterface', () => {
  async function listAgents(): Promise<Array<Record<string, unknown>>> {
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { agents: Array<Record<string, unknown>> };
    return body.agents;
  }

  async function createOfferingAgent(primary: 'chat' | 'terminal' | 'web', webValid = true) {
    const offering: AgentOfferingRelease = {
      id: 'example-offering',
      version: '1.0.0',
      source: { source: 'unverified', sha256: 'a'.repeat(64) },
      image: `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0-9@sha256:${'b'.repeat(64)}`,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      skillRevisions: [],
      runtime: {
        cpu: '1',
        memory: '2Gi',
        volumeSize: '5Gi',
        interface: {
          primary,
          supported: [primary],
          ...(primary === 'web' && webValid
            ? { web: { serviceName: 'app', port: 8080 } as const }
            : {}),
        },
      },
      policyBaseline: {
        version: 1,
        filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox'] },
        landlock: { compatibility: 'hard_requirement' },
        networkPolicies: {},
      },
    };
    return ctx.store.createAgent({
      id: randomUUID(),
      name: `offering-${randomUUID()}`,
      description: 'recorded role',
      ownerSub: OWNER.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering,
    });
  }

  it('a chat-declared harness row yields primaryInterface chat', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['chat', 'terminal'],
      sessionCommand: ['omp'],
    });
    const rows = await listAgents();
    expect(rows.find((row) => row.id === ctx.agentA.id)).toMatchObject({
      primaryInterface: 'chat',
    });
  });

  it('a web-declared harness row yields web and the proxy path', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'web'],
      exposedPort: 3000,
      serviceName: 'web',
    });
    const rows = await listAgents();
    expect(rows.find((row) => row.id === ctx.agentA.id)).toMatchObject({
      primaryInterface: 'web',
      appPath: `/apps/${ctx.agentA.id}/`,
    });
  });

  it('a manual agent with no declaration yields terminal', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
    });
    const rows = await listAgents();
    expect(rows.find((row) => row.id === ctx.agentA.id)).toMatchObject({
      primaryInterface: 'terminal',
    });
    expect(rows.find((row) => row.id === ctx.agentA.id)).not.toHaveProperty('appPath');
  });

  it("an offering agent's recorded primary is projected when the harness row agrees", async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['chat', 'terminal'],
      sessionCommand: ['omp'],
    });
    const chatAgent = await createOfferingAgent('chat');
    const terminalAgent = await createOfferingAgent('terminal');
    const webAgent = await createOfferingAgent('web');
    const rows = await listAgents();
    expect(rows.find((row) => row.id === chatAgent.id)).toMatchObject({ primaryInterface: 'chat' });
    expect(rows.find((row) => row.id === terminalAgent.id)).toMatchObject({
      primaryInterface: 'terminal',
    });
    expect(rows.find((row) => row.id === webAgent.id)).toMatchObject({
      primaryInterface: 'web',
      appPath: `/apps/${webAgent.id}/`,
    });
  });

  it('a recorded chat primary whose harness row does not declare chat degrades to terminal', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
    });
    const chatAgent = await createOfferingAgent('chat');
    const rows = await listAgents();
    expect(rows.find((row) => row.id === chatAgent.id)).toMatchObject({
      primaryInterface: 'terminal',
    });
  });

  it('a recorded web primary whose pair does not validate degrades to terminal and omits appPath', async () => {
    const webAgent = await createOfferingAgent('web', false);
    const rows = await listAgents();
    const listed = rows.find((row) => row.id === webAgent.id);
    expect(listed).toMatchObject({ primaryInterface: 'terminal' });
    expect(listed).not.toHaveProperty('appPath');
  });

  it('a failed harness read omits primaryInterface/appPath and keeps the 200', async () => {
    vi.spyOn(ctx.harnessStore, 'getHarness').mockRejectedValueOnce(new Error('db down'));
    const rows = await listAgents();
    const listed = rows.find((row) => row.id === ctx.agentA.id);
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty('primaryInterface');
    expect(listed).not.toHaveProperty('appPath');
  });
});

// #374 — the idle-stop projection extras and the owner keep-running switch.
describe('idle stop (#374)', () => {
  async function setupWithQuotas(opts?: {
    logStream?: Writable;
    maxKeepRunningMinutes?: number;
  }): Promise<{
    app: FastifyInstance;
    store: MemoryAgentStore;
    runtime: ReturnType<typeof createFakeAgentRuntime>;
    quotas: MemoryQuotasStore;
    agentA: Agent;
  }> {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime();
    const quotas = createMemoryQuotasStore(
      opts?.maxKeepRunningMinutes === undefined
        ? undefined
        : { maxKeepRunningMinutes: opts.maxKeepRunningMinutes },
    );
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        quotas,
      },
      logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
    });
    return { app, store, runtime, quotas, agentA };
  }

  it('the owner turns the switch on, off, and the admin cap clamps the value', async () => {
    const { app, runtime, agentA } = await setupWithQuotas({ maxKeepRunningMinutes: 120 });
    try {
      const on = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 60 },
      });
      expect(on.statusCode).toBe(200);
      expect(on.json()).toEqual({
        keepRunningUntil: '2026-01-01T01:00:00.000Z',
        maxKeepRunningMinutes: 120,
      });
      expect(runtime.calls.filter((c) => c.op === 'requestKeepRunning')).toEqual([
        { op: 'requestKeepRunning', agentId: agentA.id, minutes: 60 },
      ]);

      // Over the cap: stored value is the cap, not the request.
      const clamped = await withSession(
        app,
        ADMIN,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 10_000 },
      });
      expect(clamped.statusCode).toBe(200);
      expect(runtime.calls.filter((c) => c.op === 'requestKeepRunning').at(-1)?.minutes).toBe(120);

      // 0 turns it off (null expiry).
      const off = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 0 },
      });
      expect(off.statusCode).toBe(200);
      expect(off.json()).toEqual({ keepRunningUntil: null, maxKeepRunningMinutes: 120 });
    } finally {
      await app.close();
    }
  });

  it('the keep-running switch carries the lifecycle 10/60 s rate limit (fix r1)', async () => {
    const { app, agentA } = await setupWithQuotas();
    try {
      const put = () =>
        withSession(
          app,
          OWNER,
        )({
          method: 'PUT',
          url: `/api/agents/${agentA.id}/keep-running`,
          payload: { minutes: 0 },
        });
      for (let i = 0; i < 10; i++) {
        expect((await put()).statusCode, `request ${i}`).toBe(200);
      }
      const over = await put();
      expect(over.statusCode).toBe(429);
      expectErrorBody(over.json(), 'rate_limited');
      expect(over.headers['retry-after']).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('a shared user gets 403 agent_owner_required and a stranger 404', async () => {
    const { app, agentA } = await setupWithQuotas();
    try {
      const shared = await withSession(
        app,
        SHARED_USER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 30 },
      });
      expect(shared.statusCode).toBe(403);
      expectErrorBody(shared.json(), 'agent_owner_required');
      const stranger = await withSession(
        app,
        STRANGER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 30 },
      });
      expect(stranger.statusCode).toBe(404);
      expectErrorBody(stranger.json(), 'agent_not_found');
    } finally {
      await app.close();
    }
  });

  it('refuses a bad body (400) before writing', async () => {
    const { app, runtime, agentA } = await setupWithQuotas();
    try {
      for (const [payload, code] of [
        [{ minutes: 'soon' }, 'invalid_minutes'],
        [{ minutes: -1 }, 'invalid_minutes'],
        [{ minutes: 10, extra: true }, 'invalid_body'],
        [{}, 'invalid_minutes'],
      ] as const) {
        const res = await withSession(
          app,
          OWNER,
        )({
          method: 'PUT',
          url: `/api/agents/${agentA.id}/keep-running`,
          payload,
        });
        expect(res.statusCode).toBe(400);
        expectErrorBody(res.json(), code);
      }
      expect(runtime.calls.filter((c) => c.op === 'requestKeepRunning')).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('a 0 admin cap forbids the switch (403) and audits nothing', async () => {
    const { app, runtime, agentA } = await setupWithQuotas({ maxKeepRunningMinutes: 0 });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 30 },
      });
      expect(res.statusCode).toBe(403);
      expectErrorBody(res.json(), 'keep_running_forbidden');
      expect(runtime.calls.filter((c) => c.op === 'requestKeepRunning')).toEqual([]);
      // 0 (off) is still accepted at a 0 cap: only turning it ON is forbidden.
      const off = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 0 },
      });
      expect(off.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('audits one agent.keep-running line with the effective minutes', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const { app, agentA } = await setupWithQuotas({
      logStream: stream,
      maxKeepRunningMinutes: 120,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${agentA.id}/keep-running`,
        payload: { minutes: 10_000 },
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
        event: 'agent.keep-running',
        agentId: agentA.id,
        minutes: 120,
        enabled: true,
      });
    } finally {
      await app.close();
    }
  });

  it('list and get carry the idle-stop extras; idleStopAt is null while stopped', async () => {
    const { app, runtime, agentA } = await setupWithQuotas();
    try {
      const deadline = '2026-01-01T00:30:00.000Z';
      const until = '2026-01-01T02:00:00.000Z';
      const running = {
        ...lifecycleStateFor(agentA, 'running'),
        idleStopAt: deadline,
        keepRunningUntil: until,
      };
      runtime.setLifecycleStates(new Map([[agentA.id, running]]));

      const list = await withSession(app, OWNER)({ method: 'GET', url: '/api/agents' });
      expect(list.statusCode).toBe(200);
      const listed = must(
        (list.json() as { agents: Array<Record<string, unknown>> }).agents.find(
          (a) => a.id === agentA.id,
        ),
        'agentA is listed',
      );
      expect(listed).toMatchObject({
        stopReason: null,
        idleStopAt: deadline,
        keepRunningUntil: until,
      });

      const detail = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        stopReason: null,
        idleStopAt: deadline,
        keepRunningUntil: until,
      });

      // A stale deadline on a stopped row never rides the wire; the idle
      // reason does.
      const stopped = {
        ...lifecycleStateFor(agentA, 'off'),
        stopReason: 'idle' as const,
        idleStopAt: deadline,
        keepRunningUntil: until,
      };
      runtime.setLifecycleStates(new Map([[agentA.id, stopped]]));
      const slept = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
      });
      expect(slept.json()).toMatchObject({
        status: 'off',
        stopReason: 'idle',
        idleStopAt: null,
        keepRunningUntil: until,
      });
    } finally {
      await app.close();
    }
  });

  it('a degraded list read keeps its 200, the status error and no extras', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ lifecycleStatesThrows: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(app, OWNER)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      const listed = must(
        (res.json() as { agents: Array<Record<string, unknown>> }).agents.find(
          (a) => a.id === agentA.id,
        ),
        'agentA is listed',
      );
      expect(listed.status).toBe('error');
      expect(listed).not.toHaveProperty('stopReason');
      expect(listed).not.toHaveProperty('idleStopAt');
      expect(listed).not.toHaveProperty('keepRunningUntil');
    } finally {
      await app.close();
    }
  });
});

describe('manual start setup gate (#369)', () => {
  // #369 r2 — a manual start of an offering agent whose required connection
  // has no credential is refused with the typed 409 and the missing entries
  // (names/kinds only), before the runtime is touched.
  it('manual start refuses an incomplete offering setup with 409 setup_incomplete', async () => {
    const store = createMemoryAgentStore();
    const offering = {
      connections: [
        {
          id: 'gitlab',
          kind: 'tool',
          source: 'user',
          required: true,
          description: 'GitLab token',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes: createFakeAgentVolumes(), limits: NO_AGENT_LIMIT, runtime },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(409);
      const body = res.json() as {
        error: { code: string; message: string };
        missing: unknown[];
      };
      expect(body.error.code).toBe('setup_incomplete');
      expect(body.missing).toEqual([{ kind: 'connection', name: 'gitlab' }]);
      expect(runtime.calls.filter((call) => call.op === 'start')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  // #454 — the manual start gate uses the same resolver as provisioning: a
  // registration with explicit bindings is not matched by its instance name,
  // so the offering's `org-gitlab` requirement stays an unresolved binding.
  it('manual start treats a binding-enabled registration as unresolved by its instance name (#454)', async () => {
    const store = createMemoryAgentStore();
    const offering = {
      connections: [
        {
          id: 'gitlab',
          kind: 'tool',
          source: 'organization',
          required: true,
          bindingRef: 'org-gitlab',
          description: 'GitLab token',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'org-gitlab',
      displayName: 'GitLab (bound)',
      harness: null,
      hosts: [],
      envVar: 'ORG_GITLAB_TOKEN',
      createdBy: 'admin',
      bindingRefs: ['gitlab-token'],
    });
    const runtime = createFakeAgentRuntime();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        sharedRegistry: registry,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(409);
      const body = res.json() as { error: { code: string }; missing: unknown[] };
      expect(body.error.code).toBe('setup_incomplete');
      expect(body.missing).toEqual([
        { kind: 'shared-provider', name: 'org-gitlab', bindingRef: 'org-gitlab' },
      ]);
      expect(runtime.calls.filter((call) => call.op === 'start')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  // #369 r2 — a recoverable typed start failure is exactly what a retry
  // fixes, so it never blocks the manual start.
  it('manual start is allowed when the only setup entry is a typed start error', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    await store.setOfferingStartError(agentA.id, 'agent_runtime_failed');
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({ startStatus: 'running' }),
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  // #368 r2 — a pending skill delivery keeps its typed error through a
  // manual Start, and the start does not report the agent as running; only
  // the channel's confirmation clears it.
  it('manual start reports starting for an unconfirmed skill with no error row', async () => {
    const store = createMemoryAgentStore();
    const offering = {
      skillRevisions: [
        {
          id: 'demo',
          version: '1.0.0',
          repository: 'https://github.com/example-org/skills',
          revision: 'b'.repeat(40),
          directory: 'skills/demo',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({ startStatus: 'running' }),
        skillInstalls: { listConfirmed: async () => new Map() },
      },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('starting');
    await app.close();
  });

  it('manual start reports running once the generation is confirmed', async () => {
    const store = createMemoryAgentStore();
    const revision = 'b'.repeat(40);
    const offering = {
      skillRevisions: [
        {
          id: 'demo',
          version: '1.0.0',
          repository: 'https://github.com/example-org/skills',
          revision,
          directory: 'skills/demo',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime({ startStatus: 'running' }),
        skillInstalls: { listConfirmed: async () => new Map([['demo', revision]]) },
      },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('running');
    await app.close();
  });

  it('a typed skill failure written during the start survives and keeps starting', async () => {
    const store = createMemoryAgentStore();
    const offering = {
      skillRevisions: [
        {
          id: 'demo',
          version: '1.0.0',
          repository: 'https://github.com/example-org/skills',
          revision: 'b'.repeat(40),
          directory: 'skills/demo',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    // #372 — the route writes the durable intent; the concurrent failure is
    // what the channel writes after the intent read.
    const runtime = createFakeAgentRuntime({ startStatus: 'running' });
    runtime.requestStart = async () => {
      await store.setOfferingStartError(agentA.id, 'skill_install_failed');
      return 'running';
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
        skillInstalls: { listConfirmed: async () => new Map([['demo', 'b'.repeat(40)]]) },
      },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('starting');
    const after = await store.getAgentWithShares(agentA.id);
    expect(after?.agent.offeringStartError).toBe('skill_install_failed');
    await app.close();
  });

  it('manual start keeps a pending skill error and reports starting', async () => {
    const store = createMemoryAgentStore();
    const offering = {
      skillRevisions: [
        {
          id: 'demo',
          version: '1.0.0',
          repository: 'https://github.com/example-org/skills',
          revision: 'b'.repeat(40),
          directory: 'skills/demo',
        },
      ],
    } as unknown as AgentOfferingRelease;
    const { agentA } = await seedAgentFixture(store, offering);
    await store.setOfferingStartError(agentA.id, 'skill_install_failed');
    const runtime = createFakeAgentRuntime({ startStatus: 'running' });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/start` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('starting');
    const after = await store.getAgentWithShares(agentA.id);
    expect(after?.agent.offeringStartError).toBe('skill_install_failed');
    await app.close();
  });

  it('recreate on a row deleted out of band -> 404 agent_not_found', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    // #372 — the recreate route commits the intent; a vanished row is the
    // runtime's undefined answer.
    const runtime = createFakeAgentRuntime({ requestRecreateUndefined: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: { store, volumes, limits: NO_AGENT_LIMIT, runtime },
    });
    const res = await withSession(
      app,
      OWNER,
    )({ method: 'POST', url: `/api/agents/${agentA.id}/recreate` });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
    await app.close();
  });
});

// #135 — the owner/admin exact username lookup (never a directory) and the
// display-name decoration of principals the caller can already read.
describe('username lookup + display names (#135)', () => {
  const ALICE = { sub: 'alice-sub', username: 'alice' };
  const BOB = { sub: 'bob-sub', username: 'bob' };

  interface LookupCtx {
    app: FastifyInstance;
    store: MemoryAgentStore;
    users: FakeUserDirectory;
    agentA: Agent;
    agentB: Agent;
  }

  async function setupLookup(
    opts: {
      seed?: readonly { sub: string; username: string }[];
      withUsers?: boolean;
      logStream?: Writable;
    } = {},
  ): Promise<LookupCtx> {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const users = createFakeUserDirectory(opts.seed);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        ...(opts.withUsers === false ? {} : { users }),
      },
      logger: opts.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
    });
    return { app, store, users, agentA, agentB };
  }

  function lookupUrl(id: string, username?: string): string {
    return username === undefined
      ? `/api/agents/${id}/user-lookup`
      : `/api/agents/${id}/user-lookup?username=${encodeURIComponent(username)}`;
  }

  function captureLog(): { records: Record<string, unknown>[]; stream: Writable } {
    const records: Record<string, unknown>[] = [];
    let partial = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });
    return { records, stream };
  }

  it('R1 owner exact match: 200 {sub, username}, no-store, the trimmed value is the query', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sub: ALICE.sub, username: 'alice' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(c.users.byUsernameCalls).toEqual(['alice']);
    } finally {
      await c.app.close();
    }
  });

  it('R2 the query value is trimmed before the exact match', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${c.agentA.id}/user-lookup?username=%20alice%20`,
      });
      expect(res.statusCode).toBe(200);
      expect(c.users.byUsernameCalls).toEqual(['alice']);
    } finally {
      await c.app.close();
    }
  });

  it('R3 prefix, wildcard and empty are non-matches: literal 404, no wrapping', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      for (const value of ['al', '%', 'alice*']) {
        const res = await withSession(
          c.app,
          OWNER,
        )({ method: 'GET', url: lookupUrl(c.agentA.id, value) });
        expect(res.statusCode).toBe(404);
        expectErrorBody(res.json(), 'user_not_found');
      }
      // The fake received each literal value: no wildcard/prefix rewriting.
      expect(c.users.byUsernameCalls).toEqual(['al', '%', 'alice*']);
      const empty = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, '') });
      expect(empty.statusCode).toBe(404);
      expectErrorBody(empty.json(), 'user_not_found');
      expect(c.users.byUsernameCalls).toEqual(['al', '%', 'alice*']);
    } finally {
      await c.app.close();
    }
  });

  it('R4 zero and two matches answer a byte-identical 404', async () => {
    const c = await setupLookup({
      seed: [ALICE, { sub: 'alice-sub-2', username: 'alice' }],
    });
    try {
      const none = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'nobody') });
      const ambiguous = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(none.statusCode).toBe(404);
      expect(ambiguous.statusCode).toBe(404);
      expect(ambiguous.body).toBe(none.body);
    } finally {
      await c.app.close();
    }
  });

  it('R5 matrix: owner/admin 200, shared 403, stranger 404, anonymous 401', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      for (const principal of [OWNER, ADMIN]) {
        const res = await withSession(
          c.app,
          principal,
        )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
        expect(res.statusCode).toBe(200);
      }
      for (const principal of [SHARED_USER, GROUP_MEMBER]) {
        const res = await withSession(
          c.app,
          principal,
        )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
        expect(res.statusCode).toBe(403);
        expectErrorBody(res.json(), 'agent_owner_required');
      }
      const stranger = await withSession(
        c.app,
        STRANGER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(stranger.statusCode).toBe(404);
      expectErrorBody(stranger.json(), 'agent_not_found');
      const anon = await c.app.inject({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(anon.statusCode).toBe(401);
    } finally {
      await c.app.close();
    }
  });

  it('R6 a stranger sees one identical 404 for existing, missing and malformed targets', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      const existing = await withSession(
        c.app,
        STRANGER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      const missing = await withSession(
        c.app,
        STRANGER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'nobody') });
      const missingAgent = await withSession(
        c.app,
        STRANGER,
      )({
        method: 'GET',
        url: lookupUrl('00000000-0000-4000-8000-000000000000', 'alice'),
      });
      expect(existing.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(missingAgent.statusCode).toBe(404);
      expect(missing.body).toBe(existing.body);
      expect(missingAgent.body).toBe(existing.body);
      expect(c.users.byUsernameCalls).toEqual([]);
    } finally {
      await c.app.close();
    }
  });

  it('R7 no users directory wired answers 503, never a misleading 404', async () => {
    const c = await setupLookup({ withUsers: false });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(res.statusCode).toBe(503);
      expectErrorBody(res.json(), 'user_lookup_unavailable');
    } finally {
      await c.app.close();
    }
  });

  it('R8 the 11th lookup in the window answers 429 rate_limited', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await withSession(
          c.app,
          OWNER,
        )({ method: 'GET', url: lookupUrl(c.agentA.id, 'nobody') });
        expect(res.statusCode).toBe(404);
      }
      const over = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(over.statusCode).toBe(429);
      expectErrorBody(over.json(), 'rate_limited');
    } finally {
      await c.app.close();
    }
  });

  it('R9 malformed queries are 400 for an owner, but auth answers first for a stranger', async () => {
    const c = await setupLookup({ seed: [ALICE] });
    try {
      const missing = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id) });
      expect(missing.statusCode).toBe(400);
      expectErrorBody(missing.json(), 'invalid_username');
      const repeated = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: `${lookupUrl(c.agentA.id)}?username=a&username=b` });
      expect(repeated.statusCode).toBe(400);
      expectErrorBody(repeated.json(), 'invalid_username');
      const tooLong = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'a'.repeat(256)) });
      expect(tooLong.statusCode).toBe(400);
      expectErrorBody(tooLong.json(), 'invalid_username');
      const control = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: `${lookupUrl(c.agentA.id)}?username=a%01b` });
      expect(control.statusCode).toBe(400);
      expectErrorBody(control.json(), 'invalid_username');
      expect(c.users.byUsernameCalls).toEqual([]);

      const strangerMalformed = await withSession(
        c.app,
        STRANGER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id) });
      expect(strangerMalformed.statusCode).toBe(404);
      expectErrorBody(strangerMalformed.json(), 'agent_not_found');
    } finally {
      await c.app.close();
    }
  });

  it('R10 the lookup writes no audit line', async () => {
    const { records, stream } = captureLog();
    const c = await setupLookup({ seed: [ALICE], logStream: stream });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: lookupUrl(c.agentA.id, 'alice') });
      expect(res.statusCode).toBe(200);
      expect(records.filter((r) => r.audit === true)).toEqual([]);
    } finally {
      await c.app.close();
    }
  });

  it('N1 the list resolves every owner sub in ONE batch and names known owners', async () => {
    const c = await setupLookup({
      seed: [
        { sub: OWNER.sub, username: 'owner' },
        { sub: STRANGER.sub, username: 'stranger' },
      ],
    });
    try {
      const res = await withSession(c.app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      expect(c.users.namesCalls).toHaveLength(1);
      expect(c.users.namesCalls[0]).toEqual([OWNER.sub, STRANGER.sub]);
      const body = res.json().agents;
      const a = body.find((x: { id: string }) => x.id === c.agentA.id);
      const b = body.find((x: { id: string }) => x.id === c.agentB.id);
      expect(a.ownerName).toBe('owner');
      expect(b.ownerName).toBe('stranger');
    } finally {
      await c.app.close();
    }
  });

  it('N1b an owner with no users row carries no ownerName (the UI falls back to the sub)', async () => {
    const c = await setupLookup({ seed: [{ sub: OWNER.sub, username: 'owner' }] });
    try {
      const res = await withSession(c.app, OWNER)({ method: 'GET', url: '/api/agents' });
      const a = res.json().agents.find((x: { id: string }) => x.id === c.agentA.id);
      expect(a.ownerName).toBe('owner');
      // agentB belongs to STRANGER (no row) and is invisible to OWNER; the
      // admin view is the one that would carry it.
      const admin = await withSession(c.app, ADMIN)({ method: 'GET', url: '/api/agents' });
      const b = admin.json().agents.find((x: { id: string }) => x.id === c.agentB.id);
      expect(b).not.toHaveProperty('ownerName');
    } finally {
      await c.app.close();
    }
  });

  it('N2 a failed names read degrades to name-less projections and keeps the 200', async () => {
    const { records, stream } = captureLog();
    const c = await setupLookup({
      seed: [{ sub: OWNER.sub, username: 'owner' }],
      logStream: stream,
    });
    c.users.failNames.value = true;
    try {
      const res = await withSession(c.app, OWNER)({ method: 'GET', url: '/api/agents' });
      expect(res.statusCode).toBe(200);
      for (const a of res.json().agents) {
        expect(a).not.toHaveProperty('ownerName');
      }
      expect(
        records.filter((r) => r.msg === 'display names: users read failed; omitting names'),
      ).toHaveLength(1);
    } finally {
      await c.app.close();
    }
  });

  it('N3 the detail names the owner and user shares only: one batch, no group, no grantedBy', async () => {
    const c = await setupLookup({
      seed: [
        { sub: OWNER.sub, username: 'owner' },
        { sub: SHARED_USER.sub, username: 'shared' },
      ],
    });
    try {
      await c.store.replaceShares(
        c.agentA.id,
        [
          { principalType: 'user', principal: SHARED_USER.sub },
          { principalType: 'user', principal: 'no-row-sub' },
          { principalType: 'group', principal: '/team-a' },
        ],
        OWNER.sub,
        OWNER.sub,
      );
      const res = await withSession(
        c.app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${c.agentA.id}` });
      expect(res.statusCode).toBe(200);
      // The store's own ordering is irrelevant: the set must be exactly the
      // owner plus the user principals (no group, no grantedBy).
      expect([...(c.users.namesCalls[0] ?? [])].sort()).toEqual(
        [OWNER.sub, SHARED_USER.sub, 'no-row-sub'].sort(),
      );
      const body = res.json();
      expect(body.ownerName).toBe('owner');
      const named = body.shares.find((s: { principal: string }) => s.principal === SHARED_USER.sub);
      const noRow = body.shares.find((s: { principal: string }) => s.principal === 'no-row-sub');
      const group = body.shares.find((s: { principal: string }) => s.principal === '/team-a');
      expect(named.principalName).toBe('shared');
      expect(noRow).not.toHaveProperty('principalName');
      expect(group).not.toHaveProperty('principalName');
    } finally {
      await c.app.close();
    }
  });

  it('N4 a stranger never reaches the name read', async () => {
    const c = await setupLookup({ seed: [{ sub: OWNER.sub, username: 'owner' }] });
    try {
      const res = await withSession(
        c.app,
        STRANGER,
      )({ method: 'GET', url: `/api/agents/${c.agentA.id}` });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
      expect(c.users.namesCalls).toEqual([]);
    } finally {
      await c.app.close();
    }
  });

  it('N5 the shares PUT decorates user principals and never a group', async () => {
    const c = await setupLookup({ seed: [BOB] });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${c.agentA.id}/shares`,
        payload: {
          shares: [
            { principalType: 'user', principal: BOB.sub },
            { principalType: 'group', principal: '/team-b' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const shares = res.json().shares;
      expect(shares.find((s: { principal: string }) => s.principal === BOB.sub).principalName).toBe(
        'bob',
      );
      expect(
        shares.find((s: { principal: string }) => s.principal === '/team-b'),
      ).not.toHaveProperty('principalName');
    } finally {
      await c.app.close();
    }
  });

  it('N6 the PATCH answer carries the same decoration as the detail', async () => {
    const c = await setupLookup({
      seed: [
        { sub: OWNER.sub, username: 'owner' },
        { sub: SHARED_USER.sub, username: 'shared' },
      ],
    });
    try {
      const res = await withSession(
        c.app,
        OWNER,
      )({
        method: 'PATCH',
        url: `/api/agents/${c.agentA.id}`,
        payload: { name: 'agent-a2' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ownerName).toBe('owner');
      expect(
        res.json().shares.find((s: { principal: string }) => s.principal === SHARED_USER.sub)
          .principalName,
      ).toBe('shared');
    } finally {
      await c.app.close();
    }
  });
});
