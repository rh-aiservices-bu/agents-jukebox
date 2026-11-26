// Quotas routes (#94, 10.5; #143; ADR-010 amendments 2026-11-04 and
// 2026-11-24): the caller-facing usage read and the admin write over the DB
// `quotas` singleton that supersedes the deploy-time `AGENT_MAX_PER_USER` /
// `AGENT_MAX_KEPT_VOLUMES_PER_USER` env (the env stays the seed/fallback —
// `seedQuotasFromEnv`). Both routes sit behind the global session gate
// (invariant 4); only the write adds `preHandler: app.requireAdmin`
// (`auth/plugin.ts:92-100`). Error bodies are the unified
// `{ error: { code, message } }` shape; log lines carry field NAMES only — no
// credential material is involved (invariant 3).
import type { QuotasSettings, QuotasUsage } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';

import type { AgentRuntime } from '../agents/runtime.js';
import { countActiveAgents } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import { adminRouteErrorHandler } from './routes.js';
import type { QuotasStore } from './store.js';
import { parseUpdateQuotasBody } from './validation.js';

export interface QuotaRouteDeps {
  quotasStore: QuotasStore;
  // #94/#143 — the usage side of `GET /api/quotas`: the caller's owned rows
  // (the count), the caller's kept-volume ledger rows (a live count) and one
  // `statusMap()` projection (the running/starting count, a ≤ 3 s cached
  // sweep — see the route comment below).
  store: Pick<AgentStore, 'listOwnedAgents' | 'countKeptVolumes'>;
  runtime: Pick<AgentRuntime, 'statusMap'>;
}

export function registerQuotaRoutes(app: FastifyInstance, deps: QuotaRouteDeps): void {
  const { quotasStore, store, runtime } = deps;

  // 1. Usage + limits — any session (the global gate is the authorization;
  // the caller reads only their OWN numbers, so there is no admin branch).
  // A failed quotas read, or a status sweep with no cached map (cold), is a
  // 500: an unknown usage number would be misleading. A WARM refresh
  // failure (#183's single-flight cache) serves the last-known map — the
  // 200 may under-report `runningAgents` until the next successful sweep.
  app.get('/api/quotas', { errorHandler: adminRouteErrorHandler }, async (req, reply) => {
    const quotas = await quotasStore.getQuotas();
    const owned = await store.listOwnedAgents(req.user.sub);
    const statusMap = await runtime.statusMap();
    const keptVolumes = await store.countKeptVolumes(req.user.sub);
    const usage: QuotasUsage = {
      maxAgentsPerUser: quotas.maxAgentsPerUser,
      maxRunningAgentsPerUser: quotas.maxRunningAgentsPerUser,
      maxKeptVolumesPerUser: quotas.maxKeptVolumesPerUser,
      ownedAgents: owned.length,
      runningAgents: countActiveAgents(owned, statusMap),
      keptVolumes,
    };
    return reply.code(200).send(usage);
  });

  // 2. Admin write — the settings only (the admin UI needs confirmation, not
  // a usage projection). `updated_by` is stamped from the session, which also
  // flips the env seed's sentinel (`updated_by IS NULL`).
  app.put(
    '/api/admin/quotas',
    { preHandler: app.requireAdmin, errorHandler: adminRouteErrorHandler },
    async (req, reply) => {
      const parsed = parseUpdateQuotasBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const quotas = await quotasStore.updateQuotas(parsed.value, req.user.sub);
      auditWrite(req, AUDIT_EVENTS.quotasUpdate, { fields: Object.keys(parsed.value) });
      const settings: QuotasSettings = {
        maxAgentsPerUser: quotas.maxAgentsPerUser,
        maxRunningAgentsPerUser: quotas.maxRunningAgentsPerUser,
        maxKeptVolumesPerUser: quotas.maxKeptVolumesPerUser,
      };
      return reply.code(200).send(settings);
    },
  );
}
