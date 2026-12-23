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
import { createGithubGrantsSource } from './grants-source.js';
import { createPerAgentRenewer, type PerAgentRenewer } from './per-agent.js';
import { createTokenRenewer, type TokenRenewer } from './renewal.js';

export const HEALTH_PATH = '/health';

export interface TokenServiceServerOptions {
  config: TokenServiceConfig;
  logger: FastifyServerOptions['logger']; // buildLoggerOptions(...) — scrubber on
  /** Test seam; production builds the real client + renewer from config. */
  renewer?: TokenRenewer;
  /** Test seam; production builds the per-agent renewer from config. */
  perAgent?: PerAgentRenewer;
  /** Test seam: the POST to the console's delivery-done endpoint. */
  deliveryDone?: (agentId: string, repositoryFullNames: readonly string[]) => Promise<void>;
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

  const github = createGitHubAppClient({
    apiBaseUrl: config.apiBaseUrl,
    timeoutMs: config.mintTimeoutMs,
  });
  const gateway = await createGatewayClient(config.gateway);
  let renewer = options.renewer;
  if (renewer === undefined) {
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
  let perAgent = options.perAgent;
  if (perAgent === undefined && config.consoleUrl !== undefined) {
    // #637 — the per-agent path: the installation→key registry comes from
    // the chart-listed connections (a renew:false entry is registry-only);
    // the bearer rides the gateway OIDC client id + secret mount.
    const registry = new Map<
      string,
      { appId: string; keyName: string; credentialKeys: readonly string[] }
    >();
    for (const connection of config.connections) {
      registry.set(connection.installationId, {
        appId: connection.appId,
        keyName: connection.name,
        credentialKeys: connection.credentialKeys,
      });
    }
    const issuer = config.gateway.oidcIssuer;
    const clientId = config.consoleClientId ?? config.gateway.oidcClientId;
    const secretPath = config.consoleClientSecretPath ?? config.gateway.oidcClientSecretPath;
    if (issuer === undefined || clientId === undefined || secretPath === undefined) {
      app.log.warn(
        { reason: 'oidc_incomplete' },
        'token-service: per-agent path disabled — the gateway OIDC pair is incomplete',
      );
    } else {
      const source = createGithubGrantsSource({
        consoleUrl: config.consoleUrl,
        issuer,
        audience: config.consoleAudience ?? '',
        oauthClientId: clientId,
        oauthClientSecretPath: secretPath,
        ...(config.consoleTokenScope === undefined ? {} : { tokenScope: config.consoleTokenScope }),
      });
      perAgent = createPerAgentRenewer({
        registry,
        privateKeys: config.privateKeys,
        profile: config.profile,
        dualHostProfile: config.dualHostProfile ?? '',
        source,
        github,
        gateway,
        log: app.log,
        deliveryDone:
          options.deliveryDone ??
          ((agentId, repositoryFullNames) => source.deliveryDone(agentId, repositoryFullNames)),
        renewBeforeMs: config.renewBeforeMs,
        pollMs: config.pollMs,
      });
    }
  }
  const started = renewer;
  const startedPerAgent = perAgent;
  started.start();
  startedPerAgent?.start();
  app.addHook('onClose', async () => {
    await Promise.allSettled([started.stop(), startedPerAgent?.stop()]);
  });
  if (startedPerAgent !== undefined) {
    app.log.info({ perAgent: true }, 'token-service: per-agent path enabled');
  }
  return app;
}
