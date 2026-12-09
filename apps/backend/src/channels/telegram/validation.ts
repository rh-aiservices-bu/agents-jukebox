// Pure parsers for the Telegram channel routes (#390, M28 28.5). Shape of
// `agents/validation.ts`: every failure is a 400 with the unified
// `{ error: { code, message } }` body and a constant message; repeated query
// params (arrays) are a 400, never coerced.
//
// The bot only forwards well-formed codes, so a malformed one is a client
// bug (`invalid_body`), not a claim attempt that touches SQL.

import {
  AGENT_ID_PATTERN,
  normalizeTelegramLinkCode,
  TELEGRAM_FEED_LIMIT_DEFAULT,
  TELEGRAM_FEED_LIMIT_MAX,
  TELEGRAM_USER_ID_PATTERN,
  TELEGRAM_USERNAME_PATTERN,
} from '@agents-jukebox/shared';

import { type AgentErrorBody, agentError } from '../../agents/access.js';
import type { Validated } from '../../agents/validation.js';

export const INVALID_TELEGRAM_USER: AgentErrorBody = agentError(
  'invalid_telegram_user',
  'telegramUserId must be a Telegram account id',
);

const INVALID_LINK_CLAIM_BODY: AgentErrorBody = agentError(
  'invalid_body',
  'request body must be { telegramUserId, telegramUsername?, code } with a well-formed code',
);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `{telegramUserId, telegramUsername?, code}` exactly; unknown key → 400
 *  invalid_body; the code is normalized (a malformed code is 400
 *  invalid_body: the bot only forwards well-formed codes). */
export function parseLinkClaimBody(body: unknown): Validated<{
  telegramUserId: string;
  telegramUsername: string | null;
  code: string;
}> {
  if (
    !isPlainObject(body) ||
    !Object.keys(body).every((key) => ['telegramUserId', 'telegramUsername', 'code'].includes(key))
  ) {
    return { ok: false, body: INVALID_LINK_CLAIM_BODY };
  }
  if (
    typeof body.telegramUserId !== 'string' ||
    !TELEGRAM_USER_ID_PATTERN.test(body.telegramUserId)
  ) {
    return { ok: false, body: INVALID_TELEGRAM_USER };
  }
  let telegramUsername: string | null = null;
  if (body.telegramUsername !== undefined) {
    if (
      typeof body.telegramUsername !== 'string' ||
      !TELEGRAM_USERNAME_PATTERN.test(body.telegramUsername)
    ) {
      return { ok: false, body: INVALID_LINK_CLAIM_BODY };
    }
    telegramUsername = body.telegramUsername;
  }
  const code = typeof body.code === 'string' ? normalizeTelegramLinkCode(body.code) : undefined;
  if (code === undefined) {
    return { ok: false, body: INVALID_LINK_CLAIM_BODY };
  }
  return { ok: true, value: { telegramUserId: body.telegramUserId, telegramUsername, code } };
}

/** ?telegramUserId= required (400 invalid_telegram_user). */
export function parseLinkStatusQuery(query: unknown): Validated<{ telegramUserId: string }> {
  if (!isPlainObject(query) || typeof query.telegramUserId !== 'string') {
    return { ok: false, body: INVALID_TELEGRAM_USER };
  }
  const value = query.telegramUserId;
  if (!TELEGRAM_USER_ID_PATTERN.test(value)) {
    return { ok: false, body: INVALID_TELEGRAM_USER };
  }
  return { ok: true, value: { telegramUserId: value } };
}

const INVALID_LIMIT: AgentErrorBody = agentError(
  'invalid_limit',
  `limit must be an integer between 1 and ${TELEGRAM_FEED_LIMIT_MAX}`,
);

/** ?limit= 1..TELEGRAM_FEED_LIMIT_MAX, default TELEGRAM_FEED_LIMIT_DEFAULT
 *  (400 invalid_limit). */
export function parseFeedLimit(query: unknown): Validated<number> {
  if (!isPlainObject(query) || query.limit === undefined) {
    return { ok: true, value: TELEGRAM_FEED_LIMIT_DEFAULT };
  }
  const raw = query.limit;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    return { ok: false, body: INVALID_LIMIT };
  }
  const value = Number(raw);
  if (value < 1 || value > TELEGRAM_FEED_LIMIT_MAX) {
    return { ok: false, body: INVALID_LIMIT };
  }
  return { ok: true, value };
}

/** A canonical lowercase UUID (AGENT_ID_PATTERN) for :claimId and :linkId,
 *  else the route answers its one 404 without touching SQL (a malformed uuid
 *  would otherwise raise 22P02). */
export function isCanonicalUuid(value: string): boolean {
  return AGENT_ID_PATTERN.test(value);
}
