// The three service routes of the Telegram notifications channel (#390, M28
// 28.5; ADR-019). No agent gate here: each registration carries
// `config.channelService` — the auth gate's allow-list, matched by route
// identity — so the platform service credential is admitted on these routes
// only, and the backend resolves the acting user from the link row on every
// request.
//
// The service claim's authorization order (the owner-only rule, without
// letting the bot name an agent):
//   1. peek the code's agent and minting user (nothing spent);
//   2. run the SAME `decideAgentAccess(…, { requireOwner: true })` decision
//      the cookie routes use, with the linked user's groups and
//      `admin: false` — a refusal answers its 404/403 and does NOT consume
//      the code;
//   3. the atomic consume/caps.
// The feed takes no agent id from the bot: its SQL join carries
// `agents.owner_sub = channel_links.user_sub`, so a link row can only ever
// read its own owner's agent (the link row IS the owner-confirmed
// authorization record — ADR-019).
//
// Ids only: the code, the tokens, the Telegram username and message text
// never enter an audit line (invariants 3 and 9).

import type {
  TelegramFeedChat,
  TelegramFeedItem,
  TelegramFeedResponse,
  TelegramLinkClaimResponse,
  TelegramLinkStatus,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';

import { agentError } from '../../agents/access.js';
import { AUDIT_EVENTS, auditWrite } from '../../audit.js';
import { hashTelegramLinkCode } from './link-code.js';
import { channelRouteErrorHandler, type TelegramChannelRouteDeps } from './routes.js';
import { parseFeedLimit, parseLinkClaimBody, parseLinkStatusQuery } from './validation.js';

export type TelegramServiceRouteDeps = Pick<
  TelegramChannelRouteDeps,
  'store' | 'consoleBaseUrl' | 'authorizeAgentOwner'
>;

/** One body for unknown/expired/consumed codes (no oracle). */
const LINK_CODE_NOT_FOUND = agentError('link_code_not_found', 'link code not found or expired');

const TELEGRAM_LINK_EXISTS = agentError(
  'telegram_link_exists',
  'this Telegram account already has a link or a pending claim for this agent',
);
const TELEGRAM_CLAIM_LIMIT = agentError(
  'telegram_claim_limit',
  'too many pending Telegram link claims for this agent; deny one first',
);

export function registerTelegramServiceRoutes(
  app: FastifyInstance,
  deps: TelegramServiceRouteDeps,
): void {
  // #390 gate-1 — `channelService: true` is the auth gate's allow-list,
  // matched on route identity (never path text). The GET registrations keep
  // Fastify's auto HEAD sibling so the gate sees the matched route and
  // refuses HEAD with 405: a HEAD would otherwise run the GET handler
  // without a body — for the feed that advances the per-link cursor.
  //
  // 1. The bot's DM-forwarded claim: claim the code for the sending account.
  app.post<{ Body: unknown }>(
    '/api/channels/telegram/service/link-claims',
    {
      errorHandler: channelRouteErrorHandler,
      config: { channelService: true, rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const v = parseLinkClaimBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const codeHash = hashTelegramLinkCode(v.value.code);
      const peeked = await deps.store.peekLinkCode(codeHash);
      if (peeked === undefined) {
        return reply.code(404).send(LINK_CODE_NOT_FOUND);
      }
      // The code's minting owner must still be this agent's owner. A refusal
      // answers the shared decision's body and never spends the code.
      const lookup = await deps.authorizeAgentOwner(peeked.agentId, peeked.userSub);
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const outcome = await deps.store.claimLinkCode({
        codeHash,
        telegramUserId: v.value.telegramUserId,
        telegramUsername: v.value.telegramUsername,
      });
      if (outcome.outcome !== 'claimed') {
        if (outcome.outcome === 'already_linked') {
          return reply.code(409).send(TELEGRAM_LINK_EXISTS);
        }
        if (outcome.outcome === 'claim_limit') {
          return reply.code(409).send(TELEGRAM_CLAIM_LIMIT);
        }
        return reply.code(404).send(LINK_CODE_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.channelLinkClaim, {
        claimId: outcome.claimId,
        agentId: outcome.agentId,
        userSub: outcome.userSub,
        telegramUserId: v.value.telegramUserId,
      });
      const body: TelegramLinkClaimResponse = { claimId: outcome.claimId };
      return reply.code(200).send(body);
    },
  );

  // 2. The bot's status read (aggregated across the account's agents).
  app.get<{ Querystring: unknown }>(
    '/api/channels/telegram/service/link-status',
    {
      errorHandler: channelRouteErrorHandler,
      config: { channelService: true, rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const v = parseLinkStatusQuery(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const body: TelegramLinkStatus = await deps.store.linkStatus(v.value.telegramUserId);
      return reply.code(200).send(body);
    },
  );

  // 3. The content-free notification feed. Items are ids, the kind, the
  //    agent name and a console URL; delivered rows only.
  app.get<{ Querystring: unknown }>(
    '/api/channels/telegram/service/feed',
    {
      errorHandler: channelRouteErrorHandler,
      config: { channelService: true, rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const v = parseFeedLimit(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const rows = await deps.store.feed(v.value);
      const chats = new Map<
        string,
        { cursor: string; items: Array<{ id: bigint; item: TelegramFeedItem }> }
      >();
      for (const row of rows) {
        let chat = chats.get(row.telegramUserId);
        if (chat === undefined) {
          chat = { cursor: row.cursor, items: [] };
          chats.set(row.telegramUserId, chat);
        } else if (BigInt(row.cursor) > BigInt(chat.cursor)) {
          chat.cursor = row.cursor;
        }
        for (const notification of row.notifications) {
          if (!notification.deliver) {
            continue;
          }
          const item: TelegramFeedItem = {
            kind: notification.kind,
            notificationId: notification.notificationId,
            agentId: row.agentId,
            agentName: row.agentName,
            sessionId: notification.sessionId,
            ...(notification.requestId === null ? {} : { requestId: notification.requestId }),
            consoleUrl: `${deps.consoleBaseUrl}/agents/${encodeURIComponent(row.agentId)}?tab=chat&session=${encodeURIComponent(notification.sessionId)}`,
          };
          chat.items.push({ id: BigInt(notification.notificationId), item });
        }
      }
      const body: TelegramFeedResponse = {
        chats: [...chats.entries()].map(([telegramUserId, chat]): TelegramFeedChat => {
          chat.items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          return { telegramUserId, cursor: chat.cursor, items: chat.items.map((e) => e.item) };
        }),
      };
      return reply.code(200).send(body);
    },
  );
}
