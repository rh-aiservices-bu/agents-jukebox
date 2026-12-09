// #390 — the Telegram channel's owner/cookie routes and the three service
// routes against the in-memory store: the owner matrix, the link-code state
// machine (mint 600 s → claim 900 s → confirm/deny; single use; caps), the
// service claim's owner decision before the code is spent, unlink, rate
// limits and the five audit lines. The SQL is proven by the CI-only
// integration suites; this file proves the route contracts.

import type { Agent } from '@agents-jukebox/shared';
import type {
  FastifyInstance,
  FastifyServerOptions,
  InjectOptions,
  LightMyRequestResponse,
} from 'fastify';
import { describe, expect, it } from 'vitest';

import { type AgentLookup, decideAgentAccess } from '../agents/access.js';
import { createApp } from '../app.js';
import { buildLoggerOptions } from '../logging.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  TEST_ADMIN,
  TEST_CHANNEL_SERVICE_TOKEN,
  TEST_PUBLIC_URL,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { captureStream } from './helpers/log-capture.js';
import {
  createMemoryTelegramChannelStore,
  type MemoryTelegramChannel,
} from './helpers/telegram-channel.js';

const CHANNEL = { authorization: `Jukebox-Channel ${TEST_CHANNEL_SERVICE_TOKEN}` };
const BOT = 'agents_jukebox_bot';

interface ChannelApp {
  app: FastifyInstance;
  agentA: Agent;
  agentB: Agent;
  channelStore: MemoryTelegramChannel;
}

/** The cookie-injecting helper `withSession` returns. */
type SessionInjector = (opts: InjectOptions) => Promise<LightMyRequestResponse>;

async function channelApp(opts?: {
  now?: () => number;
  logger?: FastifyServerOptions['logger'];
  authorizeAgentOwner?: (agentId: string, userSub: string) => Promise<AgentLookup>;
}): Promise<ChannelApp> {
  const auth = await testAuthDeps({
    config: { channelServiceToken: TEST_CHANNEL_SERVICE_TOKEN },
  });
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const channelStore = createMemoryTelegramChannelStore(
    opts?.now === undefined ? undefined : { now: opts.now },
  );
  const authorizeAgentOwner =
    opts?.authorizeAgentOwner ??
    (async (agentId: string, userSub: string) =>
      decideAgentAccess(
        await store.getAgentWithShares(agentId),
        { sub: userSub, groups: [], admin: false },
        { requireOwner: true },
      ));
  const app = await createApp({
    auth,
    ...(opts?.logger === undefined ? {} : { logger: opts.logger }),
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
        authorizeAgentOwner,
        botUsername: BOT,
      },
    },
  });
  return { app, agentA, agentB, channelStore };
}

function mint(owner: SessionInjector, agentId: string) {
  return owner({
    method: 'POST',
    url: `/api/agents/${agentId}/channels/telegram/link-codes`,
  });
}

async function appClaim(app: FastifyInstance, code: string, telegramUserId: string) {
  return app.inject({
    method: 'POST',
    url: '/api/channels/telegram/service/link-claims',
    headers: CHANNEL,
    payload: { telegramUserId, code },
  });
}

/** Mint + claim in one step; returns the claim id. */
async function linkPending(
  app: FastifyInstance,
  owner: SessionInjector,
  agentId: string,
  telegramUserId: string,
  telegramUsername?: string,
): Promise<string> {
  const minted = await mint(owner, agentId);
  expect(minted.statusCode).toBe(201);
  const claim = await app.inject({
    method: 'POST',
    url: '/api/channels/telegram/service/link-claims',
    headers: CHANNEL,
    payload: {
      telegramUserId,
      ...(telegramUsername === undefined ? {} : { telegramUsername }),
      code: minted.json().code,
    },
  });
  expect(claim.statusCode).toBe(200);
  return claim.json().claimId;
}

describe('telegram channel owner routes (#390)', () => {
  it('resolves the owner matrix: owner ok; shared user and shared group member 403; stranger 404; anonymous 401', async () => {
    const { app, agentA } = await channelApp();
    const owner = withSession(app, OWNER);
    const state = await owner({
      method: 'GET',
      url: `/api/agents/${agentA.id}/channels/telegram`,
    });
    expect(state.statusCode).toBe(200);
    expect(state.json()).toEqual({
      mode: 'notifications',
      botUsername: BOT,
      links: [],
      pendingClaims: [],
    });
    expect((await mint(owner, agentA.id)).statusCode).toBe(201);

    for (const user of [
      SHARED_USER,
      { sub: 'group-sub', username: 'groupie', groups: ['/team-a'] },
    ]) {
      const res = await withSession(
        app,
        user,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(res.statusCode, user.sub).toBe(403);
      expect(res.json().error.code).toBe('agent_owner_required');
    }

    const stranger = await withSession(
      app,
      STRANGER,
    )({
      method: 'GET',
      url: `/api/agents/${agentA.id}/channels/telegram`,
    });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json().error.code).toBe('agent_not_found');

    const anonymous = await app.inject({
      method: 'GET',
      url: `/api/agents/${agentA.id}/channels/telegram`,
    });
    expect(anonymous.statusCode).toBe(401);

    // ADR-011 + #390: the generic helper lets an administrator who is not
    // the owner through; this family is owner-only (link actions are
    // identity management), so the routes refuse `admin_metadata_only`.
    const admin = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: `/api/agents/${agentA.id}/channels/telegram`,
    });
    expect(admin.statusCode).toBe(403);
    expect(admin.json().error.code).toBe('admin_metadata_only');
  });

  it('a non-owner administrator is refused admin_metadata_only on all five owner routes and changes nothing', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const admin = withSession(app, TEST_ADMIN);

      // The owner's code stays claimable after the admin's refused mint: a
      // refused mint must not invalidate the owner's pending code.
      const minted = await mint(owner, agentA.id);
      expect(minted.statusCode).toBe(201);
      const refusedMint = await mint(admin, agentA.id);
      expect(refusedMint.statusCode).toBe(403);
      expect(refusedMint.json().error.code).toBe('admin_metadata_only');
      const claim = await appClaim(app, minted.json().code, '11111');
      expect(claim.statusCode).toBe(200);
      const claimId = claim.json().claimId as string;

      // The remaining four refusals: state, confirm, deny and unlink (a
      // canonical but unknown link id proves the guard precedes validation).
      const refusedState = await admin({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(refusedState.statusCode).toBe(403);
      expect(refusedState.json().error.code).toBe('admin_metadata_only');

      const refusedConfirm = await admin({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(refusedConfirm.statusCode).toBe(403);
      expect(refusedConfirm.json().error.code).toBe('admin_metadata_only');

      const refusedDeny = await admin({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/deny`,
      });
      expect(refusedDeny.statusCode).toBe(403);
      expect(refusedDeny.json().error.code).toBe('admin_metadata_only');

      const refusedUnlink = await admin({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/00000000-0000-4000-8000-000000000000`,
      });
      expect(refusedUnlink.statusCode).toBe(403);
      expect(refusedUnlink.json().error.code).toBe('admin_metadata_only');

      // Nothing was denied, confirmed or unlinked behind the owner's back.
      const pending = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(pending.json().pendingClaims.map((c: { id: string }) => c.id)).toEqual([claimId]);

      const confirmed = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(confirmed.statusCode).toBe(200);
      const linkId = confirmed.json().link.id as string;

      const refusedLink = await admin({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/${linkId}`,
      });
      expect(refusedLink.statusCode).toBe(403);
      expect(refusedLink.json().error.code).toBe('admin_metadata_only');

      const state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().links.map((l: { id: string }) => l.id)).toEqual([linkId]);
    } finally {
      await app.close();
    }
  });

  it('mints a 10-char Crockford code with a 600 s expiry and passes botUsername through; no response or state ever carries a hash', async () => {
    const clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    const { app, agentA } = await channelApp({ now: () => clock });
    try {
      const res = await mint(withSession(app, OWNER), agentA.id);
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
      expect(body.botUsername).toBe(BOT);
      expect(new Date(body.expiresAt).getTime()).toBe(clock + 600_000);
      expect(JSON.stringify(body)).not.toMatch(/[0-9a-f]{64}/);

      const state = await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.statusCode).toBe(200);
      expect(JSON.stringify(state.json())).not.toContain(body.code);
      expect(JSON.stringify(state.json())).not.toMatch(/[0-9a-f]{64}/);

      // A second mint replaces the first: the old code is dead, the new one
      // claims.
      const second = await mint(withSession(app, OWNER), agentA.id);
      expect((await appClaim(app, body.code, '11111')).statusCode).toBe(404);
      expect((await appClaim(app, second.json().code, '11111')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('a claim creates one pending claim with the exact account and a 900 s expiry; the response is {claimId}', async () => {
    const clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    const { app, agentA } = await channelApp({ now: () => clock });
    try {
      const owner = withSession(app, OWNER);
      const minted = await mint(owner, agentA.id);
      const claim = await app.inject({
        method: 'POST',
        url: '/api/channels/telegram/service/link-claims',
        headers: CHANNEL,
        payload: {
          telegramUserId: '424242',
          telegramUsername: 'alice_tg',
          code: minted.json().code,
        },
      });
      expect(claim.statusCode).toBe(200);
      expect(Object.keys(claim.json())).toEqual(['claimId']);

      const state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().pendingClaims).toHaveLength(1);
      expect(state.json().pendingClaims[0]).toMatchObject({
        id: claim.json().claimId,
        telegramUserId: '424242',
        telegramUsername: 'alice_tg',
      });
      expect(new Date(state.json().pendingClaims[0].expiresAt).getTime()).toBe(clock + 900_000);
      expect(state.json().links).toEqual([]);

      // A second claim of the consumed code is the uniform 404; a username-less
      // claim stores null.
      expect((await appClaim(app, minted.json().code, '55555')).statusCode).toBe(404);
      const second = await linkPending(app, owner, agentA.id, '77777');
      const nextState = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(
        nextState.json().pendingClaims.find((c: { id: string }) => c.id === second),
      ).toMatchObject({ telegramUserId: '77777', telegramUsername: null });
    } finally {
      await app.close();
    }
  });

  it('an expired code answers 404', async () => {
    let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    const { app, agentA } = await channelApp({ now: () => clock });
    try {
      const minted = await mint(withSession(app, OWNER), agentA.id);
      clock += 601_000;
      const claim = await appClaim(app, minted.json().code, '424242');
      expect(claim.statusCode).toBe(404);
      expect(claim.json().error.code).toBe('link_code_not_found');
    } finally {
      await app.close();
    }
  });

  it('confirm binds the account; a second account stays pending and links on its own; the same account again is 409', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const claim1 = await linkPending(app, owner, agentA.id, '11111', 'one_tg');
      const claim2 = await linkPending(app, owner, agentA.id, '22222');

      const confirm1 = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim1}/confirm`,
      });
      expect(confirm1.statusCode).toBe(200);
      expect(confirm1.json().link).toMatchObject({
        telegramUserId: '11111',
        telegramUsername: 'one_tg',
      });

      let state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().links).toHaveLength(1);
      expect(state.json().pendingClaims.map((c: { id: string }) => c.id)).toEqual([claim2]);

      // The same account's next claim is refused while its link is active.
      const mintedAgain = await mint(owner, agentA.id);
      const sameAccount = await appClaim(app, mintedAgain.json().code, '11111');
      expect(sameAccount.statusCode).toBe(409);
      expect(sameAccount.json().error.code).toBe('telegram_link_exists');

      const confirm2 = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim2}/confirm`,
      });
      expect(confirm2.statusCode).toBe(200);
      state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().links).toHaveLength(2);
      expect(state.json().pendingClaims).toEqual([]);

      // The already-decided claim cannot be confirmed again.
      const replay = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim1}/confirm`,
      });
      expect(replay.statusCode).toBe(404);
      expect(replay.json().error.code).toBe('claim_not_found');
    } finally {
      await app.close();
    }
  });

  it('deny answers 204 and removes the pending claim; a confirm after the deny is 404', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const claimId = await linkPending(app, owner, agentA.id, '11111');
      const deny = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/deny`,
      });
      expect(deny.statusCode).toBe(204);

      const confirm = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(confirm.statusCode).toBe(404);

      const state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json()).toMatchObject({ links: [], pendingClaims: [] });
    } finally {
      await app.close();
    }
  });

  it('an expired claim is 404 claim_not_found and hidden from the state', async () => {
    let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    const { app, agentA } = await channelApp({ now: () => clock });
    try {
      const owner = withSession(app, OWNER);
      const claimId = await linkPending(app, owner, agentA.id, '11111');
      clock += 901_000;
      const confirm = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(confirm.statusCode).toBe(404);
      expect(confirm.json().error.code).toBe('claim_not_found');
      const state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().pendingClaims).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('a claim id for another agent, or a malformed one, is 404 without touching the store', async () => {
    const { app, agentA, agentB, channelStore } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const claimId = await linkPending(app, owner, agentA.id, '11111');
      let confirmCalls = 0;
      const original = channelStore.confirmClaim.bind(channelStore);
      channelStore.confirmClaim = async (input) => {
        confirmCalls += 1;
        return original(input);
      };
      const foreign = await owner({
        method: 'POST',
        url: `/api/agents/${agentB.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(foreign.statusCode).toBe(404);
      const malformed = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/not-a-uuid/confirm`,
      });
      expect(malformed.statusCode).toBe(404);
      expect(confirmCalls).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('caps pending claims at 3 per agent and refuses a second pending claim from the same account', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      for (const account of ['11111', '22222', '33333']) {
        await linkPending(app, owner, agentA.id, account);
      }
      const fourth = await mint(owner, agentA.id);
      const overCap = await appClaim(app, fourth.json().code, '44444');
      expect(overCap.statusCode).toBe(409);
      expect(overCap.json().error.code).toBe('telegram_claim_limit');

      const fifth = await mint(owner, agentA.id);
      const sameAccount = await appClaim(app, fifth.json().code, '11111');
      expect(sameAccount.statusCode).toBe(409);
      expect(sameAccount.json().error.code).toBe('telegram_link_exists');
    } finally {
      await app.close();
    }
  });

  it('the service claim runs the owner decision before it spends the code', async () => {
    let allow = false;
    let ownerCalls = 0;
    const { app, agentA } = await channelApp({
      authorizeAgentOwner: async () => {
        ownerCalls += 1;
        return allow
          ? { ok: true, agent: agentA, shares: [], role: 'owner' }
          : {
              ok: false,
              status: 403,
              body: { error: { code: 'agent_owner_required', message: 'nope' } },
            };
      },
    });
    try {
      const minted = await mint(withSession(app, OWNER), agentA.id);
      const refused = await appClaim(app, minted.json().code, '424242');
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('agent_owner_required');
      expect(ownerCalls).toBe(1);

      allow = true;
      const accepted = await appClaim(app, minted.json().code, '424242');
      expect(accepted.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('a different account may claim a code for an agent that already has a link', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const claimId = await linkPending(app, owner, agentA.id, '11111');
      const confirm = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      expect(confirm.statusCode).toBe(200);
      // linkPending mints a fresh code, so the second account's claim is not
      // confounded by the first code's consumption.
      const claimId2 = await linkPending(app, owner, agentA.id, '22222');
      expect(claimId2).not.toBe(claimId);
    } finally {
      await app.close();
    }
  });

  it('unlink deletes immediately; a repeat or a foreign id is 404 link_not_found', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      const claimId = await linkPending(app, owner, agentA.id, '11111');
      const confirm = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claimId}/confirm`,
      });
      const linkId = confirm.json().link.id as string;

      // A canonical but unknown link id is the route's one 404 (agentB is not
      // this caller's agent, so a request against it would 404 earlier).
      const foreign = await owner({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/00000000-0000-4000-8000-000000000000`,
      });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.code).toBe('link_not_found');

      const unlink = await owner({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/${linkId}`,
      });
      expect(unlink.statusCode).toBe(204);
      const state = await owner({
        method: 'GET',
        url: `/api/agents/${agentA.id}/channels/telegram`,
      });
      expect(state.json().links).toEqual([]);

      const again = await owner({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/${linkId}`,
      });
      expect(again.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('rate-limits the mint at 5 per 10 minutes and the service claim at 10 per minute', async () => {
    const { app, agentA } = await channelApp();
    try {
      const owner = withSession(app, OWNER);
      for (let i = 0; i < 5; i += 1) {
        expect((await mint(owner, agentA.id)).statusCode).toBe(201);
      }
      const sixth = await mint(owner, agentA.id);
      expect(sixth.statusCode).toBe(429);
      expect(sixth.json().error.code).toBe('rate_limited');

      for (let i = 0; i < 10; i += 1) {
        expect((await appClaim(app, 'ABCDEFGH1K', '99999')).statusCode).toBe(404);
      }
      const eleventh = await appClaim(app, 'ABCDEFGH1K', '99999');
      expect(eleventh.statusCode).toBe(429);
      expect(eleventh.json().error.code).toBe('rate_limited');
    } finally {
      await app.close();
    }
  });

  it('audits each unsafe route once with ids only; a refusal emits nothing', async () => {
    const { stream, lines } = captureStream();
    const { app, agentA } = await channelApp({ logger: buildLoggerOptions('info', stream) });
    try {
      const owner = withSession(app, OWNER);
      const claim1 = await linkPending(app, owner, agentA.id, '11111', 'one_tg');
      const confirm = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim1}/confirm`,
      });
      expect(confirm.statusCode).toBe(200);
      const claim2 = await linkPending(app, owner, agentA.id, '22222');
      const deny = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim2}/deny`,
      });
      expect(deny.statusCode).toBe(204);
      const unlink = await owner({
        method: 'DELETE',
        url: `/api/agents/${agentA.id}/channels/telegram/links/${confirm.json().link.id}`,
      });
      expect(unlink.statusCode).toBe(204);

      const audits = () =>
        (lines() as Array<Record<string, unknown>>).filter((line) => line.msg === 'audit');
      const beforeRefusal = audits().length;
      const refused = await owner({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/claims/${claim1}/deny`,
      });
      expect(refused.statusCode).toBe(404);
      expect(audits().length).toBe(beforeRefusal);

      const byEvent = new Map(audits().map((line) => [line.event as string, line]));
      for (const event of [
        'channel.link_code',
        'channel.link_claim',
        'channel.link_confirm',
        'channel.link_deny',
        'channel.unlink',
      ]) {
        expect(byEvent.has(event), event).toBe(true);
      }
      const claimLines = audits().filter((line) => line.event === 'channel.link_claim');
      expect(claimLines).toHaveLength(2);
      for (const line of claimLines) {
        expect(line).toMatchObject({ agentId: agentA.id, userSub: OWNER.sub });
        expect(['11111', '22222']).toContain(line.telegramUserId);
      }
      expect(byEvent.get('channel.link_confirm')).toMatchObject({
        agentId: agentA.id,
        claimId: claim1,
        telegramUserId: '11111',
      });
      expect(byEvent.get('channel.unlink')).toMatchObject({
        agentId: agentA.id,
        linkId: confirm.json().link.id,
      });
      // No code, username or hash in any line.
      expect(JSON.stringify([...byEvent.values()])).not.toContain('one_tg');
      expect(JSON.stringify([...byEvent.values()])).not.toMatch(/[0-9a-f]{64}/);
    } finally {
      await app.close();
    }
  });

  it('the service routes answer empty state and reject bad query parameters', async () => {
    const { app } = await channelApp();
    try {
      const feed = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: CHANNEL,
      });
      expect(feed.statusCode).toBe(200);
      expect(feed.json()).toEqual({ chats: [] });

      for (const query of ['limit=0', 'limit=x', 'limit=1&limit=2']) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/channels/telegram/service/feed?${query}`,
          headers: CHANNEL,
        });
        expect(res.statusCode, query).toBe(400);
        expect(res.json().error.code, query).toBe('invalid_limit');
      }

      for (const query of [
        '',
        '?telegramUserId=',
        '?telegramUserId=abc',
        '?telegramUserId=1&telegramUserId=2',
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/channels/telegram/service/link-status${query}`,
          headers: CHANNEL,
        });
        expect(res.statusCode, query).toBe(400);
        expect(res.json().error.code, query).toBe('invalid_telegram_user');
      }
    } finally {
      await app.close();
    }
  });
});
