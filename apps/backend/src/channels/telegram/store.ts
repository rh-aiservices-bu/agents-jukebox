// The Telegram channel's route-facing store seam (#390, M28 28.5). Shape of
// `admin/store.ts:1-12`: a module-level interface plus a `bind` factory
// delegating to the `db/stores/telegram-channel-store.js` SQL functions.
// Production binds a `TransactionalDb`; route tests bind the in-memory
// double (`__tests__/helpers/telegram-channel.ts`).

import {
  TELEGRAM_LINK_CLAIM_TTL_SECONDS,
  TELEGRAM_MAX_PENDING_CLAIMS,
  type TelegramLinkStatus,
} from '@agents-jukebox/shared';

import type { TransactionalDb } from '../../db/connection.js';
import {
  claimTelegramLinkCode,
  confirmTelegramClaim,
  denyTelegramClaim,
  getTelegramChannelState,
  getTelegramLinkStatus,
  listTelegramFeed,
  mintTelegramLinkCode,
  peekTelegramLinkCode,
  type TelegramClaimRow,
  type TelegramFeedRow,
  type TelegramLinkRow,
  unlinkTelegramChannel,
} from '../../db/stores/telegram-channel-store.js';

export type { TelegramClaimRow, TelegramFeedRow, TelegramLinkRow };

export interface TelegramChannelStore {
  /** A plain read: the code's agent and minting user (nothing spent). */
  peekLinkCode(codeHash: string): Promise<{ agentId: string; userSub: string } | undefined>;
  mintLinkCode(input: {
    agentId: string;
    userSub: string;
    codeHash: string;
    ttlSeconds: number;
  }): Promise<{ id: string; expiresAt: string }>;
  claimLinkCode(input: {
    codeHash: string;
    telegramUserId: string;
    telegramUsername: string | null;
  }): Promise<
    | { outcome: 'claimed'; claimId: string; agentId: string; userSub: string }
    | { outcome: 'not_found' | 'already_linked' | 'claim_limit' }
  >;
  getState(
    agentId: string,
  ): Promise<{ links: TelegramLinkRow[]; pendingClaims: TelegramClaimRow[] }>;
  /** Aggregated across agents: any active link / any unexpired pending claim. */
  linkStatus(telegramUserId: string): Promise<TelegramLinkStatus>;
  confirmClaim(input: {
    agentId: string;
    claimId: string;
    userSub: string;
  }): Promise<
    { outcome: 'confirmed'; link: TelegramLinkRow } | { outcome: 'not_found' | 'already_linked' }
  >;
  denyClaim(input: { agentId: string; claimId: string }): Promise<'denied' | 'not_found'>;
  unlink(input: { agentId: string; linkId: string }): Promise<boolean>;
  feed(limit: number): Promise<TelegramFeedRow[]>;
}

/** Binds the SQL store; the TTL/cap constants live in the shared package and
 *  are supplied here, so the route layer never repeats them. */
export function bindTelegramChannelStore(
  db: TransactionalDb,
  retentionDays: number,
): TelegramChannelStore {
  return {
    peekLinkCode: (codeHash: string) => peekTelegramLinkCode(db, codeHash),
    mintLinkCode: (input) => mintTelegramLinkCode(db, input),
    claimLinkCode: (input) =>
      claimTelegramLinkCode(db, {
        ...input,
        claimTtlSeconds: TELEGRAM_LINK_CLAIM_TTL_SECONDS,
        maxPendingPerAgent: TELEGRAM_MAX_PENDING_CLAIMS,
      }),
    getState: (agentId: string) => getTelegramChannelState(db, agentId),
    linkStatus: (telegramUserId: string) => getTelegramLinkStatus(db, telegramUserId),
    confirmClaim: (input) => confirmTelegramClaim(db, input),
    denyClaim: (input) => denyTelegramClaim(db, input),
    unlink: (input) => unlinkTelegramChannel(db, input),
    feed: (limit: number) => listTelegramFeed(db, { limit, retentionDays }),
  };
}
