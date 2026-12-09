// #390 (M28 28.5) — the Telegram notifications bot's process entrypoint: a
// second entrypoint of the console image (`node apps/backend/dist/telegram-bot.js`),
// shipped by the same wholesale `COPY apps/backend/dist` as `index.js`. It
// has no listener, no Service, no Route, no DB, no gateway and no
// ServiceAccount token: outbound long polling only.
//
// The Fastify instance is used ONLY as the pino container (the repo's one
// logger/scrubber/redaction seam); nothing listens on it.

import Fastify from 'fastify';

import { buildLoggerOptions, resolveLogLevel } from './logging.js';
import { loadShutdownConfig } from './shutdown.js';
import { loadTelegramBotConfig } from './telegram-bot/config.js';
import { createConsoleClient } from './telegram-bot/console-client.js';
import { createTelegramPoller } from './telegram-bot/poller.js';
import { createTelegramApi } from './telegram-bot/telegram-client.js';

async function run(): Promise<void> {
  const config = loadTelegramBotConfig(process.env);
  const shutdown = loadShutdownConfig(process.env);
  const app = Fastify({ logger: buildLoggerOptions(resolveLogLevel(process.env)) });
  const log = app.log.child({ component: 'telegram-bot' });
  const poller = createTelegramPoller({
    api: createTelegramApi({ token: config.botToken }),
    console: createConsoleClient({
      baseUrl: config.consoleUrl,
      token: config.serviceToken,
    }),
    log,
    pollTimeoutSeconds: config.pollTimeoutSeconds,
    feedIntervalSeconds: config.feedIntervalSeconds,
  });
  poller.start();
  let shuttingDown = false;
  const onShutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      log.warn({ signal }, 'telegram-bot: second signal; forcing exit');
      process.exit(1);
    }
    shuttingDown = true;
    log.info({ signal, graceMs: shutdown.graceMs }, 'telegram-bot: draining');
    setTimeout(() => process.exit(1), shutdown.graceMs).unref();
    void poller.stop().then(
      () =>
        app.close().then(
          () => process.exit(0),
          () => process.exit(1),
        ),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', onShutdown);
  process.on('SIGINT', onShutdown);
}

run().catch((err: unknown) => {
  // Never a stack (the maas-proxy tail): a token value must not be reachable
  // through an error object here.
  console.error(`ERR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
