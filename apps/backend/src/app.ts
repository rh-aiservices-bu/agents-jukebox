import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Pool } from 'pg';
import {
  type AgentLimits,
  type AgentRuntime,
  type AgentStore,
  type AgentVolumes,
  createAgentAccess,
  registerAgentRoutes,
} from './agents/index.js';
import type { AuthDeps } from './auth/index.js';
import { registerAuth } from './auth/index.js';
import type { BackendConfig } from './config.js';
import type { GatewayClient } from './gateway/client.js';
import { registerStatic } from './static.js';
import { registerTermRoutes } from './term/term.js';

export interface CreateAppOptions {
  term?: { gateway: GatewayClient; config: BackendConfig };
  // #78/#79/#80/#139 — agent API; absent = no /api/agents routes. `limits`
  // and `runtime` are required (not optional within the block) so a
  // forgotten wiring is a compile error, not a silently uncapped/sandbox-
  // less deployment.
  agents?: { store: AgentStore; volumes: AgentVolumes; limits: AgentLimits; runtime: AgentRuntime };
  staticDir?: string; // built SPA root (resolveStaticDir); absent = no static serving
  db?: Pool; // PostgreSQL pool (src/db); absent = DB-free app (tests). onClose ends it.
  auth?: AuthDeps; // #74 — Keycloak OIDC login; absent = every non-public /api/* route 401s (fail-closed)
  logger?: FastifyServerOptions['logger']; // default false, preserving test silence
}

export async function createApp(options?: CreateAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options?.logger ?? false });

  await registerAuth(app, options?.auth);

  app.get('/api/health', async () => ({ status: 'ok' }));

  if (options?.db) {
    const db = options.db;
    app.addHook('onClose', async () => {
      await db.end();
    });
  }

  if (options?.term) {
    registerTermRoutes(app, {
      ...options.term,
      app,
      tickets: options.auth?.tickets,
      allowedOrigin: options.auth?.config.publicOrigin,
      // The /term/:agentId upgrade needs a store lookup and a status
      // projection; absent when no agent API is wired.
      agents: options.agents
        ? { store: options.agents.store, runtime: options.agents.runtime }
        : undefined,
    });
  }

  if (options?.agents) {
    const adminGroup = options.auth?.config.adminGroup;
    const { store, volumes, limits, runtime } = options.agents;
    registerAgentRoutes(app, {
      store,
      volumes,
      limits,
      runtime,
      adminGroup,
      loadAgentForUser: createAgentAccess({ store, adminGroup }),
      tickets: options.auth?.tickets,
    });
  }

  registerStatic(app, options?.staticDir);

  return app;
}
