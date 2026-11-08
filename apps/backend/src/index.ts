import {
  bindHarnessStore,
  bindNetworkPolicyStore,
  bindQuotasStore,
  bindSharedRegistryStore,
} from './admin/index.js';
import {
  bindAgentStore,
  createAgentAccess,
  createAgentRuntime,
  createAgentVolumes,
  loadAgentLimits,
  loadAgentRuntimeConfig,
  loadAgentVolumeConfig,
} from './agents/index.js';
import { createApp } from './app.js';
import {
  bindAuthStores,
  createOidcClient,
  createTicketStore,
  loadAuthConfig,
} from './auth/index.js';
import { DEFAULT_HARNESS_CATALOG, loadConfig, resolveStaticDir } from './config.js';
import { bindCredentialStore } from './credentials/index.js';
import {
  createPool,
  loadDatabaseConfig,
  runMigrations,
  seedHarnessCatalog,
  seedQuotasFromEnv,
  verifyConnection,
} from './db/index.js';
import { createGatewayClient } from './gateway/client.js';
import { buildLoggerOptions, resolveLogLevel } from './logging.js';
import {
  ceilingStateFromRow,
  createNetworkCeilingProvider,
  deriveSharedProviderHosts,
} from './policy/network-ceiling.js';
import { readSharedEnv } from './shared-env.js';

async function run(): Promise<void> {
  const config = loadConfig(process.env);
  // Load the auth config BEFORE connecting the pool so a misconfigured
  // AUTH_* leg fails fast, before any network I/O.
  const authConfig = loadAuthConfig(process.env);
  const agentVolumeConfig = loadAgentVolumeConfig(process.env);
  const agentLimits = loadAgentLimits(process.env);
  const agentRuntimeConfig = loadAgentRuntimeConfig(process.env);
  const dbConfig = loadDatabaseConfig(process.env);
  const db = createPool(dbConfig);
  await verifyConnection(db, dbConfig.target);
  await runMigrations(db);
  // #90 — the harness catalog's boot seed: the five rows from the compiled
  // defaults, ON CONFLICT DO NOTHING (never clobbers an admin edit, safe
  // under concurrent replicas). The rows exist before the API serves.
  await seedHarnessCatalog(db, DEFAULT_HARNESS_CATALOG, {
    log: (line) => console.warn(line),
  });
  // #94 — the quotas seed: applies the env-derived cap while the row has
  // never been admin-edited (`updated_by IS NULL`), so an admin edit survives
  // restarts and a later env change never clobbers it.
  await seedQuotasFromEnv(db, agentLimits.maxAgentsPerUser);
  const gateway = await createGatewayClient(config);
  const agentStore = bindAgentStore(db);
  // #90 — bound once, shared by the admin routes, the create-path guard and
  // the runtime's harness read (the #87 credentialStore pattern).
  const harnessStore = bindHarnessStore(db);
  // #94 — the quotas singleton: shared by the agent caps, the quota routes
  // and the admin write.
  const quotasStore = bindQuotasStore(db);
  // #87 — the credential relay: built once, passed to both the routes block
  // and the runtime's `listCredentialProviders`.
  const credentialStore = bindCredentialStore(db);
  // #92 — the shared registries: one bound store shared by the admin routes,
  // the agent routes and the runtime read.
  const sharedRegistryStore = bindSharedRegistryStore(db);
  // #91 — the DB-backed global network policy: one store + one TTL provider
  // instance shared by the four consumption sites (routes, runtime, review
  // projection) and the admin write (which invalidates it). The log sink is
  // the process console here because the provider is built before
  // `createApp` (the runtime's own drop reports use `console.warn` too); it
  // fires once per failed refresh, carrying the error message only.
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
  const app = await createApp({
    term: { gateway, config },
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
      },
      // #90 — the create-path enabled guard and the credential relay's
      // profile-template read.
      harnessStore,
      // #94 — the DB quotas: the create cap, the running cap and the quota
      // routes (app.ts registers them from this same field).
      quotas: quotasStore,
      // #92 — the shared registries: the create lookup + the three user
      // routes + the composer sites.
      sharedRegistry: sharedRegistryStore,
      runtime: createAgentRuntime({
        gateway,
        store: agentStore,
        config: {
          workspace: config.workspace,
          harnessCatalog: config.harnessCatalog,
          providers: config.providers,
          networkGlobalAllow: config.networkGlobalAllow,
        },
        // #91 — site 3 (create/recreate) reads the same live ceiling.
        networkCeiling,
        readSharedEnv: () => readSharedEnv(config),
        listCredentialProviders: (agentId) => credentialStore.listProviderNames(agentId),
        // #92 — the attached shared providers: names feed the spec's
        // providers array, hosts feed the composer's fourth source. The
        // store's summary rows already carry exactly the providerName +
        // hosts shape the dep type wants.
        listSharedProviders: (agentId) => sharedRegistryStore.listAttachedSharedProviders(agentId),
        // #90 — image/cpu/memory from the catalog row; a missing row falls
        // back to the compiled defaults inside the runtime.
        getHarness: (harness) => harnessStore.getHarness(harness),
        deleteTimeoutMs: agentRuntimeConfig.deleteTimeoutMs,
      }),
    },
    // #90 — the admin harness catalog API. #91 — the DB-backed global
    // network policy routes (the same store/provider the agents block
    // reads). #93 — the per-agent advanced policy panel routes: the agent
    // store (override + audit reads), its own `loadAgentForUser` instance
    // (the credentials-block pattern — one helper per registration point),
    // the same ceiling provider and the gateway history slice.
    admin: {
      harnessStore,
      networkPolicy: {
        store: networkPolicyStore,
        networkCeiling,
        envGlobalAllow: config.networkGlobalAllow,
        adminGroup: authConfig.adminGroup,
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
    staticDir: resolveStaticDir(process.env),
    db,
    logger: buildLoggerOptions(resolveLogLevel(process.env)),
    auth: {
      config: authConfig,
      oidc: createOidcClient(authConfig),
      stores: bindAuthStores(db),
      tickets: createTicketStore(),
    },
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

run().catch((err: unknown) => {
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
