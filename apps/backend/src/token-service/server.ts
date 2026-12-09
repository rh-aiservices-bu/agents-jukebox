// #389 (M29 28.4) — the token service's closed-surface Fastify instance: a
// SECOND entrypoint of the same image (`apps/backend/dist/token-service.js`).
// No console plugins, no auth, no DB, no SPA. The surface is one probe
// (`GET /health`, kubelet-only, no data) and Fastify's own 404 for
// everything else — it cannot become an API.

import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { registerSecret } from '../credentials/scrub.js';
import { createGatewayClient } from '../gateway/client.js';
import type { TokenServiceConfig } from './config.js';
import { createGitHubAppClient } from './github-app.js';
import { createTokenRenewer, type TokenRenewer } from './renewal.js';

export const HEALTH_PATH = '/health';

export interface TokenServiceServerOptions {
  config: TokenServiceConfig;
  logger: FastifyServerOptions['logger']; // buildLoggerOptions(...) — scrubber on
  /** Test seam; production builds the real client + renewer from config. */
  renewer?: TokenRenewer;
}

export async function createTokenServiceApp(
  options: TokenServiceServerOptions,
): Promise<FastifyInstance> {
  const { config } = options;
  // The braces are the absence of any log path that renders a key; the
  // scrubber is the belt (ADR-012, ADR-020 ¶ Custody). Every loaded App
  // private key is registered for the process lifetime — never released,
  // exactly like each minted token's registration (renewal.ts).
  for (const pem of config.privateKeys.values()) {
    registerSecret(pem);
  }
  const app = Fastify({
    logger: options.logger,
    exposeHeadRoutes: false,
  });

  app.get(HEALTH_PATH, async () => ({ status: 'ok' }));

  let renewer = options.renewer;
  if (renewer === undefined) {
    const github = createGitHubAppClient({
      apiBaseUrl: config.apiBaseUrl,
      timeoutMs: config.mintTimeoutMs,
    });
    const gateway = await createGatewayClient(config.gateway);
    renewer = createTokenRenewer({
      connections: config.connections,
      profile: config.profile,
      privateKeys: config.privateKeys,
      github,
      gateway,
      log: app.log,
      renewBeforeMs: config.renewBeforeMs,
      pollMs: config.pollMs,
    });
  }
  const started = renewer;
  started.start();
  app.addHook('onClose', async () => {
    await started.stop();
  });
  return app;
}
