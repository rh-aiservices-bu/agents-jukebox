import { randomUUID } from 'node:crypto';
import type {
  Agent,
  AgentSetupResponse,
  GithubAccessReplyFrame,
  GithubAccessRequestFrame,
  Harness,
  MemoryRemote,
  SessionFrame,
} from '@agents-jukebox/shared';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions, LogController } from 'fastify';
import type { Pool } from 'pg';
import type {
  HarnessProfileRefresh,
  HarnessStore,
  NetworkPolicyRouteDeps,
  PolicyRouteDeps,
  QuotasStore,
  SharedRegistryStore,
} from './admin/index.js';
import {
  registerAdminRoutes,
  registerNetworkPolicyRoutes,
  registerPolicyRoutes,
  registerQuotaRoutes,
  registerSharedRegistryRoutes,
} from './admin/index.js';
import type { AgentCaller } from './agents/access.js';
import { computeAgentSetup } from './agents/agent-setup.js';
import {
  type AgentLimits,
  type AgentRuntime,
  type AgentStore,
  type AgentVolumes,
  createAgentAccess,
  createNetworkCeiling,
  createPendingNetworkRequestCounts,
  type PendingNetworkRequestCounts,
  registerAgentRoutes,
  registerNetworkRequestRoutes,
  registerProvisionRoutes,
} from './agents/index.js';
import { computeOfferingSetup } from './agents/offering-setup.js';
import { healAgentPvc } from './agents/pvc-heal.js';
import { checkRunningCap } from './agents/running-cap.js';
import { AgentRuntimeError } from './agents/runtime.js';
import type { AppExposure } from './apps/exposure.js';
import { isAppRequest } from './apps/prefix.js';
import { appProxyPlugin } from './apps/routes.js';
import type { AuthDeps } from './auth/index.js';
import { registerAuth } from './auth/index.js';
import {
  registerTelegramChannelRoutes,
  registerTelegramServiceRoutes,
  type TelegramChannelDeps,
} from './channels/telegram/index.js';
import {
  type BackendConfig,
  DEFAULT_PROVIDERS,
  SESSION_MAX_STREAMS_PER_AGENT_DEFAULT,
  SESSION_MAX_STREAMS_PER_USER_DEFAULT,
  SESSION_WAKE_TIMEOUT_S_DEFAULT,
} from './config.js';
import { registerCredentialRoutes } from './credentials/index.js';
import type { CredentialStore } from './credentials/store.js';
import { deriveCredentialEnvVars, deriveCredentialHosts } from './credentials/store.js';
import { getCredentialValue } from './credentials/value-relay.js';
import { checkDbReady, type UserDirectory } from './db/index.js';
import {
  createNotifier,
  createPgListeners,
  NOTIFY_CHANNELS,
  type PgListeners,
} from './db/notify.js';
import {
  deleteChannelFrames,
  enqueueChannelFrame,
  listChannelFrameAgents,
  listChannelFrames,
  purgeChannelFrames,
} from './db/stores/channel-frame-store.js';
import {
  clearMemoryRemote,
  getMemoryRemote,
  recordPushOutcome,
  setMemoryRemote,
} from './db/stores/memory-remote-store.js';
import { getSessionEvent, maxSessionEventSeq } from './db/stores/session-event-store.js';
import { listOutboxAgents } from './db/stores/session-outbox-store.js';
import type { GatewayClient } from './gateway/client.js';
import {
  createGithubAccessSweeper,
  type GithubAccessRouteDeps,
  registerGithubAccessRoutes,
  registerGithubGrantsRoute,
} from './github-access/index.js';
import type { Offerings } from './offerings/index.js';
import type { ProvisionRequestStore } from './offerings/provision.js';
import {
  deriveSharedProviderHosts,
  type NetworkCeilingProvider,
  resolveCeiling,
} from './policy/network-ceiling.js';
import { registerSecurityHeaders } from './security-headers.js';
import {
  createClusterRegistry,
  createClusterRevocation,
  createFrameRelay,
  type FrameRelay,
  parseAccessNotice,
  parseChannelNotice,
} from './sessions/cluster.js';
import {
  type ChannelRegistry,
  type CrossPodWire,
  createChannelRegistry,
  createFileTransfers,
  createMemoryBroker,
  createPostgresSessionBus,
  createSessionBus,
  createSessionStreams,
  FILE_LIMITS_DEFAULT,
  type FileLimits,
  type FileTransfers,
  type MemoryBroker,
  type PostgresSessionBus,
  registerSessionChannelRoutes,
  registerSessionRoutes,
  type SessionApiStores,
  type SessionBus,
  type SessionPermissionStore,
  type SessionService,
  type SessionStores,
  type SessionStreamLimits,
  type SessionStreams,
} from './sessions/index.js';
import { registerStatic } from './static.js';
import { createTermAttachments, type TermAttachments } from './term/attachments.js';
import { createTermRevocation } from './term/revocation.js';
import { registerTermRoutes } from './term/term.js';
import { installUpgradeDispatcher, type UpgradeRoute } from './upgrade.js';
import { registerUsageRoutes, type UsageRouteDeps } from './usage/index.js';

export interface CreateAppOptions {
  /** #606 — top-level app proxy toggle; production wires from index.ts. */
  config?: Pick<BackendConfig, 'appProxy'>;
  term?: { gateway: GatewayClient; config: BackendConfig; attachments?: TermAttachments };
  // #78/#79/#80/#139 — agent API; absent = no /api/agents routes. `limits`
  // and `runtime` are required (not optional within the block) so a
  // forgotten wiring is a compile error, not a silently uncapped/sandbox-
  // less deployment.
  agents?: {
    store: AgentStore;
    volumes: AgentVolumes;
    limits: AgentLimits;
    runtime: AgentRuntime;
    // #86 — the admin ceiling for agent egress. Optional with `?? ['*']`
    // in the wiring below (the chart's nil-safe pattern: a release
    // predating the key renders nothing → the compiled-in open default
    // applies), so ~25 existing test `createApp` call sites stay unchanged.
    networkGlobalAllow?: readonly string[];
    // #91 — the live ceiling source (TTL provider over the admin-saved row).
    // Optional like the rest of the block: absent = `networkGlobalAllow`
    // above (the pre-#91 behavior), so DB-free test apps stay unchanged.
    networkCeiling?: NetworkCeilingProvider;
    // #87 — optional like the rest of the block so DB-free/route-less apps
    // keep working; present = the three /api/agents/:id/credentials routes
    // register.
    // #111 — optional like the rest of the block so DB-free/route-less
    // apps keep working; present = the three
    // /api/agents/:id/network-requests routes register and the badge
    // counts ride the list handler.
    drafts?: Pick<GatewayClient, 'getDraftPolicy' | 'approveDraftChunk' | 'rejectDraftChunk'>;
    // #183 r1 — the counts instance as an injectable seam (the
    // `networkCeiling` pattern): present = used verbatim so route tests
    // can spy the DELETE hook's invalidate; absent = derived from
    // `drafts` exactly as before (production never passes it).
    pendingNetworkRequestCounts?: PendingNetworkRequestCounts;
    // #90 — optional like the rest of the block; present = `POST /api/agents`
    // refuses a harness the admin disabled and the credential relay reads a
    // harness profile template. Production always wires it (index.ts).
    harnessStore?: HarnessStore;
    /** #135 — users-table reader (lookup + display names). Optional like the
     *  rest of the block; production always wires it (index.ts). */
    users?: UserDirectory;
    // #368 r3 — the offering-skill confirmations for the start route's
    // `starting` verdict. Optional like the rest of the block: absent = an
    // agent with recorded skills never reports `running` after a start.
    skillInstalls?: {
      listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
    };
    // #94 — the DB quotas singleton: present = the create cap reads
    // `max_agents_per_user`, the start route enforces
    // `max_running_agents_per_user`, and `GET /api/quotas` +
    // `PUT /api/admin/quotas` register. Absent = the pre-#94 behavior (env
    // cap only, no running cap, no quota routes) for DB-free test apps;
    // production always wires it (index.ts).
    quotas?: QuotasStore;
    // #92 — the shared registries. Present = the registry lookup + the
    // three user routes + the composer sites; absent = pre-#92 behavior.
    sharedRegistry?: SharedRegistryStore;
    // #367 — offering provisioning: present = `POST
    // /api/agents/from-offering` and `GET /api/agents/:id/setup` register.
    // Production wires both (index.ts); absent = the routes stay off for
    // DB-free test apps.
    provisioning?: {
      offerings: Pick<Offerings, 'config' | 'resolveOffering' | 'skills'>;
      requests: ProvisionRequestStore;
      /** #367 r1 — the bounded concurrent-winner wait (ms); absent = 7000. */
      provisionPollMs?: number;
      /** #367 r3 — the pending-claim lease (ms); absent = 3x the poll. */
      provisionLeaseMs?: number;
      /** #367 r4 — the heartbeat timer (ms); absent = 1000. */
      provisionHeartbeatMs?: number;
      /** #369 — the first task stored with a new agent (migration 033).
       *  Absent = a request carrying one fails closed. */
      firstTasks?: {
        record(agentId: string, text: string, createdBy: string): Promise<void>;
      };
    };
    // #92 (review r1 H1) — the attached shared providers' declared hosts
    // for one agent, feeding the #171 budget guard's ceiling-blind
    // projection. OPTIONAL WITH A DIFFERENT CONTRACT than the rest of the
    // block: absent = the guard composes `sharedHosts: []` — the pre-#92
    // shape, honest only because a store-less app also has no shared
    // providers. When `sharedRegistry` IS wired, `createApp` derives the
    // producer from it here (below), so production never passes this key.
    listSharedProviderHosts?: (agentId: string) => Promise<readonly string[]>;
    credentials?: {
      store: CredentialStore;
      gateway: Pick<
        GatewayClient,
        | 'detachSandboxProvider'
        | 'importPlatformProfiles'
        | 'listPlatformProfiles'
        | 'listProviders'
        | 'createProvider'
        | 'deleteProvider'
        | 'deleteProviderProfile'
      >;
      // #184 — the per-agent credential cap (REQUIRED inside the block:
      // a forgotten wiring is a compile error, not an uncapped deployment;
      // 0 = the cap is disabled, the limits.ts 0-semantics).
      credentialMaxPerAgent: number;
      // #334 — the configured platform provider per harness
      // (`config.providers`, built from LAUNCH_PROVIDER_<HARNESS>).
      // Optional with a DEFAULT_PROVIDERS default so DB-free test apps
      // behave like a stock deployment; production passes config.providers.
      // '' = no platform provider attached (no collision check, no read).
      platformProviders?: Record<Harness, string>;
      // #302 — the deployment's relayed-credential endpoint path per
      // harness (`relayEndpointPath` over the shared env); absent =
      // `/v1/**`. Production passes it (index.ts reads the shared-env
      // ConfigMap once at boot), so a proxy-enabled deployment composes
      // ccbox's `/maas/v1/**` on create, needs-re-entry and refresh.
      endpointPathFor?: (harness: Harness) => string;
    };
    // #201 — the presence poll interval; present = the list/detail routes
    // read `presence` through the store (absent = the field stays absent).
    presencePollMs?: number;
    // #179 — the per-agent lifecycle/config lock's bounded wait
    // (`AGENT_LOCK_WAIT_TIMEOUT_MS`). Optional like the rest of the block:
    // absent = registerAgentRoutes' compiled-in 30000 default; production
    // always wires it (index.ts).
    lockWaitMs?: number;
    // #236 — the DELETE's one time budget (`agents/delete-budget.ts`):
    // `totalMs` derived from the lock/delete bounds, `callBoundMs` =
    // GATEWAY_RPC_TIMEOUT_MS, `now` a test seam only. Optional like the
    // rest of the block: absent = registerAgentRoutes' compiled-in
    // defaults; production always wires the derived values (index.ts).
    deleteBudget?: {
      totalMs: number;
      callBoundMs: number;
      now?: () => number;
    };
    // #224 — the delete sequence's provider-name load (see AgentRouteDeps);
    // optional like the rest of the block: absent = the pre-#224 behavior (no
    // read). Production always wires it (index.ts).
    listCredentialProviderNames?: (agentId: string) => Promise<readonly string[]>;
    // #113 — the ONE exposure instance (index.ts builds it before the
    // runtime and threads the same object into both). Present = the
    // `/apps/:agentId/*` proxy registers and resolves endpoints; absent =
    // the routes still register and answer 404 `app_not_found`
    // (fail-closed for every test app).
    appExposure?: AppExposure;
  };
  // #353 — the session channel's stores and frame-rate bound. Optional like
  // the rest of the block: absent = no /agent-channel/ surface (DB-free
  // apps), production always wires it (index.ts).
  // #355 — `api` present = the session API/SSE routes register (production
  // always passes it; channel-only test apps omit it). `streamHeartbeatMs` is
  // a test seam. `bus`/`registry` may be omitted (a DB-free app builds its
  // own); index.ts passes the process-wide instances so #356's sweeper shares
  // them with the channel and the API.
  // #356 — `permissions` and `permissionTimeoutS` are REQUIRED inside the
  // block: index.ts always wires the one bound store and the one loaded
  // setting (row `expires_at` + sweeper cadence, and the channel's requested
  // rows), so a forgotten production wiring fails compilation.
  sessions?: SessionStores & {
    frameRate: number;
    api?: SessionApiStores;
    streamLimits?: SessionStreamLimits;
    bus?: SessionBus;
    registry?: ChannelRegistry;
    streamHeartbeatMs?: number;
    /** #271 — the heartbeat's repair check (the highest stored seq); absent =
     *  the DB-backed read when `options.db` exists, none in DB-free apps. */
    streamMaxSeq?: (sessionId: string) => Promise<number | undefined>;
    permissions: SessionPermissionStore;
    permissionTimeoutS: number;
    /** #376 — the harness catalog's `sessionResume` for the connect gate
     *  (one read per hello). Required: production always wires it, and a
     *  forgotten wiring must be a compile error, not a silent no-resume. */
    sessionResumeSupported: (agent: Agent) => Promise<boolean>;
    /** #462 — the ordered outbox walk's stop gate (agents row lock + the
     *  durable token, re-checked inside). Required (compile-time wiring);
     *  DB-free tests pass a stub that just runs the walk. */
    drainGuard: (
      agentId: string,
      run: () => Promise<void>,
    ) => Promise<'ran' | 'stopped' | 'absent'>;
    /** #375 — the deploy-time wake wait in seconds; absent = the compiled
     *  300 (optional so the DB-free session blocks stay unchanged). */
    wakeTimeoutS?: number;
    /** #379 — the deployed file-transfer limits; absent = the compiled
     *  `FILE_LIMITS_DEFAULT` (100 MiB / 20 / 60). */
    fileLimits?: FileLimits;
    /** #379 — test seam: a pre-bound broker (the `registry` precedent). A
     *  DB-free app builds its own; production passes neither. */
    files?: FileTransfers;
    /** #381 — test seam: a pre-bound save-point broker (the `files`
     *  precedent). Absent = app.ts builds one from the registry. */
    memory?: MemoryBroker;
    /** #271 — the multi-replica wiring: present = cross-pod LISTEN/NOTIFY
     *  delivery is built over this pool (production passes its own; a test
     *  passes a second pool on one database). Absent = the single-pod
     *  in-process behaviour every DB-free test keeps. */
    crossPod?: { pool: Pool; wire?: CrossPodWire };
    /** #381 — test seam: the memory remote row store; absent = the DB-backed
     *  store when a pool exists, otherwise the routes refuse (`no_remote`). */
    memoryRemote?: {
      get(agentId: string): Promise<MemoryRemote | undefined>;
      set(
        agentId: string,
        input: { url: string; credentialName: string | null },
      ): Promise<MemoryRemote>;
      clear(agentId: string): Promise<void>;
      record(agentId: string, outcome: { at: Date; errorCode: string | null }): Promise<void>;
    };
    /** #381 — test seam: the credential-value relay lookup. */
    credentialValue?: (agentId: string, name: string) => string | undefined;
    /** #514 — recompose + live-apply after a save-point remote change (the
     *  app wires the same expression every other live apply uses). Absent =
     *  no live apply (a DB-free test app). */
    applyMemoryRemotePolicy?: (agentId: string) => Promise<void>;
    /** #607 — per-agent byte cap (0 = no cap). */
    sessionEventLimitBytes?: number;
    /** #361 — the channel's session presence tier writer/clearer. */
    upsertSession: (
      agentId: string,
      input: { state: string; kind: string | null },
    ) => Promise<unknown>;
    clearSession: (agentId: string) => Promise<unknown>;
  };
  // #390 — the Telegram notifications channel. Present = the eight channel
  // routes register (five owner/cookie routes and three service routes);
  // absent = they stay off (404), the default for every existing app. Each
  // service registration carries `config.channelService: true`; the auth
  // gate admits only the platform service credential on a route with that
  // flag (matched by route identity, not path text).
  channels?: { telegram?: TelegramChannelDeps };
  staticDir?: string; // built SPA root (resolveStaticDir); absent = no static serving
  db?: Pool; // PostgreSQL pool (src/db); absent = DB-free app (tests). onClose ends it.
  // #182 — the /api/ready DB leg. Optional like every other block: absent =
  // the compiled-in 2000ms default applies (all existing createApp test call
  // sites stay unchanged). v1 is DB-only (user decision 2026-11-11); the
  // later gateway leg adds new OPTIONAL fields here and a new `checks` key,
  // no migration of this shape.
  ready?: { dbTimeoutMs?: number };
  // #90 — the harness catalog admin API (`GET /api/harnesses` plus the four
  // `/api/admin/harnesses` routes). Absent = no catalog routes (DB-free
  // apps); production always wires it (index.ts). #91 — `networkPolicy`
  // present = the two `/api/admin/network-policy` routes register beside
  // it (its required `push` deps — #192 — drive the save-time live push;
  // the block is forwarded whole, so no type change is needed here).
  // #93 — `policy` present = the two per-agent advanced-policy-panel
  // routes register beside both (same decorator, same error shape).
  admin?: {
    harnessStore: HarnessStore;
    // #191 — the catalog-PUT regeneration hook (REQUIRED inside the block:
    // a forgotten wiring is a compile error; index.ts composes it).
    refreshHarnessProfiles: HarnessProfileRefresh;
    // #113 — the exposure catalog cache invalidation (REQUIRED inside the
    // block, same rationale): a catalog edit must reach the proxy's cached
    // exposure predicate immediately.
    exposureCatalogChanged: (harness: Harness) => void;
    networkPolicy?: NetworkPolicyRouteDeps;
    policy?: PolicyRouteDeps;
    // #92 — the shared provider/volume registries: the store the admin
    // routes write through plus the registration validations (the live
    // gateway profile/provider reads, the PVC check on the SAME
    // AgentVolumes instance the agent routes use) — plus the workspace and
    // the admin group the PVC-admission and caller contexts need (#92 r1
    // M3/L3). Absent = no shared-registry routes (DB-free test apps).
    sharedRegistry?: {
      store: SharedRegistryStore;
      gateway: Pick<GatewayClient, 'listPlatformProfiles' | 'listProviders' | 'getProvider'>;
      volumes: Pick<AgentVolumes, 'getPvc'>;
      configWorkspace: string;
      adminGroup: string | undefined;
      // #354 — the console host a registration may not declare.
      sessionChannel?: { publicOrigin: string };
    };
  };
  auth?: AuthDeps; // #74 — Keycloak OIDC login; absent = every non-public /api/* route 401s (fail-closed)
  /** #638 — GitHub access on demand. Present = the connect flow + installations
   *  read + the per-agent grants routes + the internal grants projection
   *  register. Absent = the whole surface is off (the default for every
   *  deployment that has no GitHub App configured). Production wires it
   *  whenever config loads a GitHub App (index.ts); the enumeration app passes
   *  a stub with no App to keep the audit table total. */
  githubAccess?: Pick<
    GithubAccessRouteDeps,
    'store' | 'publicUrl' | 'pending' | 'githubApp' | 'oauthStateStore' | 'oauthClient' | 'notify'
  > & {
    /** #271 — the cluster-channel registry the sweeper pushes replies through
     *  (cross-pod via the relay when the channel is elsewhere). Required in
     *  production; absent = the sweeper pushes nothing. */
    channels?: Pick<ChannelRegistry, 'has' | 'send' | 'requestDrain'>;
  };
  /** #388 — usage metering: present = GET /api/usage, GET /api/admin/usage and
   *  the internal POST /internal/usage/maas register. `ingestSecret` absent =
   *  the ingest route answers 404 (D2). Production always wires it (index.ts). */
  usage?: UsageRouteDeps;
  logger?: FastifyServerOptions['logger']; // default false, preserving test silence
}

export async function createApp(options?: CreateAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options?.logger ?? false,
    // #113 (H2) — Fastify's own per-request lines (incoming/completed/
    // errors) are suppressed for `/apps/*`: the proxy emits exactly ONE
    // structured line per proxied request, and the path/query of a proxied
    // asset is caller- and agent-controlled text (invariant 3). Every other
    // request keeps today's logging. The predicate uses all three signals
    // (`isAppRequest`), so an encoded app path cannot leak its URL through
    // an 'incoming request' line either.
    logController: new LogController({ disableRequestLogging: (req) => isAppRequest(req) }),
    // #105 — the mint route's `additionalProperties: false` must REJECT an
    // extra key. Fastify's Ajv default `removeAdditional: true` strips it
    // and answers 200 (probed against 5.12.5). The only other route schema
    // is the callback querystring, which does not set additionalProperties,
    // so this app-wide default changes nothing else.
    ajv: { customOptions: { removeAdditional: false } },
  });

  // #266 — the console's security headers (CSP, Referrer-Policy, nosniff,
  // X-Frame-Options) on EVERY reply: API, SPA document, /assets streams and
  // the unified 404. Registered on the root instance before any route or
  // plugin so no scope can be built without it (route and not-found hook
  // lists are snapshotted at preReady — fastify lib/route.js:389-397,
  // lib/four-oh-four.js:136-145 — and a child scope inherits the parent's
  // hooks). onSend, not onRequest: it runs after the handler, so a route
  // cannot drop a header, and it covers the streams @fastify/static sends.
  // Which layer sets what: docs/architecture/deployment.md § Console
  // security headers.
  registerSecurityHeaders(app);

  await registerAuth(app, options?.auth);

  // #184 — sub-keyed rate limits on the lifecycle + ticket-mint routes
  // (global:false: only decorated routes are limited). Registered AFTER
  // registerAuth so the auth gate's onRequest hook has run before the
  // limiter's preHandler: req.user is then set for every reached route and
  // the keyGenerator fallback never fires in production (unauthenticated
  // requests 401 earlier; the fallback only keeps DB-free test apps
  // alive). The plugin sets the `retry-after` header itself when a bucket
  // is hit; errorResponseBuilder returns a plain object carrying
  // statusCode — Fastify hands the thrown value to the route's OWN
  // errorHandler when one is registered (it is NOT sent verbatim there:
  // agentRouteErrorHandler recognizes statusCode 429 + an `error` key and
  // answers the unified rate_limited body — agents/routes.ts D-2), and
  // only a route WITHOUT a custom errorHandler would hit Fastify's
  // serializer. Any future limited route must carry the same
  // recognition (or no custom errorHandler) or its 429 body is rewritten.
  await app.register(rateLimit, {
    global: false,
    hook: 'preHandler',
    keyGenerator: (req) => req.user?.sub ?? 'anonymous',
    timeWindow: 60_000,
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: { code: 'rate_limited', message: 'too many requests; retry later' },
    }),
  });

  app.get('/api/health', async () => ({ status: 'ok' }));
  // #182 — real readiness for the kubelet: a SELECT 1 on the wired pool,
  // self-bounded strictly below the chart's probe timeoutSeconds (5s).
  // Liveness (/api/health above) stays constant and DB-free — a hung
  // database must NotReady the pod, never crash-loop it (that restart
  // contract is #180's, not a liveness failure's). Unconditional
  // registration: a DB-free test app is trivially ready and the auth-gate
  // enumeration sees the full route table.
  //
  // The leg shares the application pool (options.db, DATABASE_POOL_MAX):
  // under a saturating burst the SELECT 1 can queue past its bound and
  // 503 the tick — accepted load-shedding for v1 (a dedicated ready
  // connection would decouple readiness from user traffic; a follow-up
  // only if a deployment ever observes the flap).
  app.get('/api/ready', async (req, reply) => {
    const db = options?.db; // hoist — the app.ts:142 narrowing idiom
    if (db === undefined) {
      return { status: 'ready', checks: {} }; // no legs enabled → trivially ready
    }
    try {
      await checkDbReady(db, options?.ready?.dbTimeoutMs ?? 2000);
    } catch (err) {
      // This route is unauthenticated (PUBLIC_API_ROUTES) and its only
      // wired-in reader is the kubelet, which discards the body — so the
      // body carries a CONSTANT message (no driver text: an ECONNREFUSED
      // address or a 28P01 role name must not reach an anonymous caller).
      // The describeError-derived detail goes to the server log instead
      // (r1 boundary finding); checkDbReady rejections are already
      // secret-free, so the log line needs no extra scrubbing.
      req.log.warn({ err }, 'readiness check failed');
      return reply
        .code(503)
        .send({ error: { code: 'not_ready', message: 'database check failed' } });
    }
    return { status: 'ready', checks: { db: 'ok' } };
  });

  if (options?.db) {
    const db = options.db;
    app.addHook('onClose', async () => {
      await db.end();
    });
  }

  await registerRoutes(app, options);
  registerStatic(app, options?.staticDir);

  return app;
}

/**
 * #342 r1/r3/r4 — the live env-var NAMES each named gateway provider
 * INSTANCE injects: resolve the instance by name, its profile by the
 * instance's `type`, and union the instance's STORED credential key names
 * (`listProviders`'s `credentialKeys`; OpenShell 0.1.11 keeps the key
 * names and redacts the values) with every credential env var the live
 * profile declares (additive: the stored names stay authoritative against
 * profile drift). A name the live state cannot resolve is omitted (callers
 * fall back to their registry row's recorded `envVar`). Names only
 * (invariant 3). One `listProviders` + `listPlatformProfiles` pair per
 * call; callers gate it (no attached provider / empty candidate list = no
 * read).
 */
async function readLiveProviderEnvVars(
  gateway: Pick<GatewayClient, 'listProviders' | 'listPlatformProfiles'>,
  providerNames: readonly string[],
): Promise<Array<{ providerName: string; envVars: string[] }>> {
  const [instances, profiles] = await Promise.all([
    gateway.listProviders(),
    gateway.listPlatformProfiles(),
  ]);
  const instanceByName = new Map(instances.map((instance) => [instance.name, instance]));
  const profileByType = new Map(profiles.map((profile) => [profile.id, profile]));
  return providerNames.flatMap((providerName) => {
    const instance = instanceByName.get(providerName);
    if (instance === undefined) {
      return [];
    }
    const profile = profileByType.get(instance.type);
    const envVars = [
      ...new Set([
        // #342 r4 — the stored key names are authoritative: a profile edit
        // must not drop a key the instance still injects.
        ...instance.credentialKeys,
        ...(profile?.credentials ?? []).flatMap((credential) => [...credential.envVars]),
      ]),
    ];
    return envVars.length === 0 ? [] : [{ providerName, envVars }];
  });
}

/**
 * #105 — the module-registration tail of `createApp`, so production and the
 * auth-gate enumeration app share one function (the enumeration app calls
 * `createApp`). MUST be called AFTER `app.register(rateLimit, …)`: the
 * plugin installs its `onRoute` hook at registration time, so a route
 * registered earlier is silently unlimited (probed on 11.2.2) and the
 * keyGenerator would lose `req.user` (registerAuth runs first, app.ts:194).
 * #113 — `async`: the proxied-app surface is an encapsulated plugin whose
 * routes must exist when `createApp` resolves (the synchronous route-table
 * contract is preserved; a forgotten `await` shows up as missing `/apps`
 * rows in `audit-coverage.test.ts`).
 */
export async function registerRoutes(
  app: FastifyInstance,
  options?: CreateAppOptions,
): Promise<void> {
  // #150 — the live-connection revocation registry: the bridge registers its
  // attached sockets (#355 adds the session SSE streams), the agent routes
  // (shares replacement, agent delete) re-decide them. Built here because
  // this is the only place the registrations meet; only meaningful when the
  // agent API is wired (a term-only app has no agent API, so no socket can
  // attach), and #355 needs it without `/term`.
  // #271 — the multi-replica seam: present only when the bootstrap passes
  // its pool. Without it every object below is the single-pod instance.
  const crossPod = options?.sessions?.crossPod;
  const crossPodNotifier =
    crossPod === undefined ? undefined : createNotifier(crossPod.pool, app.log);
  const revocationInner =
    options?.agents !== undefined &&
    (options.term !== undefined || options.sessions?.api !== undefined)
      ? createTermRevocation({ store: options.agents.store, log: app.log })
      : undefined;
  // The agent routes and the streams call `redecide`: the local pass first,
  // then the other pods (their own sockets close on their own notice).
  const revocation =
    revocationInner === undefined || crossPodNotifier === undefined
      ? revocationInner
      : createClusterRevocation(revocationInner, crossPodNotifier);
  // #113 — the ONE upgrade table: term pushes `/term/`, the apps plugin
  // pushes `/apps/`; the listener closes over the array (`upgrade.ts`).
  const upgradeRoutes: UpgradeRoute[] = [];

  // #355 — the session API's two shared singletons: the in-process event bus
  // (#353's channel publishes into it) and the live-channel registry the
  // message route flushes through. The stream set exists only when the
  // agent API can authorize callers; both test seams are optional.
  const sessionApi = options?.sessions?.api;
  const sessionsOptions = options?.sessions;
  // #271 — with the multi-replica seam and no explicit bus, the cross-pod
  // bus (LISTEN/NOTIFY over the same pool) replaces the in-process one.
  // `wire` hands the built instances back to the bootstrap for the
  // reconciler and the sweeper, which are wired after `createApp`.
  let crossPodBusClose: (() => Promise<void>) | undefined;
  let crossPodSessionBus: PostgresSessionBus | undefined;
  let sessionBus: SessionBus | undefined;
  if (sessionApi !== undefined) {
    if (sessionsOptions?.bus !== undefined) {
      sessionBus = sessionsOptions.bus;
    } else if (crossPod !== undefined) {
      // #271 — one LISTEN connection per pod: the bus does not subscribe
      // itself; the listener set built below dispatches its channel.
      const pgBus = createPostgresSessionBus({
        pool: crossPod.pool,
        reader: {
          getEvent: (sessionId: string, seq: number) =>
            getSessionEvent(crossPod.pool, sessionId, seq),
        },
        log: app.log,
        ownListener: false,
      });
      sessionBus = pgBus;
      crossPodSessionBus = pgBus;
      crossPodBusClose = () => pgBus.close();
    } else {
      sessionBus = createSessionBus();
    }
    if (crossPod?.wire !== undefined) crossPod.wire.bus = sessionBus;
  }
  const registryInner: ChannelRegistry | undefined =
    sessionsOptions === undefined
      ? undefined
      : (sessionsOptions.registry ?? createChannelRegistry());
  // #271 — a frame for a channel that is not on this pod goes to the relay;
  // the LISTEN handlers below call `registryInner`, never the wrapper, so a
  // notice cannot re-notify itself.
  let crossPodRelay: FrameRelay | undefined;
  let channelRegistry: ChannelRegistry | undefined = registryInner;
  if (registryInner !== undefined && crossPod !== undefined && crossPodNotifier !== undefined) {
    const frames = {
      enqueue: (agentId: string, frame: SessionFrame) =>
        enqueueChannelFrame(crossPod.pool, { agentId, frame }),
      list: (agentId: string, limit?: number) => listChannelFrames(crossPod.pool, agentId, limit),
      remove: (ids: readonly string[]) => deleteChannelFrames(crossPod.pool, ids),
      agents: () => listChannelFrameAgents(crossPod.pool),
      purge: (olderThanMs: number) => purgeChannelFrames(crossPod.pool, olderThanMs),
    };
    crossPodRelay = createFrameRelay({
      registry: registryInner,
      store: frames,
      notify: crossPodNotifier,
      log: app.log,
    });
    channelRegistry = createClusterRegistry(registryInner, crossPodRelay, crossPodNotifier);
    if (crossPod.wire !== undefined) crossPod.wire.registry = channelRegistry;
  }
  // #379 — the one process-wide file broker (single replica, ADR-016 D7): the
  // channel marks an agent file-capable at hello, the three routes start
  // transfers, and inbound file frames land back here.
  const fileTransfers: FileTransfers | undefined =
    channelRegistry === undefined
      ? undefined
      : (sessionsOptions?.files ??
        createFileTransfers({
          send: (agentId, frame) => channelRegistry.sendAsync(agentId, frame),
          limits: sessionsOptions?.fileLimits ?? FILE_LIMITS_DEFAULT,
          log: (fields, message) => app.log.warn(fields, message),
        }));
  // #381 — the save-point broker: routes ask the agent's host over the same
  // channel; result frames are routed back here by the channel handler below.
  const memoryBroker: MemoryBroker | undefined =
    channelRegistry === undefined
      ? undefined
      : (sessionsOptions?.memory ??
        createMemoryBroker({
          send: (agentId, frame) => channelRegistry.send(agentId, frame),
          log: (fields, message) => app.log.warn(fields, message),
          // #271 — request/reply needs the channel on this pod (the result
          // frame lands on the channel pod's broker).
          ...(registryInner === undefined
            ? {}
            : { localChannel: (agentId: string) => registryInner.has(agentId) }),
        }));
  // #381 — one binding of the remote row store and the push credential relay:
  // the routes and the channel (hello config + push-time value) read the same
  // instances, never a second copy.
  const memoryRemoteStore =
    options?.sessions?.memoryRemote ??
    (options?.db === undefined
      ? undefined
      : {
          get: (agentId: string) => getMemoryRemote(options.db as Pool, agentId),
          set: (agentId: string, input: { url: string; credentialName: string | null }) =>
            setMemoryRemote(options.db as Pool, agentId, input),
          clear: (agentId: string) => clearMemoryRemote(options.db as Pool, agentId),
          record: (agentId: string, outcome: { at: Date; errorCode: string | null }) =>
            recordPushOutcome(options.db as Pool, agentId, outcome),
        });
  const credentialValue = options?.sessions?.credentialValue ?? getCredentialValue;
  const sessionStreams: SessionStreams | undefined =
    options?.agents !== undefined && sessionApi !== undefined && sessionBus !== undefined
      ? createSessionStreams({
          listEvents: sessionApi.listEvents,
          // #362 — the route's lookup and the stream registration are not
          // atomic; the re-check closes the delete-in-between window.
          sessionExists: async (agentId, sessionId) =>
            (await sessionApi.get(agentId, sessionId)) !== undefined,
          bus: sessionBus,
          revocation,
          limits: sessionsOptions?.streamLimits ?? {
            maxPerAgent: SESSION_MAX_STREAMS_PER_AGENT_DEFAULT,
            maxPerUser: SESSION_MAX_STREAMS_PER_USER_DEFAULT,
          },
          heartbeatMs: sessionsOptions?.streamHeartbeatMs,
          // #271 — the cross-pod repair check on the heartbeat: a stream that
          // missed the last event's notice reads the gap on the next tick.
          ...(sessionsOptions?.streamMaxSeq !== undefined
            ? { maxSeq: sessionsOptions.streamMaxSeq }
            : options?.db === undefined
              ? {}
              : {
                  maxSeq: (sessionId: string) => maxSessionEventSeq(options.db as Pool, sessionId),
                }),
          log: app.log,
        })
      : undefined;

  if (crossPodBusClose !== undefined) {
    const closeBus = crossPodBusClose;
    app.addHook('onClose', async () => {
      await closeBus();
    });
  }
  // #271 — the pod's LISTEN connection for the channel and access channels
  // (the session-event channel lives inside the Postgres bus). A noticed
  // drain/frame runs on the pod that holds the channel; a noticed access
  // change re-decides this pod's sockets and streams.
  let crossPodListeners: PgListeners | undefined;
  if (
    crossPod !== undefined &&
    crossPodNotifier !== undefined &&
    registryInner !== undefined &&
    crossPodRelay !== undefined
  ) {
    const handlers: Parameters<typeof createPgListeners>[0]['handlers'] = {};
    if (crossPodSessionBus !== undefined) {
      handlers[NOTIFY_CHANNELS.sessionEvents] = (payload) =>
        crossPodSessionBus?.handleNotice(payload);
    }
    handlers[NOTIFY_CHANNELS.channel] = (payload) => {
      const notice = parseChannelNotice(payload);
      if (notice === undefined) return;
      if (notice.kind === 'drain') registryInner.requestDrain(notice.agentId);
      else void crossPodRelay?.drain(notice.agentId);
    };
    if (revocationInner !== undefined) {
      handlers[NOTIFY_CHANNELS.access] = (payload) => {
        const agentId = parseAccessNotice(payload);
        if (agentId !== undefined) void revocationInner.redecide(agentId);
      };
    }
    crossPodListeners = createPgListeners({ pool: crossPod.pool, handlers, log: app.log });
    if (crossPod.wire !== undefined) crossPod.wire.listenersReady = crossPodListeners.ready;
    crossPodRelay.start();
    // #271 — the revocation safety net: a lost `access:<agentId>` notice (a
    // listener reconnect, a failed notify) must not leave a revoked socket
    // open on this pod. Re-deciding only locally attached agents is a small
    // read per agent per interval.
    const revocationPoll =
      revocationInner === undefined
        ? undefined
        : setInterval(() => {
            for (const agentId of revocationInner.attached()) {
              void revocationInner.redecide(agentId);
            }
          }, 30_000);
    revocationPoll?.unref();
    // #271 — a lost `drain:<agentId>` notice cannot strand a queued prompt:
    // every 30 s each pod looks for undelivered outbox rows and nudges the
    // channel (the holding pod's walk delivers; elsewhere it is a no-op).
    const outboxPoll = setInterval(() => {
      void listOutboxAgents(crossPod.pool)
        .then((agents) => {
          for (const agentId of agents) registryInner.requestDrain(agentId);
        })
        .catch(() => {
          app.log.warn({}, 'outbox drain poll failed');
        });
    }, 30_000);
    outboxPoll.unref();
    app.addHook('onClose', async () => {
      if (revocationPoll !== undefined) clearInterval(revocationPoll);
      clearInterval(outboxPoll);
      crossPodRelay?.stop();
      await crossPodListeners?.close();
    });
  }
  if (options?.term) {
    registerTermRoutes(app, {
      ...options.term,
      app,
      // #374 — the one process-wide attachment registry: index.ts passes the
      // instance it also gives the reconciler's idle sweep; a DB-free app
      // gets its own (nothing else reads it).
      attachments: options.term.attachments ?? createTermAttachments(),
      tickets: options.auth?.tickets,
      // The /term/:agentId upgrade needs a store lookup and a status
      // projection; absent when no agent API is wired. #198 — the bootstrap's
      // catalog read (the same store the #90 create guard and the runtime
      // already use).
      agents: options.agents
        ? {
            store: options.agents.store,
            runtime: options.agents.runtime,
            harnessStore: options.agents.harnessStore,
          }
        : undefined,
      revocation,
      upgradeRoutes,
    });
  }

  // #369 r2 — the ONE setup readiness read (the same computation
  // `GET /api/agents/:id/setup` answers): the channel's first-task gate, the
  // manual start gate and the credential auto-start's delivery attempt all
  // consult it. Absent without an agents block (no setup surface exists).
  const setupInspection =
    options?.agents === undefined
      ? undefined
      : (() => {
          const agentsBlock = options.agents;
          const inspect = (agent: Agent): Promise<AgentSetupResponse> =>
            computeAgentSetup(agent, {
              resolveBinding: async (bindingRef) => {
                const registry = agentsBlock.sharedRegistry;
                if (registry === undefined) {
                  return undefined;
                }
                // #454 — logical binding name first, then the provider-name
                // fallback only for a registration with no explicit bindings.
                const bound = await registry.getSharedProvidersByBindingRefs([bindingRef]);
                if (bound[0] !== undefined) {
                  return bound[0].providerName;
                }
                const rows = await registry.getSharedProvidersByNames([bindingRef]);
                return rows.find((row) => row.bindingRefs.length === 0)?.providerName;
              },
              attachedProviderNames: async (agentId) => {
                const registry = agentsBlock.sharedRegistry;
                return registry === undefined
                  ? []
                  : (await registry.listAttachedSharedProviders(agentId)).map(
                      (row) => row.providerName,
                    );
              },
              credentials: async (agentId) => {
                const credentialStore = agentsBlock.credentials?.store;
                if (credentialStore === undefined) {
                  return [];
                }
                return (await credentialStore.list(agentId)).map((row) => ({
                  name: row.name,
                  ...(row.connectionId !== undefined ? { connectionId: row.connectionId } : {}),
                }));
              },
              ...(agentsBlock.skillInstalls === undefined
                ? {}
                : { skillInstalls: agentsBlock.skillInstalls }),
            });
          return {
            inspect,
            isReady: async (agentId: string) => {
              const row = await agentsBlock.store.getAgentWithShares(agentId);
              return row !== undefined && (await inspect(row.agent)).ready;
            },
          };
        })();
  const inspectSetup = setupInspection?.inspect;
  const isSetupReady = setupInspection?.isReady;
  // #369 r6 — the session service is registered later; the start route and
  // the credential hook reach its readiness-recovery delivery through this
  // late binding (route handlers run after boot).
  let sessionService: SessionService | undefined;

  // #353 — the channel needs the term/apps dispatcher's shared table and the
  // agent store. Registered after the term surface (order is irrelevant: the
  // dispatcher closes over the array and is installed once below).
  // #638 (M43) — the waiting `git`/`gh` helper asks the console whether the
  // agent may use `owner/repo`. The handler creates (or finds) the pending
  // request and answers on the socket when delivery is already possible.
  // The handler lives beside the channel wiring so it can close over the
  // shared bound store (like the memory credential lookup).
  const gh = options?.githubAccess;
  const githubAccessHandler:
    | ((agentId: string, frame: GithubAccessRequestFrame) => Promise<GithubAccessReplyFrame>)
    | undefined =
    gh === undefined
      ? undefined
      : async (agentId, frame) => {
          const fullName = frame.repository.toLowerCase();
          const outcome = await gh.store.snapshotAnswer({ agentId, repositoryFullName: fullName });
          // Ensure a pending row exists (bounded by the deployment's cap; the
          // helper blocks on it). Already-resolved rows are never reopened.
          try {
            await gh.store.getOrCreatePendingRequest({
              id: randomUUID(),
              agentId,
              requestId: frame.requestId,
              repositoryFullName: fullName,
              expiresAt: new Date(Date.now() + gh.pending.waitSeconds * 1000),
              pendingCap: gh.pending.maxPendingPerAgent,
            });
          } catch {
            // At the per-agent pending cap: the helper has already been told
            // how to stop retrying; surface not_possible so it can bail.
            return {
              type: 'github_access_reply',
              requestId: frame.requestId,
              state: 'not_possible',
            };
          }
          let state: GithubAccessReplyFrame['state'] = outcome.outcome;
          if (outcome.outcome === 'allowed') {
            // A grant exists; the token service's delivery-done resolves the
            // open row when it lands. The helper must wait — never answer
            // allowed before a token is in the slot.
            state = 'pending';
          } else {
            // Every other snapshot answer is terminal: resolve THIS open row
            // (single-shot; idempotent). The waiting helper gets its terminal
            // answer on the frame; the delivery-done route only ever moves
            // rows that are still pending (all resolved rows are skipped).
            await gh.store.resolvePendingRequest(agentId, frame.requestId, outcome.outcome);
          }
          return { type: 'github_access_reply', requestId: frame.requestId, state };
        };
  if (options?.sessions !== undefined && options.agents !== undefined) {
    const agentStore = options.agents.store;
    registerSessionChannelRoutes({
      ...options.sessions,
      store: agentStore,
      upgradeRoutes,
      log: app.log,
      registry: channelRegistry,
      ...(fileTransfers === undefined ? {} : { files: fileTransfers }),
      ...(memoryBroker === undefined ? {} : { memory: memoryBroker }),
      ...(memoryRemoteStore === undefined
        ? {}
        : {
            memoryRemoteConfig: async (agentId: string) => {
              const row = await memoryRemoteStore.get(agentId);
              return row === undefined || row.url === null
                ? undefined
                : { url: row.url, credentialName: row.credentialName };
            },
          }),
      ...(credentialValue === undefined ? {} : { memoryCredential: credentialValue }),
      // #368 — skill delivery is part of provisioning; an app without it
      // keeps today's behavior (and fails closed only when an agent actually
      // declares skills).
      ...(options.agents.provisioning === undefined
        ? {}
        : { skills: options.agents.provisioning.offerings.skills }),
      ...(githubAccessHandler === undefined ? {} : { githubAccess: githubAccessHandler }),
      setOfferingStartError: (agentId, error) => agentStore.setOfferingStartError(agentId, error),
      ...(sessionBus === undefined
        ? {}
        : { publish: (event) => sessionBus.publish(event.sessionId, event) }),
      ...(isSetupReady === undefined ? {} : { isSetupReady }),
    });
  }

  if (options?.agents) {
    const adminGroup = options.auth?.config.adminGroup;
    const { store, volumes, limits, runtime, quotas } = options.agents;
    // One `loadAgentForUser` for both registrations (the ADR-012 § Design
    // 9 rule); one resolved ceiling value feeds the ceiling seam and the
    // agent routes. #111: the counts instance is shared by both
    // registrations — the list reads what the decisions invalidate.
    const loadAgentForUser = createAgentAccess({ store, adminGroup });
    // #390 — the Telegram channel routes: the five owner/cookie routes share
    // this one `loadAgentForUser` (requireOwner: true at every route) and the
    // three service routes register beside them; both register after the
    // rate-limit plugin, so the per-route limiter keys on the gate's
    // principal.
    if (options.channels?.telegram !== undefined) {
      registerTelegramChannelRoutes(app, {
        ...options.channels.telegram,
        loadAgentForUser,
      });
      registerTelegramServiceRoutes(app, options.channels.telegram);
    }
    const networkGlobalAllow = options.agents.networkGlobalAllow ?? ['*'];
    // #91 — the live ceiling source shared by the effective-policy report,
    // the PUT live apply and the pending-review projection (the runtime gets
    // the same instance from index.ts); absent = the env fallback.
    const networkCeiling = options.agents.networkCeiling;
    // #90 — hoisted so the credential block below can narrow it (the
    // `drafts` pattern).
    const harnessStore = options.agents.harnessStore;
    // Hoisted so the guard below narrows both `drafts` and the counts
    // instance (a closure over `options.*` loses the narrowing — the
    // same pattern as the credentials block below).
    const drafts = options.agents.drafts;
    // #92 — the shared registries. Hoisted so both consumers below narrow
    // it (the `drafts` pattern); the network-request block derives the
    // budget guard's host producer from it (review r1 H1: without the
    // producer the guard projects `sharedHosts: []` and an approval can
    // push the real recreate composition past MAX_RULES).
    const sharedRegistry = options.agents.sharedRegistry;
    // The attached shared providers' declared hosts for one agent, through
    // the ONE derivation helper (r2 low — policy/network-ceiling.ts) the
    // admin.policy block and index.ts share.
    const listSharedProviderHosts =
      sharedRegistry === undefined ? undefined : deriveSharedProviderHosts(sharedRegistry);
    // #177 — the credential hosts' producer for the effective-policy
    // report, through the ONE derivation helper (credentials/store.ts)
    // shared with index.ts's admin.policy block.
    const listCredentialHosts =
      options.agents.credentials === undefined
        ? undefined
        : deriveCredentialHosts(options.agents.credentials.store);
    // #342 — the credential env-var NAMES for the shared-provider attachment
    // guard, through the ONE derivation (credentials/store.ts) so the guard
    // reads the store the relay routes write.
    const listCredentialEnvVars =
      options.agents.credentials === undefined
        ? undefined
        : deriveCredentialEnvVars(options.agents.credentials.store);
    // #342 r1 — the shared-provider attachment guard's LIVE env-var read:
    // a provider INSTANCE injects every credential env var of the profile
    // its `type` names (it was created from that profile), not just the one
    // recorded in a registry row. Name→type→profile, like the registration
    // route's projection; a name the live state cannot resolve is omitted,
    // so the guard falls back to the registry row's `envVar` (candidates) or
    // to the committed tables alone (the platform provider). Names only
    // (invariant 3). One `listProviders` + one `listPlatformProfiles` per
    // attach that needs them; a failure rejects and the route fails closed.
    const credentialGateway = options.agents.credentials?.gateway;
    const providerEnvVars =
      credentialGateway === undefined
        ? undefined
        : (providerNames: readonly string[]) =>
            readLiveProviderEnvVars(credentialGateway, providerNames);
    const pendingNetworkRequestCounts =
      options.agents.pendingNetworkRequestCounts ??
      (drafts ? createPendingNetworkRequestCounts({ drafts, log: app.log }) : undefined);
    const resolvedAppProxy = options.config?.appProxy;
    registerAgentRoutes(app, {
      store,
      volumes,
      limits,
      runtime,
      adminGroup,
      appProxy: resolvedAppProxy === undefined ? undefined : { enabled: resolvedAppProxy.enabled },
      loadAgentForUser,
      tickets: options.auth?.tickets,
      // #86: nil-safe like the chart — a release predating the key renders
      // nothing, so the compiled-in ['*'] open default applies.
      networkGlobalAllow,
      // #91 — the live source; absent = the value above.
      networkCeiling,
      pendingNetworkRequestCounts,
      revocation,
      harnessStore,
      users: options.agents.users,
      quotas,
      // #368 r3 — confirmation-only start status.
      ...(options.agents.skillInstalls === undefined
        ? {}
        : { skillInstalls: options.agents.skillInstalls }),
      // #369 r2 — the manual start gate (delivery happens only from the
      // channel's executable welcome or a readiness retry on a live host).
      ...(inspectSetup === undefined ? {} : { inspectSetup }),
      onStarted: async (agent) => {
        await sessionService?.tryDeliverFirstTask(agent.id);
      },
      // #92 — the shared registries (the create lookup + the three user
      // routes + the composer sites).
      sharedRegistry: options.agents.sharedRegistry,
      // #177 — the credential hosts' producer (the report's source
      // 'credential'); absent when the credential block is not wired.
      listCredentialHosts,
      // #514 — the save-point remote's push host (source 'memory-remote').
      ...(memoryRemoteStore === undefined ? {} : { memoryRemote: memoryRemoteStore }),
      // #342 — the attachment guard's credential and platform sources
      // (names only). `DEFAULT_PROVIDERS` is the stock config.providers
      // default (#334's credential block uses the same fallback).
      listCredentialEnvVars,
      platformProviders: options.agents.credentials?.platformProviders ?? DEFAULT_PROVIDERS,
      // #342 r1 — the live per-instance env-var read (custom platform keys,
      // multi-key instances); absent when the credential block is not wired.
      providerEnvVars,
      // #224 — the delete sequence's provider-name load (#176 consumes it);
      // absent = no read (pre-#224 behavior).
      listCredentialProviderNames: options.agents.listCredentialProviderNames,
      // #176 — the credential teardown's gateway half (the names come from the
      // #224 seam above); absent when the credential block is not wired.
      credentials:
        options.agents.credentials === undefined
          ? undefined
          : { gateway: options.agents.credentials.gateway },
      // #201 — the presence poll interval (absent = presence stays absent).
      presencePollMs: options.agents.presencePollMs,
      // #179 — the per-agent lock's bounded wait (absent = the routes'
      // compiled-in 30000 default; index.ts always wires it in production).
      lockWaitMs: options.agents.lockWaitMs,
      // #236 — the DELETE's one time budget (absent = the routes'
      // compiled-in defaults; index.ts always wires the derived values).
      deleteBudget: options.agents.deleteBudget,
      // #354 — the console's own host (platform channel rule, console-host
      // refusals and the compose-time drop). Absent = pre-#354 composition
      // (a router-only test app).
      sessionChannel:
        options.auth === undefined ? undefined : { publicOrigin: options.auth.config.publicOrigin },
      // #638 — githubApp on = GITHUB_TOKEN is reserved for the App's slot.
      ...(options.githubAccess?.githubApp === undefined ? {} : { githubReserved: true }),
    });
    // #367 — from-offering provisioning and the setup status. Registered
    // beside the agent routes, sharing the one `loadAgentForUser`, ceiling,
    // shared registry and credential seams above.
    if (options.agents.provisioning !== undefined) {
      registerProvisionRoutes(app, {
        store,
        volumes,
        runtime,
        limits,
        quotas,
        adminGroup,
        loadAgentForUser,
        networkGlobalAllow,
        networkCeiling,
        harnessStore,
        sharedRegistry: options.agents.sharedRegistry,
        credentials:
          options.agents.credentials === undefined
            ? undefined
            : { store: options.agents.credentials.store },
        listCredentialEnvVars,
        platformProviders: options.agents.credentials?.platformProviders ?? DEFAULT_PROVIDERS,
        providerEnvVars,
        sessionChannel:
          options.auth === undefined
            ? undefined
            : { publicOrigin: options.auth.config.publicOrigin },
        ...(options.githubAccess?.githubApp === undefined ? {} : { githubReserved: true }),
        offerings: options.agents.provisioning.offerings,
        requests: options.agents.provisioning.requests,
        ...(options.agents.skillInstalls === undefined
          ? {}
          : { skillInstalls: options.agents.skillInstalls }),
        ...(options.agents.provisioning.provisionPollMs !== undefined
          ? { provisionPollMs: options.agents.provisioning.provisionPollMs }
          : {}),
        ...(options.agents.provisioning.provisionLeaseMs !== undefined
          ? { provisionLeaseMs: options.agents.provisioning.provisionLeaseMs }
          : {}),
        ...(options.agents.provisioning.provisionHeartbeatMs !== undefined
          ? { provisionHeartbeatMs: options.agents.provisioning.provisionHeartbeatMs }
          : {}),
        ...(options.agents.provisioning.firstTasks === undefined
          ? {}
          : { firstTasks: options.agents.provisioning.firstTasks }),
        lockWaitMs: options.agents.lockWaitMs,
      });
    }
    // #94 — the quotas routes ride the same store the caps read (one wiring
    // point: `options.agents.quotas`). `GET /api/quotas` needs the agent
    // store + runtime the block above already resolved.
    if (quotas !== undefined) {
      registerQuotaRoutes(app, { quotasStore: quotas, store, runtime });
    }
    if (drafts !== undefined && pendingNetworkRequestCounts !== undefined) {
      registerNetworkRequestRoutes(app, {
        store,
        loadAgentForUser,
        adminGroup,
        drafts,
        // #91 site 4 — one fresh ceiling per request (the TTL provider); the
        // env fallback when none is wired, so a route-only app behaves as
        // before.
        getCeiling: async () => {
          const ceiling = await resolveCeiling(networkCeiling, networkGlobalAllow);
          return createNetworkCeiling({
            globalAllow: ceiling.globalAllow,
            globalBlock: ceiling.globalBlock,
          });
        },
        counts: pendingNetworkRequestCounts,
        // #175 — the approval lock's bounded wait (absent = the routes'
        // compiled-in 30000 default; index.ts always wires it in production).
        lockWaitMs: options.agents.lockWaitMs,
        // #92 (review r1 H1) — the budget guard's ceiling-blind projection
        // counts the attached shared providers' hosts; present exactly when
        // the registries are wired.
        listSharedProviderHosts,
        // #354 — the platform rule in the budget and the console-host
        // refusal at approve time.
        getHarness: harnessStore === undefined ? undefined : (h) => harnessStore.getHarness(h),
        sessionChannel:
          options.auth === undefined
            ? undefined
            : { publicOrigin: options.auth.config.publicOrigin },
      });
    }
    // #355 — the session API and SSE stream, beside the agent routes: the
    // same `loadAgentForUser` instance, the same runtime status projection.
    if (
      options.sessions?.api !== undefined &&
      sessionStreams !== undefined &&
      sessionBus !== undefined &&
      channelRegistry !== undefined &&
      fileTransfers !== undefined
    ) {
      sessionService = registerSessionRoutes(app, {
        loadAgentForUser,
        adminGroup,
        projectionOf: (agentId) => runtime.projectionOf(agentId),
        wakeAgent: (agent, actor) => runtime.requestWake(agent, actor),
        // #375 (security review) — the start/recreate routes' #180 PVC heal,
        // reused before the wake intent (same volumes + catalog reader).
        healAgentPvc: (agent) =>
          healAgentPvc(agent, {
            volumes,
            ...(harnessStore === undefined
              ? {}
              : { getHarness: (h) => harnessStore.getHarness(h) }),
            log: app.log,
          }),
        ...(quotas === undefined
          ? {}
          : {
              checkWakeCap: (agent, caller) =>
                checkRunningCap({ agent, caller, quotas, store, runtime }),
            }),
        wakeTimeoutMs: (options.sessions.wakeTimeoutS ?? SESSION_WAKE_TIMEOUT_S_DEFAULT) * 1000,
        api: options.sessions.api,
        bus: sessionBus,
        channels: channelRegistry,
        streams: sessionStreams,
        permissions: options.sessions.permissions,
        files: fileTransfers,
        ...(memoryBroker === undefined ? {} : { memory: memoryBroker }),
        ...(memoryRemoteStore === undefined ? {} : { memoryRemote: memoryRemoteStore }),
        ...(options.sessions.applyMemoryRemotePolicy === undefined
          ? {}
          : { applyMemoryRemotePolicy: options.sessions.applyMemoryRemotePolicy }),
        ...(credentialValue === undefined ? {} : { credentialValue }),
        ...(options.sessions.firstTasks === undefined
          ? {}
          : { firstTasks: options.sessions.firstTasks }),
        ...(isSetupReady === undefined ? {} : { isSetupReady }),
        firstTaskAgent: async (agentId) => {
          const row = await store.getAgentWithShares(agentId);
          return row === undefined ? undefined : { id: row.agent.id, name: row.agent.name };
        },
      });
    }
  }

  // #388 — usage metering: the two read routes and the internal MaaS-proxy
  // ingest. Independent of the agents block (the ingest must register on a
  // console that serves no agent routes too); `usage` absent = no routes.
  if (options?.usage !== undefined) {
    registerUsageRoutes(app, options.usage);
  }

  // #638 — GitHub access (off by default; `githubAccess` present = register).
  if (options?.githubAccess !== undefined) {
    const gh = options.githubAccess;
    const publicUrl = (options.auth?.config.publicUrl ?? '').replace(/\/+$/, '');
    const sendGithubReply = (agentId: string, requestId: string, state: string): void => {
      const registry = options.sessions?.registry ?? options.githubAccess?.channels;
      if (registry === undefined) return;
      try {
        registry.send(agentId, { type: 'github_access_reply', requestId, state } as never);
      } catch {
        // The channel may have closed mid-resolution; the row is already resolved.
      }
    };
    // The agent store is required for the per-agent grants' owner-or-admin
    // check; without it (a DB-free app) the github routes still register but
    // every agent-scoped route answers 404 — the pre-#638 posture.
    const agentStore = options.agents?.store;
    const loadAgentForUser =
      agentStore === undefined
        ? async () => ({
            ok: false as const,
            status: 404 as const,
            body: { error: { code: 'not_found', message: 'agent not found' } },
          })
        : createAgentAccess({ store: agentStore, adminGroup: options.auth?.config.adminGroup });
    registerGithubAccessRoutes(app, {
      store: gh.store,
      githubApp: gh.githubApp,
      oauthStateStore: gh.oauthStateStore,
      oauthClient: gh.oauthClient,
      pending: gh.pending,
      publicUrl: gh.publicUrl ?? publicUrl,
      loadAgentForUser,
      currentUserSub: (req) => (req.user?.sub !== undefined ? { sub: req.user.sub } : undefined),
      adminGroup: options.auth?.config.adminGroup,
      notify: sendGithubReply,
    });
    registerGithubGrantsRoute(app, {
      store: gh.store,
      issuer: options.auth?.config.issuer ?? '',
      audience: options.auth?.config.delegatedAudience ?? '',
      allowedClients: options.auth?.config.delegatedClients ?? [],
      notify: sendGithubReply,
      log: app.log,
      configured: gh.githubApp !== undefined,
    });
    // The sweeper: bounded expiry of pending requests (deployment setting is
    // the wait bound; requests past their deadline resolve as not_possible
    // and the helper is answered). Cross-pod reply delivery goes through the
    // cluster registry when wired.
    const githubSweeper = createGithubAccessSweeper({
      store: gh.store,
      channels:
        options.sessions?.registry ?? options.githubAccess?.channels ?? createChannelRegistry(),
      log: app.log,
      waitSeconds: gh.pending.waitSeconds,
    });
    githubSweeper.start();
    app.addHook('onClose', async () => {
      githubSweeper.stop();
    });
  }

  // #87 — one `loadAgentForUser` instance, not a second (ADR-012 § Design 9):
  // the credential routes authorize through the same helper as the agent
  // routes, and the bump goes through the agent store's `bumpConfigVersion`.
  if (options?.agents?.credentials) {
    const adminGroup = options.auth?.config.adminGroup;
    // Hoisted so the closure below narrows both `agents` and `credentials`
    // (a closure over `options.*` loses the guard's narrowing).
    const agents = options.agents;
    const credentials = agents.credentials;
    const harnessStore = agents.harnessStore;
    if (credentials === undefined) {
      return;
    }
    // #342 r3 — the credential create's attached-shared-provider source is
    // LIVE-AWARE: for each attached provider, the registry row's recorded
    // `envVar` UNIONED with the keys its live instance injects (instance →
    // type → profile, the same read as the attach guard's
    // `providerEnvVars`), because an instance may hold keys the row does
    // not name. The create calls it only in its second pass; no attached
    // provider → no gateway read (the registry read still tells us), and an
    // unresolved instance contributes the recorded key only. Names only
    // (invariant 3).
    const sharedRegistryStore = agents.sharedRegistry;
    const credentialGateway = credentials.gateway;
    const listSharedProviderEnvVars =
      sharedRegistryStore === undefined
        ? undefined
        : async (agentId: string) => {
            const rows = await sharedRegistryStore.listAttachedSharedProviders(agentId);
            if (rows.length === 0) {
              return [];
            }
            const live = await readLiveProviderEnvVars(
              credentialGateway,
              rows.map((row) => row.providerName),
            );
            const liveByName = new Map(live.map((entry) => [entry.providerName, entry.envVars]));
            return rows.flatMap((row) =>
              [...new Set([row.envVar, ...(liveByName.get(row.providerName) ?? [])])].map(
                (envVar) => ({ providerName: row.providerName, envVar }),
              ),
            );
          };
    // #367 r2 — saving the last required credential completes an offering
    // agent's setup: recheck it and start cap-aware (the spec's creation
    // semantics). Runs after the credential lock; failures are logged and
    // never change the credential POST's answer.
    const afterCredentialCreated =
      agents.store === undefined
        ? undefined
        : async (agentId: string, caller: AgentCaller) => {
            const row = await agents.store.getAgentWithShares(agentId);
            if (row?.agent.offering === undefined) {
              return;
            }
            const setup = await computeOfferingSetup({
              connections: row.agent.offering.connections ?? [],
              resolveBinding: async (bindingRef) => {
                if (sharedRegistryStore === undefined) {
                  return undefined;
                }
                // #454 — logical binding name first, then the provider-name
                // fallback only for a registration with no explicit bindings.
                const bound = await sharedRegistryStore.getSharedProvidersByBindingRefs([
                  bindingRef,
                ]);
                if (bound[0] !== undefined) {
                  return bound[0].providerName;
                }
                const providers = await sharedRegistryStore.getSharedProvidersByNames([bindingRef]);
                return providers.find((row) => row.bindingRefs.length === 0)?.providerName;
              },
              attachedProviderNames:
                sharedRegistryStore === undefined
                  ? []
                  : (await sharedRegistryStore.listAttachedSharedProviders(agentId)).map(
                      (provider) => provider.providerName,
                    ),
              credentials: (await credentials.store.list(agentId)).map((entry) => ({
                name: entry.name,
                ...(entry.connectionId !== undefined ? { connectionId: entry.connectionId } : {}),
              })),
            });
            if (!setup.ready) {
              return;
            }
            // #369 r6 — the setup may become ready while a host is already
            // connected and executable: retry the delivery through the
            // session service (it writes nothing without such a channel, so
            // a `starting` sandbox or a cap refusal keeps the task
            // undelivered with no marker).
            const status = await agents.runtime.statusOf(row.agent);
            if (status === 'running' || status === 'starting') {
              await sessionService?.tryDeliverFirstTask(agentId);
              return;
            }
            if (status === 'stopping') {
              return;
            }
            // The same cap-aware start the manual route runs.
            if (agents.quotas !== undefined) {
              const refusal = await checkRunningCap({
                agent: row.agent,
                caller,
                quotas: agents.quotas,
                store: agents.store,
                runtime: agents.runtime,
              });
              if (refusal !== undefined) {
                // Surface the refusal on the setup status; the task stays
                // undelivered.
                await agents.store.setOfferingStartError(agentId, refusal.error.code);
                return;
              }
            }
            try {
              // #372 — write the durable running intent; the reconciler owns
              // the gateway start (a synchronous start would be undone by the
              // next reconcile, whose desired state is `stopped`).
              await agents.runtime.requestStart(row.agent, { type: 'user', sub: caller.sub });
              // #368 r3 — one conditional UPDATE: a typed skill failure is
              // cleared by the channel's confirmation only, never by a start.
              await agents.store.clearOfferingStartError(agentId);
              // #369 r6 — retry only when a live executable host exists.
              await sessionService?.tryDeliverFirstTask(agentId);
            } catch (err) {
              // Persist the failure so `GET setup` (and a same-key replay)
              // sees the `start` entry; the credential answer is unchanged.
              // No delivery: the task waits for a real start.
              const code = err instanceof AgentRuntimeError ? err.code : 'start_failed';
              await agents.store.setOfferingStartError(agentId, code);
            }
          };
    registerCredentialRoutes(app, {
      store: credentials.store,
      adminGroup,
      ...(afterCredentialCreated !== undefined ? { afterCredentialCreated } : {}),
      gateway: credentials.gateway,
      // #176 — the create's in-lock liveness check (a store read, never an
      // auth re-run: ADR-011 order is unchanged) and the same lock bound the
      // agent routes and the runtime use.
      agentExists: (id) => agents.store.getAgentWithShares(id).then((row) => row !== undefined),
      lockWaitMs: agents.lockWaitMs,
      loadAgentForUser: createAgentAccess({ store: agents.store, adminGroup }),
      bumpConfigVersion: (agentId) => agents.store.bumpConfigVersion(agentId),
      // #90 (9.4) — the harness catalog's profile templates.
      getHarness: harnessStore ? (harness) => harnessStore.getHarness(harness) : undefined,
      // #177 — the admin ceiling at the create boundary (the same
      // :223/:227-derived values the agents block passes; inline
      // re-derivation — the agents-block locals stay in their block).
      networkGlobalAllow: agents.networkGlobalAllow ?? ['*'],
      networkCeiling: agents.networkCeiling,
      // #184 — the per-agent credential cap.
      credentialMaxPerAgent: credentials.credentialMaxPerAgent,
      // #334 — the configured platform provider per harness; absent = a
      // stock deployment's DEFAULT_PROVIDERS.
      platformProviders: credentials.platformProviders ?? DEFAULT_PROVIDERS,
      // #302 — the relayed-credential endpoint path (ccbox `/maas/v1/**`
      // on a proxy-enabled deployment, `/v1/**` otherwise).
      endpointPathFor: credentials.endpointPathFor,
      // #342 — the agent's attached shared providers (name + env-var NAME),
      // the create guard's shared-provider source.
      listSharedProviderEnvVars,
    });
  }

  // #90 — the admin harness catalog: the enabled-only read the create modal
  // needs plus the four admin CRUD routes (`preHandler: app.requireAdmin`).
  // #91 — the global network policy routes register beside them (same
  // decorator, same error shape). #93 — the per-agent advanced-policy-panel
  // routes register beside both.
  if (options?.admin) {
    // #354 — captured for the closure below (a narrowed `options.admin` is
    // not preserved inside a callback).
    const adminHarnessStore = options.admin.harnessStore;
    registerAdminRoutes(app, {
      harnessStore: adminHarnessStore,
      refreshHarnessProfiles: options.admin.refreshHarnessProfiles,
      exposureCatalogChanged: options.admin.exposureCatalogChanged,
    });
    if (options.admin.networkPolicy !== undefined) {
      registerNetworkPolicyRoutes(app, options.admin.networkPolicy);
    }
    if (options.admin.policy !== undefined) {
      // #92 (review r1 H1; r2 low) — the report's own composer input: the
      // attached shared providers' hosts through the SAME store the
      // attachment routes write, derived here through the ONE helper
      // (`deriveSharedProviderHosts`) so production wiring (index.ts's
      // admin.policy block) cannot lose it and a test cannot silently
      // forget it. The dep stays optional on the deps object: an explicit
      // key (index.ts passes the helper's result) wins, the store-less
      // default is [].
      const agentsSharedRegistry = options.agents?.sharedRegistry;
      const derived =
        agentsSharedRegistry === undefined
          ? undefined
          : deriveSharedProviderHosts(agentsSharedRegistry);
      // #177 — the same parity fallback for the relayed credentials'
      // hosts (the `derived` pattern above): an explicit key wins, the
      // store-less default is [].
      const agentsCredentialStore = options.agents?.credentials?.store;
      const derivedCredentialHosts =
        agentsCredentialStore === undefined
          ? undefined
          : deriveCredentialHosts(agentsCredentialStore);
      registerPolicyRoutes(app, {
        ...options.admin.policy,
        listSharedProviderHosts: options.admin.policy.listSharedProviderHosts ?? derived,
        listCredentialHosts: options.admin.policy.listCredentialHosts ?? derivedCredentialHosts,
        // #354 — the platform console-channel rule and the console-host
        // drop must match the create compose (one harness row read).
        getHarness:
          options.admin.policy.getHarness ?? ((harness) => adminHarnessStore.getHarness(harness)),
        sessionChannel:
          options.admin.policy.sessionChannel ??
          (options.auth === undefined
            ? undefined
            : { publicOrigin: options.auth.config.publicOrigin }),
        // #514 — the stored remote's push rule in the report (parity).
        ...(memoryRemoteStore === undefined ? {} : { memoryRemote: memoryRemoteStore }),
      });
    }
    // #92 — the shared provider/volume registry routes (the same decorator,
    // the same error shape). #354 — the console-host refusal at registration.
    if (options.admin.sharedRegistry !== undefined) {
      registerSharedRegistryRoutes(app, {
        ...options.admin.sharedRegistry,
        sessionChannel:
          options.admin.sharedRegistry.sessionChannel ??
          (options.auth === undefined
            ? undefined
            : { publicOrigin: options.auth.config.publicOrigin }),
      });
    }
  }

  // #113 — the proxied-app surface. Registered only with the full
  // production wiring (term's gateway/config, the agent store/runtime and
  // the auth decorators), because it needs all three; a test app without
  // them registers nothing. The enumeration app wires all three so the
  // `/apps` rows appear in `authRouteTable` — the plugin resolves gateway
  // methods only at request time (through `appExposure`), never while
  // registering. `appExposure` absent = every authenticated `/apps` request
  // answers 404 `app_not_found` (the fail-closed default).
  if (options?.term !== undefined && options.agents !== undefined && options.auth !== undefined) {
    const agents = options.agents;
    const auth = options.auth;
    await app.register(appProxyPlugin, {
      config: options.term.config,
      store: agents.store,
      // One helper per registration point (the credentials-block pattern):
      // same factory, same store, same admin group as the agent routes'.
      loadAgentForUser: createAgentAccess({
        store: agents.store,
        adminGroup: auth.config.adminGroup,
      }),
      runtime: agents.runtime,
      appExposure: agents.appExposure,
      revocation,
      upgradeRoutes,
      allowedOrigin: auth.config.publicOrigin,
      publicOrigin: auth.config.publicOrigin,
      adminGroup: auth.config.adminGroup,
      allowedGroups: auth.config.allowedGroups,
    });
  }

  // #353 — ONE `upgrade` listener for every pushed surface. Term no longer
  // installs it; a channel-only or apps-only app still dispatches, and an
  // unknown prefix is destroyed by the dispatcher. No surface = no listener
  // (the pre-#113 behaviour for a router-only test app).
  if (upgradeRoutes.length > 0) {
    installUpgradeDispatcher(app, upgradeRoutes, {
      allowedOrigin: options?.auth?.config.publicOrigin,
    });
  }
}
