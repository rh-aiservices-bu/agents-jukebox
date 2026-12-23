import type { Harness } from '@agents-jukebox/shared';
import {
  bindHarnessStore,
  bindNetworkPolicyStore,
  bindQuotasStore,
  bindSharedRegistryStore,
} from './admin/index.js';
import { decideAgentAccess } from './agents/access.js';
import { deriveDeleteBudgetMs } from './agents/delete-budget.js';
import {
  bindAgentStore,
  configureAgentLockPool,
  createAgentAccess,
  createAgentRuntime,
  createAgentVolumes,
  createPresenceCollector,
  loadAgentLimits,
  loadAgentLockConfig,
  loadAgentRuntimeConfig,
  loadAgentVolumeConfig,
} from './agents/index.js';
import { loadPresencePacks } from './agents/presence/index.js';
import { createRecompose } from './agents/recompose.js';
import { createApp } from './app.js';
import { createAppExposure } from './apps/exposure.js';
import { AUDIT_EVENTS, auditLog, auditSystem } from './audit.js';
import {
  bindAuthStores,
  createOidcClient,
  createTicketStore,
  loadAuthConfig,
} from './auth/index.js';
import {
  bindTelegramChannelStore,
  loadTelegramChannelConfig,
  purgeExpiredChannelNotifications,
  TELEGRAM_NOTIFICATIONS_RETENTION_DAYS_DEFAULT,
} from './channels/telegram/index.js';
import {
  DEFAULT_HARNESS_CATALOG,
  loadConfig,
  SESSION_CHANNEL_FRAME_RATE_DEFAULT,
  SESSION_MAX_STREAMS_PER_AGENT_DEFAULT,
  SESSION_MAX_STREAMS_PER_USER_DEFAULT,
  SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
  SESSION_WAKE_TIMEOUT_S_DEFAULT,
} from './config.js';
import {
  bindCredentialStore,
  credentialProviderName,
  refreshCredentialProfiles,
} from './credentials/index.js';
import { deriveCredentialHosts } from './credentials/store.js';
import {
  bindAgentRuntimeStore,
  bindIdleStore,
  bindUserDirectory,
  clearAllSessionTiers,
  clearManifestTier,
  clearReportedTier,
  clearSessionTier,
  createMigrationPool,
  createPool,
  getAgent,
  getAgentStatus,
  getAgentWithShares,
  getProvisionRequest,
  getUser,
  holdsProvisionAttempt,
  insertProvisionRequestIfAbsent,
  listAgentSkillInstalls,
  loadDatabaseConfig,
  markProvisionRequestFailed,
  recordIntendedProvisionAgent,
  recordProvisionAgent,
  rollbackProvisionClaim,
  runMigrations,
  seedHarnessCatalog,
  seedQuotasFromEnv,
  takeOverFailedProvisionRequest,
  takeOverStaleProvisionRequest,
  touchProvisionRequest,
  upsertManifest,
  upsertReported,
  upsertSession,
  verifyConnection,
} from './db/index.js';
import {
  clearMemoryRemote,
  getMemoryRemote,
  recordPushOutcome,
  setMemoryRemote,
} from './db/stores/memory-remote-store.js';
import { createGatewayClient } from './gateway/client.js';
import { bindGithubAccessStore, loadGithubAppConfig } from './github-access/index.js';
import { relayEndpointPath } from './launch/inference-env.js';
import { buildLoggerOptions, resolveLogLevel } from './logging.js';
import { createOfferings } from './offerings/index.js';
import { DEFAULT_OFFERINGS_CONFIG } from './offerings/types.js';
import {
  ceilingStateFromRow,
  createNetworkCeilingProvider,
  deriveSharedProviderHosts,
} from './policy/network-ceiling.js';
import {
  createReconciler,
  deriveReconcileLeaseTtlMs,
  RECONCILE_POLL_MS,
} from './reconciler/index.js';
import {
  bindGithubProviderStore,
  bindSessionApiStores,
  bindSessionDrainGuard,
  bindSessionPermissionStore,
  bindSessionRetention,
  bindSessionStores,
  type CrossPodWire,
  channelProviderName,
  createChannelRegistry,
  createPermissionSweeper,
  createRetentionSweeper,
  createSessionBus,
  githubProviderName,
  SESSION_FILES_MAX_BYTES_DEFAULT,
  SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
} from './sessions/index.js';
import { readSharedEnv } from './shared-env.js';
import { createShutdownHandler, loadShutdownConfig } from './shutdown.js';
import { createTermAttachments } from './term/attachments.js';
import { bindUsageStore } from './usage/index.js';

async function run(): Promise<void> {
  const config = loadConfig(process.env);
  // Load the auth config BEFORE connecting the pool so a misconfigured
  // AUTH_* leg fails fast, before any network I/O.
  const authConfig = loadAuthConfig(process.env);
  // #390 — fail-fast, before any network I/O: undefined = the channel is off
  // and no channel route registers.
  const telegramChannel = loadTelegramChannelConfig(process.env);
  // #638 — GitHub access on demand. Off by default: undefined = the whole
  // surface (connect flow, grants, internal projection, sweeper) is off.
  // Loaded before the pool so a bad GITHUB_ACCESS_* fails fast.
  const githubApp = loadGithubAppConfig(process.env);
  const agentVolumeConfig = loadAgentVolumeConfig(process.env);
  const agentLimits = loadAgentLimits(process.env);
  const agentRuntimeConfig = loadAgentRuntimeConfig(process.env);
  // #179 — the per-agent lifecycle/config lock's bounded wait.
  const agentLockConfig = loadAgentLockConfig(process.env);
  // #180 — the bounded drain before force-exit.
  const shutdownConfig = loadShutdownConfig(process.env);
  const dbConfig = loadDatabaseConfig(process.env);
  const db = createPool(dbConfig);
  // #271 — configuration/delete writes serialize across replicas on a
  // PostgreSQL advisory lock (the in-process chain stays the DB-free path).
  configureAgentLockPool(db);
  // #367 — offering provisioning: one resolver (with the configured approved
  // sources) and the idempotency ledger the from-offering route binds.
  const offerings = createOfferings(config.offerings ?? DEFAULT_OFFERINGS_CONFIG);
  const provisionRequests = {
    get: (ownerSub: string, idempotencyKey: string) =>
      getProvisionRequest(db, ownerSub, idempotencyKey),
    insert: (ownerSub: string, idempotencyKey: string, requestHash: string, holder: string) =>
      insertProvisionRequestIfAbsent(db, { ownerSub, idempotencyKey, requestHash, holder }),
    recordAgent: (ownerSub: string, idempotencyKey: string, agentId: string, holder: string) =>
      recordProvisionAgent(db, ownerSub, idempotencyKey, agentId, holder),
    markFailed: (ownerSub: string, idempotencyKey: string, holder: string) =>
      markProvisionRequestFailed(db, ownerSub, idempotencyKey, holder),
    takeOverFailed: (ownerSub: string, idempotencyKey: string, holder: string) =>
      takeOverFailedProvisionRequest(db, ownerSub, idempotencyKey, holder),
    touch: (ownerSub: string, idempotencyKey: string, holder: string) =>
      touchProvisionRequest(db, ownerSub, idempotencyKey, holder),
    takeOverStale: (ownerSub: string, idempotencyKey: string, staleBefore: Date, holder: string) =>
      takeOverStaleProvisionRequest(db, ownerSub, idempotencyKey, staleBefore, holder),
    rollbackClaim: (ownerSub: string, idempotencyKey: string, holder: string) =>
      rollbackProvisionClaim(db, ownerSub, idempotencyKey, holder),
    holdsAttempt: (ownerSub: string, idempotencyKey: string, holder: string) =>
      holdsProvisionAttempt(db, ownerSub, idempotencyKey, holder),
    recordIntendedAgent: (
      ownerSub: string,
      idempotencyKey: string,
      agentId: string,
      holder: string,
    ) => recordIntendedProvisionAgent(db, ownerSub, idempotencyKey, agentId, holder),
  };
  await verifyConnection(db, dbConfig.target);
  // #181 round-1 review — migrations run on a dedicated pool with the
  // statement_timeout exemption (options GUC, no client query timer): the
  // advisory-lock wait must outlive a >10 s holder and a migration body may
  // legitimately exceed the workload knob. The workload pool below keeps
  // the 10 s bound for runtime queries.
  await runMigrations(createMigrationPool(dbConfig));
  // #90 — the harness catalog's boot seed: the six rows from the compiled
  // defaults, ON CONFLICT DO NOTHING (never clobbers an admin edit, safe
  // under concurrent replicas). The rows exist before the API serves.
  await seedHarnessCatalog(db, DEFAULT_HARNESS_CATALOG, {
    log: (line) => console.warn(line),
  });
  // #94/#143 — the quotas seed: applies the env-derived limits while the row
  // has never been admin-edited (`updated_by IS NULL`), so an admin edit
  // survives restarts and a later env change never clobbers it.
  await seedQuotasFromEnv(db, {
    maxAgentsPerUser: agentLimits.maxAgentsPerUser,
    maxKeptVolumesPerUser: agentLimits.maxKeptVolumesPerUser,
  });
  const gateway = await createGatewayClient(config);
  const agentStore = bindAgentStore(db);
  // #135 — the users table: exact username lookup + batched display names.
  const userDirectory = bindUserDirectory(db);
  // #90 — bound once, shared by the admin routes, the create-path guard and
  // the runtime's harness read (the #87 credentialStore pattern).
  const harnessStore = bindHarnessStore(db);
  // #94 — the quotas singleton: shared by the agent caps, the quota routes
  // and the admin write.
  const quotasStore = bindQuotasStore(db);
  // #388 — the usage rollup: the two read routes and the internal ingest.
  const usageStore = bindUsageStore(db);
  // #87 — the credential relay: built once, passed to both the routes block
  // and the runtime's `listCredentialProviders`.
  const credentialStore = bindCredentialStore(db);
  // #607 — per-agent caps: closed over by both store slices (channel path
  // resolves agent via session row; HTTP path via eventLimitForAgent).
  const sessionStores = bindSessionStores(db, {
    sessionEventLimitBytes: config.sessionEventLimitBytes,
  });
  const sessionApiStores = bindSessionApiStores(db, {
    sessionEventLimitBytes: config.sessionEventLimitBytes,
  });
  // #356 — the permission state rows and the two shared singletons the
  // decision route, the sweeper and the channel all read: the in-process
  // event bus and the live-channel registry (built once, not per surface).
  // #638 — GitHub access: bound once, shared by the sweeper, the internal
  // projection and the route handlers. Always bound (the internal GET route
  // registers whenever the App is configured; absent = no routes at all).
  const githubAccessStore = bindGithubAccessStore(db);
  const githubProviderStore = bindGithubProviderStore(db);
  const sessionPermissions = bindSessionPermissionStore(db);
  // #271 — app.ts builds the Postgres bus and the cluster registry from
  // `crossPod` (it owns their LISTEN connections' lifetime) and reports
  // both through this object; the locals below are only the fallback for a
  // test app without the seam.
  const channelRegistry = createChannelRegistry();
  const crossPodWire: CrossPodWire = {};
  // #374 — the one in-process terminal-attachment registry: the term routes'
  // per-agent cap/bookkeeping and the idle sweep's evidence read.
  const termAttachments = createTermAttachments();
  // #92 — the shared registries: one bound store shared by the admin routes,
  // the agent routes and the runtime read.
  const sharedRegistryStore = bindSharedRegistryStore(db);
  // #91 — the DB-backed global network policy: one store + one TTL provider
  // instance shared by the four consumption sites (routes, runtime, review
  // projection) and the admin write (which invalidates it). The log sink is
  // the process console here because the provider is built before
  // `createApp`, so no `app.log` exists yet (the #148 runtime sink is
  // repointed below, after the app is built); it fires once per failed
  // refresh, carrying the error message only.
  const networkPolicyStore = bindNetworkPolicyStore(db);
  const networkCeiling = createNetworkCeilingProvider({
    load: async () =>
      ceilingStateFromRow(await networkPolicyStore.get(), config.networkGlobalAllow),
    log: { warn: (obj, msg) => console.warn(msg, obj) },
  });
  // #92 — one `AgentVolumes` instance shared by the agents block and the
  // admin shared-volume registration check (the harnessStore pattern,
  // index.ts:59).
  const agentVolumes = createAgentVolumes({
    config: agentVolumeConfig,
    workspace: config.workspace,
  });
  // #148 — the runtime is built before `createApp`, so it cannot take the
  // Fastify logger directly. This sink starts as the process console and is
  // repointed at `app.log.warn` once the app exists; the runtime receives a
  // wrapper that dereferences it per call (passing the captured function
  // would freeze it on the console). `createAgentRuntime` never warns during
  // construction and a presence tick that lands before the repoint still
  // prints to the console — nothing is lost, but from the repoint on the
  // warnings reach pino and its #87 credential scrubber, which `console.warn`
  // bypasses.
  let runtimeWarn = (message: string): void => console.warn(message);
  // #113 — the ONE exposure instance: built after the warn sink exists and
  // BEFORE the runtime, so `createAgentRuntime`'s warm-up/forget and the
  // proxy's `decide` share one cache (a second instance would split it).
  // The sink dereferences `runtimeWarn` per call, exactly like the runtime's.
  const appExposure = createAppExposure({
    gateway,
    getHarness: (harness) => harnessStore.getHarness(harness),
    warn: (message) => runtimeWarn(message),
    cacheMs: config.appProxy?.endpointCacheMs ?? 30_000,
  });
  // #372 — the intent/runtime-row store: the routes write through the
  // runtime's intent methods; the reconciler claims/seeds through the same
  // bound store.
  const agentRuntimeStore = bindAgentRuntimeStore(db);
  // #514 — the ONE memory-remote store: the runtime/recompose compose the
  // push endpoint from it, `createApp` receives the same instance for the
  // routes and the channel's hello config.
  const memoryRemoteStore = {
    get: (agentId: string) => getMemoryRemote(db, agentId),
    set: (agentId: string, input: { url: string; credentialName: string | null }) =>
      setMemoryRemote(db, agentId, input),
    clear: (agentId: string) => clearMemoryRemote(db, agentId),
    record: (agentId: string, outcome: { at: Date; errorCode: string | null }) =>
      recordPushOutcome(db, agentId, outcome),
  };
  // #372 — the reconciler's wake signal, same late-binding shape as
  // `runtimeWarn`: the runtime is built before the loop exists.
  let reconcilerSignal = (): void => {};
  // #201 (review r1) — ONE runtime instance shared by the agents block
  // and the presence collector's statusMap (no duplicated label-selector
  // literal, no double sweep). Hoisted above the collector so both
  // consumers see the same instance.
  const agentRuntime = createAgentRuntime({
    gateway,
    store: agentStore,
    config: {
      workspace: config.workspace,
      harnessCatalog: config.harnessCatalog,
      providers: config.providers,
      networkGlobalAllow: config.networkGlobalAllow,
    },
    networkCeiling,
    readSharedEnv: () => readSharedEnv(config),
    // #177 — rows carry the declared hosts; the provider name is derived
    // from the row id (credentialProviderName) because AgentCredential
    // deliberately carries no providerName (shared/src/agents.ts).
    listCredentialProviders: (agentId) =>
      credentialStore
        .list(agentId)
        .then((rows) =>
          rows.map((row) => ({ providerName: credentialProviderName(row.id), hosts: row.hosts })),
        ),
    listSharedProviders: (agentId) => sharedRegistryStore.listAttachedSharedProviders(agentId),
    getHarness: (harness) => harnessStore.getHarness(harness),
    deleteTimeoutMs: agentRuntimeConfig.deleteTimeoutMs,
    // #401 — the same AgentVolumes instance the routes use: the create/start
    // steps wait for the agent claim to bind after the sandbox exists (a
    // WaitForFirstConsumer claim's first pod is what binds it).
    volumes: agentVolumes,
    // #372 — the intent writes and the runtime row; the reconciler shares
    // the same bound store.
    runtimeStore: agentRuntimeStore,
    // #514 — the push endpoint the create policy must admit.
    memoryRemote: { get: (agentId: string) => memoryRemoteStore.get(agentId) },
    // #638 — the deployment's GitHub App (undefined = the feature is off and
    // no provider slot is composed).
    ...(githubApp === undefined ? {} : { githubApp: githubApp.app, githubProviderStore }),
    // #372 — the loop's wake signal (repointed after the loop is built).
    notify: () => reconcilerSignal(),
    // #148 — dereference the late-bound sink per call, never a captured
    // function: the repoint after `createApp` must take effect.
    warn: (message) => runtimeWarn(message),
    // #113 — the same instance `createApp` hands to the proxy.
    appExposure,
    // #366 — the offering image registry allow-list (platform setting).
    ...(config.offerings !== undefined
      ? { approvedRegistries: config.offerings.approvedRegistries }
      : {}),
    // #353 — the channel credential: same bound key store the endpoint
    // verifies against; the public origin is the provider's endpoint host.
    // #354 — the permission timeout rides `JUKEBOX_PERMISSION_TIMEOUT_S`
    // (the same deploy setting #356's sweeper consumes).
    channel: {
      keyStore: sessionStores.keyStore,
      publicOrigin: authConfig.publicOrigin,
      permissionTimeoutS: config.sessionPermissionTimeoutS ?? SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
    },
  });
  // #201 — the presence collector: one background loop beside the server,
  // fed by the runtime's own statusMap (one labelSelector sweep per tick)
  // and the SAME bound agent store (pre-bound write fns). Started just
  // before `app.listen`; pollMs 0 never starts it. Stopped at shutdown by
  // the #180 handler (the process lifetime still bounds an in-flight
  // tick's DB writes — accepted residual).
  // #202 — the manifest packs compile (and validate) at startup: a
  // missing/corrupt pack is a deploy error, thrown before .listen().
  const presencePacks = loadPresencePacks();
  const presenceCollector = createPresenceCollector({
    gateway,
    statusMap: () => agentRuntime.statusMap(),
    getAgentStatus: (agentId) => getAgentStatus(db, agentId),
    upsertReported: (agentId, r) => upsertReported(db, agentId, r),
    clearReportedTier: (agentId) => clearReportedTier(db, agentId),
    clearManifestTier: (agentId) => clearManifestTier(db, agentId),
    packs: presencePacks,
    getAgentHarness: async (agentId) => (await getAgent(db, agentId))?.harness,
    upsertManifest: (agentId, m) => upsertManifest(db, agentId, m),
    pollMs: config.presencePollMs,
    log: (message, fields) => console.warn(message, fields ?? {}),
  });
  presenceCollector.start();
  // #192 — the admin-save live push's composition expression: G1's factory
  // over the SAME deps the agents block passes (one composition
  // expression; the push never composes on its own). Bound here so the
  // admin block below can close over it.
  const policyPushRecompose = createRecompose({
    store: agentStore,
    runtime: agentRuntime,
    networkGlobalAllow: config.networkGlobalAllow,
    networkCeiling,
    sharedRegistry: sharedRegistryStore,
    // #514 — the push endpoint rides every live apply.
    memoryRemote: { get: (agentId: string) => memoryRemoteStore.get(agentId) },
    // #354 — the platform rule / console-host drop match the create compose.
    getHarness: (harness) => harnessStore.getHarness(harness),
    sessionChannel: { publicOrigin: authConfig.publicOrigin },
    lockWaitMs: agentLockConfig.lockWaitMs,
  });
  // #302 — the relayed-credential endpoint path follows the deployment's
  // MaaS Anthropic base. The chart computes `JUKEBOX_ANTHROPIC_BASE_URL`
  // from `maasProxy.host`, so it changes only with a Helm upgrade — and
  // that upgrade rolls this Deployment, so the boot snapshot is the value
  // the chart computed at roll time. Sandboxes read the ConfigMap per
  // create (`readSharedEnv` in the runtime), so a HAND edit changes sandbox
  // env immediately while this generation's credential path (and its
  // needsReEntry marker) stays stale until the next console start — a
  // connect-time deny, never a wider grant (deployment.md § MaaS Anthropic
  // proxy). `requireConfigMap` makes an absent ConfigMap a boot failure
  // instead of silently composing `/v1/**`; any other failed read throws
  // too (a miswired Role must not silently compose the wrong path).
  const credentialSharedEnv = await readSharedEnv(config, undefined, { requireConfigMap: true });
  const credentialEndpointPathFor = (harness: Harness): string =>
    relayEndpointPath(harness, credentialSharedEnv);
  // #514 — the memory-remote live apply, late-bound exactly like
  // `runtimeWarn`: the app (and its logger) exists only after `createApp`.
  // The PUT route calls through this closure, so a remote set on a RUNNING
  // agent gets its push rule without a recreate.
  let applyMemoryRemotePolicy = async (_agentId: string): Promise<void> => {};
  const app = await createApp({
    config: { appProxy: config.appProxy },
    term: { gateway, config, attachments: termAttachments },
    agents: {
      store: agentStore,
      volumes: agentVolumes,
      limits: agentLimits,
      // #86 — the admin ceiling for the agent routes' effective-policy
      // report and the PUT live apply (the same loaded value the runtime
      // gets below; a forgotten wiring here would silently fall back to
      // the open ['*'] default in app.ts).
      networkGlobalAllow: config.networkGlobalAllow,
      // #91 — the live ceiling (the same instance the admin write
      // invalidates); see the four-site comment in policy/network-ceiling.ts.
      networkCeiling,
      // #111 — the pending network-request drafts: the same gateway client
      // (the service credential) drives the review routes and the badge
      // counts; next to the credentials block above.
      drafts: gateway,
      // #87 — the credential relay: the store built once and the runtime's
      // provider-name reader ride the same agents block.
      credentials: {
        store: credentialStore,
        gateway,
        // #184 — the per-agent credential cap (0 = disabled).
        credentialMaxPerAgent: config.credentialMaxPerAgent,
        // #334 — the same LAUNCH_PROVIDER_<HARNESS> map the runtime attaches
        // at sandbox create; the credential create guard reads it.
        platformProviders: config.providers,
        // #302 — ccbox `/maas/v1/**` when the translating proxy is on.
        endpointPathFor: credentialEndpointPathFor,
        // #638 — reserve GITHUB_TOKEN for the App's provider slot.
        ...(githubApp === undefined ? {} : { githubReserved: true }),
      },
      // #90 — the create-path enabled guard and the credential relay's
      // profile-template read.
      harnessStore,
      // #135 — the exact username lookup and the batched display names.
      users: userDirectory,
      // #94 — the DB quotas: the create cap, the running cap and the quota
      // routes (app.ts registers them from this same field).
      quotas: quotasStore,
      // #92 — the shared registries: the create lookup + the three user
      // routes + the composer sites.
      sharedRegistry: sharedRegistryStore,
      // #367 — from-offering provisioning and the setup status.
      provisioning: {
        offerings,
        requests: provisionRequests,
        // #369 — the same bound store the channel delivers from.
        firstTasks: sessionStores.firstTasks,
      },
      // #368 r3 — skill confirmations gate the start route's status.
      skillInstalls: {
        listConfirmed: (agentId, generation) => listAgentSkillInstalls(db, agentId, generation),
      },
      // #201 (review r1) — the SAME hoisted instance the presence
      // collector's statusMap reads (one labelSelector sweep, no
      // duplicated literal, no double instantiation).
      runtime: agentRuntime,
      // #224 — the delete sequence's provider-name load (#176 consumes it): the
      // same derivation the runtime's `listCredentialProviders` uses above (the
      // row id carries the provider name; non-secret identifiers, invariant 3
      // not engaged).
      listCredentialProviderNames: (agentId) =>
        credentialStore.list(agentId).then((rows) => [
          ...rows.map((row) => credentialProviderName(row.id)),
          // #353 — deterministic, so no extra read is needed; a missing
          // provider is an `allowMissing` delete at teardown.
          channelProviderName(agentId),
          // #638 — the App provider slot is deterministic too; the runtime
          // only composed it when the deployment configured the App, and
          // teardown's allowMissing delete is harmless otherwise.
          githubProviderName(agentId),
        ]),
      // #179 — the per-agent lock's bounded wait: the routes' DELETE/PUT
      // spans wait the same bound the runtime's start/stop/recreate do.
      lockWaitMs: agentLockConfig.lockWaitMs,
      // #236 — the DELETE's one budget, derived from the same lock and
      // sandbox bounds the chart's Route formula documents; the per-call
      // bound is the gateway facade's unchanged `GATEWAY_RPC_TIMEOUT_MS`.
      deleteBudget: {
        totalMs: deriveDeleteBudgetMs({
          lockWaitMs: agentLockConfig.lockWaitMs,
          deleteTimeoutMs: agentRuntimeConfig.deleteTimeoutMs,
        }),
        callBoundMs: config.rpcTimeoutMs,
      },
      // #201 (review r1 HIGH 1) — the presence poll interval; WITHOUT
      // this line production serves `presence` absent from every
      // response while the collector writes rows.
      presencePollMs: config.presencePollMs,
      // #113 — the SAME exposure instance the runtime warms and forgets: one
      // cache across the lifecycle and the proxy.
      appExposure,
    },
    // #90 — the admin harness catalog API. #91 — the DB-backed global
    // network policy routes (the same store/provider the agents block
    // reads). #93 — the per-agent advanced policy panel routes: the agent
    // store (override + audit reads), its own `loadAgentForUser` instance
    // (the credentials-block pattern — one helper per registration point),
    // the same ceiling provider and the gateway history slice.
    admin: {
      harnessStore,
      // #113 — a catalog edit invalidates the proxy's cached exposure
      // predicate (the SAME one exposure instance the runtime and proxy use).
      exposureCatalogChanged: (harness) => appExposure.invalidateCatalog(harness),
      // #191 — the catalog-PUT regeneration hook: one list + per-credential
      // update through the same composition the create path uses. No new store
      // instance (gateway above, credentialStore, agentStore).
      refreshHarnessProfiles: async (harness, profileTemplate, log) =>
        refreshCredentialProfiles({
          gateway,
          rows: await credentialStore.listForHarness(harness),
          templateFor: () => profileTemplate,
          // #302 — the same path the create and needs-re-entry paths use.
          endpointPathFor: credentialEndpointPathFor,
          bumpConfigVersion: (agentId) => agentStore.bumpConfigVersion(agentId),
          log,
        }),
      networkPolicy: {
        store: networkPolicyStore,
        networkCeiling,
        envGlobalAllow: config.networkGlobalAllow,
        adminGroup: authConfig.adminGroup,
        // #192 — the save-time live push: every agent row, the one status
        // sweep, G1's lock-acquiring recompose+apply, and the two
        // deploy-time bounds (the loader already rejected nonsense).
        push: {
          listAllAgents: (limit?: number) => agentStore.listAllAgents(limit),
          bumpConfigVersion: (id) => agentStore.bumpConfigVersion(id),
          statusMap: () => agentRuntime.statusMap(),
          recomposeAndApply: (log, agentId, opts) =>
            policyPushRecompose.andApply(log, 'admin network policy push', agentId, opts),
          maxAgents: config.networkPolicyPushMaxAgents,
          budgetMs: config.networkPolicyPushBudgetMs,
          lockWaitMs: agentLockConfig.lockWaitMs,
        },
      },
      policy: {
        store: agentStore,
        loadAgentForUser: createAgentAccess({
          store: agentStore,
          adminGroup: authConfig.adminGroup,
        }),
        adminGroup: authConfig.adminGroup,
        networkCeiling,
        envGlobalAllow: config.networkGlobalAllow,
        networkPolicyStore,
        drafts: gateway,
        // #92 (review r1 H1; r2 low) — the report's own composer input:
        // the attached shared providers' hosts through the same store the
        // attachment routes write, via the ONE shared derivation helper
        // (the same derivation app.ts's blocks use — no third copy), so
        // the report's provenance matches the create compose (parity).
        listSharedProviderHosts: deriveSharedProviderHosts(sharedRegistryStore),
        // #177 — the relayed credentials' declared hosts for the admin
        // report, through the SAME derivation helper app.ts's blocks use
        // (parity with listSharedProviderHosts above).
        listCredentialHosts: deriveCredentialHosts(credentialStore),
      },
      // #92 — the shared provider/volume registries: the store plus the
      // registration validations (the live profile/provider list, the PVC
      // check on the SAME AgentVolumes instance the agent routes use), the
      // workspace the PVC admission compares against (#92 r1 M3) and the
      // admin group the module's callers resolve with (#92 r1 L3).
      sharedRegistry: {
        store: sharedRegistryStore,
        gateway,
        volumes: agentVolumes,
        configWorkspace: config.workspace,
        adminGroup: authConfig.adminGroup,
      },
    },
    sessions: {
      ...sessionStores,
      api: sessionApiStores,
      // #514 — the shared row store + the late-bound live apply below.
      memoryRemote: memoryRemoteStore,
      applyMemoryRemotePolicy: (agentId: string) => applyMemoryRemotePolicy(agentId),
      // #271 — the app builds the cross-pod bus, the cluster registry and
      // the LISTEN connections over this pool, and hands them back through
      // `wire` for the reconciler and the sweeper below.
      crossPod: { pool: db, wire: crossPodWire },
      registry: channelRegistry,
      permissions: sessionPermissions,
      // #361 — the session presence tier: the channel writes it on a stored
      // `status` event and clears it on an identity-checked close; the boot
      // clear below handles a killed process.
      upsertSession: (agentId, input) => upsertSession(db, agentId, input),
      clearSession: (agentId) => clearSessionTier(db, agentId),
      // #356 — one setting, two consumers: this value stamps every
      // `requested` row's `expires_at` and the sweeper cadence, and #354's
      // runtime composes the same value into the sandbox as
      // JUKEBOX_PERMISSION_TIMEOUT_S for the host backstop (setting + 30 s).
      permissionTimeoutS: config.sessionPermissionTimeoutS ?? SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
      // #376 — the connect gate's catalog read: the effective (DB) harness
      // row, boot-seeded from DEFAULT_HARNESS_CATALOG. A missing row fails
      // closed to "no resume" (new session + divider), never to a load.
      sessionResumeSupported: async (agent) =>
        (await harnessStore.getHarness(agent.harness))?.sessionResume ?? false,
      // #462 — the ordered drain's stop gate: the walk runs under the agents
      // row lock with the durable token re-checked inside (cross-instance).
      drainGuard: bindSessionDrainGuard(db),
      // #375 — the deploy-time wake wait projected into the message 202
      // (the client's waking-state bound). Not enforced server-side.
      wakeTimeoutS: config.sessionWakeTimeoutS ?? SESSION_WAKE_TIMEOUT_S_DEFAULT,
      // #379 — the deployed file-transfer limits (per file, per request, per
      // user per minute). The panel reads the effective values back from
      // `GET /files/list`.
      fileLimits: {
        maxBytes: config.sessionFilesMaxBytes ?? SESSION_FILES_MAX_BYTES_DEFAULT,
        maxPerRequest: config.sessionFilesMaxPerRequest ?? SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
        ratePerMinute: config.sessionFilesRatePerMinute ?? SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
      },
      frameRate: config.sessionChannelFrameRate ?? SESSION_CHANNEL_FRAME_RATE_DEFAULT,
      streamLimits: {
        maxPerAgent: config.sessionMaxStreamsPerAgent ?? SESSION_MAX_STREAMS_PER_AGENT_DEFAULT,
        maxPerUser: config.sessionMaxStreamsPerUser ?? SESSION_MAX_STREAMS_PER_USER_DEFAULT,
      },
    },
    // #638 — GitHub access on demand. Absent from the options object when
    // no App is configured: nothing registers and the deploy keeps the
    // pre-#638 posture.
    ...(githubApp === undefined
      ? {}
      : {
          githubAccess: {
            store: githubAccessStore,
            githubApp,
            publicUrl: authConfig.publicUrl,
            pending: githubApp.pending,
          },
        }),
    // #390 — the Telegram notifications channel. Undefined (the default)
    // registers nothing; the chart's `channels.telegram.enabled=false` keeps
    // TELEGRAM_CHANNEL_MODE unset. The service claim re-decides the code's
    // agent owner through the SAME `decideAgentAccess` table the cookie
    // routes use, with `admin: false` and `requireOwner: true` (ADR-019).
    ...(telegramChannel === undefined
      ? {}
      : {
          channels: {
            telegram: {
              store: bindTelegramChannelStore(db, telegramChannel.notificationsRetentionDays),
              consoleBaseUrl: authConfig.publicUrl,
              authorizeAgentOwner: async (agentId: string, userSub: string) =>
                decideAgentAccess(
                  await getAgentWithShares(db, agentId),
                  {
                    sub: userSub,
                    groups: (await getUser(db, userSub))?.groups ?? [],
                    admin: false,
                  },
                  { requireOwner: true },
                ),
              ...(telegramChannel.botUsername === undefined
                ? {}
                : { botUsername: telegramChannel.botUsername }),
            },
          },
        }),
    // #388 — the two read routes and the internal MaaS-proxy ingest. The
    // ingest secret is the boot-read file CONTENT (never logged); absent =
    // the route answers 404 and the proxy's flusher never starts.
    usage: {
      store: usageStore,
      ...(config.usageIngestSecret === undefined ? {} : { ingestSecret: config.usageIngestSecret }),
    },
    staticDir: config.staticDir,
    db,
    // #182 — the readiness DB leg's self-bound timeout. WITHOUT this line a
    // deployment that lowers READY_DB_TIMEOUT_MS would still run the
    // compiled-in 2000ms default in app.ts.
    ready: { dbTimeoutMs: config.readyDbTimeoutMs },
    logger: buildLoggerOptions(resolveLogLevel(process.env)),
    auth: {
      config: authConfig,
      oidc: createOidcClient(authConfig),
      stores: bindAuthStores(db),
      // #101 — tickets live in the shared `term_tickets` table (migration 016),
      // so a mint on any replica is consumed on any other and stays single-use;
      // `issue` purges expired rows first (the table's bound) and the TTL is
      // compiled in. `db` is the workload pool created above.
      tickets: createTicketStore({ db }),
    },
  });
  // #148 — the app exists now, so the runtime's warnings go through the pino
  // logger and its #87 credential scrubber for the rest of the process.
  runtimeWarn = (message) => app.log.warn(message);
  applyMemoryRemotePolicy = async (agentId) => {
    const outcome = await policyPushRecompose.andApply(
      app.log,
      '#514 memory remote push policy',
      agentId,
    );
    if (outcome.kind === 'apply-failed') {
      throw outcome.error;
    }
  };
  // #372 — the reconciler: one loop, leases in PostgreSQL. `start()`
  // schedules the first tick; until the durable seed marker is set, each tick
  // sweeps the gateway and seeds every agent that lacks a runtime row before
  // any row can be claimed. The signal is late-bound into the runtime above
  // so a route's intent write wakes the loop without a dependency cycle.
  const reconciler = createReconciler({
    db,
    agentStore,
    // #373 — the upgrade seed derives a legacy agent's composition from its
    // harness catalog declaration at upgrade time (one read while unseeded).
    harnessStore,
    runtimeStore: agentRuntimeStore,
    runtime: agentRuntime,
    // #373 — the same registry the channel endpoint writes; supervision reads
    // a live channel as proof that no exec is needed (in-process read).
    // #271 — the cluster wrapper: its `requestDrain` also tells the pod that
    // holds a channel elsewhere (the reconcile step may run on this pod).
    channels: crossPodWire.registry ?? channelRegistry,
    // #374 — the idle rule's inputs and its ONE system-actor line (ADR-015
    // amendment): `auditSystem` writes `actor: 'system'` last, once per
    // committed guarded stop, never on a retry or an observation.
    idleStore: bindIdleStore(db),
    termAttachments,
    quotasStore,
    auditIdleStop: (fields) =>
      auditSystem(app.log, AUDIT_EVENTS.agentStop, { ...fields, reason: 'idle' }),
    log: {
      info: (message, fields) => app.log.info(fields ?? {}, message),
      warn: (message, fields) => app.log.warn(fields ?? {}, message),
    },
    // #372 — the lease TTL covers the whole supported step envelope from
    // THIS deployment's loaded deadlines (lease.ts's arithmetic: gateway
    // read/create, the two delete legs, the awaited ConfigMap read and the
    // database statement/query/pool timers), so a failed heartbeat cannot
    // let a second replica claim a step that is still inside its own
    // deadlines. No knobs: derived, like the DELETE budget.
    leaseTtlMs: deriveReconcileLeaseTtlMs({
      deleteTimeoutMs: agentRuntimeConfig.deleteTimeoutMs,
      rpcTimeoutMs: config.rpcTimeoutMs,
      rpcCreateTimeoutMs: config.rpcCreateTimeoutMs,
      bindTimeoutMs: agentVolumeConfig.bindTimeoutMs,
      dbStatementTimeoutMs: dbConfig.statementTimeoutMs,
      dbQueryTimeoutMs: dbConfig.queryTimeoutMs,
      dbConnectTimeoutMs: dbConfig.connectTimeoutMs,
    }),
    pollMs: RECONCILE_POLL_MS,
  });
  reconciler.start();
  reconcilerSignal = () => reconciler.signal();
  // #356 — the permission timeout sweep starts beside the presence collector
  // (after the logger exists, before the listener): an unanswered request is
  // expired to `deny` at the deploy setting, one `session.permission` audit
  // line with option `expired` per expiry (the documented non-route emitter).
  const permissionSweeper = createPermissionSweeper({
    stores: sessionPermissions,
    bus: crossPodWire.bus ?? createSessionBus(),
    channels: crossPodWire.registry ?? channelRegistry,
    timeoutS: config.sessionPermissionTimeoutS ?? SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
    log: app.log,
    audit: (fields) => auditLog(app.log, AUDIT_EVENTS.sessionPermission, fields),
  });
  permissionSweeper.start();
  // #362 — the content retention sweep: hourly, bounded batches, one replica
  // at a time via the 'ajrt' advisory lock. 0 = keep everything (never starts).
  const retentionSweeper = createRetentionSweeper({
    ...bindSessionRetention(db),
    retentionDays: config.sessionRetentionDays,
    // #390 — the Telegram notification projection's bound rides this tick.
    // The bot's feed read purges too, but it stops running when the channel
    // is switched off (no bot Deployment, no unlink route) while linked
    // agents keep writing rows; this purge is the guarantee. Its own days
    // (the channel's setting, default 7 when the channel has never been
    // enabled), independent of the session-retention setting.
    notifications: {
      retentionDays:
        telegramChannel?.notificationsRetentionDays ??
        TELEGRAM_NOTIFICATIONS_RETENTION_DAYS_DEFAULT,
      purge: (days) => purgeExpiredChannelNotifications(db, days),
    },
    log: app.log,
  });
  retentionSweeper.start();
  // #361 — the session tier's lifetime is the channel; a killed console
  // process leaves rows behind, so clear them before the listener serves
  // anyone (Decision: console start is the authority for a stale row).
  const clearedSessionTiers = await clearAllSessionTiers(db);
  app.log.info({ cleared: clearedSessionTiers }, 'session presence tiers cleared at boot');
  await app.listen({ port: config.port, host: '0.0.0.0' });
  // #180 — signal handlers registered only AFTER the listener is up: a
  // signal during boot falls through to the default terminate (a
  // half-wired app must never half-drain). `process.on` + the factory's
  // guard: the second signal force-exits 1 instead of re-entering
  // app.close().
  const onShutdown = createShutdownHandler({
    app,
    reconciler,
    presenceCollector,
    permissionSweeper,
    retentionSweeper,
    graceMs: shutdownConfig.graceMs,
  });
  process.on('SIGTERM', onShutdown);
  process.on('SIGINT', onShutdown);
}

run().catch((err: unknown) => {
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
