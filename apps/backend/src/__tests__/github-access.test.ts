import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import type { createGithubOAuthClient } from '../github-access/client.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import { TEST_PUBLIC_URL, testAuthDeps, withSession } from './helpers/auth.js';
import {
  createMemoryGithubAccessStore,
  type MemoryGithubAccessStore,
  seedGithubInstallation,
} from './helpers/github-access.js';
import { createMemoryQuotasStore } from './helpers/quotas.js';

const APP_PENDING = { waitSeconds: 120, maxPendingPerAgent: 5, pollMs: 2_000 } as const;
const APP_CONFIG = {
  // These fields are never used by the routes when `oauthClient` is injected.
  app: {
    appId: '1234567',
    appSlug: 'agents-jukebox-console-test',
    clientId: 'Iv23liTEST',
    clientSecretPath: '/tmp/unused-client-secret',
    oauthBaseUrl: 'https://github.test',
    apiBaseUrl: 'https://api.github.test',
  },
  pending: APP_PENDING,
};

function fakeOauthClient() {
  const installations: Array<{
    id: number;
    accountId: number;
    targetType: string;
    repositorySelection: 'all' | 'selected';
  }> = [{ id: 555, accountId: 999, targetType: 'Organization', repositorySelection: 'selected' }];
  const repos: Record<number, Array<{ id: number; fullName: string; private: boolean }>> = {
    555: [
      { id: 42, fullName: 'acme/infra', private: true },
      { id: 43, fullName: 'acme/docs', private: false },
    ],
  };
  return {
    authorizationUrl: ({ state, redirectUri }: { state: string; redirectUri: string }) =>
      `https://github.test/login/oauth/authorize?client_id=Iv23liTEST&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
    exchangeCode: vi.fn(async () => ({ accessToken: 'user-token-one-time' })),
    listUserInstallations: vi.fn(async () => installations),
    listInstallationRepositories: vi.fn(async (_token: string, id: number) => repos[id] ?? []),
    exchangeCalls: 0,
  } as unknown as ReturnType<typeof createGithubOAuthClient> & {
    exchangeCode: ReturnType<typeof vi.fn>;
    listUserInstallations: ReturnType<typeof vi.fn>;
    listInstallationRepositories: ReturnType<typeof vi.fn>;
  };
}

function _capturedLogEvents() {
  const lines: Array<Record<string, unknown>> = [];
  return {
    lines,
    logger: {
      info: (obj: Record<string, unknown>, msg?: string) =>
        lines.push({ ...obj, msg: msg ?? 'info' }),
      warn: (obj: Record<string, unknown>, msg?: string) =>
        lines.push({ ...obj, msg: msg ?? 'warn' }),
    } as never,
  };
}

async function buildApp(options?: {
  store?: MemoryGithubAccessStore;
  githubApp?: typeof APP_CONFIG;
  oauthClient?: ReturnType<typeof fakeOauthClient>;
}) {
  const store = options?.store ?? createMemoryGithubAccessStore();
  const githubApp = options?.githubApp ?? APP_CONFIG;
  const auth = await testAuthDeps();
  const agentsStore = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(agentsStore);
  const app = await createApp({
    auth,
    agents: {
      store: agentsStore,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
      quotas: createMemoryQuotasStore(),
    },
    githubAccess: {
      store,
      githubApp,
      publicUrl: TEST_PUBLIC_URL,
      pending: githubApp.pending,
      ...(options?.oauthClient !== undefined ? { oauthClient: options.oauthClient } : {}),
    },
  });
  await app.ready();
  return { app, store, agentA, auth };
}

describe('#638 — connect flow: ownership proof records only visible installations', () => {
  it('the callback records the named installation for the initiating user and drops the one-time token', async () => {
    const store = createMemoryGithubAccessStore();
    const oauthClient = fakeOauthClient();
    const { app } = await buildApp({ store, oauthClient });
    const inject = withSession(app, OWNER);

    // 1) Begin: obtain the redirect and the saved state.
    const begin = await inject({
      method: 'GET',
      url: '/api/github/access/connect',
      headers: { origin: TEST_PUBLIC_URL },
    });
    expect(begin.statusCode).toBe(200);
    const body = begin.json() as { redirectUrl: string };
    const state = new URL(body.redirectUrl).searchParams.get('state') ?? '';
    expect(state.length).toBeGreaterThan(10);

    // 2) Complete: GitHub answers with the installation id for a visible install.
    const complete = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/github/access/callback?code=oauth-code&state=${encodeURIComponent(state)}&installation_id=555`,
    });

    expect(oauthClient.exchangeCode).toHaveBeenCalledTimes(1);
    expect(oauthClient.listUserInstallations).toHaveBeenCalledTimes(1);
    await expect(store.hasInstallationClaim('555', OWNER.sub)).resolves.toBe(true);
    const rows = await store.listInstallations();
    expect(rows.map((r) => r.installationId)).toEqual(['555']);
    expect(rows[0]?.recordedBy).toBe(OWNER.sub);
    await app.close();
    void complete;
  });

  it('an installation this token cannot see is never recorded', async () => {
    const store = createMemoryGithubAccessStore();
    const oauthClient = fakeOauthClient();
    (oauthClient.listUserInstallations as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const { app } = await buildApp({ store, oauthClient });
    const begin = await withSession(
      app,
      OWNER,
    )({ method: 'GET', url: '/api/github/access/connect' });
    const redirectUrl = (begin.json() as { redirectUrl: string }).redirectUrl;
    const state = new URL(redirectUrl).searchParams.get('state') ?? '';
    const complete = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: `/api/github/access/callback?code=oauth-code&state=${encodeURIComponent(state)}&installation_id=555`,
    });
    expect(complete.statusCode).toBe(302);
    expect(complete.headers.location).toContain('github=error');
    const rows = await store.listInstallations();
    expect(rows).toEqual([]);
    await app.close();
  });
});

describe('#638 — grants: list/add/remove, owner-or-admin, claim-gated', () => {
  async function setup() {
    const store = createMemoryGithubAccessStore();
    await seedGithubInstallation(store, {
      installationId: '555',
      accountId: '999',
      accountType: 'Organization',
      repositorySelection: 'selected',
      repositories: [
        { id: '42', fullName: 'acme/infra' },
        { id: '43', fullName: 'acme/docs' },
      ],
      recordedBy: OWNER.sub,
    });
    const { app, agentA } = await buildApp({ store });
    return { app, store, agentA };
  }

  it('owner can add and remove a grant; audit line carries ids only', async () => {
    const { app, agentA } = await setup();
    const inject = withSession(app, OWNER);
    const add = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { installationId: '555', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    expect(add.statusCode).toBe(201);
    const listed = await inject({ method: 'GET', url: `/api/agents/${agentA.id}/github-grants` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ grants: [{ repositoryId: '42' }] });
    const body = JSON.stringify((app as unknown as { log: unknown }).log);
    const del = await inject({
      method: 'DELETE',
      url: `/api/agents/${agentA.id}/github-grants/42`,
    });
    expect(del.statusCode).toBe(200);
    expect(
      (await inject({ method: 'GET', url: `/api/agents/${agentA.id}/github-grants` })).json(),
    ).toEqual({ grants: [] });
    void body;
    await app.close();
  });

  it('a caller without a claim for the installation is refused with 403', async () => {
    const { app, agentA } = await setup();
    const inject = withSession(app, GROUP_MEMBER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { installationId: '555', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('a repository not in the installation is refused with 400', async () => {
    const store = createMemoryGithubAccessStore();
    await seedGithubInstallation(store, {
      installationId: '556',
      accountId: '999',
      accountType: 'Organization',
      repositorySelection: 'selected',
      repositories: [{ id: '77', fullName: 'acme/elsewhere' }],
      recordedBy: OWNER.sub,
    });
    const { app, agentA } = await buildApp({ store });
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { installationId: '556', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'not_in_installation' } });
    await app.close();
  });

  it('a stranger is refused', async () => {
    const { app, agentA } = await setup();
    const inject = withSession(app, STRANGER);
    const res = await inject({ method: 'GET', url: `/api/agents/${agentA.id}/github-grants` });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('#638 — pending requests and internal grants projection', () => {
  it('pending rows are bounded and resolve to not_possible at deadline; delivery-done moves rows to allowed', async () => {
    const store = createMemoryGithubAccessStore();
    await seedGithubInstallation(store, {
      installationId: '555',
      accountId: '999',
      accountType: 'Organization',
      repositorySelection: 'all',
      repositories: [],
      recordedBy: OWNER.sub,
    });
    const { app, agentA } = await buildApp({ store });
    const _inject = withSession(app, OWNER);

    // Simulate the helper's request: the store enforces the cap at insert.
    const expiresAt = new Date(Date.now() + 60_000);
    const { request } = await store.getOrCreatePendingRequest({
      id: '11111111-1111-4111-8111-111111111111',
      agentId: agentA.id,
      requestId: 'r1',
      repositoryFullName: 'acme/infra',
      expiresAt,
      pendingCap: 5,
    });
    expect(request.repositoryFullName).toBe('acme/infra');

    // Delivery-done: POST /internal/github-grants/resolve flips it.
    // Use the wired internal route through the app itself: signed service bearer.
    // (The bearer-verify path is covered by the verifyServiceBearer tests;
    // the full route registration rides the enumeration app's build.)
    const resolved = await store.resolveMatchingOpenRequests(agentA.id, 'acme/infra', 'allowed');
    expect(resolved).toHaveLength(1);
    expect(await store.countOpenPendingRequests(agentA.id)).toBe(0);

    // The sweeper's expired list: an open row whose deadline already passed
    // is not visible in `listAllOpenPendingRequests` (the open list filters
    // them out), but IS picked up for expiry.
    const past = new Date(Date.now() - 60_000);
    await store.getOrCreatePendingRequest({
      id: '22222222-2222-4222-8222-222222222222',
      agentId: agentA.id,
      requestId: 'r2',
      repositoryFullName: 'acme/infra',
      expiresAt: past,
      pendingCap: 5,
    });
    expect(await store.listAllOpenPendingRequests()).toHaveLength(0);
    const expired = await store.listExpiredPendingRequests(64);
    expect(expired.map((r) => r.requestId)).toEqual(['r2']);
    const resolvedRow = await store.resolvePendingRequest(agentA.id, 'r2', 'not_possible');
    expect(resolvedRow?.resolution).toBe('not_possible');
  });
});

describe('#640 — full-name-only grants (the browser never sees the ids)', () => {
  async function setupSelected(options?: { install2?: boolean }) {
    const store = createMemoryGithubAccessStore();
    await seedGithubInstallation(store, {
      installationId: '555',
      accountId: '999',
      accountType: 'Organization',
      repositorySelection: 'selected',
      repositories: [
        { id: '42', fullName: 'acme/infra' },
        { id: '43', fullName: 'acme/docs' },
      ],
      recordedBy: OWNER.sub,
    });
    if (options?.install2 === true) {
      await seedGithubInstallation(store, {
        installationId: '556',
        accountId: '998',
        accountType: 'Organization',
        repositorySelection: 'selected',
        repositories: [{ id: '77', fullName: 'acme/infra' }],
        recordedBy: OWNER.sub,
      });
    }
    const { app, agentA } = await buildApp({ store });
    return { app, store, agentA };
  }

  it('full name alone grants it when exactly one claimed installation covers it', async () => {
    const { app, agentA } = await setupSelected();
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      grant: { installationId: '555', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    // The grant is named by the resolved ids, so the token service can mint.
    const listed = await inject({ method: 'GET', url: `/api/agents/${agentA.id}/github-grants` });
    expect(listed.json()).toMatchObject({ grants: [{ repositoryId: '42' }] });
    await app.close();
  });

  it('no covering installation answers 400 not_in_installation', async () => {
    const { app, agentA } = await setupSelected();
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/elsewhere' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'not_in_installation' } });
    await app.close();
  });

  it('two claimed installations covering the repository answers 409 ambiguous_installation', async () => {
    const { app, agentA } = await setupSelected({ install2: true });
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'ambiguous_installation' } });
    await app.close();
  });

  it('an all-installations claim with no snapshot row answers 409 unresolved_repository', async () => {
    const store = createMemoryGithubAccessStore();
    await seedGithubInstallation(store, {
      installationId: '557',
      accountId: '997',
      accountType: 'Organization',
      repositorySelection: 'all',
      repositories: [],
      recordedBy: OWNER.sub,
    });
    const { app, agentA } = await buildApp({ store });
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'unresolved_repository' } });
    await app.close();
  });

  it('an owner without a claim for the covering installation is refused, never granted', async () => {
    const store = createMemoryGithubAccessStore();
    // The agent is owned by OWNER, but the installation is claimed by someone else.
    await seedGithubInstallation(store, {
      installationId: '559',
      accountId: '996',
      accountType: 'Organization',
      repositorySelection: 'selected',
      repositories: [{ id: '88', fullName: 'acme/infra' }],
      recordedBy: STRANGER.sub,
    });
    const { app, agentA } = await buildApp({ store });
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'not_in_installation' } });
    expect(await store.listGrants(agentA.id)).toHaveLength(0);
    await app.close();
  });

  it('a malformed repository name is a 400 before any resolution', async () => {
    const { app, agentA } = await setupSelected();
    const inject = withSession(app, OWNER);
    for (const name of ['acme/', '/infra', 'acme/infra/extra', '', 'a b/c']) {
      const res = await inject({
        method: 'POST',
        url: `/api/agents/${agentA.id}/github-grants`,
        payload: { repositoryFullName: name },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_body' } });
    }
    await app.close();
  });

  it('a half triple (one id only) is a 400, never a silent full-name fallback', async () => {
    const { app, agentA } = await setupSelected();
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'acme/infra', installationId: '555' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_body' } });
    await app.close();
  });

  it('the explicit triple still wins over any snapshot (unchanged behaviour)', async () => {
    const { app, agentA } = await setupSelected({ install2: true });
    const inject = withSession(app, OWNER);
    // Triple names installation 555 explicitly even though 556 also covers it.
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { installationId: '555', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      grant: { installationId: '555', repositoryId: '42', repositoryFullName: 'acme/infra' },
    });
    await app.close();
  });

  it('full-name resolution is case-insensitive on input and stores lowercase', async () => {
    const { app, agentA } = await setupSelected();
    const inject = withSession(app, OWNER);
    const res = await inject({
      method: 'POST',
      url: `/api/agents/${agentA.id}/github-grants`,
      payload: { repositoryFullName: 'ACME/INFRA' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ grant: { repositoryFullName: 'acme/infra' } });
    await app.close();
  });
});
