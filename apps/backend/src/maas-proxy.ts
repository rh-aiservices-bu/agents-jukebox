// #230 (M19-b) — the translating proxy's process entrypoint: the second
// entrypoint of the console image (`node apps/backend/dist/maas-proxy.js`),
// shipped by the same `COPY apps/backend/dist` as `index.js`. It loads the
// proxy's own env, boots the closed-surface Fastify instance
// (`maas-proxy/server.ts`) and drains on SIGTERM/SIGINT with #180's
// semantics.
//
// `createShutdownHandler` is deliberately not reused: its dependency set
// includes the presence collector, which this process does not have, and
// stubbing it (or widening that factory's contract) would make the console's
// shutdown seam less honest.

import { buildLoggerOptions, resolveLogLevel } from './logging.js';
import { loadMaasProxyConfig } from './maas-proxy/config.js';
import { createMaasProxyApp } from './maas-proxy/server.js';
import { loadShutdownConfig } from './shutdown.js';

async function run(): Promise<void> {
  const config = loadMaasProxyConfig(process.env);
  const shutdown = loadShutdownConfig(process.env);
  const app = await createMaasProxyApp({
    config,
    logger: buildLoggerOptions(resolveLogLevel(process.env)),
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
  // Signal handlers only after the listener is up (index.ts:366-378's
  // order): a signal during boot falls through to the default terminate.
  // The guard IS the once-semantics — the second signal force-exits 1
  // instead of re-entering `app.close()`.
  let shuttingDown = false;
  const onShutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      app.log.warn({ signal }, 'maas-proxy: second signal; forcing exit');
      process.exit(1);
    }
    shuttingDown = true;
    app.log.info({ signal, graceMs: shutdown.graceMs }, 'maas-proxy: draining');
    setTimeout(() => process.exit(1), shutdown.graceMs).unref();
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', onShutdown);
  process.on('SIGINT', onShutdown);
}

run().catch((err: unknown) => {
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
