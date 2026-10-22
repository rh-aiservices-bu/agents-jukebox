import { createApp } from './app.js';
import { loadConfig, resolveStaticDir } from './config.js';
import { createGatewayClient } from './gateway/client.js';

async function run(): Promise<void> {
  const config = loadConfig(process.env);
  const gateway = await createGatewayClient(config);
  const app = createApp({
    clone: { gateway, config },
    launch: { gateway, config },
    term: { gateway, config },
    sandboxes: { gateway, config },
    staticDir: resolveStaticDir(process.env),
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

run().catch((err: unknown) => {
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
