import {
  bindAgentStore,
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
import { loadConfig, resolveStaticDir } from './config.js';
import { createPool, loadDatabaseConfig, runMigrations, verifyConnection } from './db/index.js';
import { createGatewayClient } from './gateway/client.js';
import { buildLoggerOptions, resolveLogLevel } from './logging.js';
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
  const gateway = await createGatewayClient(config);
  const agentStore = bindAgentStore(db);
  const app = await createApp({
    clone: { gateway, config },
    term: { gateway, config },
    sandboxes: { gateway, config },
    agents: {
      store: agentStore,
      volumes: createAgentVolumes({ config: agentVolumeConfig, workspace: config.workspace }),
      limits: agentLimits,
      runtime: createAgentRuntime({
        gateway,
        store: agentStore,
        config: {
          workspace: config.workspace,
          harnessCatalog: config.harnessCatalog,
          providers: config.providers,
        },
        readSharedEnv: () => readSharedEnv(config),
        deleteTimeoutMs: agentRuntimeConfig.deleteTimeoutMs,
      }),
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
