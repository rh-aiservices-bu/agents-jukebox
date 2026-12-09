// #389 (M29 28.4) — the GitHub App token service's process entrypoint: the
// second entrypoint of the console image (`node apps/backend/dist/token-service.js`),
// shipped by the same `COPY apps/backend/dist` as `index.js`. It loads the
// service's own env, boots the closed-surface Fastify instance
// (`token-service/server.ts`) — whose `buildLoggerOptions` installs the
// credential scrubber — and drains on SIGTERM/SIGINT with #180's semantics.
//
// Deliberately mirrors `maas-proxy.ts`: the same shutdown shape, the same
// no-DB/no-gateway-until-first-RPC laziness, and the same fixed `ERR:`
// line (never a config value).

import { buildLoggerOptions, resolveLogLevel } from './logging.js';
import { loadShutdownConfig } from './shutdown.js';
import { loadTokenServiceConfig } from './token-service/config.js';
import { createTokenServiceApp } from './token-service/server.js';

async function run(): Promise<void> {
  const config = loadTokenServiceConfig(process.env);
  const shutdown = loadShutdownConfig(process.env);
  const app = await createTokenServiceApp({
    config,
    logger: buildLoggerOptions(resolveLogLevel(process.env)),
  });
  // Counts and connection names only: no id beyond the operator-configured
  // App/installation ids (non-secret), never a key, a token or an env value.
  app.log.info(
    {
      connections: config.connections.map((connection) => connection.name),
      pollMs: config.pollMs,
      renewBeforeMs: config.renewBeforeMs,
      profile: config.profile,
    },
    'token-service: starting',
  );
  await app.listen({ port: config.port, host: '0.0.0.0' });
  // Signal handlers only after the listener is up (index.ts / maas-proxy.ts
  // order): a signal during boot falls through to the default terminate.
  // The guard IS the once-semantics — the second signal force-exits 1.
  let shuttingDown = false;
  const onShutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      app.log.warn({ signal }, 'token-service: second signal; forcing exit');
      process.exit(1);
    }
    shuttingDown = true;
    app.log.info({ signal, graceMs: shutdown.graceMs }, 'token-service: draining');
    setTimeout(() => process.exit(1), shutdown.graceMs).unref();
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', onShutdown);
  process.on('SIGINT', onShutdown);
}

run().catch(() => {
  // A fixed sentence, never the error's message: this line writes to raw
  // stderr, outside the pino scrubber hook, so no dynamic text may ride it
  // (review r1 security LOW; the loaders already throw fixed sentences).
  console.error('ERR: token service failed to start');
  process.exit(1);
});
