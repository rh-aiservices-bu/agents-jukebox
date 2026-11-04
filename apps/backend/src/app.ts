import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Pool } from 'pg';
import type { HarnessStore } from './admin/index.js';
import { registerAdminRoutes } from './admin/index.js';
import {
  type AgentLimits,
  type AgentRuntime,
  type AgentStore,
  type AgentVolumes,
  createAgentAccess,
  createNetworkCeiling,
  createPendingNetworkRequestCounts,
  registerAgentRoutes,
  registerNetworkRequestRoutes,
} from './agents/index.js';
import type { AuthDeps } from './auth/index.js';
import { registerAuth } from './auth/index.js';
import type { BackendConfig } from './config.js';
import { registerCredentialRoutes } from './credentials/index.js';
import type { CredentialStore } from './credentials/store.js';
import type { GatewayClient } from './gateway/client.js';
import { registerStatic } from './static.js';
import { createTermRevocation } from './term/revocation.js';
import { registerTermRoutes } from './term/term.js';

export interface CreateAppOptions {
  term?: { gateway: GatewayClient; config: BackendConfig };
  // #78/#79/#80/#139 — agent API; absent = no /api/agents routes. `limits`
  // and `runtime` are required (not optional within the block) so a
  // forgotten wiring is a compile error, not a silently uncapped/sandbox-
  // less deployment.
  agents?: {
    store: AgentStore;
    volumes: AgentVolumes;
    limits: AgentLimits;
    runtime: AgentRuntime;
    // #86 — the admin ceiling for agent egress. Optional with `?? ['*']`
    // in the wiring below (the chart's nil-safe pattern: a release
    // predating the key renders nothing → the compiled-in open default
    // applies), so ~25 existing test `createApp` call sites stay unchanged.
    networkGlobalAllow?: readonly string[];
    // #87 — optional like the rest of the block so DB-free/route-less apps
    // keep working; present = the three /api/agents/:id/credentials routes
    // register.
    // #111 — optional like the rest of the block so DB-free/route-less
    // apps keep working; present = the three
    // /api/agents/:id/network-requests routes register and the badge
    // counts ride the list handler.
    drafts?: Pick<GatewayClient, 'getDraftPolicy' | 'approveDraftChunk' | 'rejectDraftChunk'>;
    // #90 — optional like the rest of the block; present = `POST /api/agents`
    // refuses a harness the admin disabled and the credential relay reads a
    // harness profile template. Production always wires it (index.ts).
    harnessStore?: HarnessStore;
    credentials?: {
      store: CredentialStore;
      gateway: Pick<
        GatewayClient,
        'importPlatformProfiles' | 'createProvider' | 'deleteProvider' | 'deleteProviderProfile'
      >;
    };
  };
  staticDir?: string; // built SPA root (resolveStaticDir); absent = no static serving
  db?: Pool; // PostgreSQL pool (src/db); absent = DB-free app (tests). onClose ends it.
  // #90 — the harness catalog admin API (`GET /api/harnesses` plus the four
  // `/api/admin/harnesses` routes). Absent = no catalog routes (DB-free
  // apps); production always wires it (index.ts).
  admin?: { harnessStore: HarnessStore };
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

  // #150 — the live-terminal revocation registry: the bridge registers its
  // attached sockets, the agent routes (shares replacement, agent delete)
  // re-decide them. Built here because this is the only place both
  // registrations meet; only meaningful when both are wired (a term-only
  // app has no agent API, so no socket can attach).
  const revocation =
    options?.term !== undefined && options.agents !== undefined
      ? createTermRevocation({ store: options.agents.store, log: app.log })
      : undefined;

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
      revocation,
    });
  }

  if (options?.agents) {
    const adminGroup = options.auth?.config.adminGroup;
    const { store, volumes, limits, runtime } = options.agents;
    // One `loadAgentForUser` for both registrations (the ADR-012 § Design
    // 9 rule); one resolved ceiling value feeds the ceiling seam and the
    // agent routes. #111: the counts instance is shared by both
    // registrations — the list reads what the decisions invalidate.
    const loadAgentForUser = createAgentAccess({ store, adminGroup });
    const networkGlobalAllow = options.agents.networkGlobalAllow ?? ['*'];
    // #90 — hoisted so the credential block below can narrow it (the
    // `drafts` pattern).
    const harnessStore = options.agents.harnessStore;
    // Hoisted so the guard below narrows both `drafts` and the counts
    // instance (a closure over `options.*` loses the narrowing — the
    // same pattern as the credentials block below).
    const drafts = options.agents.drafts;
    const pendingNetworkRequestCounts = drafts
      ? createPendingNetworkRequestCounts({ drafts, log: app.log })
      : undefined;
    registerAgentRoutes(app, {
      store,
      volumes,
      limits,
      runtime,
      adminGroup,
      loadAgentForUser,
      tickets: options.auth?.tickets,
      // #86: nil-safe like the chart — a release predating the key renders
      // nothing, so the compiled-in ['*'] open default applies.
      networkGlobalAllow,
      pendingNetworkRequestCounts,
      revocation,
      harnessStore,
    });
    if (drafts !== undefined && pendingNetworkRequestCounts !== undefined) {
      registerNetworkRequestRoutes(app, {
        store,
        loadAgentForUser,
        adminGroup,
        drafts,
        ceiling: createNetworkCeiling({ globalAllow: networkGlobalAllow }),
        counts: pendingNetworkRequestCounts,
      });
    }
  }

  // #87 — one `loadAgentForUser` instance, not a second (ADR-012 § Design 9):
  // the credential routes authorize through the same helper as the agent
  // routes, and the bump goes through the agent store's `bumpConfigVersion`.
  if (options?.agents?.credentials) {
    const adminGroup = options.auth?.config.adminGroup;
    // Hoisted so the closure below narrows both `agents` and `credentials`
    // (a closure over `options.*` loses the guard's narrowing).
    const agents = options.agents;
    const credentials = agents.credentials;
    const harnessStore = agents.harnessStore;
    if (credentials === undefined) {
      return app;
    }
    registerCredentialRoutes(app, {
      store: credentials.store,
      gateway: credentials.gateway,
      loadAgentForUser: createAgentAccess({ store: agents.store, adminGroup }),
      bumpConfigVersion: (agentId) => agents.store.bumpConfigVersion(agentId),
      // #90 (9.4) — the harness catalog's profile templates.
      getHarness: harnessStore ? (harness) => harnessStore.getHarness(harness) : undefined,
    });
  }

  // #90 — the admin harness catalog: the enabled-only read the create modal
  // needs plus the four admin CRUD routes (`preHandler: app.requireAdmin`).
  if (options?.admin) {
    registerAdminRoutes(app, { harnessStore: options.admin.harnessStore });
  }

  registerStatic(app, options?.staticDir);

  return app;
}
