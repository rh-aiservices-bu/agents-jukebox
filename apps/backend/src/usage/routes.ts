// Usage routes (#388, M28 item 28.3): the caller's own rollup read, the
// administrator aggregation and the internal MaaS-proxy ingest. The two
// `/api` routes inherit the global session gate (invariant 4); the admin one
// adds `preHandler: app.requireAdmin` (403 before any validation, the
// admin-route ordering). The ingest sits OUTSIDE `/api` on purpose: it has no
// user actor and authenticates with the file secret from
// `USAGE_INGEST_SECRET_PATH` only (D2). Counts only (invariant 9): no route
// here reads or logs a body except the ingest's counts, and the ingest is the
// named ADR-015 exemption (no audit line).
import {
  saturatingAdd,
  USAGE_INGEST_PATH,
  type UsageResponse,
  type UsageRow,
  type UsageTotals,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';

import { agentError, INVALID_BODY, routeErrorHandlerFor } from '../agents/access.js';
import { timingSafeStringEqual } from '../auth/routes.js';
import type { UsageStore } from './store.js';
import { parseAdminUsageQuery, parseUsageIngestBody, parseUsageRange } from './validation.js';

export interface UsageRouteDeps {
  store: UsageStore;
  /** USAGE_INGEST_SECRET_PATH's content. Absent or '' = the ingest route
   *  answers 404 and the proxy never flushes (D2). */
  ingestSecret?: string;
}

const usageRouteErrorHandler = routeErrorHandlerFor('usage', INVALID_BODY);

/** The response totals use the store's saturating addition (`saturatingAdd`),
 *  never a plain `+`: the rows are already converted to at most
 *  `USAGE_MAX_COUNT`, but their sum can exceed it, and 2^53 + 1 would round. */
function sumUsageRows(rows: readonly UsageRow[]): UsageTotals {
  const totals: UsageTotals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };
  for (const row of rows) {
    totals.inputTokens = saturatingAdd(totals.inputTokens, row.inputTokens);
    totals.outputTokens = saturatingAdd(totals.outputTokens, row.outputTokens);
    totals.totalTokens = saturatingAdd(totals.totalTokens, row.totalTokens);
    totals.turns = saturatingAdd(totals.turns, row.turns);
  }
  return totals;
}

/** `Bearer <token>`; the header is never logged or decoded further. */
function bearerToken(value: string | undefined): string | undefined {
  return /^Bearer\s+(.+)$/i.exec(value ?? '')?.[1];
}

export function registerUsageRoutes(app: FastifyInstance, deps: UsageRouteDeps): void {
  // 1. The caller's own usage — any session (the global gate is the
  // authorization; the store filters by the session sub only).
  app.get('/api/usage', { errorHandler: usageRouteErrorHandler }, async (req, reply) => {
    const parsed = parseUsageRange(req.query);
    if (!parsed.ok) {
      return reply.code(400).send(parsed.body);
    }
    const rows = await deps.store.listOwnUsage(req.user.sub, parsed.value.from, parsed.value.to);
    const body: UsageResponse = {
      from: parsed.value.from,
      to: parsed.value.to,
      groupBy: 'agent',
      rows,
      totals: sumUsageRows(rows),
    };
    return reply.code(200).send(body);
  });

  // 2. The administrator aggregation — `requireAdmin` answers 403 before the
  // query is parsed (no probe surface; there is no id here).
  app.get(
    '/api/admin/usage',
    { preHandler: app.requireAdmin, errorHandler: usageRouteErrorHandler },
    async (req, reply) => {
      const parsed = parseAdminUsageQuery(req.query);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const rows = await deps.store.listAdminUsage(
        parsed.value.groupBy,
        parsed.value.from,
        parsed.value.to,
      );
      const body: UsageResponse = {
        from: parsed.value.from,
        to: parsed.value.to,
        groupBy: parsed.value.groupBy,
        rows,
        totals: sumUsageRows(rows),
      };
      return reply.code(200).send(body);
    },
  );

  // 3. The internal ingest — deliberately outside `/api` so the cookie gate
  // does not apply; the bearer is compared timing-safely. Registered even
  // when unconfigured (a constant 404 then) so the route table is
  // deterministic. `onRequest` runs before the body parser: a wrong bearer is
  // 401 even for an oversized body, and the 404 never discloses config.
  app.post(
    USAGE_INGEST_PATH,
    {
      bodyLimit: 131_072, // 128 KiB: USAGE_INGEST_MAX_COUNTS counts with headroom
      errorHandler: usageRouteErrorHandler,
      onRequest: async (req, reply) => {
        const secret = deps.ingestSecret;
        if (secret === undefined || secret.length === 0) {
          return reply.code(404).send(agentError('not_found', 'not found'));
        }
        const token = bearerToken(req.headers.authorization);
        if (token === undefined || !timingSafeStringEqual(token, secret)) {
          return reply
            .code(401)
            .send(agentError('unauthenticated', 'ingest authentication required'));
        }
        return undefined;
      },
    },
    async (req, reply) => {
      const parsed = parseUsageIngestBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const accepted = await deps.store.ingestUsageBatch(parsed.value.batchId, parsed.value.counts);
      return reply.code(200).send({ accepted });
    },
  );
}
