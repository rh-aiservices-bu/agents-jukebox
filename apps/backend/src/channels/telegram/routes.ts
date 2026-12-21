// The five owner/cookie routes of the Telegram notifications channel (#390,
// M28 28.5; spike S24, ADR-019). Every route resolves the agent FIRST with
// `requireOwner: true` and sends the lookup body/status unchanged (the
// agent-route family rule, ADR-011); an admin who is not the owner is
// refused too.
//
// Ids only in audit lines: the code, the bot/service tokens, the Telegram
// username and every message are never written (invariants 3 and 9).

import {
  TELEGRAM_LINK_CODE_TTL_SECONDS,
  type TelegramChannelState,
  type TelegramLinkCode,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  ADMIN_METADATA_ONLY,
  type AgentLookup,
  agentError,
  contentDeniedFor,
  INVALID_BODY,
  type LoadAgentForUser,
  RATE_LIMIT_BODY,
  routeErrorHandlerFor,
} from '../../agents/access.js';
import { AUDIT_EVENTS, auditWrite } from '../../audit.js';
import { hashTelegramLinkCode, mintTelegramLinkCode } from './link-code.js';
import type { TelegramChannelStore } from './store.js';
import { isCanonicalUuid } from './validation.js';

export interface TelegramChannelRouteDeps {
  store: TelegramChannelStore;
  loadAgentForUser: LoadAgentForUser;
  /** #390 — the shared decision table for the service path (the bot never
   *  names an agent; the only one it touches is the code's). Built in
   *  index.ts from `getAgentWithShares` + `getUser` + `decideAgentAccess`
   *  with `admin: false`, `requireOwner: true`. */
  authorizeAgentOwner: (agentId: string, userSub: string) => Promise<AgentLookup>;
  botUsername?: string;
  /** AUTH_PUBLIC_URL; used to build the feed's console link. */
  consoleBaseUrl: string;
}

export const CLAIM_NOT_FOUND = agentError('claim_not_found', 'claim not found');
export const LINK_NOT_FOUND = agentError('link_not_found', 'link not found');
export const TELEGRAM_LINK_EXISTS = agentError(
  'telegram_link_exists',
  'this Telegram account already has a link or a pending claim for this agent',
);
export const TELEGRAM_CLAIM_LIMIT = agentError(
  'telegram_claim_limit',
  'too many pending Telegram link claims for this agent; deny one first',
);

const channel500 = routeErrorHandlerFor('channel', INVALID_BODY);

/** The channel family's error handler: the limiter's thrown 429 answer
 *  first, then the #185 4xx→`invalid_body` / 5xx→logged `internal` tail.
 *  Shared with the service routes; no agent id in the log line. */
export function channelRouteErrorHandler(
  err: FastifyError,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (err.statusCode === 429 && 'error' in err && err.error !== undefined) {
    reply.code(429).send(RATE_LIMIT_BODY);
    return;
  }
  channel500(err, req, reply);
}

export function registerTelegramChannelRoutes(
  app: FastifyInstance,
  deps: TelegramChannelRouteDeps,
): void {
  // 1. Mint a one-time link code (5 / 10 min: the mint is the only
  //    capability-producing write on this surface).
  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/channels/telegram/link-codes',
    {
      errorHandler: channelRouteErrorHandler,
      config: { rateLimit: { max: 5, timeWindow: 600_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const code = mintTelegramLinkCode();
      const minted = await deps.store.mintLinkCode({
        agentId: lookup.agent.id,
        userSub: req.user.sub,
        codeHash: hashTelegramLinkCode(code),
        ttlSeconds: TELEGRAM_LINK_CODE_TTL_SECONDS,
      });
      const body: TelegramLinkCode = {
        code,
        expiresAt: minted.expiresAt,
        botUsername: deps.botUsername ?? null,
      };
      auditWrite(req, AUDIT_EVENTS.channelLinkCode, { agentId: lookup.agent.id });
      return reply.code(201).send(body);
    },
  );

  // 2. Read the channel state: links (newest first) and unexpired pending
  //    claims. No write on a GET.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/channels/telegram',
    {
      errorHandler: channelRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const state = await deps.store.getState(lookup.agent.id);
      const body: TelegramChannelState = {
        mode: 'notifications',
        botUsername: deps.botUsername ?? null,
        links: state.links.map((link) => ({
          id: link.id,
          telegramUserId: link.telegramUserId,
          telegramUsername: link.telegramUsername,
          createdAt: link.createdAt,
        })),
        pendingClaims: state.pendingClaims.map((claim) => ({
          id: claim.id,
          telegramUserId: claim.telegramUserId,
          telegramUsername: claim.telegramUsername,
          createdAt: claim.createdAt,
          expiresAt: claim.expiresAt,
        })),
      };
      return reply.code(200).send(body);
    },
  );

  // 3. Confirm a pending claim: the exact account the bot reported, bound to
  //    this agent and this owner (the second identity proof).
  app.post<{ Params: { id: string; claimId: string } }>(
    '/api/agents/:id/channels/telegram/claims/:claimId/confirm',
    {
      errorHandler: channelRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      if (!isCanonicalUuid(req.params.claimId)) {
        return reply.code(404).send(CLAIM_NOT_FOUND);
      }
      const outcome = await deps.store.confirmClaim({
        agentId: lookup.agent.id,
        claimId: req.params.claimId,
        userSub: req.user.sub,
      });
      if (outcome.outcome !== 'confirmed') {
        return outcome.outcome === 'already_linked'
          ? reply.code(409).send(TELEGRAM_LINK_EXISTS)
          : reply.code(404).send(CLAIM_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.channelLinkConfirm, {
        agentId: lookup.agent.id,
        claimId: req.params.claimId,
        telegramUserId: outcome.link.telegramUserId,
      });
      return reply.code(200).send({
        link: {
          id: outcome.link.id,
          telegramUserId: outcome.link.telegramUserId,
          telegramUsername: outcome.link.telegramUsername,
          createdAt: outcome.link.createdAt,
        },
      });
    },
  );

  // 4. Deny a pending claim (204; the claim history stays as `denied`).
  app.post<{ Params: { id: string; claimId: string } }>(
    '/api/agents/:id/channels/telegram/claims/:claimId/deny',
    {
      errorHandler: channelRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      if (!isCanonicalUuid(req.params.claimId)) {
        return reply.code(404).send(CLAIM_NOT_FOUND);
      }
      const outcome = await deps.store.denyClaim({
        agentId: lookup.agent.id,
        claimId: req.params.claimId,
      });
      if (outcome === 'not_found') {
        return reply.code(404).send(CLAIM_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.channelLinkDeny, {
        agentId: lookup.agent.id,
        claimId: req.params.claimId,
      });
      return reply.code(204).send();
    },
  );

  // 5. Unlink one linked account, immediately (the audit line is the
  //    history). A no-op unlink commits nothing and emits nothing.
  app.delete<{ Params: { id: string; linkId: string } }>(
    '/api/agents/:id/channels/telegram/links/:linkId',
    {
      errorHandler: channelRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      if (!isCanonicalUuid(req.params.linkId)) {
        return reply.code(404).send(LINK_NOT_FOUND);
      }
      const removed = await deps.store.unlink({
        agentId: lookup.agent.id,
        linkId: req.params.linkId,
      });
      if (!removed) {
        return reply.code(404).send(LINK_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.channelUnlink, {
        agentId: lookup.agent.id,
        linkId: req.params.linkId,
      });
      return reply.code(204).send();
    },
  );
}
