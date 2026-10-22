import { createApp } from './app.js';
import { loadConfig, resolveStaticDir } from './config.js';
import { createPool, loadDatabaseConfig, runMigrations, verifyConnection } from './db/index.js';
import { createGatewayClient } from './gateway/client.js';

async function run(): Promise<void> {
  const config = loadConfig(process.env);
  const dbConfig = loadDatabaseConfig(process.env);
  const db = createPool(dbConfig);
  await verifyConnection(db, dbConfig.target);
  await runMigrations(db);
  const gateway = await createGatewayClient(config);
  const app = createApp({
    clone: { gateway, config },
    launch: { gateway, config },
    term: { gateway, config },
    sandboxes: { gateway, config },
    staticDir: resolveStaticDir(process.env),
    db,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

run().catch((err: unknown) => {
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
