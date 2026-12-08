// In-memory Telegram channel store for route/gate/client tests (#390, M28
// 28.5). Single-threaded JS is the "transaction": it enforces the same
// outcomes, TTLs and caps as `db/stores/telegram-channel-store.ts`, and the
// route tests can advance a fake clock. The real SQL is proven by the CI-only
// integration suites.

import { randomUUID } from 'node:crypto';

import {
  TELEGRAM_LINK_CLAIM_TTL_SECONDS,
  TELEGRAM_MAX_PENDING_CLAIMS,
  type TelegramLinkStatus,
  type TelegramNotificationKind,
} from '@agents-jukebox/shared';

import type {
  TelegramChannelStore,
  TelegramClaimRow,
  TelegramFeedRow,
  TelegramLinkRow,
} from '../../channels/telegram/store.js';

interface CodeEntry {
  id: string;
  agentId: string;
  userSub: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
}

interface ClaimEntry {
  id: string;
  agentId: string;
  userSub: string;
  telegramUserId: string;
  telegramUsername: string | null;
  state: 'pending' | 'confirmed' | 'denied';
  createdAt: number;
  expiresAt: number;
}

interface LinkEntry {
  id: string;
  agentId: string;
  userSub: string;
  telegramUserId: string;
  telegramUsername: string | null;
  feedCursor: string;
  createdAt: number;
}

interface NotificationEntry {
  id: bigint;
  agentId: string;
  sessionId: string;
  kind: TelegramNotificationKind;
  requestId: string | null;
  requestState: 'requested' | 'decided' | 'expired';
}

export interface MemoryTelegramChannel extends TelegramChannelStore {
  /** Test-only: seed an agent's display name for feed items. */
  seedAgent(agentId: string, name: string): void;
  /** Test-only: seed one notification row (the feed's projection). */
  seedNotification(input: {
    agentId: string;
    sessionId: string;
    kind: TelegramNotificationKind;
    requestId?: string;
    requestState?: 'requested' | 'decided' | 'expired';
  }): string;
  /** Test-only: decide/expire a permission notification's request. */
  setRequestState(notificationId: string, state: 'requested' | 'decided' | 'expired'): void;
}

export function createMemoryTelegramChannelStore(opts?: {
  now?: () => number;
}): MemoryTelegramChannel {
  const now = opts?.now ?? Date.now;
  const codes = new Map<string, CodeEntry>();
  const claims = new Map<string, ClaimEntry>();
  const links = new Map<string, LinkEntry>();
  const agentNames = new Map<string, string>();
  const notifications: NotificationEntry[] = [];
  let nextNotificationId = 1n;

  function purgeCodes(): void {
    const at = now();
    for (const [hash, entry] of codes) {
      if (entry.expiresAt <= at) codes.delete(hash);
    }
  }

  function purgeClaims(): void {
    const at = now();
    for (const [id, entry] of claims) {
      if (entry.state === 'pending' && entry.expiresAt <= at) claims.delete(id);
      if (entry.state !== 'pending' && entry.createdAt <= at - 7 * 24 * 60 * 60 * 1000) {
        claims.delete(id);
      }
    }
  }

  function toLink(entry: LinkEntry): TelegramLinkRow {
    return {
      id: entry.id,
      agentId: entry.agentId,
      userSub: entry.userSub,
      telegramUserId: entry.telegramUserId,
      telegramUsername: entry.telegramUsername,
      feedCursor: entry.feedCursor,
      createdAt: new Date(entry.createdAt).toISOString(),
    };
  }

  function toClaim(entry: ClaimEntry): TelegramClaimRow {
    return {
      id: entry.id,
      agentId: entry.agentId,
      userSub: entry.userSub,
      telegramUserId: entry.telegramUserId,
      telegramUsername: entry.telegramUsername,
      state: entry.state,
      createdAt: new Date(entry.createdAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
    };
  }

  function linkFor(agentId: string, telegramUserId: string): LinkEntry | undefined {
    return [...links.values()].find(
      (link) => link.agentId === agentId && link.telegramUserId === telegramUserId,
    );
  }

  return {
    async peekLinkCode(codeHash) {
      const entry = codes.get(codeHash);
      if (entry === undefined || entry.expiresAt <= now()) return undefined;
      return { agentId: entry.agentId, userSub: entry.userSub };
    },

    async mintLinkCode(input) {
      purgeCodes();
      for (const [hash, entry] of codes) {
        if (entry.agentId === input.agentId) codes.delete(hash);
      }
      const at = now();
      const entry: CodeEntry = {
        id: randomUUID(),
        agentId: input.agentId,
        userSub: input.userSub,
        codeHash: input.codeHash,
        createdAt: at,
        expiresAt: at + input.ttlSeconds * 1000,
      };
      codes.set(input.codeHash, entry);
      return { id: entry.id, expiresAt: new Date(entry.expiresAt).toISOString() };
    },

    async claimLinkCode(input) {
      purgeClaims();
      const code = codes.get(input.codeHash);
      if (code === undefined || code.expiresAt <= now()) return { outcome: 'not_found' };
      const agentId = code.agentId;
      if (linkFor(agentId, input.telegramUserId) !== undefined) {
        return { outcome: 'already_linked' };
      }
      const pendingForAccount = [...claims.values()].some(
        (claim) =>
          claim.agentId === agentId &&
          claim.telegramUserId === input.telegramUserId &&
          claim.state === 'pending' &&
          claim.expiresAt > now(),
      );
      if (pendingForAccount) return { outcome: 'already_linked' };
      const pendingCount = [...claims.values()].filter(
        (claim) =>
          claim.agentId === agentId && claim.state === 'pending' && claim.expiresAt > now(),
      ).length;
      if (pendingCount >= TELEGRAM_MAX_PENDING_CLAIMS) return { outcome: 'claim_limit' };
      codes.delete(input.codeHash);
      const at = now();
      const entry: ClaimEntry = {
        id: randomUUID(),
        agentId,
        userSub: code.userSub,
        telegramUserId: input.telegramUserId,
        telegramUsername: input.telegramUsername,
        state: 'pending',
        createdAt: at,
        expiresAt: at + TELEGRAM_LINK_CLAIM_TTL_SECONDS * 1000,
      };
      claims.set(entry.id, entry);
      return { outcome: 'claimed', claimId: entry.id, agentId, userSub: entry.userSub };
    },

    async getState(agentId) {
      const agentLinks = [...links.values()]
        .filter((link) => link.agentId === agentId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(toLink);
      const pending = [...claims.values()]
        .filter(
          (claim) =>
            claim.agentId === agentId && claim.state === 'pending' && claim.expiresAt > now(),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 3)
        .map(toClaim);
      return { links: agentLinks, pendingClaims: pending };
    },

    async linkStatus(telegramUserId): Promise<TelegramLinkStatus> {
      return {
        linked: [...links.values()].some((link) => link.telegramUserId === telegramUserId),
        pending: [...claims.values()].some(
          (claim) =>
            claim.telegramUserId === telegramUserId &&
            claim.state === 'pending' &&
            claim.expiresAt > now(),
        ),
      };
    },

    async confirmClaim(input) {
      const claim = claims.get(input.claimId);
      if (
        claim === undefined ||
        claim.agentId !== input.agentId ||
        claim.userSub !== input.userSub ||
        claim.state !== 'pending' ||
        claim.expiresAt <= now()
      ) {
        return { outcome: 'not_found' };
      }
      if (linkFor(claim.agentId, claim.telegramUserId) !== undefined) {
        return { outcome: 'already_linked' };
      }
      claim.state = 'confirmed';
      const entry: LinkEntry = {
        id: randomUUID(),
        agentId: claim.agentId,
        userSub: claim.userSub,
        telegramUserId: claim.telegramUserId,
        telegramUsername: claim.telegramUsername,
        feedCursor: '0',
        createdAt: now(),
      };
      links.set(entry.id, entry);
      return { outcome: 'confirmed', link: toLink(entry) };
    },

    async denyClaim(input) {
      const claim = claims.get(input.claimId);
      if (
        claim === undefined ||
        claim.agentId !== input.agentId ||
        claim.state !== 'pending' ||
        claim.expiresAt <= now()
      ) {
        return 'not_found';
      }
      claim.state = 'denied';
      return 'denied';
    },

    async unlink(input) {
      const link = links.get(input.linkId);
      if (link === undefined || link.agentId !== input.agentId) return false;
      links.delete(input.linkId);
      return true;
    },

    async feed(limit): Promise<TelegramFeedRow[]> {
      const rows: TelegramFeedRow[] = [];
      for (const link of [...links.values()].sort((a, b) =>
        a.telegramUserId === b.telegramUserId
          ? a.agentId.localeCompare(b.agentId)
          : a.telegramUserId.localeCompare(b.telegramUserId),
      )) {
        const cursor = link.feedCursor;
        const candidates = notifications
          .filter(
            (notification) =>
              notification.agentId === link.agentId && notification.id > BigInt(cursor),
          )
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit);
        const nextCursor =
          candidates.length > 0 ? String(candidates[candidates.length - 1]?.id) : cursor;
        link.feedCursor = nextCursor;
        rows.push({
          linkId: link.id,
          telegramUserId: link.telegramUserId,
          agentId: link.agentId,
          agentName: agentNames.get(link.agentId) ?? link.agentId,
          cursor: nextCursor,
          notifications: candidates.map((notification) => ({
            notificationId: String(notification.id),
            kind: notification.kind,
            sessionId: notification.sessionId,
            requestId: notification.requestId,
            deliver:
              notification.kind === 'turn_finished' || notification.requestState === 'requested',
          })),
        });
      }
      return rows;
    },

    seedAgent(agentId, name) {
      agentNames.set(agentId, name);
    },

    seedNotification(input) {
      const id = nextNotificationId;
      nextNotificationId += 1n;
      notifications.push({
        id,
        agentId: input.agentId,
        sessionId: input.sessionId,
        kind: input.kind,
        requestId: input.requestId ?? null,
        requestState: input.requestState ?? 'requested',
      });
      return String(id);
    },

    setRequestState(notificationId, state) {
      const entry = notifications.find(
        (notification) => String(notification.id) === notificationId,
      );
      if (entry !== undefined) entry.requestState = state;
    },
  };
}
