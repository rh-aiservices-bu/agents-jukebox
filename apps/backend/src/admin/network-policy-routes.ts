// Admin global network policy routes (#91, 10.2; ADR-012 amendment
// 2026-11-04): the DB-backed ceiling that supersedes the deployment default
// (`AGENT_NETWORK_GLOBAL_ALLOW`) once an admin saves it. Two routes, both
// `preHandler: app.requireAdmin` (the #90 decorator convention; the admin
// group is resolved here, so the write records the caller's Keycloak sub as
// `updated_by` — the `agent_shares.granted_by` precedent, never a display
// name). The global session gate (invariant 4) plus the unsafe-method
// Origin/Sec-Fetch-Site check run before these handlers.
//
// The read path always reports the EFFECTIVE state: the stored row
// (`source: 'database'`) or, before the first save, the deployment default
// (`source: 'env'`, `updatedBy`/`updatedAt` null) — the UI pre-fills from
// either. The write is last-write-wins (the store's single statement) and
// invalidates the ceiling provider so the four composition sites see it
// immediately on this replica; other replicas converge within the 15 s TTL.
//
// Hosts are non-secret policy (ADR-012): the log line carries the mode and
// the list sizes, never a payload dump, and no credential value can reach
// these columns (invariant 3).
import type { FastifyInstance } from 'fastify';

import { callerFromRequest } from '../agents/access.js';
import type { NetworkCeilingProvider } from '../policy/network-ceiling.js';
import type { NetworkPolicyStore } from './network-policy-store.js';
import { type PolicyPushDeps, type PolicyPushReport, runPolicyPush } from './policy-push.js';
import { adminRouteErrorHandlerFor } from './routes.js';
import { parseUpdateGlobalNetworkPolicyBody } from './validation.js';

const ERROR_HANDLER = adminRouteErrorHandlerFor('admin network policy');

export interface NetworkPolicyRouteDeps {
  store: NetworkPolicyStore;
  // #91 — the same provider instance the four composition sites read; the
  // write invalidates it. Absent in a DB-free/route-only wiring: the write
  // still lands, the next TTL window picks it up.
  networkCeiling?: NetworkCeilingProvider;
  // The deployment default (`AGENT_NETWORK_GLOBAL_ALLOW`, already parsed by
  // `loadNetworkGlobalAllow`): the effective state until the first save.
  envGlobalAllow: readonly string[];
  adminGroup: string | undefined;
  // #192 — the save-time live push (bounded fan-out through G1). REQUIRED:
  // a forgotten wiring must be a compile error, not a silently skipped push
  // (the `credentialMaxPerAgent` convention).
  push: PolicyPushDeps;
}

const GLOBAL_NETWORK_POLICY_PATH = '/api/admin/network-policy';

export function registerNetworkPolicyRoutes(
  app: FastifyInstance,
  deps: NetworkPolicyRouteDeps,
): void {
  const { store, networkCeiling, envGlobalAllow, adminGroup } = deps;

  // 1. Read the effective ceiling — the stored row, or the deployment
  //    default while none exists. Any session failure is the gate's; a
  //    non-admin session is 403 from `requireAdmin`.
  app.get(
    GLOBAL_NETWORK_POLICY_PATH,
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (_req, reply) => {
      const row = await store.get();
      if (row !== undefined) {
        return reply.code(200).send({ ...row, source: 'database' as const });
      }
      // The env fallback's representation: a bare `*` is `mode: 'open'` with
      // no allowlist; anything else is an allowlist of the parsed entries.
      const open = envGlobalAllow[0] === '*';
      return reply.code(200).send({
        mode: open ? ('open' as const) : ('allowlist' as const),
        allowedHosts: open ? [] : [...envGlobalAllow],
        blockedHosts: [],
        updatedBy: null,
        updatedAt: null,
        source: 'env' as const,
      });
    },
  );

  // 2. Replace the ceiling — the whole document (mode + both lists).
  //    Validation is the boundary's (400, the PUT-config precedent): an
  //    empty allowlist and a bare `*` entry are refused here, so a stored
  //    row is always a policy the composer can honour.
  app.put<{ Body: unknown }>(
    GLOBAL_NETWORK_POLICY_PATH,
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const parsed = parseUpdateGlobalNetworkPolicyBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const caller = callerFromRequest(req, adminGroup);
      const row = await store.upsert({ ...parsed.value, updatedBy: caller.sub });
      // Immediate on this replica (the four sites re-read on their next
      // call); other replicas follow within the TTL.
      networkCeiling?.invalidate();
      // #192 — the live push runs AFTER the invalidation (order is
      // load-bearing: the push must compose the NEW row through the
      // invalidated provider). The save is never lost to the push: an
      // unexpected throw logs once and synthesizes the `unavailable`
      // report; the 200 and the stored row stand.
      let push: PolicyPushReport;
      try {
        push = await runPolicyPush({ ...deps.push, log: req.log });
      } catch (err) {
        req.log.error({ err }, 'admin network policy: push failed');
        push = {
          status: 'unavailable',
          candidates: 0,
          applied: 0,
          notApplied: 0,
          truncated: false,
          agents: [],
        };
      }
      req.log.info(
        {
          mode: row.mode,
          allowedHosts: row.allowedHosts.length,
          blockedHosts: row.blockedHosts.length,
          updatedBy: row.updatedBy,
          // #192 — counts only (no agent ids, no causes).
          pushStatus: push.status,
          pushCandidates: push.candidates,
          pushApplied: push.applied,
          pushNotApplied: push.notApplied,
        },
        'global network policy saved',
      );
      return reply.code(200).send({ ...row, source: 'database' as const, push });
    },
  );
}
