// #390 — the bot's console client against a REAL Fastify app on a loopback
// listener: mint (cookie) → claim (service credential) → status → confirm
// (cookie) → linked; the feed shape; the header contract; the status
// mapping; and no token in any observable output.

import { describe, expect, it } from 'vitest';

import { decideAgentAccess } from '../agents/access.js';
import { createApp } from '../app.js';
import { createConsoleClient } from '../telegram-bot/console-client.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_CHANNEL_SERVICE_TOKEN,
  TEST_PUBLIC_URL,
  testAuthDeps,
} from './helpers/auth.js';
import { createMemoryTelegramChannelStore } from './helpers/telegram-channel.js';

interface Running {
  close: () => Promise<void>;
  baseUrl: string;
  agentId: string;
  channelStore: ReturnType<typeof createMemoryTelegramChannelStore>;
  cookie: string;
}

const TOKEN = TEST_CHANNEL_SERVICE_TOKEN;

async function startApp(): Promise<Running> {
  const auth = await testAuthDeps({ config: { channelServiceToken: TOKEN } });
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  const channelStore = createMemoryTelegramChannelStore();
  channelStore.seedAgent(agentA.id, agentA.name);
  const app = await createApp({
    auth,
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
    },
    channels: {
      telegram: {
        store: channelStore,
        consoleBaseUrl: TEST_PUBLIC_URL,
        authorizeAgentOwner: async (agentId, userSub) =>
          decideAgentAccess(
            await store.getAgentWithShares(agentId),
            { sub: userSub, groups: [], admin: false },
            { requireOwner: true },
          ),
        botUsername: 'agents_jukebox_bot',
      },
    },
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const { cookie } = sessionHeaders(app, OWNER);
  return {
    close: () => app.close(),
    baseUrl: address,
    agentId: agentA.id,
    channelStore,
    cookie,
  };
}

/** A cookie-authenticated call against the running app. */
async function cookieCall(
  running: Running,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${running.baseUrl}${path}`, {
    method,
    headers: {
      cookie: running.cookie,
      origin: TEST_PUBLIC_URL,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('telegram console client (#390)', () => {
  it('runs the link happy path end to end: mint → claim → pending → confirm → linked', async () => {
    const running = await startApp();
    try {
      const minted = await cookieCall(
        running,
        'POST',
        `/api/agents/${running.agentId}/channels/telegram/link-codes`,
      );
      expect(minted.status).toBe(201);
      const code = ((await minted.json()) as { code: string }).code;

      const client = createConsoleClient({ baseUrl: running.baseUrl, token: TOKEN });
      expect(
        await client.claimLinkCode({
          telegramUserId: '424242',
          telegramUsername: 'alice_tg',
          code,
        }),
      ).toBe('claimed');
      expect(await client.linkStatus('424242')).toEqual({ pending: true, linked: false });

      const state = (await (
        await cookieCall(running, 'GET', `/api/agents/${running.agentId}/channels/telegram`)
      ).json()) as { pendingClaims: Array<{ id: string }> };
      const confirm = await cookieCall(
        running,
        'POST',
        `/api/agents/${running.agentId}/channels/telegram/claims/${state.pendingClaims[0]?.id}/confirm`,
      );
      expect(confirm.status).toBe(200);
      expect(await client.linkStatus('424242')).toEqual({ pending: false, linked: true });
      expect(await client.linkStatus('999999')).toEqual({ pending: false, linked: false });
    } finally {
      await running.close();
    }
  });

  it('returns the feed as the exact content-free chat/item shape with a console URL', async () => {
    const running = await startApp();
    try {
      running.channelStore.seedNotification({
        agentId: running.agentId,
        sessionId: 's0000000-0000-4000-8000-000000000001',
        kind: 'turn_finished',
      });
      // The feed only returns links an owner confirmed; seed one through the
      // real flows.
      const minted = await cookieCall(
        running,
        'POST',
        `/api/agents/${running.agentId}/channels/telegram/link-codes`,
      );
      const code = ((await minted.json()) as { code: string }).code;
      const client = createConsoleClient({ baseUrl: running.baseUrl, token: TOKEN });
      await client.claimLinkCode({ telegramUserId: '424242', code });
      const state = (await (
        await cookieCall(running, 'GET', `/api/agents/${running.agentId}/channels/telegram`)
      ).json()) as { pendingClaims: Array<{ id: string }> };
      await cookieCall(
        running,
        'POST',
        `/api/agents/${running.agentId}/channels/telegram/claims/${state.pendingClaims[0]?.id}/confirm`,
      );

      const feed = await client.feed(20);
      expect(feed).toBeDefined();
      expect(feed?.chats).toHaveLength(1);
      const chat = feed?.chats[0];
      expect(chat?.telegramUserId).toBe('424242');
      expect(chat?.cursor).toBe('1');
      expect(chat?.items).toHaveLength(1);
      const item = chat?.items[0];
      expect(item).toEqual({
        kind: 'turn_finished',
        notificationId: '1',
        agentId: running.agentId,
        agentName: 'agent-a',
        sessionId: 's0000000-0000-4000-8000-000000000001',
        consoleUrl: `${TEST_PUBLIC_URL}/agents/${running.agentId}?tab=chat&session=s0000000-0000-4000-8000-000000000001`,
      });
      // At-most-once: the second read has no items (the link still yields a
      // chat envelope with an advanced cursor).
      const again = await client.feed(20);
      expect(again?.chats).toHaveLength(1);
      expect(again?.chats[0]?.items).toEqual([]);
      expect(BigInt(again?.chats[0]?.cursor ?? '0')).toBeGreaterThan(0n);
    } finally {
      await running.close();
    }
  });

  it('sends the service credential and the JSON content type', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return { status: 200, json: async () => ({ claimId: 'c1' }) } as Response;
    }) as typeof fetch;
    const client = createConsoleClient({
      baseUrl: 'http://console.test',
      token: TOKEN,
      fetchImpl,
    });
    expect(await client.claimLinkCode({ telegramUserId: '424242', code: 'ABCDEFGH1K' })).toBe(
      'claimed',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://console.test/api/channels/telegram/service/link-claims');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Jukebox-Channel ${TOKEN}`);
    expect(headers['content-type']).toBe('application/json');
  });

  it('maps 401/403/429/500/network to unavailable, 404 to not_found, and never throws', async () => {
    const reply = (status: number, body: unknown = {}) =>
      ({ status, json: async () => body }) as Response;
    // `claimLinkCode` keeps its own 429 outcome (the poller answers a fixed
    // throttled reply); the two reads collapse every failure to undefined.
    const cases: Array<[number | 'network', string]> = [
      [401, 'unavailable'],
      [403, 'unavailable'],
      [429, 'rate_limited'],
      [500, 'unavailable'],
      ['network', 'unavailable'],
    ];
    for (const [status, expected] of cases) {
      const fetchImpl = (async () => {
        if (status === 'network') throw new Error('ECONNREFUSED');
        return reply(status);
      }) as typeof fetch;
      const client = createConsoleClient({
        baseUrl: 'http://console.test',
        token: TOKEN,
        fetchImpl,
      });
      expect(
        await client.claimLinkCode({ telegramUserId: '424242', code: 'ABCDEFGH1K' }),
        String(status),
      ).toBe(expected);
      expect(await client.linkStatus('424242'), String(status)).toBeUndefined();
      expect(await client.feed(20), String(status)).toBeUndefined();
    }
    const notFound = createConsoleClient({
      baseUrl: 'http://console.test',
      token: TOKEN,
      fetchImpl: (async () =>
        reply(404, { error: { code: 'link_code_not_found' } })) as typeof fetch,
    });
    expect(await notFound.claimLinkCode({ telegramUserId: '424242', code: 'ABCDEFGH1K' })).toBe(
      'not_found',
    );
  });

  it('never exposes the service token in a response body or an error', async () => {
    const running = await startApp();
    try {
      const minted = await cookieCall(
        running,
        'POST',
        `/api/agents/${running.agentId}/channels/telegram/link-codes`,
      );
      const text = await minted.text();
      expect(text).not.toContain(TOKEN);
      const client = createConsoleClient({ baseUrl: running.baseUrl, token: TOKEN });
      const outcome = await client.claimLinkCode({
        telegramUserId: '424242',
        code: 'ABCDEFGH1K',
      });
      expect(outcome).toBe('not_found');
      expect(String(outcome)).not.toContain(TOKEN);
    } finally {
      await running.close();
    }
    // A network error never carries the token either.
    const failing = createConsoleClient({
      baseUrl: 'http://127.0.0.1:1',
      token: TOKEN,
    });
    expect(await failing.claimLinkCode({ telegramUserId: '424242', code: 'ABCDEFGH1K' })).toBe(
      'unavailable',
    );
  });
});
