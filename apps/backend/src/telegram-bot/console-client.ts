// The bot's console HTTP client (#390, M28 28.5): one platform service
// credential on the three reviewed service routes. It never logs, and its
// outcomes carry no response body, URL or token — the poller logs fixed
// codes only (invariant 3).

import {
  TELEGRAM_SERVICE_FEED_PATH,
  TELEGRAM_SERVICE_LINK_CLAIMS_PATH,
  TELEGRAM_SERVICE_LINK_STATUS_PATH,
  type TelegramFeedResponse,
  type TelegramLinkStatus,
} from '@agents-jukebox/shared';

export type LinkClaimOutcome =
  | 'claimed'
  | 'not_found'
  | 'already_linked'
  | 'claim_limit'
  | 'rate_limited'
  | 'invalid'
  | 'unavailable';

export interface TelegramConsoleApi {
  claimLinkCode(input: {
    telegramUserId: string;
    telegramUsername?: string;
    code: string;
  }): Promise<LinkClaimOutcome>;
  linkStatus(telegramUserId: string): Promise<TelegramLinkStatus | undefined>;
  feed(limit: number): Promise<TelegramFeedResponse | undefined>;
}

const REQUEST_TIMEOUT_MS = 10_000;

interface ConsoleReply {
  status: number;
  body: unknown;
}

export function createConsoleClient(opts: {
  baseUrl: string;
  token: string;
  /** TEST SEAM only. */
  fetchImpl?: typeof fetch;
}): TelegramConsoleApi {
  const fetchImpl = opts.fetchImpl ?? fetch;

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<ConsoleReply> {
    const headers: Record<string, string> = {
      authorization: `Jukebox-Channel ${opts.token}`,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    try {
      const response = await fetchImpl(`${opts.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = undefined;
      }
      return { status: response.status, body: parsed };
    } catch {
      return { status: 0, body: undefined };
    }
  }

  function errorCode(reply: ConsoleReply): string | undefined {
    if (typeof reply.body !== 'object' || reply.body === null || !('error' in reply.body)) {
      return undefined;
    }
    const error = reply.body.error;
    if (typeof error !== 'object' || error === null || !('code' in error)) {
      return undefined;
    }
    return typeof error.code === 'string' ? error.code : undefined;
  }

  return {
    async claimLinkCode(input) {
      const reply = await request('POST', TELEGRAM_SERVICE_LINK_CLAIMS_PATH, {
        telegramUserId: input.telegramUserId,
        ...(input.telegramUsername === undefined
          ? {}
          : { telegramUsername: input.telegramUsername }),
        code: input.code,
      });
      if (reply.status === 200) {
        return 'claimed';
      }
      if (reply.status === 404) {
        return 'not_found';
      }
      if (reply.status === 409) {
        return errorCode(reply) === 'telegram_claim_limit' ? 'claim_limit' : 'already_linked';
      }
      if (reply.status === 429) {
        return 'rate_limited';
      }
      if (reply.status === 400) {
        return 'invalid';
      }
      return 'unavailable';
    },

    async linkStatus(telegramUserId) {
      const reply = await request(
        'GET',
        `${TELEGRAM_SERVICE_LINK_STATUS_PATH}?telegramUserId=${encodeURIComponent(telegramUserId)}`,
      );
      if (reply.status !== 200) {
        return undefined;
      }
      const body = reply.body;
      if (
        typeof body !== 'object' ||
        body === null ||
        !('pending' in body) ||
        !('linked' in body)
      ) {
        return undefined;
      }
      if (typeof body.pending !== 'boolean' || typeof body.linked !== 'boolean') {
        return undefined;
      }
      return { pending: body.pending, linked: body.linked };
    },

    async feed(limit) {
      const reply = await request('GET', `${TELEGRAM_SERVICE_FEED_PATH}?limit=${limit}`);
      if (reply.status !== 200) {
        return undefined;
      }
      const body = reply.body;
      if (typeof body !== 'object' || body === null || !('chats' in body)) {
        return undefined;
      }
      if (!Array.isArray(body.chats)) {
        return undefined;
      }
      // Validate the ids-only shape once; a malformed body never throws into
      // the loops (the poller logs and moves on).
      const chats: TelegramFeedResponse['chats'] = [];
      for (const raw of body.chats) {
        if (typeof raw !== 'object' || raw === null) return undefined;
        if (!('telegramUserId' in raw) || !('cursor' in raw) || !('items' in raw)) return undefined;
        if (
          typeof raw.telegramUserId !== 'string' ||
          typeof raw.cursor !== 'string' ||
          !Array.isArray(raw.items)
        ) {
          return undefined;
        }
        const items: TelegramFeedResponse['chats'][number]['items'] = [];
        for (const item of raw.items) {
          if (typeof item !== 'object' || item === null) return undefined;
          const keys = [
            'kind',
            'notificationId',
            'agentId',
            'agentName',
            'sessionId',
            'consoleUrl',
          ];
          if (!keys.every((key) => key in item)) return undefined;
          if (
            (item.kind !== 'permission_requested' && item.kind !== 'turn_finished') ||
            typeof item.notificationId !== 'string' ||
            typeof item.agentId !== 'string' ||
            typeof item.agentName !== 'string' ||
            typeof item.sessionId !== 'string' ||
            typeof item.consoleUrl !== 'string'
          ) {
            return undefined;
          }
          if ('requestId' in item && typeof item.requestId !== 'string') return undefined;
          items.push({
            kind: item.kind,
            notificationId: item.notificationId,
            agentId: item.agentId,
            agentName: item.agentName,
            sessionId: item.sessionId,
            ...('requestId' in item ? { requestId: item.requestId } : {}),
            consoleUrl: item.consoleUrl,
          });
        }
        chats.push({
          telegramUserId: raw.telegramUserId,
          cursor: raw.cursor,
          items,
        });
      }
      return { chats };
    },
  };
}
