// #92 — admin shared-registry route tests over the in-memory shared
// registry store, a fake gateway profile list and the extended fake agent
// volumes (no database, no cluster). Setup mirrors `admin-routes.test.ts`:
// an admin session succeeds, an authenticated non-admin gets 403
// (`requireAdmin`), an anonymous caller gets the global gate's 401. The
// sentinel submitted in string fields must never appear in any captured
// log line or response body (invariant 3).
import { Writable } from 'node:stream';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { ProfileLive } from '../gateway/client.js';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
} from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
} from './helpers/agents.js';
import {
  TEST_ADMIN,
  TEST_ADMIN_GROUP,
  TEST_PUBLIC_URL,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { createFakeHarnessProfileRefresh } from './helpers/harnesses.js';
import {
  createMemorySharedRegistryStore,
  type MemorySharedRegistryStore,
} from './helpers/shared-registry.js';

// A value known only to the tests: no rejection message, log line or error
// body may ever carry it (invariant 3).
const SENTINEL_VALUE = 'sk-registry-sentinel-1a2b3c4d';

function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

// ProfileLive-shaped fixtures (the projected read of a live platform
// profile); the route projects them onto AvailableProviderProfile.
function profileLive(
  id: string,
  displayName: string,
  category: ProviderProfileCategory,
  hosts: string[],
  envVars: string[],
  // #92 r2 low — non-443 endpoint ports (`{ host: port }` overrides);
  // absent = every endpoint on 443.
  ports?: Record<string, number>,
): ProfileLive {
  return {
    id,
    displayName,
    description: '',
    category,
    credentials: envVars.map((name) => ({
      name,
      description: '',
      envVars: [name],
      required: true,
      authStyle: 'bearer',
      headerName: 'authorization',
      queryParam: '',
      pathTemplate: '',
    })),
    endpoints: hosts.map((host) => ({
      host,
      port: ports?.[host] ?? 443,
      protocol: '',
      tls: NetworkTlsMode.UNSPECIFIED,
      enforcement: NetworkEnforcementMode.ENFORCE,
      access: NetworkAccessPreset.READ_WRITE,
      path: '',
      allowUninspectedCredentials: false,
    })),
    binaries: [],
    inferenceCapable: false,
    discovery: { credentials: [] },
    resourceVersion: 1n,
  };
}

const FAKE_PROFILES: ProfileLive[] = [
  // #342 — the base fixtures are single-credential; the multi-credential
  // fixture below proves a selected key from a larger profile registers.
  profileLive(
    'm8-ccbox-claude-maas',
    'Claude (MaaS)',
    ProviderProfileCategory.INFERENCE,
    ['maas.example.com', 'api.example.com'],
    ['ANTHROPIC_AUTH_TOKEN'],
  ),
  profileLive(
    'm8-ocbox-opencode-maas',
    'OpenCode (MaaS)',
    ProviderProfileCategory.SOURCE_CONTROL,
    ['ocbox.example.com'],
    ['OPENCODE_API_KEY'],
  ),
  // #342 — a profile whose credential env var is in no harness's platform
  // or harness-consumed table: the empty-conflict registration case.
  profileLive(
    'm8-custom-tool-maas',
    'Custom tool (MaaS)',
    ProviderProfileCategory.SOURCE_CONTROL,
    ['custom.example.com'],
    ['CUSTOM_TOOL_KEY'],
  ),
  // #342 r5 — a multi-credential profile: registration is allowed with a
  // selected key (the row records it; the guards read the stored names).
  profileLive(
    'm8-multi-key-maas',
    'Multi key (MaaS)',
    ProviderProfileCategory.SOURCE_CONTROL,
    ['multi.example.com'],
    ['MULTI_B_KEY', 'MULTI_A_KEY'],
  ),
];

// #92 r2 low — a profile whose ONLY endpoint is host:8443: the host is a
// legal endpoint host but never reachable at the composer's port 443.
const TLS_ONLY_PROFILE: ProfileLive[] = [
  profileLive(
    'm8-ccbox-claude-maas',
    'Claude (MaaS)',
    ProviderProfileCategory.INFERENCE,
    ['maas.example.com'],
    ['ANTHROPIC_AUTH_TOKEN'],
    { 'maas.example.com': 8443 },
  ),
];

const VALID_PROVIDER_BODY = {
  providerName: 'm8-ccbox-claude-maas',
  displayName: 'Claude shared',
  hosts: ['maas.example.com'],
  envVar: 'ANTHROPIC_AUTH_TOKEN',
};

function captureStream(): { stream: import('node:stream').Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

interface Ctx {
  app: FastifyInstance;
  store: MemorySharedRegistryStore;
  volumes: AgentVolumes & {
    calls: Array<{ op: 'provision' | 'remove' | 'orphan'; volumeName: string; agentId?: string }>;
  };
  // #208 — the fake gateway's `listPlatformProfiles` call count (one entry
  // per live call the routes make), so the cache assertions are decisive.
  profileListCalls: { count: number };
}

async function setup(opts?: {
  logger?: boolean;
  logStream?: import('node:stream').Writable;
  pvcs?: Record<string, boolean>;
  pvcMeta?: Record<
    string,
    { workspaceLabel?: string | null; accessModes?: string[]; agentLabel?: string | null }
  >;
  failGetPvc?: boolean;
  // #92 r2 — the fake gateway's provider INSTANCES: name → the profile id
  // (`type`) the instance was created from. Default: one instance per
  // fixture profile with type == the profile id (the MaaS convention where
  // instance == profile id), which exercises the join without hiding it.
  providerInstances?: ReadonlyArray<{ name: string; type: string }>;
  // #208 — a mutable switch the test flips mid-run: while `fail` is true the
  // fake profile listing rejects (a gateway failure), so the "a rejected read
  // is not cached" case can toggle it back without rebuilding the app.
  profileListFailure?: { fail: boolean };
}): Promise<Ctx> {
  const store = createMemorySharedRegistryStore();
  const volumes = createFakeAgentVolumes({
    pvcs: opts?.pvcs,
    pvcMeta: opts?.pvcMeta,
    failGetPvc: opts?.failGetPvc,
  });
  const instanceTypes = new Map(
    (
      opts?.providerInstances ?? [
        { name: 'm8-ccbox-claude-maas', type: 'm8-ccbox-claude-maas' },
        { name: 'm8-ocbox-opencode-maas', type: 'm8-ocbox-opencode-maas' },
      ]
    ).map((instance) => [instance.name, instance.type]),
  );
  // #208 — the call counter plus the optional failure switch (see `Ctx`).
  const profileListCalls = { count: 0 };
  const profileListFailure = opts?.profileListFailure;
  const gateway = {
    listPlatformProfiles: async () => {
      profileListCalls.count += 1;
      if (profileListFailure?.fail === true) {
        throw new Error('gateway profile listing failed');
      }
      return FAKE_PROFILES;
    },
    // #92 r2 — the /available instance list (the modal's data source).
    // #342 r4 — the facade projects the stored credential key names too;
    // these fixtures declare none (values never exist here).
    listProviders: async () =>
      [...instanceTypes.entries()].map(([name, type]) => ({
        name,
        type,
        credentialKeys: [],
      })),
    // The identity check + profile resolver: NOT_FOUND for a name no
    // instance carries (SdkError code, what the real facade throws); the
    // answer carries the instance's `type`, which the route joins to the
    // profile by id.
    getProvider: async (name: string) => {
      const type = instanceTypes.get(name);
      if (type === undefined) {
        throw new SdkError('not_found', `no provider named ${name}`);
      }
      return { name, type };
    },
  };
  const app = await createApp({
    auth: await testAuthDeps(),
    admin: {
      refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
      exposureCatalogChanged: () => {},
      harnessStore: {
        listHarnesses: async () => [],
        listEnabledHarnesses: async () => [],
        getHarness: async () => undefined,
        insertHarness: async () => {
          throw new Error('not used');
        },
        updateHarness: async () => undefined,
        deleteHarness: async () => false,
        deleteHarnessGuarded: async () => ({ agents: 0, deleted: false }),
        countAgentsForHarness: async () => 0,
      },
      sharedRegistry: {
        store,
        gateway,
        volumes,
        configWorkspace: 'default',
        adminGroup: TEST_ADMIN_GROUP,
      },
    },
    logger: opts?.logger ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { app, store, volumes, profileListCalls };
}

let ctx: Ctx;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.app.close();
});

describe('admin authorization matrix (#92)', () => {
  const routes: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: object }> = [
    { method: 'GET' as const, url: '/api/admin/shared-providers' },
    { method: 'GET' as const, url: '/api/admin/shared-providers/available' },
    { method: 'POST' as const, url: '/api/admin/shared-providers', payload: VALID_PROVIDER_BODY },
    {
      method: 'DELETE' as const,
      url: '/api/admin/shared-providers/m8-ccbox-claude-maas',
    },
    { method: 'GET' as const, url: '/api/admin/shared-volumes' },
    {
      method: 'POST' as const,
      url: '/api/admin/shared-volumes',
      payload: { pvcName: 'team-data', displayName: 'Team data' },
    },
    { method: 'DELETE' as const, url: '/api/admin/shared-volumes/team-data' },
  ];

  it.each(routes)('authenticated non-admin -> 403 on $method $url', async (route) => {
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: route.method,
      url: route.url,
      payload: 'payload' in route ? route.payload : undefined,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'forbidden');
  });

  it.each(routes)('anonymous -> 401 on $method $url', async (route) => {
    const res = await ctx.app.inject({
      method: route.method,
      url: route.url,
      payload: 'payload' in route ? route.payload : undefined,
    });
    expect(res.statusCode).toBe(401);
    expectErrorBody(res.json(), 'unauthenticated');
  });
});

describe('GET /api/admin/shared-providers', () => {
  it('200 ordered by display name, full SharedProvider shape', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: {
        ...VALID_PROVIDER_BODY,
        providerName: 'm8-ocbox-opencode-maas',
        displayName: 'Aardvark shared',
        hosts: ['ocbox.example.com'],
        envVar: 'OPENCODE_API_KEY',
      },
    });
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: '/api/admin/shared-providers',
    });
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.displayName)).toEqual(['Aardvark shared', 'Claude shared']);
    const row = rows[1] as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual([
      'accessRule',
      'bindingRefs',
      'createdAt',
      'createdBy',
      'displayName',
      'envVar',
      'harness',
      'hosts',
      'platformEnvConflicts',
      'providerName',
    ]);
    // #454 — no logical binding names were registered with these rows.
    expect(row.bindingRefs).toEqual([]);
    expect(row.createdBy).toBe(TEST_ADMIN.sub);
    expect(new Date(row.createdAt as string).toString()).not.toBe('Invalid Date');
    // #342 — the computed warning rides every row: the ccbox row collides
    // with ccbox's platform env, the ocbox row with ocbox's.
    expect(row.platformEnvConflicts).toEqual(['ccbox']);
    expect((rows[0] as Record<string, unknown>).platformEnvConflicts).toEqual(['ocbox']);
  });
});

describe('GET /api/admin/shared-providers/available', () => {
  // #92 r2 — the INSTANCE list: one row per gateway provider instance, the
  // profile joined through `instance.type` (displayName/hosts/envVars from
  // the profile, `providerName` the submitted registry key), `registered`
  // keyed on the instance name.
  it('projects provider instances with the profile joined via instance.type; registered keyed on the instance name', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: '/api/admin/shared-providers/available',
    });
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const ccbox = rows.find((row) => row.providerName === 'm8-ccbox-claude-maas');
    expect(ccbox).toMatchObject({
      type: 'm8-ccbox-claude-maas',
      displayName: 'Claude (MaaS)',
      category: 'inference',
      hosts: ['api.example.com', 'maas.example.com'],
      envVars: ['ANTHROPIC_AUTH_TOKEN'],
      profileFound: true,
      registered: true,
    });
    expect(rows.find((row) => row.providerName === 'm8-ocbox-opencode-maas')?.registered).toBe(
      false,
    );
    // The exact wire shape: no `id` field anywhere.
    expect(Object.keys(ccbox as object).sort()).toEqual([
      'category',
      'displayName',
      'envVars',
      'hosts',
      'profileFound',
      'providerName',
      'registered',
      'type',
    ]);
    // Invariant 3: no `value` key and no sentinel anywhere in the body.
    expect(JSON.stringify(rows)).not.toContain('"value"');
    expect(JSON.stringify(rows)).not.toContain(SENTINEL_VALUE);
  });

  // #92 r2 — an instance whose type matches no live profile stays LISTED,
  // unregistrable (`profileFound: false`) with profile-derived fallbacks —
  // a hidden row would leave the admin with a 400 and nothing explaining
  // it (the frontend review's folded low).
  it('an instance whose type has no live profile is listed unregistrable with fallbacks (profileFound: false)', async () => {
    const app = (
      await setup({
        providerInstances: [
          { name: 'github', type: 'github-https' },
          { name: 'm8-ccbox-claude-maas', type: 'm8-ccbox-claude-maas' },
        ],
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: '/api/admin/shared-providers/available',
      });
      expect(res.statusCode).toBe(200);
      const rows = res.json() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      const orphan = rows.find((row) => row.providerName === 'github');
      expect(orphan).toMatchObject({
        type: 'github-https',
        displayName: 'github',
        category: 'unspecified',
        hosts: [],
        envVars: [],
        profileFound: false,
        registered: false,
      });
      expect(rows.find((row) => row.providerName === 'm8-ccbox-claude-maas')?.profileFound).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });
});

describe('platform-profile listing cache (#208)', () => {
  const available = (app: FastifyInstance) =>
    withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: '/api/admin/shared-providers/available',
    });

  it('two listings inside the 30 s window cost one gateway call; the TTL expiry re-reads', async () => {
    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      expect((await available(ctx.app)).statusCode).toBe(200);
      expect(ctx.profileListCalls.count).toBe(1);
      expect((await available(ctx.app)).statusCode).toBe(200);
      // Inside the window: served from the cache, no new gateway call.
      expect(ctx.profileListCalls.count).toBe(1);
      clock.mockReturnValue(realNow + 30_001);
      expect((await available(ctx.app)).statusCode).toBe(200);
      // Past the TTL: a fresh read.
      expect(ctx.profileListCalls.count).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('concurrent listings inside the window share one in-flight gateway call (single-flight)', async () => {
    const [first, second] = await Promise.all([available(ctx.app), available(ctx.app)]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(ctx.profileListCalls.count).toBe(1);
  });

  it('a successful registration drops the cached window (the next listing re-reads)', async () => {
    expect((await available(ctx.app)).statusCode).toBe(200);
    expect(ctx.profileListCalls.count).toBe(1);
    const registered = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    expect(registered.statusCode).toBe(201);
    // The write path resolves the profile LIVE, never from the cache.
    expect(ctx.profileListCalls.count).toBe(2);
    expect((await available(ctx.app)).statusCode).toBe(200);
    expect(ctx.profileListCalls.count).toBe(3);
  });

  it('a rejected listing is never cached: the next load retries and succeeds', async () => {
    const profileListFailure = { fail: true };
    const local = await setup({ profileListFailure });
    try {
      expect((await available(local.app)).statusCode).toBe(500);
      expect(local.profileListCalls.count).toBe(1);
      profileListFailure.fail = false;
      expect((await available(local.app)).statusCode).toBe(200);
      expect(local.profileListCalls.count).toBe(2);
    } finally {
      await local.app.close();
    }
  });
});

describe('POST /api/admin/shared-providers', () => {
  it('happy: 201 with createdBy = the admin sub', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      providerName: 'm8-ccbox-claude-maas',
      displayName: 'Claude shared',
      harness: null,
      hosts: ['maas.example.com'],
      envVar: 'ANTHROPIC_AUTH_TOKEN',
      // #342 — the registration response carries the computed warning.
      platformEnvConflicts: ['ccbox'],
      createdBy: TEST_ADMIN.sub,
    });
  });

  it('registers logical binding names; a second registration cannot claim one (#454)', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: {
        ...VALID_PROVIDER_BODY,
        bindingRefs: ['org-model-default', 'org-model-fallback'],
      },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as { bindingRefs: string[] }).bindingRefs).toEqual([
      'org-model-default',
      'org-model-fallback',
    ]);
    // A different live instance may not claim the same logical name.
    const duplicate = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: {
        providerName: 'm8-ocbox-opencode-maas',
        displayName: 'Aardvark shared',
        hosts: ['ocbox.example.com'],
        envVar: 'OPENCODE_API_KEY',
        bindingRefs: ['org-model-default'],
      },
    });
    expect(duplicate.statusCode).toBe(409);
    expect((duplicate.json() as { error: { code: string } }).error.code).toBe('binding_ref_taken');
    // The refused registration left no row behind (one provider listed).
    const listed = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ method: 'GET', url: '/api/admin/shared-providers' });
    expect(
      (listed.json() as Array<{ providerName: string }>).map((row) => row.providerName),
    ).toEqual(['m8-ccbox-claude-maas']);
  });

  it('refuses malformed bindingRefs (empty, too many, non-string) (#454)', async () => {
    for (const bindingRefs of [
      [],
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
      ['ok', 7],
      ['   '],
    ]) {
      const res = await withSession(
        ctx.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: { ...VALID_PROVIDER_BODY, bindingRefs },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe(
        'invalid_shared_provider',
      );
    }
  });

  it('trims bindingRefs and stores each logical name once (#454)', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: { ...VALID_PROVIDER_BODY, bindingRefs: ['  logical-a  ', 'logical-a'] },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { bindingRefs: string[] };
    expect(body.bindingRefs).toEqual(['logical-a']);
  });

  // #342 — a variable in no harness's platform/consumed table warns about
  // nothing (registration stays allowed either way; the attachment is the
  // refusal).
  it('#342 registers a non-colliding env var with an empty warning list', async () => {
    const local = await setup({
      providerInstances: [{ name: 'custom-inst', type: 'm8-custom-tool-maas' }],
    });
    try {
      const res = await withSession(
        local.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: {
          providerName: 'custom-inst',
          displayName: 'Custom shared',
          hosts: ['custom.example.com'],
          envVar: 'CUSTOM_TOOL_KEY',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().platformEnvConflicts).toEqual([]);
    } finally {
      await local.app.close();
    }
  });

  // #342 r5 — a multi-credential profile is registrable: the row records
  // the SELECTED env var, and the collision guards read the instance's
  // stored credential names, so the profile's other keys are still checked
  // at attach and at credential create.
  it('#342 r5 registers a multi-credential profile with the selected env var', async () => {
    const local = await setup({
      providerInstances: [{ name: 'multi-inst', type: 'm8-multi-key-maas' }],
    });
    try {
      const res = await withSession(
        local.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: {
          providerName: 'multi-inst',
          displayName: 'Multi shared',
          hosts: ['multi.example.com'],
          envVar: 'MULTI_A_KEY',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        providerName: 'multi-inst',
        displayName: 'Multi shared',
        envVar: 'MULTI_A_KEY',
      });
      // MULTI_A_KEY is in no harness's platform table: no warning.
      expect(res.json().platformEnvConflicts).toEqual([]);
      const rows = await local.store.listSharedProviders();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.envVar).toBe('MULTI_A_KEY');
    } finally {
      await local.app.close();
    }
  });

  it('#342 r5 refuses a selected env var the multi-credential profile does not declare', async () => {
    const local = await setup({
      providerInstances: [{ name: 'multi-inst', type: 'm8-multi-key-maas' }],
    });
    try {
      const res = await withSession(
        local.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: {
          providerName: 'multi-inst',
          displayName: 'Multi shared',
          hosts: ['multi.example.com'],
          envVar: 'MULTI_C_KEY',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_shared_provider');
      expect(res.json().error.message).toBe(
        'envVar must be one of the provider profile credential env vars',
      );
      expect(await local.store.listSharedProviders()).toEqual([]);
    } finally {
      await local.app.close();
    }
  });

  // #354 — endpoint exclusivity (S18): the console's own host (the
  // AUTH_PUBLIC_URL origin the app derives) cannot enter the registry as a
  // provider endpoint, whatever the live profile lists. Nothing registered.
  it('hosts naming the console host -> 400 console_host_reserved, nothing registered', async () => {
    const consoleHost = new URL(TEST_PUBLIC_URL).hostname;
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: { ...VALID_PROVIDER_BODY, hosts: [consoleHost] },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'console_host_reserved');
    expect(await ctx.store.listSharedProviders()).toEqual([]);
  });

  // #92 r2 — the profile is resolved THROUGH the instance: `getProvider`
  // succeeds (an instance named `github` exists) but its `type` matches no
  // live profile id (deleted/renamed under the live instance) → 409
  // shared_provider_unknown. Not a 400: the admin's key is fine; the
  // gateway's profile state is what is missing.
  it('instance exists but its type matches no live profile -> 409 shared_provider_unknown', async () => {
    const app = (
      await setup({
        providerInstances: [{ name: 'm8-ccbox-claude-maas', type: 'deleted-profile' }],
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'shared_provider_unknown');
    } finally {
      await app.close();
    }
  });

  it('a host outside the profile endpoints -> 400 invalid_shared_provider', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: { ...VALID_PROVIDER_BODY, hosts: ['elsewhere.example.com'] },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_shared_provider');
  });

  it('an envVar outside the profile credentials -> 400 invalid_shared_provider', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: { ...VALID_PROVIDER_BODY, envVar: 'NOT_ON_PROFILE' },
    });
    expect(res.statusCode).toBe(400);

    expectErrorBody(res.json(), 'invalid_shared_provider');
  });

  // #92 r1 M2 / r2 — the IDENTITY check: the registry key is consumed as a
  // provider INSTANCE name at attach, so the gateway's getProvider must
  // answer it. A name no instance carries (the profile id of a renamed
  // instance, e.g. `github-https` when the instance is `github`) is refused
  // with the distinct no-instance message.
  it('no provider instance carries the name -> 400 invalid_shared_provider (no-instance message)', async () => {
    const app = (await setup({ providerInstances: [] })).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('invalid_shared_provider');
      expect(body.error.message).toContain('no provider instance');
      // The advice is actionable: it names the instance-vs-profile-id
      // distinction and the gateway command that creates the instance.
      expect(body.error.message).toContain('provider instance name');
      expect(body.error.message).toContain('openshell provider create');
    } finally {
      await app.close();
    }
  });

  // #92 r2 — the runbook's renamed instance is now REGISTRABLE: the
  // instance `github` created from the `github-https`-shaped profile
  // resolves its profile through `instance.type`, not the registry key.
  it('renamed instance (github from github-https) -> 201 with the profile resolved via instance.type', async () => {
    const app = (
      await setup({
        providerInstances: [{ name: 'github', type: 'm8-ccbox-claude-maas' }],
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: {
          providerName: 'github',
          displayName: 'GitHub shared',
          hosts: ['maas.example.com'],
          envVar: 'ANTHROPIC_AUTH_TOKEN',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        providerName: 'github',
        hosts: ['maas.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
      });
    } finally {
      await app.close();
    }
  });

  it('getProvider reports the instance -> 201 (the happy path over a real instance name)', async () => {
    // The default setup answers getProvider for both fixture profile ids
    // (the MaaS convention where instance == profile id): the base happy
    // path already proves this leg — pinned again here against a setup
    // that explicitly lists ONLY the requested name.
    const app = (
      await setup({
        providerInstances: [{ name: 'm8-ccbox-claude-maas', type: 'm8-ccbox-claude-maas' }],
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ providerName: 'm8-ccbox-claude-maas' });
    } finally {
      await app.close();
    }
  });

  it('getProvider transport failure (a non-not_found SdkError) -> 500, fail-closed', async () => {
    const store = createMemorySharedRegistryStore();
    const volumes = createFakeAgentVolumes();
    const gateway = {
      listPlatformProfiles: async () => FAKE_PROFILES,
      listProviders: async () => [],
      getProvider: async () => {
        throw new SdkError('rpc', 'gateway down');
      },
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      admin: {
        refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
        harnessStore: {
          listHarnesses: async () => [],
          listEnabledHarnesses: async () => [],
          getHarness: async () => undefined,
          insertHarness: async () => {
            throw new Error('not used');
          },
          updateHarness: async () => undefined,
          deleteHarness: async () => false,
          deleteHarnessGuarded: async () => ({ agents: 0, deleted: false }),
          countAgentsForHarness: async () => 0,
        },
        sharedRegistry: {
          store,
          gateway,
          volumes,
          configWorkspace: 'default',
          adminGroup: TEST_ADMIN_GROUP,
        },
      },
    });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      expect((await store.listSharedProviders()).length).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('duplicate providerName -> 409 shared_provider_exists', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: { ...VALID_PROVIDER_BODY, displayName: 'Other' },
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'shared_provider_exists');
  });

  it('duplicate displayName -> 409 shared_provider_exists', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: {
        ...VALID_PROVIDER_BODY,
        providerName: 'm8-ocbox-opencode-maas',
        hosts: ['ocbox.example.com'],
        envVar: 'OPENCODE_API_KEY',
      },
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'shared_provider_exists');
  });

  it('wildcard host -> 400; empty hosts -> 400; bad harness -> 400; oversized field -> 400; unknown key -> 400', async () => {
    const admin = withSession(ctx.app, TEST_ADMIN);
    const post = (payload: object) =>
      admin({ method: 'POST', url: '/api/admin/shared-providers', payload });

    const wildcard = await post({ ...VALID_PROVIDER_BODY, hosts: ['*.example.com'] });
    expect(wildcard.statusCode).toBe(400);
    expectErrorBody(wildcard.json(), 'invalid_shared_provider');

    const empty = await post({ ...VALID_PROVIDER_BODY, hosts: [] });
    expect(empty.statusCode).toBe(400);

    const badHarness = await post({ ...VALID_PROVIDER_BODY, harness: 'not-a-harness' });
    expect(badHarness.statusCode).toBe(400);

    const oversized = await post({ ...VALID_PROVIDER_BODY, providerName: 'x'.repeat(256) });
    expect(oversized.statusCode).toBe(400);

    const unknownKey = await post({ ...VALID_PROVIDER_BODY, value: SENTINEL_VALUE });
    expect(unknownKey.statusCode).toBe(400);
    // Invariant 3: the sentinel never reaches a response body.
    expect(JSON.stringify(unknownKey.json())).not.toContain(SENTINEL_VALUE);
  });

  // #92 r2 low — the port-443 leg: the composer emits port 443 for
  // `shared-provider` rules, so a profile whose endpoint is only
  // `host:8443` must NOT register green — its declared host would never be
  // reachable at 443.
  it('an endpoint only on port 8443 -> 400 invalid_shared_provider (the port-443 leg)', async () => {
    const store = createMemorySharedRegistryStore();
    const volumes = createFakeAgentVolumes();
    const gateway = {
      listPlatformProfiles: async () => TLS_ONLY_PROFILE,
      listProviders: async () => [
        { name: 'm8-ccbox-claude-maas', type: 'm8-ccbox-claude-maas', credentialKeys: [] },
      ],
      getProvider: async (name: string) => ({ name, type: 'm8-ccbox-claude-maas' }),
    };
    const app = await createApp({
      auth: await testAuthDeps(),
      admin: {
        refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
        harnessStore: {
          listHarnesses: async () => [],
          listEnabledHarnesses: async () => [],
          getHarness: async () => undefined,
          insertHarness: async () => {
            throw new Error('not used');
          },
          updateHarness: async () => undefined,
          deleteHarness: async () => false,
          deleteHarnessGuarded: async () => ({ agents: 0, deleted: false }),
          countAgentsForHarness: async () => 0,
        },
        sharedRegistry: {
          store,
          gateway,
          volumes,
          configWorkspace: 'default',
          adminGroup: TEST_ADMIN_GROUP,
        },
      },
    });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('invalid_shared_provider');
      expect(body.error.message).toContain('port 443');
      expect((await store.listSharedProviders()).length).toBe(0);
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/admin/shared-providers/:providerName', () => {
  it('204 when unreferenced; 404 when unknown', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    const ok = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/shared-providers/m8-ccbox-claude-maas',
    });
    expect(ok.statusCode).toBe(204);

    const missing = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/shared-providers/m8-ccbox-claude-maas',
    });
    expect(missing.statusCode).toBe(404);
    expectErrorBody(missing.json(), 'shared_provider_not_found');
  });

  it('409 shared_provider_in_use when an agent attaches it', async () => {
    await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-providers',
      payload: VALID_PROVIDER_BODY,
    });
    ctx.store.agentSharedProviders.set('agent-1', ['m8-ccbox-claude-maas']);
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/shared-providers/m8-ccbox-claude-maas',
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'shared_provider_in_use');
  });
});

describe('POST /api/admin/shared-volumes', () => {
  it('happy: 201 for an existing attachable PVC; unbound allowed (the fake ignores binding)', async () => {
    const app = (await setup({ pvcs: { 'team-data': true } })).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: TEST_ADMIN.sub,
      });
    } finally {
      await app.close();
    }
  });

  it('PVC missing -> 400 shared_volume_pvc_missing', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/shared-volumes',
      payload: { pvcName: 'nope', displayName: 'Nope' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'shared_volume_pvc_missing');
  });

  // #92 r1 M3 — the registration must be a SUPERSET of what the boundary
  // enforces at attach, not a subset: one code `shared_volume_not_attachable`,
  // a reason-specific message, each refusal pinned through the fake
  // volumes' KubeRequest-backed getPvc seam.
  it('PVC without the workspace label -> 400 shared_volume_not_attachable naming the missing label', async () => {
    const app = (
      await setup({
        pvcs: { 'team-data': true },
        pvcMeta: { 'team-data': { workspaceLabel: null, accessModes: ['ReadWriteMany'] } },
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('shared_volume_not_attachable');
      expect(body.error.message).toContain('workspace label');
    } finally {
      await app.close();
    }
  });

  it('PVC labeled for a different workspace -> 400 shared_volume_not_attachable naming the foreign workspace', async () => {
    const app = (
      await setup({
        pvcs: { 'team-data': true },
        pvcMeta: { 'team-data': { workspaceLabel: 'other-workspace' } },
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('shared_volume_not_attachable');
      expect(body.error.message).toContain('different workspace');
    } finally {
      await app.close();
    }
  });

  it('RWO PVC -> 400 shared_volume_not_attachable naming the missing ReadWriteMany', async () => {
    const app = (
      await setup({
        pvcs: { 'team-data': true },
        pvcMeta: { 'team-data': { accessModes: ['ReadWriteOnce'] } },
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('shared_volume_not_attachable');
      expect(body.error.message).toContain('ReadWriteMany');
    } finally {
      await app.close();
    }
  });

  it('agent-owned PVC (the agent label present) -> 400 shared_volume_not_attachable, never registrable', async () => {
    const app = (
      await setup({
        pvcs: { 'team-data': true },
        pvcMeta: { 'team-data': { agentLabel: 'a0000000-0000-4000-8000-000000000001' } },
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('shared_volume_not_attachable');
      expect(body.error.message).toContain('agent-owned');
    } finally {
      await app.close();
    }
  });

  it('happy path with the FULL admission shape (workspace default + RWX + no agent label) -> 201', async () => {
    const app = (
      await setup({
        pvcs: { 'team-data': true },
        pvcMeta: {
          'team-data': { workspaceLabel: 'default', accessModes: ['ReadWriteMany'] },
        },
      })
    ).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ pvcName: 'team-data' });
    } finally {
      await app.close();
    }
  });

  it('label absent -> 400 shared_volume_not_attachable', async () => {
    const app = (await setup({ pvcs: { 'plain-data': false } })).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'plain-data', displayName: 'Plain' },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_attachable');
    } finally {
      await app.close();
    }
  });

  it('pvcName pattern: dots are legal (they pass the parse and reach the PVC check); uppercase fails the parse', async () => {
    const admin = withSession(ctx.app, TEST_ADMIN);
    const post = (payload: object) =>
      admin({ method: 'POST', url: '/api/admin/shared-volumes', payload });
    // Dots pass NAME_PATTERN, so the request proceeds to the live PVC check
    // and fails there (this setup registers no PVCs).
    const dotted = await post({ pvcName: 'team.data', displayName: 'Dotted' });
    expect(dotted.statusCode).toBe(400);
    expectErrorBody(dotted.json(), 'shared_volume_pvc_missing');
    // Uppercase fails the pattern itself -> the parser's 400.
    const upper = await post({ pvcName: 'TeamData', displayName: 'Upper' });
    expect(upper.statusCode).toBe(400);
    expectErrorBody(upper.json(), 'invalid_shared_volume');
    // #92 r1 L5 — an underscore is not a legal PVC name (a DNS-1123
    // subdomain): NAME_PATTERN alone admits it, so the parser also applies
    // the stricter PVC grammar and refuses it before the Kubernetes call.
    const underscore = await post({ pvcName: 'a_b', displayName: 'Underscore' });
    expect(underscore.statusCode).toBe(400);
    expectErrorBody(underscore.json(), 'invalid_shared_volume');
    // And dots remain legal: an internal dot inside a label still passes
    // both patterns and reaches the live PVC check (the dotted case above).
    const dottedShort = await post({ pvcName: 'a.b', displayName: 'Dotted short' });
    expect(dottedShort.statusCode).toBe(400);
    expectErrorBody(dottedShort.json(), 'shared_volume_pvc_missing');
  });

  it('duplicate -> 409 shared_volume_exists', async () => {
    const app = (await setup({ pvcs: { 'team-data': true } })).app;
    try {
      const admin = withSession(app, TEST_ADMIN);
      await admin({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      const res = await admin({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Other' },
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'shared_volume_exists');
    } finally {
      await app.close();
    }
  });

  it('getPvc throwing -> 500 internal, cause logged, never in the body', async () => {
    const stream = captureStream();
    const app = (await setup({ failGetPvc: true, logger: true, logStream: stream.stream })).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      expect(res.statusCode).toBe(500);
      expectErrorBody(res.json(), 'internal');
      expect(stream.text()).toContain('PVC lookup failed');
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/admin/shared-volumes/:pvcName', () => {
  it('204; 409 when an agent row references it; 404 unknown', async () => {
    const { app, store: registry } = await setup({ pvcs: { 'team-data': true } });
    try {
      const admin = withSession(app, TEST_ADMIN);
      await admin({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      // An agent row referencing the volume makes the guard refuse (the
      // memory mirror of agents.shared_volume_name).
      registry.agentVolumeNames.push('team-data');
      const inUse = await admin({
        method: 'DELETE',
        url: '/api/admin/shared-volumes/team-data',
      });
      expect(inUse.statusCode).toBe(409);
      expectErrorBody(inUse.json(), 'shared_volume_in_use');

      registry.agentVolumeNames.length = 0;
      const ok = await admin({
        method: 'DELETE',
        url: '/api/admin/shared-volumes/team-data',
      });
      expect(ok.statusCode).toBe(204);

      const missing = await admin({
        method: 'DELETE',
        url: '/api/admin/shared-volumes/team-data',
      });
      expect(missing.statusCode).toBe(404);
      expectErrorBody(missing.json(), 'shared_volume_not_found');
    } finally {
      await app.close();
    }
  });

  // #92 r1 item 1 — the ordering contract: a MISSING registry row is 404
  // even when a dangling agents.shared_volume_name reference exists (the
  // in-use bit alone must not mask the 404). The memory store mirrors the
  // SQL's existed/inUse/deleted triple; the SQL integration suite pins the
  // triple itself.
  it('404 BEFORE 409: a missing row with a dangling agent reference answers shared_volume_not_found, not in_use', async () => {
    const { app, store: registry } = await setup();
    try {
      // No registry row for 'ghost'; an agent row still references it (a
      // create that raced an earlier delete — the r1 M6 scenario).
      registry.agentVolumeNames.push('ghost');
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'DELETE',
        url: '/api/admin/shared-volumes/ghost',
      });
      expect(res.statusCode).toBe(404);
      expectErrorBody(res.json(), 'shared_volume_not_found');
    } finally {
      await app.close();
    }
  });

  it('deleteSharedVolumeGuarded outcome triple: existed true + inUse true -> deleted false (memory mirror)', async () => {
    const { app, store: registry } = await setup({ pvcs: { 'team-data': true } });
    try {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: TEST_ADMIN.sub,
      });
      registry.agentVolumeNames.push('team-data');
      await expect(registry.deleteSharedVolumeGuarded('team-data')).resolves.toEqual({
        existed: true,
        inUse: true,
        deleted: false,
      });
      // A missing row answers existed:false/inUse:false EVEN with a
      // dangling agent reference (the SQL early-return; the r2 low — the
      // old mirror returned inUse:true here).
      registry.agentVolumeNames.push('never-registered');
      await expect(registry.deleteSharedVolumeGuarded('never-registered')).resolves.toEqual({
        existed: false,
        inUse: false,
        deleted: false,
      });
    } finally {
      await app.close();
    }
  });
});

describe('log discipline (invariant 3)', () => {
  it('the four registry writes each emit one audit line naming the target', async () => {
    const stream = captureStream();
    const app = (
      await setup({ logger: true, logStream: stream.stream, pvcs: { 'team-data': true } })
    ).app;
    try {
      const admin = withSession(app, TEST_ADMIN);
      expect(
        (
          await admin({
            method: 'POST',
            url: '/api/admin/shared-providers',
            payload: VALID_PROVIDER_BODY,
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await admin({
            method: 'DELETE',
            url: '/api/admin/shared-providers/m8-ccbox-claude-maas',
          })
        ).statusCode,
      ).toBe(204);
      expect(
        (
          await admin({
            method: 'POST',
            url: '/api/admin/shared-volumes',
            payload: { pvcName: 'team-data', displayName: 'Team data' },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (await admin({ method: 'DELETE', url: '/api/admin/shared-volumes/team-data' })).statusCode,
      ).toBe(204);

      const records = stream
        .text()
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const audit = records.filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(4);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'shared-provider.create',
        provider: 'm8-ccbox-claude-maas',
      });
      expect(audit[1]).toMatchObject({
        audit: true,
        event: 'shared-provider.delete',
        provider: 'm8-ccbox-claude-maas',
      });
      expect(audit[2]).toMatchObject({
        audit: true,
        event: 'shared-volume.create',
        pvc: 'team-data',
      });
      expect(audit[3]).toMatchObject({
        audit: true,
        event: 'shared-volume.delete',
        pvc: 'team-data',
      });
      const auditText = JSON.stringify(audit);
      expect(auditText).not.toContain('Claude shared');
      expect(auditText).not.toContain('maas.example.com');
      expect(auditText).not.toContain('Team data');
    } finally {
      await app.close();
    }
  });

  it('registration logs carry names/counts only; the sentinel never appears', async () => {
    const stream = captureStream();
    const app = (
      await setup({ logger: true, logStream: stream.stream, pvcs: { 'team-data': true } })
    ).app;
    try {
      const admin = withSession(app, TEST_ADMIN);
      // A sentinel smuggled in an unknown key is refused 400 invalid_body
      // before any store write — the body and every log line stay clean.
      const providerRes = await admin({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: { ...VALID_PROVIDER_BODY, value: SENTINEL_VALUE },
      });
      expect(providerRes.statusCode).toBe(400);
      expect(JSON.stringify(providerRes.json())).not.toContain(SENTINEL_VALUE);
      // The happy-path log lines name the registered key only — never any
      // payload field (invariant 3).
      await admin({
        method: 'POST',
        url: '/api/admin/shared-providers',
        payload: VALID_PROVIDER_BODY,
      });
      await admin({
        method: 'POST',
        url: '/api/admin/shared-volumes',
        payload: { pvcName: 'team-data', displayName: 'Team data' },
      });
      const text = stream.text();
      expect(text).not.toContain(SENTINEL_VALUE);
      // #194 — the success lines are the structured audit events now.
      expect(text).toContain('"audit":true');
      expect(text).toContain('"event":"shared-provider.create"');
      expect(text).toContain('"event":"shared-volume.create"');
      expect(text).toContain('m8-ccbox-claude-maas');
      expect(text).not.toContain('Claude shared');
      expect(text).not.toContain('maas.example.com');
    } finally {
      await app.close();
    }
  });
});

// #92 r1 M6 — the create path holds the registry row FOR SHARE for the
// insert's duration (createAgentWithSharedVolume / the capped path's
// in-line read). When the row vanished between the route's pre-check and
// the insert (the memory store's failCreateSharedVolume hook models the
// zero-row FOR SHARE outcome), the route answers the SAME 400
// shared_volume_not_registered as the pre-check: no dangling
// agents.shared_volume_name reference is ever committed.
describe('#92 r1 M6 create-path registry guard', () => {
  // #214 — the seeded-row creates go through POST /api/agents, which now
  // verifies the registered claim's PVC existence; the tests that must reach
  // the insert path pass the PVC map so the fake answers exists: true.
  async function setupAgentsApp(
    failCreateSharedVolume: string,
    seedRegistryRow: boolean,
    pvcs?: Record<string, boolean>,
  ) {
    const store = createMemoryAgentStore({ failCreateSharedVolume });
    const volumes = createFakeAgentVolumes({ pvcs });
    const runtime = createFakeAgentRuntime();
    const registry = createMemorySharedRegistryStore();
    // #92 r2 M2 — SEED the registry row before createApp, so the route's
    // pre-check (`getSharedVolume('team-data') !== undefined`) PASSES and
    // the create reaches `createAgentWithSharedVolume` — without the seed
    // the pre-check answers 400 first and the `failCreateSharedVolume`
    // hook + the `SharedVolumeRegistryMissingError → 400` mapping are dead
    // code (the vacuous pin the r2 review flagged; both paths emit the
    // same code, so the test read green either way).
    if (seedRegistryRow) {
      await registry.insertSharedVolume({
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: TEST_ADMIN.sub,
      });
    }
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
    return { app, store, registry };
  }

  it('registry row vanishing mid-create (pre-check passes, the FOR SHARE outcome fires) -> 400 shared_volume_not_registered, no agent row committed', async () => {
    const { app, store } = await setupAgentsApp('team-data', true, { 'team-data': true });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'raced-create',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      // NOT the pre-check's 400: the row existed at the pre-check (seeded
      // above) and vanished inside `createAgentWithSharedVolume` (the
      // zero-row FOR SHARE mirror) — the error mapping is what answered.
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_registered');
      // The rollback guarantee: no agent row carries the dangling reference.
      expect((await store.listAllAgents()).every((a) => a.sharedVolumeName === null)).toBe(true);
    } finally {
      await app.close();
    }
  });

  // Control: the same create WITHOUT the vanish hook lands (the seed is
  // what makes the pair a real guard pin, not a pair of 400s from the
  // pre-check).
  it('control: seeded registry row + no vanish -> 201 (the seeded create really reaches the insert)', async () => {
    const { app, store } = await setupAgentsApp('never-matching-pvc', true, {
      'team-data': true,
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'seeded-create',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(201);
      expect((await store.listAllAgents()).some((a) => a.sharedVolumeName === 'team-data')).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });

  // The unseeded pre-check refusal itself: an UNregistered volume is 400
  // from the pre-check (before any insert path) — the r2 review's
  // distinction the old test could not make.
  it('unregistered volume -> 400 from the pre-check (no registry row seeded)', async () => {
    const { app, store, registry } = await setupAgentsApp('never-matching-pvc', false);
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'unregistered-create',
          harness: 'ccbox',
          storageMode: 'shared',
          sharedVolumeName: 'team-data',
        },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'shared_volume_not_registered');
      expect(registry.agentVolumeNames).toEqual([]);
      expect((await store.listAllAgents()).every((a) => a.sharedVolumeName === null)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('private-mode creates never enter the registry-locking path (fail hook ignored for null sharedVolumeName)', async () => {
    const { app } = await setupAgentsApp('team-data', true);
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: {
          name: 'private-mode',
          harness: 'ccbox',
          storageMode: 'private',
          sharedVolumeName: null,
        },
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});
