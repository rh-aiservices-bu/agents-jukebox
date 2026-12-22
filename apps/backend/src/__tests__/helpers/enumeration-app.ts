// Shared route-enumeration app (#194): every route module wired with stub
// deps, so `authRouteTable` reflects the FULL set of registered /api routes,
// not just the handful the default `createApp()` call wires. A module added
// later without being plugged in here makes the sentinel-url assertion
// fail, instead of silently enumerating fewer routes (M1). Moved here
// verbatim out of `auth-gate.test.ts` (#194) because the auth-gate test and
// the audit-coverage totality test share one inventory — a second copy
// would drift.
import type { FastifyInstance } from 'fastify';
import { createAgentAccess } from '../../agents/index.js';
import { createApp } from '../../app.js';
import {
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
} from '../../config.js';
import type { GatewayClient } from '../../gateway/client.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
} from './agents.js';
import { TEST_ADMIN_GROUP, TEST_PUBLIC_URL, type TestAuthDeps, testAuthDeps } from './auth.js';
import { createFakeCredentialGateway, createMemoryCredentialStore } from './credentials.js';
import { createMemoryGithubAccessStore } from './github-access.js';
import { createFakeHarnessProfileRefresh, createMemoryHarnessStore } from './harnesses.js';
import { createMemoryNetworkPolicyStore } from './network-policy.js';
import { createFakePolicyPush } from './policy-push.js';
import { createMemoryQuotasStore } from './quotas.js';
import { createMemorySessions } from './sessions.js';
import { createMemorySharedRegistryStore } from './shared-registry.js';
import { createMemoryTelegramChannelStore } from './telegram-channel.js';
import { createMemoryUsageStore } from './usage.js';

// The gate is global today, so these routes never reach a handler — the
// stub below is never actually called. It exists so EVERY route module is
// wired (M1): a module registered without stub deps would be silently
// absent from app.authRouteTable, and this test's sentinel-url assertion
// below would catch that regression.
export function stubGatewayClient(): GatewayClient {
  return {} as GatewayClient;
}

export function stubConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    staticDir: DEFAULT_STATIC_DIR,
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    networkGlobalAllow: ['*'],
    networkPolicyPushMaxAgents: 100,
    networkPolicyPushBudgetMs: 45_000,
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4_194_304,
    termIdleCloseMs: 55_000,
    presencePollMs: 5000,
    sessionRetentionDays: 90,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
  };
}

/** Enumeration app: every route module wired with stub deps, so
 * `authRouteTable` reflects the FULL set of registered /api routes, not
 * just the handful the default `createApp()` call wires. A module added
 * later without being plugged in here makes the sentinel-url assertion
 * fail, instead of silently enumerating fewer routes (M1). */
export async function createEnumerationApp(deps?: {
  auth?: TestAuthDeps;
}): Promise<FastifyInstance> {
  const auth = deps?.auth ?? (await testAuthDeps());
  const gateway = stubGatewayClient();
  const config = stubConfig();
  // #93 — one store shared by the agents block and the admin policy routes.
  const agentsStore = createMemoryAgentStore();
  const volumes = createFakeAgentVolumes();
  const sharedRegistry = createMemorySharedRegistryStore();
  // #355 — the session API/stream routes register beside the agent routes
  // (in-memory stores; the channel surface is not exercised here).
  const sessions = createMemorySessions();
  return createApp({
    auth,
    // #388 — the two read routes and the internal ingest register so the
    // audit inventory is total (`POST /internal/usage/maas` is the named
    // exemption).
    usage: {
      store: createMemoryUsageStore(),
      ingestSecret: 'test-usage-ingest-secret',
    },
    // #638 — the github access routes register so the audit inventory is
    // total (`POST /internal/github-grants/resolve` is the named exemption);
    // no App configured = connect flow 404s, the grants and internal routes
    // register regardless.
    githubAccess: {
      store: createMemoryGithubAccessStore(),
      publicUrl: TEST_PUBLIC_URL,
      pending: {
        waitSeconds: 120,
        maxPendingPerAgent: 5,
        pollMs: 2_000,
      },
    },
    term: { gateway, config },
    agents: {
      store: agentsStore,
      volumes,
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
      // #194 — the three write-route groups the pre-#194 fixture never wired.
      quotas: createMemoryQuotasStore(),
      drafts: gateway, // network-request decisions (counts derived by createApp)
      sharedRegistry, // GET /api/shared-volumes, the two agent shared-provider routes
      // #367 — the provisioning routes register so the audit inventory is
      // total (the handler is never reached behind the global gate).
      provisioning: {
        offerings: {
          config: {
            sources: [],
            approvedRegistries: [],
            fetchTimeoutMs: 1000,
            maxDocumentBytes: 1024,
            cacheEntries: 1,
            cacheMaxBytes: 1024,
            skills: {
              maxBytesPerSkill: 1024,
              maxFilesPerSkill: 1,
              maxDepthPerSkill: 1,
              maxSkillsPerOffering: 1,
              maxBytesPerOffering: 1024,
            },
          },
          resolveOffering: async () => {
            throw new Error('enumeration stub: resolveOffering is never called');
          },
          skills: {
            bounds: { maxBytesPerSkill: 1024, maxFilesPerSkill: 1, maxDepthPerSkill: 1 },
            async prepare() {
              return [];
            },
          },
        },
        requests: {
          get: async () => undefined,
          insert: async () => ({
            row: {
              requestHash: '',
              state: 'pending',
              agentId: null,
              intendedAgentId: null,
              updatedAt: new Date().toISOString(),
            },
            inserted: true,
          }),
          recordAgent: async () => true,
          markFailed: async () => true,
          takeOverFailed: async () => false,
          touch: async () => undefined,
          takeOverStale: async () => false,
          rollbackClaim: async () => true,
          holdsAttempt: async () => true,
          recordIntendedAgent: async () => true,
        },
      },
      // #87 — the credential routes register with stub deps so the
      // sentinel-url assertion below covers them.
      credentials: {
        store: createMemoryCredentialStore(),
        gateway: createFakeCredentialGateway(),
        credentialMaxPerAgent: 20,
      },
    },
    // #90 — the harness catalog routes register with the in-memory store.
    // #91 — the global network policy routes (in-memory store, env fallback)
    // so the sentinel-url assertion below covers them.
    admin: {
      refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
      exposureCatalogChanged: () => {},
      harnessStore: createMemoryHarnessStore(),
      networkPolicy: {
        store: createMemoryNetworkPolicyStore(),
        envGlobalAllow: ['*'],
        adminGroup: TEST_ADMIN_GROUP,
        push: createFakePolicyPush(),
      },
      // #93 — the per-agent policy panel routes, same store as the agents
      // block so the sentinel-url assertion below covers them.
      policy: {
        store: agentsStore,
        loadAgentForUser: createAgentAccess({
          store: agentsStore,
          adminGroup: TEST_ADMIN_GROUP,
        }),
        adminGroup: TEST_ADMIN_GROUP,
        envGlobalAllow: ['*'],
      },
      // #92/#194 — the admin shared-registry routes the pre-#194 fixture
      // never wired; the store is the same instance the agents block uses.
      sharedRegistry: {
        store: sharedRegistry,
        gateway,
        volumes,
        configWorkspace: config.workspace,
        adminGroup: TEST_ADMIN_GROUP,
      },
    },
    sessions: {
      ...sessions,
      skillInstalls: {
        async listConfirmed() {
          return new Map<string, string>();
        },
        async record() {},
      },
      frameRate: 100,
      streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
      // #356 — the route registers; the auth gate answers before any decide.
      permissions: sessions.permissions,
      permissionTimeoutS: 300,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
    },
    // #390 — the eight channel routes register so the route table is total;
    // the gate answers before any handler in the 401 sweep.
    channels: {
      telegram: {
        store: createMemoryTelegramChannelStore(),
        consoleBaseUrl: TEST_PUBLIC_URL,
        // The gate 401s before any handler; a stub keeps the wiring total.
        authorizeAgentOwner: async () => ({
          ok: false,
          status: 404,
          body: { error: { code: 'agent_not_found', message: 'agent not found' } },
        }),
      },
    },
  });
}

export const KNOWN_NON_PUBLIC_ROUTES = [
  '/api/auth/me',
  '/api/agents',
  '/api/agents/:id',
  '/api/agents/:id/config',
  '/api/agents/:id/effective-policy',
  '/api/agents/:id/shares',
  '/api/agents/:id/start',
  '/api/agents/:id/stop',
  '/api/agents/:id/recreate',
  '/api/agents/:id/term/ticket',
  // #87 — the three credential relay routes.
  '/api/agents/:id/credentials',
  '/api/agents/:id/credentials/:credId',
  // #90 — the harness catalog: the enabled-only read and the four admin routes.
  '/api/harnesses',
  '/api/admin/harnesses',
  '/api/admin/harnesses/:key',
  // #91 — the global network policy read/write pair.
  '/api/admin/network-policy',
  // #93 — the per-agent policy panel: the composed-policy report and the
  // override write.
  '/api/admin/agents/:id/policy',
  '/api/admin/agents/:id/policy-override',
  // #143 — the kept-volume surfaces: the caller's own list, the by-name
  // purge, and the admin list across owners.
  '/api/kept-volumes',
  '/api/kept-volumes/:pvcName',
  '/api/admin/kept-volumes',
  // #194 — the eight unsafe write routes the pre-#194 fixture never wired.
  '/api/admin/quotas',
  '/api/agents/:id/network-requests/:chunkId/approve',
  '/api/agents/:id/network-requests/:chunkId/reject',
  '/api/admin/shared-providers',
  '/api/admin/shared-providers/:providerName',
  '/api/admin/shared-volumes',
  '/api/admin/shared-volumes/:pvcName',
  '/api/agents/:id/shared-providers',
  // #355 — the session API: list/create share one path; the four
  // session-scoped reads/writes; #362 adds the owner session DELETE.
  '/api/agents/:id/sessions',
  '/api/agents/:id/sessions/:sid/events',
  '/api/agents/:id/sessions/:sid/stream',
  '/api/agents/:id/sessions/:sid/messages',
  '/api/agents/:id/sessions/:sid/cancel',
  '/api/agents/:id/sessions/:sid',
  // #356 — the permission decision route.
  '/api/agents/:id/sessions/:sid/permissions/:requestId',
  // #379 — the Files routes (list + download share the agent gate; the
  // upload's one unsafe route is in ROUTE_EVENTS).
  '/api/agents/:id/files',
  '/api/agents/:id/files/list',
  // #390 — the Telegram channel: five owner/cookie routes and three service
  // routes (the latter are reachable only with the service credential).
  '/api/agents/:id/channels/telegram',
  '/api/agents/:id/channels/telegram/link-codes',
  '/api/agents/:id/channels/telegram/claims/:claimId/confirm',
  '/api/agents/:id/channels/telegram/claims/:claimId/deny',
  '/api/agents/:id/channels/telegram/links/:linkId',
  '/api/channels/telegram/service/link-claims',
  '/api/channels/telegram/service/link-status',
  '/api/channels/telegram/service/feed',
  // #388 — the usage reads (any session / administrator; the internal ingest
  // is outside /api and has its own bearer).
  '/api/usage',
  '/api/admin/usage',
];
