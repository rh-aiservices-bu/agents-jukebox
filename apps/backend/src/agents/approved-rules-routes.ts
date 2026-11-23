// Approved network-rule show/revoke routes (#193, M14): what the gateway
// approved for one agent, with approver and date (owner, admin and shared
// principals may read — the config-read matrix), and the owner/admin
// revoke that deletes every stored row for one exact host:port, then
// recomposes and live-applies the agent's policy through the SAME
// expression as the config PUT (`recompose.ts`, G1).
//
// ADR-012 § Amendment 2026-10-22: `agent_approved_rules` is the console's
// copy of the gateway's decision; the gateway remains the decision
// authority (`approveDraftChunk`). A revoke never calls an approve/reject
// RPC and never touches the draft history — it is a console-side row
// delete plus a composed `setPolicy`. A revoked rule returns only through
// a NEW denial chunk + approval.
//
// ADR-011 order: authorization FIRST (`loadAgentForUser`), then the
// host/port validation, then the lock span. The DELETE rides the global
// unsafe-method Origin/Sec-Fetch-Site gate (auth/plugin.ts) — no
// route-local CSRF. Invariant 3: hosts, ports, rule names and raw subs
// only; no token or credential value ever reaches the wire or the log.
//
// Lock discipline (#179): ONE `withAgentLock` acquisition per HTTP
// operation. The revoke holds the lock across delete → recompose → apply
// and calls `recompose.locked` inside — never `recompose.andApply` (the
// primitive is non-reentrant; that would deadlock until the wait bound).
import {
  type AgentApprovedRulesResponse,
  normalizeAgentHost,
  type RevokeApprovedRuleResponse,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AGENT_BUSY,
  AGENT_NOT_FOUND,
  AGENT_RUNTIME_FAILED,
  APPROVED_RULE_INVALID,
  agentError,
  type LoadAgentForUser,
} from './access.js';
import { AgentLockWaitTimeoutError, withAgentLock } from './agent-lock.js';
import type { Recompose, RecomposeOutcome } from './recompose.js';
import type { AgentStore } from './store.js';

export interface ApprovedRuleRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  // Built once in `registerAgentRoutes`; carries its own deps (store,
  // runtime, ceiling, shared registry) so this module needs no other seam.
  recompose: Recompose;
  // The route's resolved `AGENT_LOCK_WAIT_TIMEOUT_MS` bound (routes.ts
  // `lockWaitMs`). The revoke is the lock ACQUIRER; `recompose.locked` is
  // the holder-callee.
  lockWaitMs: number;
}

// Local twin of agentRouteErrorHandler (routes.ts) with the INVALID_BODY
// fixed body: 4xx → invalid_body, everything else → logged + 500. A local
// twin rather than an import because routes.ts's handler is module-local
// (importing it would be a circular import: routes.ts registers this
// module).
function approvedRuleRouteErrorHandler(
  err: FastifyError,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    reply
      .code(err.statusCode)
      .send(agentError('invalid_body', 'request body must be a JSON object within the size limit'));
    return;
  }
  req.log.error({ err }, 'approved-rule route failed');
  reply.code(500).send(agentError('internal', 'internal error'));
}

// The DELETE's input bound (after authorization, ADR-011 order): an exact,
// non-wildcard hostname and a port 1–65535 — exactly the shape
// `recordApprovedNetworkRule` stores. The normalized host is what is
// deleted, so an uppercase path segment still matches the stored lowercase
// row.
const PORT_PATTERN = /^[0-9]{1,5}$/;

export function registerApprovedRuleRoutes(
  app: FastifyInstance,
  deps: ApprovedRuleRouteDeps,
): void {
  const { store, loadAgentForUser, recompose, lockWaitMs } = deps;

  // 1. Show — owner / admin / shared (read is config-adjacent, the
  //    config-read matrix). Read-only: no lock, no gateway call; a store
  //    failure is the route error handler's 500.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/approved-rules',
    { errorHandler: approvedRuleRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const rules = await store.listApprovedRuleRows(lookup.agent.id);
      const response: AgentApprovedRulesResponse = { rules };
      return reply.code(200).send(response);
    },
  );

  // 2. Revoke — owner / admin only. The row is deleted FIRST, on purpose:
  //    the durable revocation is the stored row (once gone, no composition
  //    ever emits that rule again); the live apply is the second half and
  //    can fail, in which case the version bumps so `restartRequired` says
  //    a recreate is pending and a retry (`removed: false`) re-composes and
  //    re-applies — it converges.
  app.delete<{ Params: { id: string; host: string; port: string } }>(
    '/api/agents/:id/approved-rules/:host/:port',
    { errorHandler: approvedRuleRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const host = normalizeAgentHost(req.params.host);
      const portText = req.params.port;
      const port = Number(portText);
      if (
        host === undefined ||
        host.startsWith('*.') ||
        !PORT_PATTERN.test(portText) ||
        port < 1 ||
        port > 65535
      ) {
        return reply.code(400).send(APPROVED_RULE_INVALID);
      }
      try {
        return await withAgentLock(req.params.id, lockWaitMs, async () => {
          // The #179 liveness re-check (not a second auth pass): the read
          // above may predate a concurrent delete's commit.
          const fresh = await store.getAgentWithShares(req.params.id);
          if (fresh === undefined) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          const deleted = await store.deleteApprovedNetworkRules(req.params.id, host, port);
          let outcome: RecomposeOutcome;
          try {
            outcome = await recompose.locked(req.log, 'approved-rule revoke', req.params.id);
          } catch (err) {
            // A compose failure after the delete: log the cause (the fixed
            // reply never carries it, CWE-209), keep the row deleted, bump
            // when rows were actually removed, and answer 502 — the same
            // DELETE converges on retry.
            req.log.error(
              { agentId: req.params.id, host, port, err },
              'approved-rule revoke: composition failed',
            );
            if (deleted > 0) {
              await store.bumpConfigVersion(req.params.id).catch((bumpErr) => {
                req.log.error(
                  { agentId: req.params.id, err: bumpErr },
                  'approved-rule revoke: bumpConfigVersion after a failed composition failed',
                );
              });
            }
            req.log.info(
              {
                agentId: req.params.id,
                host,
                port,
                removedRows: deleted,
                revokedBy: req.user.sub,
                applied: 'compose-failed',
              },
              'approved network rule revoked',
            );
            return reply.code(502).send(AGENT_RUNTIME_FAILED);
          }
          if (outcome.kind === 'not-found') {
            // The agent vanished mid-request: the FK cascade already
            // removed the rows, nothing to report.
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          if (outcome.kind === 'apply-failed') {
            // `apply` already logged the cause. Bump ALWAYS (the PUT's
            // rule): restartRequired must say the running sandbox still
            // holds the stale rule.
            await store.bumpConfigVersion(req.params.id).catch((bumpErr) => {
              req.log.error(
                { agentId: req.params.id, err: bumpErr },
                'approved-rule revoke: bumpConfigVersion after a failed live apply failed',
              );
            });
            req.log.info(
              {
                agentId: req.params.id,
                host,
                port,
                removedRows: deleted,
                revokedBy: req.user.sub,
                applied: outcome.kind,
              },
              'approved network rule revoked',
            );
            return reply.code(502).send(AGENT_RUNTIME_FAILED);
          }
          const removed = deleted > 0;
          const applied: RevokeApprovedRuleResponse['applied'] =
            outcome.kind === 'applied' ? 'live' : 'pending';
          if (outcome.kind === 'not-running' && removed) {
            // The honest pending signal: a stopped sandbox is resumed
            // without recomposing, so `restartRequired` must say a recreate
            // is pending. A `removed: false` retry does not bump again.
            await store.bumpConfigVersion(req.params.id).catch((bumpErr) => {
              req.log.error(
                { agentId: req.params.id, err: bumpErr },
                'approved-rule revoke: bumpConfigVersion after a non-running revoke failed',
              );
            });
          }
          // One audit line per accepted revoke — hosts/ports are non-secret
          // policy data and `revokedBy` is a raw sub (invariant 3). This is
          // the only durable record of WHO revoked (the hard delete removes
          // the row's approver; the gateway history keeps when/what with
          // `approvedBy: null`; the durable audit is #194).
          req.log.info(
            {
              agentId: req.params.id,
              host,
              port,
              removedRows: deleted,
              revokedBy: req.user.sub,
              applied: outcome.kind,
            },
            'approved network rule revoked',
          );
          const response: RevokeApprovedRuleResponse = { removed, applied };
          return reply.code(200).send(response);
        });
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          // The queued revoke was CANCELLED, the row untouched.
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );
}
