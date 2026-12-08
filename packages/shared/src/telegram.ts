// Telegram notifications channel wire types, constants and path builders
// (#390, M28 28.5; spike S24, ADR-019). Ids and a fixed vocabulary only: no
// message text, thinking, tool input/output, file name/path/content, session
// title or permission description ever appears in this protocol (invariant 9).
//
// The one-time link code is a capability: it leaves the server once (the mint
// response), the database stores sha256(code) only, and it is never carried in
// a URL — the console shows it and the user types it into the bot's direct
// chat.
//
// Both protocol homes change together: the console routes and the bot. See
// docs/architecture/api.md § Telegram channel and ADR-019.

/** `POST /api/agents/:id/channels/telegram/link-codes` — the code lives 600 s. */
export const TELEGRAM_LINK_CODE_TTL_SECONDS = 600;
/** A bot-consumed pending claim waits 900 s for the console confirmation. */
export const TELEGRAM_LINK_CLAIM_TTL_SECONDS = 900;
/** 32^10 = 2^50 = 50 bits, only enough because attempts are rate-limited. */
export const TELEGRAM_LINK_CODE_LENGTH = 10;
/** Crockford base32: no I, L, O, U (unambiguous when typed from a phone). */
export const TELEGRAM_LINK_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Unexpired pending claims per agent; the fourth claim answers 409. */
export const TELEGRAM_MAX_PENDING_CLAIMS = 3;
/** Items per link per feed call (the bot's default ask). */
export const TELEGRAM_FEED_LIMIT_DEFAULT = 20;
export const TELEGRAM_FEED_LIMIT_MAX = 100;
/** Telegram numeric account id, kept as a decimal string (int64 safe). */
export const TELEGRAM_USER_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
/** Telegram usernames are optional; this is the shape Telegram itself allows. */
export const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
/** The only channel mode this release implements; the chart accepts no other. */
export const TELEGRAM_CHANNEL_MODES = ['notifications'] as const;
export type TelegramChannelMode = (typeof TELEGRAM_CHANNEL_MODES)[number];

export type TelegramNotificationKind = 'permission_requested' | 'turn_finished';

const TELEGRAM_LINK_CODE_PATTERN = new RegExp(
  `^[${TELEGRAM_LINK_CODE_ALPHABET}]{${TELEGRAM_LINK_CODE_LENGTH}}$`,
);

/** Uppercase, strip spaces and '-', then require exactly 10 alphabet
 *  characters. `undefined` = not a well-formed code (the caller decides
 *  400 vs "invalid code"). */
export function normalizeTelegramLinkCode(raw: string): string | undefined {
  const normalized = raw.replace(/[\s-]/g, '').toUpperCase();
  return TELEGRAM_LINK_CODE_PATTERN.test(normalized) ? normalized : undefined;
}

export interface TelegramChannelLink {
  /** The link row id (the unlink target). */
  id: string;
  telegramUserId: string;
  telegramUsername: string | null;
  createdAt: string;
}

export interface TelegramPendingClaim {
  id: string;
  telegramUserId: string;
  telegramUsername: string | null;
  createdAt: string;
  expiresAt: string;
}

/** `GET /api/agents/:id/channels/telegram` — `enabled` is implied by the
 *  route existing at all (it is not registered when the channel is off). */
export interface TelegramChannelState {
  mode: TelegramChannelMode;
  botUsername: string | null;
  links: TelegramChannelLink[]; // newest first, 0..n
  pendingClaims: TelegramPendingClaim[]; // newest first, 0..3
}

/** `POST .../link-codes` 201. The plaintext code leaves the server once. */
export interface TelegramLinkCode {
  code: string;
  expiresAt: string;
  botUsername: string | null;
}

/** The bot's DM-forwarded claim. `telegramUsername` optional (Telegram
 *  accounts may have none). */
export interface TelegramLinkClaimRequest {
  telegramUserId: string;
  telegramUsername?: string;
  code: string;
}

export interface TelegramLinkClaimResponse {
  claimId: string;
}

export interface TelegramLinkStatus {
  pending: boolean;
  linked: boolean;
}

export interface TelegramFeedItem {
  kind: TelegramNotificationKind;
  notificationId: string;
  agentId: string;
  agentName: string;
  sessionId: string;
  /** Present exactly when kind = permission_requested. */
  requestId?: string;
  consoleUrl: string;
}

export interface TelegramFeedChat {
  telegramUserId: string;
  /** The chat's new cursor — the max of its links' advanced values; the
   *  backend already persisted each per-link cursor. The bot never sends it
   *  back. */
  cursor: string;
  items: TelegramFeedItem[];
}

export interface TelegramFeedResponse {
  chats: TelegramFeedChat[];
}

/** The bot's own deep link — NO `?start=` parameter: the code is typed into
 *  the chat, never carried in a URL. */
export function telegramBotLink(botUsername: string): string {
  return `https://t.me/${encodeURIComponent(botUsername)}`;
}

export function telegramChannelPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/channels/telegram`;
}

export function telegramLinkCodesPath(agentId: string): string {
  return `${telegramChannelPath(agentId)}/link-codes`;
}

export function telegramClaimConfirmPath(agentId: string, claimId: string): string {
  return `${telegramChannelPath(agentId)}/claims/${encodeURIComponent(claimId)}/confirm`;
}

export function telegramClaimDenyPath(agentId: string, claimId: string): string {
  return `${telegramChannelPath(agentId)}/claims/${encodeURIComponent(claimId)}/deny`;
}

export function telegramUnlinkPath(agentId: string, linkId: string): string {
  return `${telegramChannelPath(agentId)}/links/${encodeURIComponent(linkId)}`;
}

export const TELEGRAM_SERVICE_LINK_CLAIMS_PATH = '/api/channels/telegram/service/link-claims';
export const TELEGRAM_SERVICE_LINK_STATUS_PATH = '/api/channels/telegram/service/link-status';
export const TELEGRAM_SERVICE_FEED_PATH = '/api/channels/telegram/service/feed';
