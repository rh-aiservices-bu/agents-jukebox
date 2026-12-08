// #87 — route tests for the credential relay over a memory credential
// store and a fake gateway (no database, no cluster). Exemplars:
// `agent-routes.test.ts` (six-principal matrix, CSRF pattern, unified
// error shape) and the scrubber discipline (no log call in `credentials/`
// may receive the body, the parsed fields or the value). The sentinel
// value below must never appear in any captured log line or response
// (invariant 3).
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type {
  Agent,
  Harness,
  HarnessCatalogEntry,
  HarnessProfileTemplate,
} from '@agents-jukebox/shared';
import { isChatCatalogDeclared, SESSION_CHANNEL_TOKEN_ENV } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentStore } from '../agents/store.js';
import type { AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { DEFAULT_PROVIDERS } from '../config.js';
import {
  credentialProviderName,
  generateCredentialProfile,
  regenerateCredentialProfile,
} from '../credentials/profiles.js';
import type { CredentialStore } from '../credentials/store.js';
import { takenEnvVars } from '../credentials/taken-env-vars.js';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type ProfileLive,
  ProviderProfileCategory,
} from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import type { NetworkCeilingProvider } from '../policy/network-ceiling.js';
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
import {
  createFakeCredentialGateway,
  createMemoryCredentialStore,
  type FakeCredentialGateway,
  type FakeCredentialGatewayOptions,
} from './helpers/credentials.js';
import { deferred } from './helpers/deferred.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';
import {
  createMemorySharedRegistryStore,
  type MemorySharedRegistryStore,
} from './helpers/shared-registry.js';

const ADMIN: SessionClaims = TEST_ADMIN;

// A value known only to the tests: no rejection message, log line or error
// body may ever carry it or a prefix (invariant 3).
const SENTINEL_VALUE = 'sk-relay-sentinel-9f8e7d6c5b4a';

const VALID_BODY = {
  name: 'my-key',
  envVar: 'OPENAI_API_KEY',
  hosts: ['maas.example.com'],
  value: SENTINEL_VALUE,
};

/** #343 — one distinct env var per credential name (a second credential may
 *  no longer reuse a variable taken on the same agent). */
function envVarFor(name: string): string {
  return `CRED_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/** #342 r3 — one live platform profile carrying `envVars`: the live-aware
 *  shared-provider read resolves provider instance → `type` → this profile. */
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

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

function credUrl(agent: Agent): string {
  return `/api/agents/${agent.id}/credentials`;
}

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
  };
}

interface Ctx {
  store: AgentStore;
  credStore: CredentialStore;
  gateway: FakeCredentialGateway;
  app: FastifyInstance;
  // #90 — the harness catalog the relay reads for a profile template.
  harnessStore: ReturnType<typeof createMemoryHarnessStore>;
  agentA: Agent;
  agentB: Agent;
  volumes: AgentVolumes & { calls: Array<{ op: string; volumeName: string; agentId?: string }> };
  // #176 — the delete route's runtime (a test defers `remove` to hold the
  // per-agent lock while a credential POST queues behind it).
  runtime: ReturnType<typeof createFakeAgentRuntime>;
}

async function setup(opts?: {
  gateway?: FakeCredentialGatewayOptions;
  logger?: boolean;
  logStream?: Writable;
  // #177 — an explicit ceiling state for the refusal/unavailable cases;
  // absent = the open ['*'] env fallback (existing tests unchanged).
  networkCeiling?: NetworkCeilingProvider;
  // #177 r1 — the env-fallback path with a NARROW fallback (no wired
  // provider: `resolveCeiling(undefined, fallback)`); only read when no
  // `networkCeiling` is given.
  networkGlobalAllowOnly?: readonly string[];
  // #184 — the per-agent credential cap; default 20 (the compiled-in
  // production default).
  credentialMaxPerAgent?: number;
  // #176 — the runtime the delete route drives, for the POST/DELETE race
  // cases (a test replaces `remove` with a deferred promise).
  runtime?: ReturnType<typeof createFakeAgentRuntime>;
  // #176 — a short lock bound for the queued-POST 409 case.
  lockWaitMs?: number;
  // #302 — the deployment's relayed-credential endpoint path per harness.
  endpointPathFor?: (harness: Harness) => string;
  // #334 — the configured platform provider per harness; absent = the
  // routes' DEFAULT_PROVIDERS default (a stock deployment).
  platformProviders?: Record<Harness, string>;
  // #342 — the shared registry the attached-shared-provider guard source
  // reads; absent = no shared-provider source (existing tests unchanged).
  sharedRegistry?: MemorySharedRegistryStore;
}): Promise<Ctx> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const volumes = createFakeAgentVolumes();
  const runtime = opts?.runtime ?? createFakeAgentRuntime();
  const credStore = createMemoryCredentialStore();
  const gateway = createFakeCredentialGateway(opts?.gateway);
  const harnessStore = createMemoryHarnessStore();
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes,
      limits: NO_AGENT_LIMIT,
      runtime,
      // #176 — the credential POST waits the same per-agent lock bound the
      // DELETE/runtime use; absent = the routes' compiled-in 30000.
      lockWaitMs: opts?.lockWaitMs,
      // #177 — the ceiling inputs the create boundary reads; the
      // narrow-ceiling cases pass `networkCeiling` + `networkGlobalAllow`.
      // #177 r1: with a wired provider the boundary reads the provider
      // (fallback unused); without one, `networkGlobalAllowOnly` (or
      // undefined = the open default) IS the env fallback.
      networkGlobalAllow: opts?.networkCeiling !== undefined ? ['*'] : opts?.networkGlobalAllowOnly,
      networkCeiling: opts?.networkCeiling,
      credentials: {
        store: credStore,
        gateway,
        credentialMaxPerAgent: opts?.credentialMaxPerAgent ?? 20,
        platformProviders: opts?.platformProviders,
        endpointPathFor: opts?.endpointPathFor,
      },
      harnessStore,
      sharedRegistry: opts?.sharedRegistry,
    },
    logger: opts?.logger ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { store, credStore, gateway, harnessStore, app, agentA, agentB, volumes, runtime };
}

let ctx: Ctx;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.app.close();
});

describe('six-principal matrix', () => {
  it.each([
    ['OWNER', OWNER],
    ['ADMIN', ADMIN],
  ] as const)('POST: %s (owner/admin) creates -> 201', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(201);
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('POST: %s (shared) -> 403 agent_owner_required', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
  });

  it('POST: stranger -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('POST: unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)('DELETE: %s (shared) -> 403 agent_owner_required', async (_label, principal) => {
    const created = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(created.statusCode).toBe(201);
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${created.json().id}`,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'agent_owner_required');
  });

  it('DELETE: stranger -> 404 agent_not_found', async () => {
    const created = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${created.json().id}`,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('DELETE: unauthenticated -> 401', async () => {
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${randomUUID()}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it.each([
    ['OWNER', OWNER, 200],
    ['SHARED_USER', SHARED_USER, 200],
    ['GROUP_MEMBER', GROUP_MEMBER, 200],
    ['ADMIN', ADMIN, 200],
  ] as const)('GET: %s (shared-visible) -> %i', async (_label, principal, expected) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({
      method: 'GET',
      url: credUrl(ctx.agentA),
    });
    expect(res.statusCode).toBe(expected);
  });

  it('GET: stranger -> 404 agent_not_found; unauthenticated -> 401', async () => {
    const stranger = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'GET',
      url: credUrl(ctx.agentA),
    });
    expect(stranger.statusCode).toBe(404);
    expectErrorBody(stranger.json(), 'agent_not_found');
    const anon = await ctx.app.inject({ method: 'GET', url: credUrl(ctx.agentA) });
    expect(anon.statusCode).toBe(401);
  });

  it('malformed agent id -> 404 on every route', async () => {
    for (const [method, url] of [
      ['GET', '/api/agents/not-a-uuid/credentials'],
      ['POST', '/api/agents/not-a-uuid/credentials'],
      ['DELETE', `/api/agents/not-a-uuid/credentials/${randomUUID()}`],
    ] as const) {
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method,
        url,
        ...(method === 'POST' ? { payload: VALID_BODY } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expectErrorBody(res.json(), 'agent_not_found');
    }
  });

  it('authorization precedes validation: stranger + invalid body -> 404, not 400', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { name: '', envVar: 'nope', hosts: [], value: '' },
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });
});

describe('CSRF', () => {
  // withSession always sets its own same-origin header, so a foreign Origin
  // must be injected directly (same pattern as agent-routes.test.ts),
  // reusing only the signed session cookie.
  function evilHeaders(): { cookie: string; origin: string } {
    const { cookie } = sessionHeaders(ctx.app, OWNER);
    return { cookie, origin: 'https://evil.example.com' };
  }

  it('POST with a foreign Origin -> 403 origin_mismatch, gateway and store untouched', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: credUrl(ctx.agentA),
      headers: evilHeaders(),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_mismatch');
    expect(ctx.gateway.calls).toHaveLength(0);
    expect(await ctx.credStore.list(ctx.agentA.id)).toHaveLength(0);
  });

  it('DELETE with a foreign Origin -> 403, row still listed', async () => {
    const created = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(created.statusCode).toBe(201);
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${created.json().id}`,
      headers: evilHeaders(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_mismatch');
    expect(await ctx.credStore.list(ctx.agentA.id)).toHaveLength(1);
  });
});

describe('POST happy path', () => {
  it('201 body deep-equals AgentCredential; no providerName, no value key, no sentinel', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(201);
    const row = res.json();
    expect(row).toEqual({
      id: expect.any(String),
      name: 'my-key',
      envVar: 'OPENAI_API_KEY',
      hosts: ['maas.example.com'],
      createdAt: expect.any(String),
    });
    const text = JSON.stringify(row);
    expect(text).not.toContain('providerName');
    expect(text).not.toContain('provider_name');
    expect(text).not.toContain('"value"');
    expect(text).not.toContain(SENTINEL_VALUE);
  });

  it('a connectionId naming no declared user connection is refused with no value in the body or logs (#455)', async () => {
    const logs = captureStream();
    const linked = await setup({ logger: true, logStream: logs.stream });
    try {
      const res = await withSession(
        linked.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(linked.agentA),
        payload: { ...VALID_BODY, connectionId: 'github' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_connection_link');
      expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
      expect(JSON.stringify(res.json())).not.toContain('"value"');
      expect(logs.text()).not.toContain(SENTINEL_VALUE);
      expect(await linked.credStore.list(linked.agentA.id)).toEqual([]);
      expect(linked.gateway.imports).toEqual([]);
    } finally {
      await linked.app.close();
    }
  });

  it('#302 — a proxy-enabled deployment composes the derived path on the imported profile', async () => {
    const proxied = await setup({
      endpointPathFor: (harness) => (harness === 'ccbox' ? '/maas/v1/**' : '/v1/**'),
    });
    try {
      const res = await withSession(
        proxied.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(proxied.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(201);
      const imported = proxied.gateway.imports[0]?.[0]?.profile;
      expect(imported?.endpoints.map((endpoint) => endpoint.path)).toEqual(['/maas/v1/**']);
    } finally {
      await proxied.app.close();
    }
  });

  it('the fake gateway recorded list → import → create with the relayed value', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(201);
    expect(ctx.gateway.calls.map((c) => c.op)).toEqual([
      'listPlatformProfiles',
      'importPlatformProfiles',
      'createProvider',
    ]);
    expect(ctx.gateway.imports).toHaveLength(1);
    expect(ctx.gateway.imports[0]).toHaveLength(1);
    expect(ctx.gateway.imports[0]?.[0]).toEqual({
      profile: expect.objectContaining({
        id: expect.stringMatching(/^aj-/),
        displayName: 'agent credential my-key',
      }),
      source: 'console',
    });
    expect(ctx.gateway.creates).toHaveLength(1);
    const created = ctx.gateway.creates[0];
    expect(created).toBeDefined();
    if (created === undefined) {
      return;
    }
    expect(created.type).toBe(created.name);
    expect(created.credentials).toEqual({ OPENAI_API_KEY: SENTINEL_VALUE });
    expect(created.profileWorkspace).toBe('');
    // import and create share the provider name; the row carries it too.
    const profileId = ctx.gateway.imports[0]?.[0]?.profile.id;
    expect(created.name).toBe(profileId);
    const listed = await ctx.credStore.listProviderNames(ctx.agentA.id);
    expect(listed).toEqual([profileId]);
  });

  it('store.bumpConfigVersion called once — restartRequired becomes true', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(201);
    const config = await ctx.store.getConfig(ctx.agentA.id);
    expect(config.configVersion).toBe(1);
    expect(config.restartRequired).toBe(true);
  });
});

describe('POST duplicate name', () => {
  it('409 credential_name_taken, no provider write (the collision list is the only call)', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(first.statusCode).toBe(201);
    const gatewayCallsAfterFirst = ctx.gateway.calls.length;
    const second = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, envVar: 'SECONDARY_API_KEY' },
    });
    expect(second.statusCode).toBe(409);
    expectErrorBody(second.json(), 'credential_name_taken');
    expect(ctx.gateway.calls.slice(gatewayCallsAfterFirst).map((c) => c.op)).toEqual([
      'listPlatformProfiles',
    ]);
  });

  it('the same name on ANOTHER agent is fine', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(first.statusCode).toBe(201);
    const second = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentB),
      payload: VALID_BODY,
    });
    expect(second.statusCode).toBe(201);
  });
});

describe('POST platform-env / harness-consumed env guard (#334, #394)', () => {
  it('ccbox ANTHROPIC_AUTH_TOKEN -> 400 credential_env_var_conflict naming the variable and provider, nothing written', async () => {
    const logs = captureStream();
    const guarded = await setup({ logger: true, logStream: logs.stream });
    try {
      const res = await withSession(
        guarded.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(guarded.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_AUTH_TOKEN' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      const message = res.json().error.message as string;
      expect(message).toContain('ANTHROPIC_AUTH_TOKEN');
      expect(message).toContain(DEFAULT_PROVIDERS.ccbox);
      expect(message).toBe(
        `ANTHROPIC_AUTH_TOKEN is already provided by the platform provider ${DEFAULT_PROVIDERS.ccbox}; choose a different environment variable name`,
      );
      expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
      expect(logs.text()).not.toContain(SENTINEL_VALUE);
      expect(await guarded.credStore.list(guarded.agentA.id)).toEqual([]);
      expect(guarded.gateway.imports).toEqual([]);
      expect(guarded.gateway.creates).toEqual([]);
      // The one optional read is the only gateway call a refusal makes; its
      // failure is the fail-closed 502 (pinned by the test below).
      expect(guarded.gateway.calls.map((c) => c.op)).toEqual(['listPlatformProfiles']);
      const config = await guarded.store.getConfig(guarded.agentA.id);
      expect(config.configVersion).toBe(0);
    } finally {
      await guarded.app.close();
    }
  });

  it('ccbox ANTHROPIC_API_KEY -> 400 naming the harness behaviour, nothing written', async () => {
    const logs = captureStream();
    const guarded = await setup({ logger: true, logStream: logs.stream });
    try {
      const res = await withSession(
        guarded.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(guarded.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_API_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        "ANTHROPIC_API_KEY is consumed by the ccbox harness (x-api-key) and would override the platform provider's bearer token; choose a different environment variable name",
      );
      expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
      expect(logs.text()).not.toContain(SENTINEL_VALUE);
      expect(await guarded.credStore.list(guarded.agentA.id)).toEqual([]);
      expect(guarded.gateway.imports).toEqual([]);
      expect(guarded.gateway.creates).toEqual([]);
      expect(guarded.gateway.calls.map((c) => c.op)).toEqual(['listPlatformProfiles']);
      const config = await guarded.store.getConfig(guarded.agentA.id);
      expect(config.configVersion).toBe(0);
    } finally {
      await guarded.app.close();
    }
  });

  it.each(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'])(
    'a failed profile read answers the fail-closed 502 before the platform/harness refusal (%s)',
    async (envVar) => {
      // The #334 order: when a platform provider is attached, the live read
      // runs before the committed table is judged, so an unreadable list is
      // a typed 502 for a statically-taken name too — never an accept.
      const failed = await setup({ gateway: { failListPlatformProfiles: true } });
      try {
        const res = await withSession(
          failed.app,
          OWNER,
        )({
          method: 'POST',
          url: credUrl(failed.agentA),
          payload: { ...VALID_BODY, envVar },
        });
        expect(res.statusCode).toBe(502);
        expectErrorBody(res.json(), 'credential_env_check_unavailable');
        expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
        expect(await failed.credStore.list(failed.agentA.id)).toEqual([]);
        expect(failed.gateway.calls.map((c) => c.op)).toEqual(['listPlatformProfiles']);
      } finally {
        await failed.app.close();
      }
    },
  );

  it('JUKEBOX_CHANNEL_TOKEN -> 400 even with no platform provider and no gateway call', async () => {
    const guarded = await setup({
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      const res = await withSession(
        guarded.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(guarded.agentA),
        payload: { ...VALID_BODY, envVar: 'JUKEBOX_CHANNEL_TOKEN' },
      });
      expect(res.statusCode).toBe(400);
      // The existing `JUKEBOX_` reserved prefix (credentials/validation.ts)
      // already covers the channel env; the create is refused before any
      // gateway read, so no second guard is needed.
      expectErrorBody(res.json(), 'reserved_env_var');
      expect(res.json().error.message).toContain('JUKEBOX_CHANNEL_TOKEN');
      expect(await guarded.credStore.list(guarded.agentA.id)).toEqual([]);
      expect(guarded.gateway.calls).toEqual([]);
      const config = await guarded.store.getConfig(guarded.agentA.id);
      expect(config.configVersion).toBe(0);
    } finally {
      await guarded.app.close();
    }
  });

  it('an empty platform provider skips the check and the profile read', async () => {
    const skipped = await setup({
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      const res = await withSession(
        skipped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(skipped.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_AUTH_TOKEN' },
      });
      expect(res.statusCode).toBe(201);
      expect(skipped.gateway.calls.map((c) => c.op)).toEqual([
        'importPlatformProfiles',
        'createProvider',
      ]);
    } finally {
      await skipped.app.close();
    }
  });

  it("an empty platform provider accepts the user's own ANTHROPIC_API_KEY (201, no profile read)", async () => {
    const skipped = await setup({
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      const res = await withSession(
        skipped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(skipped.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_API_KEY' },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().envVar).toBe('ANTHROPIC_API_KEY');
      expect(skipped.gateway.calls.map((c) => c.op)).toEqual([
        'importPlatformProfiles',
        'createProvider',
      ]);
      expect(skipped.gateway.creates[0]?.credentials).toEqual({
        ANTHROPIC_API_KEY: SENTINEL_VALUE,
      });
    } finally {
      await skipped.app.close();
    }
  });

  it('a platform-profile read failure fails closed (502 credential_env_check_unavailable, nothing written)', async () => {
    const failed = await setup({ gateway: { failListPlatformProfiles: true } });
    try {
      const res = await withSession(
        failed.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failed.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_env_check_unavailable');
      expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
      expect(await failed.credStore.list(failed.agentA.id)).toEqual([]);
      expect(failed.gateway.imports).toEqual([]);
      expect(failed.gateway.creates).toEqual([]);
      expect(failed.gateway.calls.map((c) => c.op)).toEqual(['listPlatformProfiles']);
    } finally {
      await failed.app.close();
    }
  });

  it('the live profile union adds keys the committed table does not declare', async () => {
    const unioned = await setup();
    try {
      unioned.gateway.liveProfiles.push({
        id: DEFAULT_PROVIDERS.ccbox,
        displayName: 'live ccbox',
        description: '',
        category: ProviderProfileCategory.INFERENCE,
        credentials: [
          {
            name: 'custom',
            description: '',
            envVars: ['CUSTOM_PLATFORM_KEY'],
            required: true,
            authStyle: 'bearer',
            headerName: 'authorization',
            queryParam: '',
            pathTemplate: '',
          },
        ],
        endpoints: [],
        binaries: [],
        inferenceCapable: true,
        discovery: { credentials: [] },
        resourceVersion: 1n,
      });
      const res = await withSession(
        unioned.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(unioned.agentA),
        payload: { ...VALID_BODY, name: 'custom-key', envVar: 'CUSTOM_PLATFORM_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      const message = res.json().error.message as string;
      expect(message).toContain('CUSTOM_PLATFORM_KEY');
      expect(message).toContain(DEFAULT_PROVIDERS.ccbox);
      // The name misses the committed table, so pass 1 misses and the live
      // read runs; the live-only key is refused after it.
      expect(unioned.gateway.calls.map((c) => c.op)).toEqual(['listPlatformProfiles']);
      expect(await unioned.credStore.list(unioned.agentA.id)).toEqual([]);
    } finally {
      await unioned.app.close();
    }
  });

  it('a live profile that also declares the named var still answers the harness sentence', async () => {
    const precedence = await setup();
    try {
      precedence.gateway.liveProfiles.push({
        id: DEFAULT_PROVIDERS.ccbox,
        displayName: 'live ccbox',
        description: '',
        category: ProviderProfileCategory.INFERENCE,
        credentials: [
          {
            name: 'native',
            description: '',
            envVars: ['ANTHROPIC_API_KEY'],
            required: true,
            authStyle: 'bearer',
            headerName: 'authorization',
            queryParam: '',
            pathTemplate: '',
          },
        ],
        endpoints: [],
        binaries: [],
        inferenceCapable: true,
        discovery: { credentials: [] },
        resourceVersion: 1n,
      });
      const res = await withSession(
        precedence.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(precedence.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_API_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        "ANTHROPIC_API_KEY is consumed by the ccbox harness (x-api-key) and would override the platform provider's bearer token; choose a different environment variable name",
      );
      expect(await precedence.credStore.list(precedence.agentA.id)).toEqual([]);
    } finally {
      await precedence.app.close();
    }
  });

  it('a custom provider name still uses the harness table (no special case)', async () => {
    const custom = await setup({
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: 'custom-ccbox-provider' },
    });
    try {
      const res = await withSession(
        custom.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(custom.agentA),
        payload: { ...VALID_BODY, envVar: 'ANTHROPIC_AUTH_TOKEN' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toContain('custom-ccbox-provider');
      expect(await custom.credStore.list(custom.agentA.id)).toEqual([]);
    } finally {
      await custom.app.close();
    }
  });

  it('an unlisted name on ccbox still creates (201, list -> import -> create)', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, envVar: 'MY_MAAS_KEY' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().envVar).toBe('MY_MAAS_KEY');
    expect(ctx.gateway.calls.map((c) => c.op)).toEqual([
      'listPlatformProfiles',
      'importPlatformProfiles',
      'createProvider',
    ]);
    expect(ctx.gateway.creates[0]?.credentials).toEqual({ MY_MAAS_KEY: SENTINEL_VALUE });
  });
});

describe('POST taken env vars (#343, M30 30.2)', () => {
  it('a second credential with the same env var -> 400 naming the first credential, nothing written', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(first.statusCode).toBe(201);
    const createsBefore = ctx.gateway.creates.length;
    const callsAfterFirst = ctx.gateway.calls.length;

    const second = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, name: 'second-key', value: 'sk-second-sentinel-0a1b2c' },
    });
    expect(second.statusCode).toBe(400);
    expectErrorBody(second.json(), 'credential_env_var_conflict');
    expect(second.json().error.message).toBe(
      'OPENAI_API_KEY is already used by the agent credential my-key; choose a different environment variable name',
    );
    const body = JSON.stringify(second.json());
    expect(body).not.toContain(SENTINEL_VALUE);
    expect(body).not.toContain('sk-second-sentinel-0a1b2c');
    const rows = await ctx.credStore.list(ctx.agentA.id);
    expect(rows.map((row) => row.name)).toEqual(['my-key']);
    expect(ctx.gateway.creates).toHaveLength(createsBefore);
    // #343 r1 — the existing row is committed data: refused in pass 1, with
    // no gateway call of any kind (the live read is never reached).
    expect(ctx.gateway.calls).toHaveLength(callsAfterFirst);
  });

  it('a taken variable is refused without a profile read even when that read would fail', async () => {
    // The live read fails closed on every call: if the duplicate guard
    // consulted it, this request would answer 502 instead of the typed 400.
    const guarded = await setup({ gateway: { failListPlatformProfiles: true } });
    try {
      const seededId = randomUUID();
      await guarded.credStore.insert({
        id: seededId,
        agentId: guarded.agentA.id,
        name: 'existing-key',
        providerName: credentialProviderName(seededId),
        hosts: ['maas.example.com'],
        envVar: 'OPENAI_API_KEY',
      });
      const res = await withSession(
        guarded.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(guarded.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        'OPENAI_API_KEY is already used by the agent credential existing-key; choose a different environment variable name',
      );
      // Pass 1 refused on the existing row: the fail-closed live read is
      // never attempted and nothing is written.
      expect(guarded.gateway.calls).toEqual([]);
      expect(guarded.gateway.creates).toEqual([]);
      expect(guarded.gateway.imports).toEqual([]);
      const rows = await guarded.credStore.list(guarded.agentA.id);
      expect(rows.map((row) => row.name)).toEqual(['existing-key']);
      const config = await guarded.store.getConfig(guarded.agentA.id);
      expect(config.configVersion).toBe(0);
    } finally {
      await guarded.app.close();
    }
  });

  it('a pre-existing row on a committed platform/harness key is refused naming the credential, no gateway call', async () => {
    const overlapped = await setup();
    try {
      for (const [name, envVar] of [
        ['legacy-auth-token', 'ANTHROPIC_AUTH_TOKEN'],
        ['legacy-api-key', 'ANTHROPIC_API_KEY'],
      ] as const) {
        const seededId = randomUUID();
        await overlapped.credStore.insert({
          id: seededId,
          agentId: overlapped.agentA.id,
          name,
          providerName: credentialProviderName(seededId),
          hosts: ['maas.example.com'],
          envVar,
        });
      }
      for (const [credentialName, envVar, requestName] of [
        ['legacy-auth-token', 'ANTHROPIC_AUTH_TOKEN', 'new-auth-token'],
        ['legacy-api-key', 'ANTHROPIC_API_KEY', 'new-api-key'],
      ] as const) {
        const res = await withSession(
          overlapped.app,
          OWNER,
        )({
          method: 'POST',
          url: credUrl(overlapped.agentA),
          payload: { ...VALID_BODY, name: requestName, envVar },
        });
        expect(res.statusCode).toBe(400);
        expectErrorBody(res.json(), 'credential_env_var_conflict');
        // The row source wins over the committed platform/harness entry:
        // the refusal names the existing credential, never the provider.
        expect(res.json().error.message).toBe(
          `${envVar} is already used by the agent credential ${credentialName}; choose a different environment variable name`,
        );
      }
      // Row sources are judged before any gateway read.
      expect(overlapped.gateway.calls).toEqual([]);
      expect(
        (await overlapped.credStore.list(overlapped.agentA.id)).map((row) => row.name),
      ).toEqual(['legacy-auth-token', 'legacy-api-key']);
    } finally {
      await overlapped.app.close();
    }
  });

  it('with no platform provider the credential source refuses with no profile read', async () => {
    const detached = await setup({
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      const first = await withSession(
        detached.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(detached.agentA),
        payload: { ...VALID_BODY, envVar: 'CUSTOM_KEY' },
      });
      expect(first.statusCode).toBe(201);

      const second = await withSession(
        detached.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(detached.agentA),
        payload: { ...VALID_BODY, name: 'second-key', envVar: 'CUSTOM_KEY' },
      });
      expect(second.statusCode).toBe(400);
      expectErrorBody(second.json(), 'credential_env_var_conflict');
      expect(second.json().error.message).toBe(
        'CUSTOM_KEY is already used by the agent credential my-key; choose a different environment variable name',
      );
      expect(detached.gateway.calls.map((c) => c.op)).toEqual([
        'importPlatformProfiles',
        'createProvider',
      ]);
      expect(await detached.credStore.list(detached.agentA.id)).toHaveLength(1);
    } finally {
      await detached.app.close();
    }
  });

  it('a chat-declared harness keeps the existing reserved_env_var refusal for the channel token', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, envVar: 'JUKEBOX_CHANNEL_TOKEN' },
    });
    expect(res.statusCode).toBe(400);
    // The validation-time `JUKEBOX_` prefix already refuses the name before
    // the create guard runs; the channel source is defence in depth.
    expectErrorBody(res.json(), 'reserved_env_var');
    expect(ctx.gateway.calls).toEqual([]);
    expect(await ctx.credStore.list(ctx.agentA.id)).toEqual([]);
  });

  it('deleting the first credential frees the variable (the taken set is live rows only)', async () => {
    const first = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(first.statusCode).toBe(201);
    const deleted = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${first.json().id}`,
    });
    expect(deleted.statusCode).toBe(204);

    const again = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(again.statusCode).toBe(201);
    expect(again.json().envVar).toBe('OPENAI_API_KEY');
  });

  // #342 r3 — the shared-provider source is LIVE-AWARE and runs only in
  // the second pass: an attached provider's recorded key is judged after
  // the instance→profile read (no platform provider attached here, so the
  // derivation's read is the only gateway work).
  it('an attached shared provider makes its recorded env var taken in the second pass', async () => {
    const registry = createMemorySharedRegistryStore();
    const shared = await setup({
      sharedRegistry: registry,
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'shared-maas',
        displayName: 'Shared MaaS',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'SHARED_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(shared.agentA.id, ['shared-maas']);
      const res = await withSession(
        shared.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(shared.agentA),
        payload: { ...VALID_BODY, envVar: 'SHARED_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        'SHARED_KEY is already provided by the shared provider shared-maas; choose a different environment variable name',
      );
      // The live-aware read ran (the instance resolves to no profile here,
      // so the recorded key is the whole set); nothing was written.
      expect(shared.gateway.calls.map((call) => call.op)).toEqual([
        'listProviders',
        'listPlatformProfiles',
      ]);
      expect(await shared.credStore.list(shared.agentA.id)).toEqual([]);
      expect(shared.gateway.creates).toEqual([]);
    } finally {
      await shared.app.close();
    }
  });

  // #342 r3 — an instance may inject keys its registry row does not name:
  // the second pass resolves the live instance/profile and refuses the
  // live-only key, naming the shared provider.
  it('refuses a live-only shared-provider key read in the second pass', async () => {
    const registry = createMemorySharedRegistryStore();
    const liveAware = await setup({
      sharedRegistry: registry,
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'multi-live',
        displayName: 'Multi live',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'SAFE_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(liveAware.agentA.id, ['multi-live']);
      liveAware.gateway.providers.push({
        name: 'multi-live',
        type: 'multi-live-profile',
        credentialKeys: ['SAFE_KEY'],
      });
      liveAware.gateway.liveProfiles.push(
        liveProfile('multi-live-profile', ['SAFE_KEY', 'LIVE_ONLY_KEY']),
      );
      const res = await withSession(
        liveAware.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(liveAware.agentA),
        payload: { ...VALID_BODY, envVar: 'LIVE_ONLY_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        'LIVE_ONLY_KEY is already provided by the shared provider multi-live; choose a different environment variable name',
      );
      // The refusal came from the second pass's live read.
      expect(liveAware.gateway.calls.map((call) => call.op)).toEqual([
        'listProviders',
        'listPlatformProfiles',
      ]);
      expect(await liveAware.credStore.list(liveAware.agentA.id)).toEqual([]);
      expect(liveAware.gateway.creates).toEqual([]);
    } finally {
      await liveAware.app.close();
    }
  });

  // #342 r4 — the instance's STORED credential names are authoritative: a
  // key the current profile no longer declares but the instance still
  // stores is refused in the second pass (the facade projects the gateway's
  // credential key names; values are redacted and never read here).
  it('#342 r4 refuses a stored credential key the current profile no longer declares', async () => {
    const registry = createMemorySharedRegistryStore();
    const stored = await setup({
      sharedRegistry: registry,
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'stored-drift',
        displayName: 'Stored drift',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'SAFE_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(stored.agentA.id, ['stored-drift']);
      stored.gateway.providers.push({
        name: 'stored-drift',
        type: 'stored-drift-profile',
        credentialKeys: ['SAFE_KEY', 'STORED_ONLY_KEY'],
      });
      stored.gateway.liveProfiles.push(liveProfile('stored-drift-profile', ['SAFE_KEY']));
      const res = await withSession(
        stored.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(stored.agentA),
        payload: { ...VALID_BODY, envVar: 'STORED_ONLY_KEY' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_env_var_conflict');
      expect(res.json().error.message).toBe(
        'STORED_ONLY_KEY is already provided by the shared provider stored-drift; choose a different environment variable name',
      );
      expect(stored.gateway.calls.map((call) => call.op)).toEqual([
        'listProviders',
        'listPlatformProfiles',
      ]);
      expect(await stored.credStore.list(stored.agentA.id)).toEqual([]);
      expect(stored.gateway.creates).toEqual([]);
    } finally {
      await stored.app.close();
    }
  });

  it('a failed live shared-provider read answers 502 and writes nothing', async () => {
    const registry = createMemorySharedRegistryStore();
    const failed = await setup({
      sharedRegistry: registry,
      gateway: { failListProviders: true },
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
    });
    try {
      await registry.insertSharedProvider({
        providerName: 'shared-maas',
        displayName: 'Shared MaaS',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'SHARED_KEY',
        createdBy: 'admin-sub',
      });
      registry.agentSharedProviders.set(failed.agentA.id, ['shared-maas']);
      const res = await withSession(
        failed.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failed.agentA),
        payload: { ...VALID_BODY, envVar: 'SHARED_KEY' },
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_env_check_unavailable');
      expect(res.json().error.message).toBe(
        "the platform provider's environment variables could not be read; retry",
      );
      // Fail closed: no row, no provider, no secret relay.
      expect(await failed.credStore.list(failed.agentA.id)).toEqual([]);
      expect(failed.gateway.creates).toEqual([]);
      expect(failed.gateway.imports).toEqual([]);
      // No platform provider attached; the shared read is what failed.
      expect(failed.gateway.calls.map((call) => call.op)).toEqual([
        'listProviders',
        'listPlatformProfiles',
      ]);
    } finally {
      await failed.app.close();
    }
  });
});

describe('takenEnvVars (#343, M30 30.2)', () => {
  const base = {
    harness: 'ccbox' as const,
    platformProviderName: 'platform-ccbox',
    liveProfiles: [] as ProfileLive[],
    sharedProviders: [{ providerName: 'shared-maas', envVar: 'SHARED_KEY' }],
    existingCredentials: [
      { name: 'first-key', envVar: 'ANTHROPIC_AUTH_TOKEN' },
      { name: 'my-key', envVar: 'MY_KEY' },
      { name: 'channel-key', envVar: SESSION_CHANNEL_TOKEN_ENV },
    ],
    channelReserved: true,
  };

  it('composes all sources with credential > shared-provider > harness > platform-provider > channel', () => {
    const taken = takenEnvVars(base);
    expect(taken.get('MY_KEY')).toEqual({ kind: 'credential', credentialName: 'my-key' });
    // A pre-existing row is never masked by a committed platform key: the
    // refusal names the existing credential.
    expect(taken.get('ANTHROPIC_AUTH_TOKEN')).toEqual({
      kind: 'credential',
      credentialName: 'first-key',
    });
    // ... a row also wins over the channel reservation.
    expect(taken.get(SESSION_CHANNEL_TOKEN_ENV)).toEqual({
      kind: 'credential',
      credentialName: 'channel-key',
    });
    // The harness-consumed name keeps its harness sentence over the
    // platform-provider source.
    expect(taken.get('ANTHROPIC_API_KEY')).toEqual({ kind: 'harness', harness: 'ccbox' });
    expect(taken.get('SHARED_KEY')).toEqual({
      kind: 'shared-provider',
      providerName: 'shared-maas',
    });
  });

  it('places shared providers between the platform sources and the rows', () => {
    const taken = takenEnvVars({
      ...base,
      existingCredentials: [{ name: 'row-key', envVar: 'SHARED_KEY' }],
      sharedProviders: [
        { providerName: 'shared-maas', envVar: 'SHARED_KEY' },
        { providerName: 'shared-platform', envVar: 'ANTHROPIC_API_KEY' },
      ],
    });
    // A row wins over a shared provider declaring the same variable.
    expect(taken.get('SHARED_KEY')).toEqual({ kind: 'credential', credentialName: 'row-key' });
    // A shared provider wins over the platform/harness source.
    expect(taken.get('ANTHROPIC_API_KEY')).toEqual({
      kind: 'shared-provider',
      providerName: 'shared-platform',
    });
  });

  it('reserves the channel token only when the catalog row declares chat', () => {
    const chatRow: Pick<HarnessCatalogEntry, 'interfaces' | 'sessionCommand'> = {
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
    };
    const terminalRow: Pick<HarnessCatalogEntry, 'interfaces' | 'sessionCommand'> = {
      interfaces: ['terminal'],
      sessionCommand: [],
    };
    const withoutRows = { ...base, existingCredentials: [] };
    expect(
      takenEnvVars({
        ...withoutRows,
        channelReserved: isChatCatalogDeclared(chatRow),
      }).get(SESSION_CHANNEL_TOKEN_ENV),
    ).toEqual({ kind: 'channel' });
    expect(
      takenEnvVars({
        ...withoutRows,
        channelReserved: isChatCatalogDeclared(terminalRow),
      }).has(SESSION_CHANNEL_TOKEN_ENV),
    ).toBe(false);
  });
});

describe('POST profile error diagnostic', () => {
  it('502 credential_provider_failed + full compensation (provider -> profile -> row), no row left', async () => {
    const failing = await setup({ gateway: { importErrorDiagnostics: true } });
    try {
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_provider_failed');
      const ops = failing.gateway.calls.map((c) => c.op);
      expect(ops).toEqual([
        'listPlatformProfiles',
        'importPlatformProfiles',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      // #248 — the compensation never detaches (the provider was never
      // attached: attachment happens at sandbox create/recreate).
      expect(failing.gateway.detachCalls).toEqual([]);
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(0);
    } finally {
      await failing.app.close();
    }
  });
});

describe('POST provider throws (compensation)', () => {
  it('a createProvider throw -> 502 + deleteProvider/deleteProviderProfile/row delete, no row left', async () => {
    const failing = await setup({ gateway: { failCreateProvider: true } });
    try {
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_provider_failed');
      const ops = failing.gateway.calls.map((c) => c.op);
      expect(ops).toEqual([
        'listPlatformProfiles',
        'importPlatformProfiles',
        'createProvider',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      // #248 — the compensation never detaches.
      expect(failing.gateway.detachCalls).toEqual([]);
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(0);
      // The row delete is the compensation's last step: the gateway never
      // saw a create, but the delete calls still run (allowMissing) and the
      // row is gone either way.
      expect(await failing.credStore.listProviderNames(failing.agentA.id)).toEqual([]);
    } finally {
      await failing.app.close();
    }
  });

  it('an uncertain-outcome SdkError compensates exactly like any throw', async () => {
    const failing = await setup();
    // Swap in a createProvider that rejects with REQUEST_OUTCOME_UNCERTAIN.
    failing.gateway.createProvider = async () => {
      throw new SdkError(
        'rpc',
        'REQUEST_OUTCOME_UNCERTAIN: admitted but has no confirmed replayable success',
      );
    };
    try {
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_provider_failed');
      const ops = failing.gateway.calls.map((c) => c.op);
      expect(ops).toContain('deleteProvider');
      expect(ops).toContain('deleteProviderProfile');
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(0);
    } finally {
      await failing.app.close();
    }
  });

  it('a failing compensation still answers 502 with the fixed body', async () => {
    const failing = await setup({
      gateway: { failCreateProvider: true, failDeleteProvider: true },
    });
    try {
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      // The compensation failure is an error log naming what is left over;
      // the response is still the fixed 502 (ADR-012 § Design 6 step 8).
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_provider_failed');
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(0);
    } finally {
      await failing.app.close();
    }
  });
});

describe('POST route log scrubber', () => {
  it('captured log stream never contains the sentinel value across success and failures', async () => {
    const { stream, text } = captureStream();
    const failing = await setup({ logger: true, logStream: stream });
    try {
      const ok = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(ok.statusCode).toBe(201);

      const invalid = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: { ...VALID_BODY, name: 'second-key', envVar: 'HOME' },
      });
      expect(invalid.statusCode).toBe(400);

      // Swap createProvider to throw AFTER the happy-path request: the
      // provider-error leg must reach the gateway and get a 502.
      failing.gateway.createProvider = async () => {
        throw new Error('fake createProvider failure');
      };
      const providerError = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: { ...VALID_BODY, name: 'third-key', envVar: 'CODEX_API_KEY' },
      });
      expect(providerError.statusCode).toBe(502);
      expect(providerError.json().error.code).toBe('credential_provider_failed');

      // A validation error carrying the value verbatim must still never
      // surface: the 400 body itself names the bounds only.
      expect(text()).not.toContain(SENTINEL_VALUE);
      // The success line carries the credential name, provider name and
      // env-var NAME only — never a value.
      expect(text()).toContain('"credentialName":"my-key"');
      expect(text()).toContain('aj-');
      expect(text()).toContain('"envVar":"OPENAI_API_KEY"');
      expect(text()).not.toContain('OPENAI_API_KEY=');
    } finally {
      await failing.app.close();
    }
  });

  it('the 400 validation-error body never embeds the value', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, value: `bad-${SENTINEL_VALUE}\u0000` },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.stringify(res.json());
    // The rejection message carries only the bounds — never the value or
    // a value prefix (invariant 3).
    expect(body).not.toContain(SENTINEL_VALUE);
    expect(body).not.toContain('bad-');
  });
});

describe('audit lines (#194)', () => {
  function auditLines(text: string): Array<Record<string, unknown>> {
    return text
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((line) => line.msg === 'audit');
  }

  it('create and delete each emit one audit line (names, envVar, hostCount — never the value)', async () => {
    const { stream, text } = captureStream();
    const { app, agentA } = await setup({ logger: true, logStream: stream });
    try {
      const created = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const row = created.json() as { id: string };
      const deleted = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(agentA)}/${row.id}`,
      });
      expect(deleted.statusCode).toBe(204);

      const audit = auditLines(text());
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'credential.create',
        agentId: agentA.id,
        credentialName: 'my-key',
        envVar: 'OPENAI_API_KEY',
        hostCount: 1,
      });
      expect(audit[0]?.providerName).toEqual(expect.stringMatching(/^aj-/));
      expect(audit[1]).toMatchObject({
        audit: true,
        event: 'credential.delete',
        agentId: agentA.id,
        credentialName: 'my-key',
      });
      expect(audit[1]?.providerName).toBe(audit[0]?.providerName);
      expect(JSON.stringify(audit)).not.toContain(SENTINEL_VALUE);
    } finally {
      await app.close();
    }
  });

  it('a compensating 502 emits no audit line', async () => {
    const { stream, text } = captureStream();
    const { app, agentA } = await setup({
      logger: true,
      logStream: stream,
      gateway: { failCreateProvider: true },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expect(auditLines(text())).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // #443 — a committed create whose post-commit bump fails keeps its line
  // (the #275 shape) and answers today's unchanged 500.
  it('a create whose bump fails after the commit emits one credential.create line and keeps the 500', async () => {
    const { stream, text } = captureStream();
    const { app, agentA, credStore, gateway, store } = await setup({
      logger: true,
      logStream: stream,
    });
    vi.spyOn(store, 'bumpConfigVersion').mockRejectedValueOnce(new Error('db down'));
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // The row and the provider committed before the bump failed.
      expect(await credStore.list(agentA.id)).toHaveLength(1);
      expect(gateway.creates).toHaveLength(1);
      const audit = auditLines(text());
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'credential.create',
        agentId: agentA.id,
        credentialName: 'my-key',
        envVar: 'OPENAI_API_KEY',
        hostCount: 1,
      });
      expect(audit[0]?.providerName).toEqual(expect.stringMatching(/^aj-/));
      expect(JSON.stringify(audit)).not.toContain(SENTINEL_VALUE);
    } finally {
      await app.close();
    }
  });

  // #443 — a committed delete whose post-commit bump fails keeps its line.
  it('a delete whose bump fails after the commit emits one credential.delete line and keeps the 500', async () => {
    const { stream, text } = captureStream();
    const { app, agentA, credStore, store } = await setup({
      logger: true,
      logStream: stream,
    });
    try {
      const created = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const row = created.json() as { id: string };
      const providerName = (await credStore.listProviderNames(agentA.id))[0];
      vi.spyOn(store, 'bumpConfigVersion').mockRejectedValueOnce(new Error('db down'));
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(agentA)}/${row.id}`,
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      // The row is gone: the delete committed before the bump failed.
      expect(await credStore.list(agentA.id)).toHaveLength(0);
      const audit = auditLines(text());
      expect(audit).toHaveLength(2);
      expect(audit[1]).toMatchObject({
        audit: true,
        event: 'credential.delete',
        agentId: agentA.id,
        credentialName: 'my-key',
        providerName,
      });
      expect(JSON.stringify(audit)).not.toContain(SENTINEL_VALUE);
    } finally {
      await app.close();
    }
  });

  // #443 — the 404 for an already-deleted row writes nothing, so it emits
  // no line.
  it('a delete of an already-deleted row answers 404 and emits no credential.delete line', async () => {
    const { stream, text } = captureStream();
    const { app, agentA } = await setup({ logger: true, logStream: stream });
    try {
      const created = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const row = created.json() as { id: string };
      const first = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(agentA)}/${row.id}`,
      });
      expect(first.statusCode).toBe(204);
      const linesAfterFirst = auditLines(text()).length;
      const second = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(agentA)}/${row.id}`,
      });
      expect(second.statusCode).toBe(404);
      expectErrorBody(second.json(), 'credential_not_found');
      expect(auditLines(text())).toHaveLength(linesAfterFirst);
    } finally {
      await app.close();
    }
  });
});

describe('DELETE happy path', () => {
  it('204; call order detach -> provider -> profile -> row; bump called', async () => {
    const created = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: VALID_BODY,
    });
    expect(created.statusCode).toBe(201);
    const providerName = (await ctx.credStore.listProviderNames(ctx.agentA.id))[0];
    ctx.gateway.calls.length = 0;

    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${created.json().id}`,
    });
    expect(res.statusCode).toBe(204);
    const ops = ctx.gateway.calls.map((c) => c.op);
    expect(ops).toEqual(['detachSandboxProvider', 'deleteProvider', 'deleteProviderProfile']);
    // #248 — the detach names the agent row's generated sandboxName.
    expect(ctx.gateway.detachCalls).toEqual([
      { sandboxName: ctx.agentA.sandboxName, providerName },
    ]);
    expect(ctx.gateway.providerDeletes).toEqual([providerName]);
    expect(ctx.gateway.profileDeletes).toEqual([providerName]);
    expect(await ctx.credStore.list(ctx.agentA.id)).toHaveLength(0);
    // The bump after a delete flips restartRequired too.
    const config = await ctx.store.getConfig(ctx.agentA.id);
    expect(config.restartRequired).toBe(true);
  });
});

describe('DELETE unknown/foreign credential id', () => {
  it('unknown id -> 404 credential_not_found, no gateway call', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${randomUUID()}`,
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'credential_not_found');
    expect(ctx.gateway.calls).toHaveLength(0);
  });

  it("another agent's credential id -> the SAME 404 body (no existence leak)", async () => {
    const foreign = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentB),
      payload: VALID_BODY,
    });
    expect(foreign.statusCode).toBe(201);
    const asOwner = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${foreign.json().id}`,
    });
    expect(asOwner.statusCode).toBe(404);
    const unknown = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'DELETE',
      url: `${credUrl(ctx.agentA)}/${randomUUID()}`,
    });
    expect(asOwner.json()).toEqual(unknown.json());
    // The foreign row is untouched.
    expect(await ctx.credStore.list(ctx.agentB.id)).toHaveLength(1);
  });
});

describe('DELETE gateway failures', () => {
  it('deleteProvider throws -> 502 credential_delete_failed, row still listed, no profile delete', async () => {
    const failing = await setup({ gateway: { failDeleteProvider: true } });
    try {
      const created = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      failing.gateway.calls.length = 0;
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(failing.agentA)}/${created.json().id}`,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_delete_failed');
      expect(failing.gateway.calls.map((c) => c.op)).toEqual([
        'detachSandboxProvider',
        'deleteProvider',
      ]);
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(1);
    } finally {
      await failing.app.close();
    }
  });

  it('deleteProviderProfile throws -> 502, provider delete already attempted, row kept (retry converges)', async () => {
    const failing = await setup({ gateway: { failDeleteProviderProfile: true } });
    try {
      const created = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      failing.gateway.calls.length = 0;
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(failing.agentA)}/${created.json().id}`,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_delete_failed');
      expect(failing.gateway.calls.map((c) => c.op)).toEqual([
        'detachSandboxProvider',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(1);
    } finally {
      await failing.app.close();
    }
  });

  // #248 — the detach is step one; a failure there is the shipped 502 with
  // exactly one error record naming the step and the row kept.
  function parseRecords(text: string): Array<Record<string, unknown>> {
    return text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('detachSandboxProvider throws -> 502, no provider/profile op, row kept, one detach error log', async () => {
    const captured = captureStream();
    const failing = await setup({
      gateway: { failDetachSandboxProvider: true },
      logger: true,
      logStream: captured.stream,
    });
    try {
      const created = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failing.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const providerName = credentialProviderName(created.json().id);
      failing.gateway.calls.length = 0;
      const res = await withSession(
        failing.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(failing.agentA)}/${created.json().id}`,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_delete_failed');
      // Fail-fast: the refused detach stops the teardown before any delete.
      expect(failing.gateway.calls.map((c) => c.op)).toEqual(['detachSandboxProvider']);
      expect(failing.gateway.providerDeletes).toEqual([]);
      expect(failing.gateway.profileDeletes).toEqual([]);
      expect(await failing.credStore.list(failing.agentA.id)).toHaveLength(1);
      const errors = parseRecords(captured.text()).filter(
        (record) =>
          record.msg ===
          'agent credential delete failed: the provider could not be detached from the sandbox',
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        agentId: failing.agentA.id,
        providerName,
        step: 'detach',
        code: null,
      });
    } finally {
      await failing.app.close();
    }
  });

  it('a detach FAILED_PRECONDITION (attached to a lingering CR) -> 502 with step: detach, code: rpc', async () => {
    const captured = captureStream();
    const refused = await setup({ logger: true, logStream: captured.stream });
    try {
      const created = await withSession(
        refused.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(refused.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const providerName = credentialProviderName(created.json().id);
      // `fromConnect`'s default branch maps a real FAILED_PRECONDITION to
      // `SdkError('rpc')`; never import @connectrpc/connect here.
      refused.gateway.detachSandboxProvider = async () => {
        throw new SdkError('rpc', `provider '${providerName}' is attached to sandbox(es)`);
      };
      refused.gateway.calls.length = 0;
      const res = await withSession(
        refused.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(refused.agentA)}/${created.json().id}`,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_delete_failed');
      // The swapped-in detach never reaches the fake's recorder, so the
      // proof of the failure leg is the log record below plus the absence
      // of both deletes.
      expect(refused.gateway.providerDeletes).toEqual([]);
      expect(refused.gateway.profileDeletes).toEqual([]);
      expect(await refused.credStore.list(refused.agentA.id)).toHaveLength(1);
      const errors = parseRecords(captured.text()).filter(
        (record) =>
          record.msg ===
          'agent credential delete failed: the provider could not be detached from the sandbox',
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        agentId: refused.agentA.id,
        providerName,
        step: 'detach',
        code: 'rpc',
      });
    } finally {
      await refused.app.close();
    }
  });

  it('a detach NOT_FOUND (sandbox already gone) is tolerated: 204 and the deletes run', async () => {
    const gone = await setup();
    try {
      const created = await withSession(
        gone.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(gone.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const providerName = credentialProviderName(created.json().id);
      gone.gateway.detachSandboxProvider = async () => {
        throw new SdkError('not_found', 'sandbox not found');
      };
      gone.gateway.calls.length = 0;
      const res = await withSession(
        gone.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(gone.agentA)}/${created.json().id}`,
      });
      expect(res.statusCode).toBe(204);
      expect(gone.gateway.providerDeletes).toEqual([providerName]);
      expect(gone.gateway.profileDeletes).toEqual([providerName]);
      expect(await gone.credStore.list(gone.agentA.id)).toHaveLength(0);
    } finally {
      await gone.app.close();
    }
  });
});

describe('GET ordered rows', () => {
  it('returns rows ordered created_at, name with exactly the read-surface keys', async () => {
    for (const [i, envVar] of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENCODE_API_KEY'].entries()) {
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(ctx.agentA),
        payload: { ...VALID_BODY, name: `key-${i}`, envVar },
      });
      expect(res.statusCode).toBe(201);
    }
    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({ method: 'GET', url: credUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows.map((r: { name: string }) => r.name)).toEqual(['key-0', 'key-1', 'key-2']);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        'createdAt',
        'envVar',
        'hosts',
        'id',
        'name',
        'needsReEntry',
      ]);
    }
  });

  it('an agent with no credentials -> 200 []', async () => {
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: credUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});

// #191 — the derived needs-re-entry marker: a boolean computed by comparing
// the LIVE platform profile against the current regeneration. Never stored,
// never a 500, and never fabricated when the catalog row is unreadable.
describe('GET needsReEntry marker (#191)', () => {
  async function createCredential(name: string): Promise<{
    id: string;
    name: string;
    envVar: string;
    hosts: string[];
  }> {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: credUrl(ctx.agentA),
      payload: { ...VALID_BODY, name, envVar: envVarFor(name) },
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  function liveProfileFor(cred: {
    id: string;
    name: string;
    envVar: string;
    hosts: string[];
  }): ProfileLive {
    return {
      ...regenerateCredentialProfile({
        harness: 'ccbox',
        providerName: credentialProviderName(cred.id),
        credentialName: cred.name,
        envVar: cred.envVar,
        hosts: cred.hosts,
        profileTemplate: null,
      }).profile,
      resourceVersion: 5n,
    };
  }

  it('marks a drifted or missing profile true and an in-sync one false', async () => {
    const inSync = await createCredential('key-in-sync');
    const drifted = await createCredential('key-drifted');
    const missing = await createCredential('key-missing');
    ctx.gateway.liveProfiles.push(liveProfileFor(inSync), {
      ...liveProfileFor(drifted),
      displayName: 'stale',
      resourceVersion: 6n,
    });

    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({ method: 'GET', url: credUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const byName = new Map(
      (res.json() as Array<{ name: string; needsReEntry?: boolean }>).map((row) => [row.name, row]),
    );
    expect(byName.get(inSync.name)?.needsReEntry).toBe(false);
    expect(byName.get(drifted.name)?.needsReEntry).toBe(true);
    expect(byName.get(missing.name)?.needsReEntry).toBe(true);
  });

  // #302 — the list marker is the fourth composition site; a regression here
  // would flag every proxy-deployment credential forever (refresh writes the
  // derived path, so it could never clear the marker).
  it('#302 — the marker composes the deployment path: /maas/v1/** in sync, /v1/** drifted', async () => {
    const proxied = await setup({
      endpointPathFor: (harness) => (harness === 'ccbox' ? '/maas/v1/**' : '/v1/**'),
    });
    try {
      const created = await withSession(
        proxied.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(proxied.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const cred = created.json() as {
        id: string;
        name: string;
        envVar: string;
        hosts: string[];
      };
      const compose = (endpointPath?: string): ProfileLive => ({
        ...regenerateCredentialProfile({
          harness: 'ccbox',
          providerName: credentialProviderName(cred.id),
          credentialName: cred.name,
          envVar: cred.envVar,
          hosts: cred.hosts,
          profileTemplate: null,
          endpointPath,
        }).profile,
        resourceVersion: 5n,
      });

      proxied.gateway.liveProfiles.push(compose('/maas/v1/**'));
      let res = await withSession(
        proxied.app,
        SHARED_USER,
      )({
        method: 'GET',
        url: credUrl(proxied.agentA),
      });
      expect((res.json() as Array<{ needsReEntry?: boolean }>)[0]?.needsReEntry).toBe(false);

      // The pre-#302 composition is drift on this deployment.
      proxied.gateway.liveProfiles.length = 0;
      proxied.gateway.liveProfiles.push(compose());
      res = await withSession(
        proxied.app,
        SHARED_USER,
      )({
        method: 'GET',
        url: credUrl(proxied.agentA),
      });
      expect((res.json() as Array<{ needsReEntry?: boolean }>)[0]?.needsReEntry).toBe(true);
    } finally {
      await proxied.app.close();
    }
  });

  it('zero credentials make no platform-profile call', async () => {
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: credUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    expect(ctx.gateway.calls.some((call) => call.op === 'listPlatformProfiles')).toBe(false);
  });

  it('a platform-profile read failure answers 200 unmarked with one warn (never a 500)', async () => {
    const streams = captureStream();
    const failed = await setup({
      gateway: { failListPlatformProfiles: true },
      // #334 — the POST must not hit the failing read: an empty platform
      // provider skips the guard (the GET still exercises the failure).
      platformProviders: { ...DEFAULT_PROVIDERS, ccbox: '' },
      logger: true,
      logStream: streams.stream,
    });
    try {
      const created = await withSession(
        failed.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(failed.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const res = await withSession(
        failed.app,
        SHARED_USER,
      )({ method: 'GET', url: credUrl(failed.agentA) });
      expect(res.statusCode).toBe(200);
      const rows = res.json() as Array<{ name: string; needsReEntry?: boolean }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('needsReEntry');
      expect(streams.text()).toContain('needsReEntry derivation skipped');
    } finally {
      await failed.app.close();
    }
  });

  it('no harness catalog row omits the field instead of fabricating a marker', async () => {
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        credentials: {
          store: ctx.credStore,
          gateway: ctx.gateway,
          credentialMaxPerAgent: 20,
        },
      },
    });
    try {
      const created = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(ctx.agentA),
        payload: VALID_BODY,
      });
      expect(created.statusCode).toBe(201);
      const res = await withSession(app, SHARED_USER)({ method: 'GET', url: credUrl(ctx.agentA) });
      expect(res.statusCode).toBe(200);
      const rows = res.json() as Array<{ name: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('needsReEntry');
    } finally {
      await app.close();
    }
  });
});

// #90 (9.4) — a harness catalog profile template is the base of the relayed
// provider profile; the request's env var and hosts still drive the
// credential entry and the endpoint list, and `id` stays the provider name.
describe('harness profile template (#90, 9.4)', () => {
  const TEMPLATE: HarnessProfileTemplate = {
    displayName: 'Claude Code profile',
    description: 'catalog-supplied',
    category: 'agent',
    inferenceCapable: false,
    binaries: [{ path: '/usr/local/bin/claude' }],
    credentials: [
      { name: 'api_key', authStyle: 'bearer', headerName: 'authorization', required: true },
    ],
    endpoints: [{ port: 8443, path: '/api/**', access: 'read-only' }],
  };

  it('merges the template as the base, keeping the request-driven entry and endpoints', async () => {
    await ctx.harnessStore.updateHarness('ccbox', { profileTemplate: TEMPLATE });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'POST', url: credUrl(ctx.agentA), payload: VALID_BODY });
    expect(res.statusCode).toBe(201);

    const profile = ctx.gateway.imports[0]?.[0]?.profile;
    expect(profile).toMatchObject({
      id: expect.stringMatching(/^aj-/),
      displayName: 'Claude Code profile',
      description: 'catalog-supplied',
      category: ProviderProfileCategory.AGENT,
      inferenceCapable: false,
      binaries: [{ path: '/usr/local/bin/claude' }],
    });
    // The request's env var drives the credential entry ...
    expect(profile?.credentials).toEqual([
      {
        name: 'api_key',
        description: '',
        envVars: [VALID_BODY.envVar],
        required: true,
        authStyle: 'bearer',
        headerName: 'authorization',
        queryParam: '',
        pathTemplate: '',
      },
    ]);
    // ... and its hosts drive the endpoints (the template supplies attributes).
    expect(profile?.endpoints).toEqual([
      {
        host: VALID_BODY.hosts[0],
        port: 8443,
        protocol: 'rest',
        access: NetworkAccessPreset.READ_ONLY,
        enforcement: NetworkEnforcementMode.ENFORCE,
        tls: NetworkTlsMode.UNSPECIFIED,
        path: '/api/**',
        allowUninspectedCredentials: false,
      },
    ]);
  });

  it('a NULL template keeps the generated profile unchanged', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'POST', url: credUrl(ctx.agentA), payload: VALID_BODY });
    expect(res.statusCode).toBe(201);
    const profile = ctx.gateway.imports[0]?.[0]?.profile;
    expect(profile).toEqual(
      generateCredentialProfile({
        harness: 'ccbox',
        providerName: String(profile?.id),
        credentialName: VALID_BODY.name,
        envVar: VALID_BODY.envVar,
        hosts: VALID_BODY.hosts,
      }),
    );
  });

  it('an invalid stored template is ignored (warn) and the create still succeeds', async () => {
    await ctx.harnessStore.updateHarness('ccbox', {
      // Bypasses the admin write validation on purpose: a row written by an
      // older/newer build must never block a credential create.
      profileTemplate: {
        credentials: [{ envVars: ['OPENAI_API_KEY'] }],
      } as unknown as HarnessProfileTemplate,
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'POST', url: credUrl(ctx.agentA), payload: VALID_BODY });
    expect(res.statusCode).toBe(201);
    expect(ctx.gateway.imports[0]?.[0]?.profile?.displayName).toBe(
      `agent credential ${VALID_BODY.name}`,
    );
  });
});

// #177 — the admin ceiling at the create boundary: a host outside the
// ceiling is refused 400 `credential_host_refused` before any row insert,
// secret registration or gateway call (fail-closed); a blocklisted host is
// refused even under an open ['*'] ceiling (#91 deny precedence); a cold
// ceiling read is 502 `credential_ceiling_unavailable` with the store
// untouched; and a profile template cannot smuggle hosts past the check.
describe('per-agent credential cap (#184)', () => {
  const CAP = 2;

  it('201 at cap-1 (the store filled to cap-1, the POST is the last allowed)', async () => {
    const capped = await setup({ credentialMaxPerAgent: CAP });
    try {
      for (const name of ['pre-1']) {
        const seeded = await withSession(
          capped.app,
          OWNER,
        )({
          method: 'POST',
          url: credUrl(capped.agentA),
          payload: { ...VALID_BODY, name, envVar: envVarFor(name) },
        });
        expect(seeded.statusCode).toBe(201);
      }
      // cap-1 rows seeded; the boundary POST is the last allowed insert.
      const boundary = await withSession(
        capped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(capped.agentA),
        payload: { ...VALID_BODY, name: 'boundary', envVar: envVarFor('boundary') },
      });
      expect(boundary.statusCode).toBe(201);
      expect(await capped.credStore.list(capped.agentA.id)).toHaveLength(CAP);
    } finally {
      await capped.app.close();
    }
  });

  it('409 credential_limit_reached at the cap, no gateway call, no row', async () => {
    const capped = await setup({ credentialMaxPerAgent: CAP });
    try {
      for (const name of ['pre-1', 'pre-2']) {
        const seeded = await withSession(
          capped.app,
          OWNER,
        )({
          method: 'POST',
          url: credUrl(capped.agentA),
          payload: { ...VALID_BODY, name, envVar: envVarFor(name) },
        });
        expect(seeded.statusCode).toBe(201);
      }
      const res = await withSession(
        capped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(capped.agentA),
        payload: { ...VALID_BODY, name: 'over', envVar: envVarFor('over') },
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'credential_limit_reached');
      // The 2 seeded creates made list+import+create each (6); the refused
      // POST's one collision list is the 7th — no import, no provider write.
      expect(capped.gateway.calls).toHaveLength(7);
      expect(capped.gateway.calls.filter((c) => c.op === 'deleteProvider')).toHaveLength(0);
      expect(await capped.credStore.list(capped.agentA.id)).toHaveLength(2);
    } finally {
      await capped.app.close();
    }
  });

  it('cap 0 = disabled (uncapped)', async () => {
    const uncapped = await setup({ credentialMaxPerAgent: 0 });
    try {
      for (const name of ['u-1', 'u-2', 'u-3']) {
        const res = await withSession(
          uncapped.app,
          OWNER,
        )({
          method: 'POST',
          url: credUrl(uncapped.agentA),
          payload: { ...VALID_BODY, name, envVar: envVarFor(name) },
        });
        expect(res.statusCode).toBe(201);
      }
      expect(await uncapped.credStore.list(uncapped.agentA.id)).toHaveLength(3);
    } finally {
      await uncapped.app.close();
    }
  });

  it('the gateway-failure-after-counted-insert compensation still answers 502 (contract unchanged)', async () => {
    const capped = await setup({
      credentialMaxPerAgent: 1,
      gateway: { failCreateProvider: true },
    });
    try {
      // Fill the single slot with a row the memory store seeded directly
      // (cap-1 = 0 slots): the counted insert throws BEFORE the gateway is
      // ever reached, so compensation cannot run — assert the 409 instead.
      // The compensation contract is proven at cap-1 slots by the seeded
      // store: seed 0 rows, cap 1 → the POST inserts row 1 (inside the
      // limit) and the gateway create fails → full compensation.
      const res = await withSession(
        capped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(capped.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_provider_failed');
      const ops = capped.gateway.calls.map((c) => c.op);
      expect(ops).toEqual([
        'listPlatformProfiles',
        'importPlatformProfiles',
        'createProvider',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      // #248 — the compensation never detaches.
      expect(capped.gateway.detachCalls).toEqual([]);
      expect(await capped.credStore.list(capped.agentA.id)).toHaveLength(0);
    } finally {
      await capped.app.close();
    }
  });
});

describe('admin ceiling at the create boundary (#177)', () => {
  const NARROW_CEILING: NetworkCeilingProvider = {
    get: async () => ({ globalAllow: ['github.com'], globalBlock: [], source: 'database' }),
    invalidate: () => {},
  };

  it('a host outside a narrow ceiling -> 400 credential_host_refused, no row, no gateway call', async () => {
    const scoped = await setup({ networkCeiling: NARROW_CEILING });
    try {
      const res = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, hosts: ['maas.example.com', 'evil.io'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_host_refused');
      // The body names the refused host (non-secret) — never the value.
      expect(res.json().error.message).toContain('evil.io');
      expect(JSON.stringify(res.json())).not.toContain(SENTINEL_VALUE);
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toEqual([]);
      expect(scoped.gateway.calls).toHaveLength(0);
      // The config version was not bumped (no write happened at all).
      const config = await scoped.store.getConfig(scoped.agentA.id);
      expect(config.configVersion).toBe(0);
    } finally {
      await scoped.app.close();
    }
  });

  it("a blocklisted host under an open ['*'] ceiling -> 400 (deny precedence, #91)", async () => {
    const scoped = await setup({
      networkCeiling: {
        get: async () => ({
          globalAllow: ['*'],
          globalBlock: ['evil.io'],
          source: 'database',
        }),
        invalidate: () => {},
      },
    });
    try {
      const res = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, hosts: ['evil.io'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_host_refused');
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toEqual([]);
    } finally {
      await scoped.app.close();
    }
  });

  it('all hosts inside the ceiling -> 201 unchanged', async () => {
    const scoped = await setup({ networkCeiling: NARROW_CEILING });
    try {
      const res = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, hosts: ['github.com'] },
      });
      expect(res.statusCode).toBe(201);
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toHaveLength(1);
    } finally {
      await scoped.app.close();
    }
  });

  it('a cold ceiling provider -> 502 credential_ceiling_unavailable, store empty, no gateway calls', async () => {
    const scoped = await setup({
      networkCeiling: {
        get: async () => {
          throw new Error('ceiling store down');
        },
        invalidate: () => {},
      },
    });
    try {
      const res = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(502);
      expectErrorBody(res.json(), 'credential_ceiling_unavailable');
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toEqual([]);
      expect(scoped.gateway.calls).toHaveLength(0);
    } finally {
      await scoped.app.close();
    }
  });

  it('a profile template does not bypass the check (the request hosts still drive the endpoints)', async () => {
    const scoped = await setup({ networkCeiling: NARROW_CEILING });
    try {
      await scoped.harnessStore.updateHarness('ccbox', {
        profileTemplate: {
          displayName: 'Claude Code profile',
          description: 'catalog-supplied',
          category: 'agent',
          inferenceCapable: false,
          binaries: [{ path: '/usr/local/bin/claude' }],
          credentials: [
            { name: 'api_key', authStyle: 'bearer', headerName: 'authorization', required: true },
          ],
          endpoints: [{ port: 8443, path: '/api/**', access: 'read-only' }],
        } as HarnessProfileTemplate,
      });
      const res = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, hosts: ['evil.io'] },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'credential_host_refused');
      expect(scoped.gateway.calls).toHaveLength(0);
    } finally {
      await scoped.app.close();
    }
  });

  it('the env fallback (no wired provider) enforces the narrow ceiling both ways', async () => {
    const scoped = await setup({ networkGlobalAllowOnly: ['github.com'] });
    try {
      // Refused: outside the fallback allowlist, before any row or gateway call.
      const refused = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, hosts: ['evil.io'] },
      });
      expect(refused.statusCode).toBe(400);
      expectErrorBody(refused.json(), 'credential_host_refused');
      expect(refused.json().error.message).toContain('evil.io');
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toEqual([]);
      expect(scoped.gateway.calls).toHaveLength(0);
      // Admitted: inside the fallback allowlist (the same resolveCeiling path).
      const admitted = await withSession(
        scoped.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(scoped.agentA),
        payload: { ...VALID_BODY, name: 'inside-key', hosts: ['github.com'] },
      });
      expect(admitted.statusCode).toBe(201);
      expect(await scoped.credStore.listProviderNames(scoped.agentA.id)).toHaveLength(1);
    } finally {
      await scoped.app.close();
    }
  });
});

// #176 — the create joins the per-agent lock, so a POST can never interleave
// a delete's provider-name read/teardown: it either lands wholly before the
// DELETE acquires the lock (and its provider is torn down by that delete) or
// waits, then finds no row (404) or a bound-exceeded refusal (409) — and
// writes nothing.
describe('POST vs agent DELETE race (#176)', () => {
  it('a credential POST queued behind a DELETE blocked in runtime.remove answers 404 and writes nothing', async () => {
    const raced = await setup();
    try {
      const entered = deferred();
      const gate = deferred();
      const postAuthorized = deferred();
      raced.runtime.remove = async () => {
        entered.resolve();
        await gate.promise;
      };
      const deleteRes = withSession(
        raced.app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${raced.agentA.id}?deleteData=true` });
      // The DELETE holds the lock from inside runtime.remove onwards.
      await entered.promise;
      // The DELETE's own two lookups (auth, in-lock re-check) already ran;
      // the next call is the POST's authorization lookup — the signal that
      // the POST is mid-flight while the DELETE still holds the lock.
      const baseLookup = raced.store.getAgentWithShares.bind(raced.store);
      raced.store.getAgentWithShares = async (id) => {
        const row = await baseLookup(id);
        postAuthorized.resolve();
        return row;
      };
      const postRes = withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: VALID_BODY,
      });
      await postAuthorized.promise;
      gate.resolve();
      const [del, post] = await Promise.all([deleteRes, postRes]);
      expect(del.statusCode).toBe(204);
      expect(post.statusCode).toBe(404);
      expectErrorBody(post.json(), 'agent_not_found');
      // Nothing written: no profile import, no provider create, no row.
      expect(raced.gateway.calls).toEqual([]);
      expect(await raced.credStore.list(raced.agentA.id)).toEqual([]);
      expect(await raced.store.getAgentWithShares(raced.agentA.id)).toBeUndefined();
    } finally {
      await raced.app.close();
    }
  });

  it('a POST waiting past the lock bound answers 409 agent_busy with nothing written', async () => {
    const raced = await setup({ lockWaitMs: 1000 });
    try {
      const entered = deferred();
      const gate = deferred();
      raced.runtime.remove = async () => {
        entered.resolve();
        await gate.promise;
      };
      const deleteRes = withSession(
        raced.app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${raced.agentA.id}?deleteData=true` });
      await entered.promise;
      // The DELETE still holds the lock: the POST's 1s wait expires and its
      // queued closure is cancelled — the 409 writes nothing.
      const postRes = await withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: VALID_BODY,
      });
      expect(postRes.statusCode).toBe(409);
      expectErrorBody(postRes.json(), 'agent_busy');
      expect(raced.gateway.calls).toEqual([]);
      expect(await raced.credStore.list(raced.agentA.id)).toEqual([]);
      gate.resolve();
      const del = await deleteRes;
      expect(del.statusCode).toBe(204);
      expect(await raced.store.getAgentWithShares(raced.agentA.id)).toBeUndefined();
    } finally {
      await raced.app.close();
    }
  });
});

// #235 — the credential DELETE joins the per-agent lock, so it can never land
// between a create's row insert and its provider create (the interleaving that
// left a gateway provider holding the relayed secret with no
// `agent_credentials` row while the create answered 201 for a row already
// gone). Both orderings are exercised with a gate over the fake gateway —
// every gate captures the base method and delegates, so the recorder arrays
// keep recording. A delete queued past the lock bound answers the shipped
// `409 agent_busy` with nothing written.
describe('credential DELETE vs credential POST race (#235)', () => {
  it('a DELETE fired while a POST holds the lock tears down the provider the POST created (create-then-delete)', async () => {
    const raced = await setup();
    try {
      const createEntered = deferred();
      const createGate = deferred();
      const baseCreate = raced.gateway.createProvider.bind(raced.gateway);
      raced.gateway.createProvider = async (init) => {
        createEntered.resolve();
        await createGate.promise;
        await baseCreate(init);
      };
      const postRes = withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: VALID_BODY,
      });
      await createEntered.promise;
      // Row-before-gateway (ADR-012 § Design 6): the create's row is visible
      // while its provider create is gated — the window #235 closes.
      const rows = await raced.credStore.list(raced.agentA.id);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (row === undefined) {
        throw new Error('the gated create did not insert its row');
      }
      const delRes = withSession(
        raced.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(raced.agentA)}/${row.id}`,
      });
      // One event-loop turn: post-fix the DELETE is queued behind the gated
      // POST and suspended on the lock tail; pre-fix it would run to
      // completion here (its two allowMissing deletes recording first).
      await new Promise((resolve) => setImmediate(resolve));
      createGate.resolve();
      const [post, del] = await Promise.all([postRes, delRes]);
      expect(post.statusCode).toBe(201);
      expect(del.statusCode).toBe(204);
      const providerName = credentialProviderName(post.json().id);
      expect(raced.gateway.calls.map((c) => c.op)).toEqual([
        'listPlatformProfiles',
        'importPlatformProfiles',
        'createProvider',
        'detachSandboxProvider',
        'deleteProvider',
        'deleteProviderProfile',
      ]);
      // The DELETE released exactly the provider and profile the create had
      // admitted: no orphan left for the sweep.
      expect(raced.gateway.creates.map((c) => c.name)).toEqual([providerName]);
      expect(raced.gateway.providerDeletes).toEqual([providerName]);
      expect(raced.gateway.profileDeletes).toEqual([providerName]);
      expect(await raced.credStore.list(raced.agentA.id)).toEqual([]);
    } finally {
      await raced.app.close();
    }
  });

  it('a POST queued behind a DELETE in teardown runs only after the whole teardown (delete-then-create)', async () => {
    const raced = await setup();
    try {
      const seed = await withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: VALID_BODY,
      });
      expect(seed.statusCode).toBe(201);
      const first = seed.json();
      const deleteEntered = deferred();
      const deleteGate = deferred();
      const baseDeleteProvider = raced.gateway.deleteProvider.bind(raced.gateway);
      raced.gateway.deleteProvider = async (name) => {
        deleteEntered.resolve();
        await deleteGate.promise;
        await baseDeleteProvider(name);
      };
      const delRes = withSession(
        raced.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(raced.agentA)}/${first.id}`,
      });
      // The DELETE holds the lock mid-teardown (row still present).
      await deleteEntered.promise;
      const postRes = withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: { ...VALID_BODY, name: 'second-key', envVar: 'SECOND_API_KEY' },
      });
      // Two event-loop turns: the first is `light-my-request`'s request-body
      // delivery (it reads the injected payload in a setImmediate); the
      // second lets the handler clear its pre-lock awaits (session check,
      // authorization lookup) and register with `withAgentLock`. Post-fix the
      // POST is then queued behind the DELETE's held lock; pre-fix its whole
      // create has already run here, while the gate is held. One turn is not
      // enough: the POST would not have reached the lock, so the pre-fix code
      // would pass by accident (review r1, case 2).
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      deleteGate.resolve();
      const [del, post] = await Promise.all([delRes, postRes]);
      expect(del.statusCode).toBe(204);
      expect(post.statusCode).toBe(201);
      const firstProvider = credentialProviderName(first.id);
      const secondProvider = credentialProviderName(post.json().id);
      expect(raced.gateway.calls.map((c) => c.op)).toEqual([
        'listPlatformProfiles',
        'importPlatformProfiles',
        'createProvider',
        'detachSandboxProvider',
        'deleteProvider',
        'deleteProviderProfile',
        'listPlatformProfiles',
        'importPlatformProfiles',
        'createProvider',
      ]);
      expect(raced.gateway.providerDeletes).toEqual([firstProvider]);
      expect(raced.gateway.profileDeletes).toEqual([firstProvider]);
      expect(raced.gateway.creates.map((c) => c.name)).toEqual([firstProvider, secondProvider]);
      const remaining = await raced.credStore.list(raced.agentA.id);
      expect(remaining.map((r) => r.id)).toEqual([post.json().id]);
    } finally {
      await raced.app.close();
    }
  });

  it('a DELETE waiting past the lock bound answers 409 agent_busy and writes nothing', async () => {
    const raced = await setup({ lockWaitMs: 1000 });
    try {
      const seed = await withSession(
        raced.app,
        OWNER,
      )({
        method: 'POST',
        url: credUrl(raced.agentA),
        payload: VALID_BODY,
      });
      expect(seed.statusCode).toBe(201);
      const entered = deferred();
      const gate = deferred();
      raced.runtime.remove = async () => {
        entered.resolve();
        await gate.promise;
      };
      const agentDeleteRes = withSession(
        raced.app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${raced.agentA.id}?deleteData=true` });
      // The agent DELETE holds the lock from inside runtime.remove onwards.
      await entered.promise;
      const callsBefore = raced.gateway.calls.length;
      // The credential DELETE's 1s wait expires and its queued closure is
      // cancelled — the 409 wrote nothing and the row is still listed.
      const delRes = await withSession(
        raced.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `${credUrl(raced.agentA)}/${seed.json().id}`,
      });
      expect(delRes.statusCode).toBe(409);
      expectErrorBody(delRes.json(), 'agent_busy');
      expect(raced.gateway.calls.length).toBe(callsBefore);
      expect(await raced.credStore.list(raced.agentA.id)).toHaveLength(1);
      gate.resolve();
      const agentDel = await agentDeleteRes;
      expect(agentDel.statusCode).toBe(204);
    } finally {
      await raced.app.close();
    }
  });
});
