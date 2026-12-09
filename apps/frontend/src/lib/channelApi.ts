/**
 * The Telegram notifications channel's SPA calls (#390, M28 28.5). Wire
 * types come only from `@agents-jukebox/shared`; every call goes through
 * `apiFetch`/`apiJson`, so a 401 still ends the SPA session.
 *
 * `getTelegramChannel` maps the one expected absence — the channel is off, so
 * the routes are not registered — to `{kind: 'unavailable'}`; the section
 * renders nothing then.
 */

import { ApiError, apiFetch, apiJson, jsonRequest } from '@agents-jukebox/client-logic/api';
import {
  type TelegramChannelLink,
  type TelegramChannelState,
  type TelegramLinkCode,
  telegramChannelPath,
  telegramClaimConfirmPath,
  telegramClaimDenyPath,
  telegramLinkCodesPath,
  telegramUnlinkPath,
} from '@agents-jukebox/shared';

export type TelegramChannelView =
  | { kind: 'unavailable' } // 404: the channel is off
  | { kind: 'ready'; state: TelegramChannelState };

export async function getTelegramChannel(agentId: string): Promise<TelegramChannelView> {
  try {
    return {
      kind: 'ready',
      state: await apiJson<TelegramChannelState>(telegramChannelPath(agentId)),
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      return { kind: 'unavailable' };
    }
    throw err;
  }
}

export function mintTelegramLinkCode(agentId: string): Promise<TelegramLinkCode> {
  return apiJson<TelegramLinkCode>(telegramLinkCodesPath(agentId), jsonRequest('POST', {}));
}

export async function confirmTelegramClaim(
  agentId: string,
  claimId: string,
): Promise<TelegramChannelLink> {
  const reply = await apiJson<{ link: TelegramChannelLink }>(
    telegramClaimConfirmPath(agentId, claimId),
    jsonRequest('POST', {}),
  );
  return reply.link;
}

export async function denyTelegramClaim(agentId: string, claimId: string): Promise<void> {
  await apiFetch(telegramClaimDenyPath(agentId, claimId), { method: 'POST' });
}

export async function unlinkTelegramChannel(agentId: string, linkId: string): Promise<void> {
  await apiFetch(telegramUnlinkPath(agentId, linkId), { method: 'DELETE' });
}

/** Fixed, user-safe sentences per API code; never echoes a server message. */
export function mapTelegramChannelError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'telegram_link_exists':
        return 'This agent already has a linked Telegram account.';
      case 'telegram_claim_limit':
        return 'Too many pending claims; deny one first.';
      case 'claim_not_found':
        return 'That claim is no longer available.';
      case 'link_not_found':
        return 'That Telegram link is already gone.';
      case 'rate_limited':
        return 'Too many requests; try again later.';
      default:
        break;
    }
    if (err.status === 429) {
      return 'Too many requests; try again later.';
    }
  }
  return 'The Telegram channel is unavailable right now.';
}
