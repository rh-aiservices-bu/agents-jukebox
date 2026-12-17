import net from 'node:net';
import Fastify, { type FastifyServerOptions, type InjectOptions } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AgentLookup } from '../agents/access.js';
import type { AgentRuntime } from '../agents/runtime.js';
import { createApp } from '../app.js';
import { registerAuth } from '../auth/index.js';
import { PUBLIC_API_ROUTES } from '../auth/plugin.js';
import type { SessionClaims } from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_CHANNEL_SERVICE_TOKEN,
  TEST_PUBLIC_URL,
  TEST_USER,
  type TestAuthDeps,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { createEnumerationApp, KNOWN_NON_PUBLIC_ROUTES } from './helpers/enumeration-app.js';
import { captureStream } from './helpers/log-capture.js';
import { createMemoryTelegramChannelStore } from './helpers/telegram-channel.js';

/** A raw HTTP/1.1 request over a real socket. `inject` normalizes the
 *  request target before Fastify sees it, so absolute-form targets and
 *  percent-encoded dot segments need the real bytes. */
function rawRequest(
  port: number,
  method: string,
  target: string,
  headers: Record<string, string> = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      const lines = [`${method} ${target} HTTP/1.1`, 'Host: 127.0.0.1', 'Content-Length: 0'];
      for (const [name, value] of Object.entries(headers)) {
        lines.push(`${name}: ${value}`);
      }
      lines.push('Connection: close', '', '');
      socket.write(lines.join('\r\n'));
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

describe('auth gate', () => {
  it('every registered /api route except PUBLIC_API_ROUTES returns 401 anonymously', async () => {
    const app = await createEnumerationApp();
    const apiRoutes = app.authRouteTable.filter(
      (r) => r.url === '/api' || r.url.startsWith('/api/'),
    );
    expect(apiRoutes.length).toBeGreaterThan(0);

    // Guard against silent shrinkage: a route module registered without
    // being wired into createEnumerationApp (or whose registration is
    // itself broken) must fail this test, not just enumerate fewer routes.
    // #105 — explicit list: a new route module must add its URL(s) to KNOWN_NON_PUBLIC_ROUTES
    // as part of that module's issue. There is no filesystem inventory; this
    // check catches "wired but not enumerated", and review carries the other
    // direction.
    const enumeratedUrls = new Set(apiRoutes.map((r) => r.url));
    const missingSentinels = KNOWN_NON_PUBLIC_ROUTES.filter((url) => !enumeratedUrls.has(url));
    expect(missingSentinels, 'expected sentinel routes missing from authRouteTable').toEqual([]);

    for (const route of apiRoutes) {
      if (PUBLIC_API_ROUTES.has(route.url)) continue;
      const res = await app.inject({ method: route.method as 'GET', url: route.url });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
      // HEAD responses carry no body by HTTP contract; only GET/POST/etc.
      // bodies carry the unified error shape.
      if (route.method !== 'HEAD') {
        expect(res.json().error.code, `${route.method} ${route.url}`).toBe('unauthenticated');
      }
    }
    await app.close();
  });

  // #627 — the allowed-groups refusal on every non-public route.
  describe('allowed groups (#627)', () => {
    const ALLOWED = ['/agents-jukebox-users'];

    it('every non-public /api route answers 403 group_required to a session outside the allowed groups', async () => {
      const app = await createEnumerationApp({
        auth: await testAuthDeps({ config: { allowedGroups: ALLOWED } }),
      });
      const apiRoutes = app.authRouteTable.filter(
        (r) => r.url === '/api' || r.url.startsWith('/api/'),
      );
      const headers = sessionHeaders(app, TEST_USER);
      let checked = 0;
      for (const route of apiRoutes) {
        if (PUBLIC_API_ROUTES.has(route.url)) continue;
        const res = await app.inject({ method: route.method as 'GET', url: route.url, headers });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
        if (route.method !== 'HEAD') {
          expect(res.json().error.code, `${route.method} ${route.url}`).toBe('group_required');
        }
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
      await app.close();
    });

    it('a session cookie without a groups array answers 401 unauthenticated, setting on or off (#632)', async () => {
      for (const config of [{}, { allowedGroups: ALLOWED }]) {
        const app = await createApp({ auth: await testAuthDeps({ config }) });
        for (const groups of [undefined, '/agents-jukebox-admins']) {
          const token = app.jwt.sign({
            sub: 'user-sub',
            username: 'alice',
            ...(groups === undefined ? {} : { groups }),
          } as unknown as SessionClaims);
          for (const url of ['/api/auth/me', '/api/agents']) {
            const res = await app.inject({
              method: 'GET',
              url,
              headers: { cookie: `aj_session=${token}` },
            });
            expect(res.statusCode, `${url} ${JSON.stringify(config)} ${String(groups)}`).toBe(401);
            expect(res.json().error.code).toBe('unauthenticated');
          }
        }
        await app.close();
      }
    });

    it('a refused /api navigation is never redirected: the JSON 403 stays', async () => {
      const app = await createApp({
        auth: await testAuthDeps({ config: { allowedGroups: ALLOWED } }),
      });
      const res = await withSession(
        app,
        TEST_USER,
      )({
        method: 'GET',
        url: '/api/agents',
        headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers.location).toBeUndefined();
      expect(res.json().error.code).toBe('group_required');
      await app.close();
    });

    it('the same session is served once the user is a member, and an administrator always is', async () => {
      const app = await createApp({
        auth: await testAuthDeps({ config: { allowedGroups: ALLOWED } }),
      });
      const member = await withSession(app, { ...TEST_USER, groups: ALLOWED })({
        method: 'GET',
        url: '/api/auth/me',
      });
      expect(member.statusCode).toBe(200);
      const admin = await withSession(app, TEST_ADMIN)({ method: 'GET', url: '/api/auth/me' });
      expect(admin.statusCode).toBe(200);
      await app.close();
    });

    it('a refused session can still sign out', async () => {
      const app = await createApp({
        auth: await testAuthDeps({ config: { allowedGroups: ALLOWED } }),
      });
      const res = await withSession(app, TEST_USER)({ method: 'POST', url: '/api/auth/logout' });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it('a session issued before the setting is refused on its next request', async () => {
      const before = await testAuthDeps();
      const after = await testAuthDeps({ config: { allowedGroups: ALLOWED } });
      const appBefore = await createApp({ auth: before });
      const appAfter = await createApp({ auth: after });
      const headers = sessionHeaders(appBefore, TEST_USER);
      const ok = await appBefore.inject({ method: 'GET', url: '/api/auth/me', headers });
      expect(ok.statusCode).toBe(200);
      const refused = await appAfter.inject({ method: 'GET', url: '/api/auth/me', headers });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('group_required');
      await appBefore.close();
      await appAfter.close();
    });
  });

  it('public routes are reachable anonymously', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const info = await app.inject({ method: 'GET', url: '/api/auth/info' });
    expect(info.statusCode).toBe(200);
    const ready = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(ready.statusCode).toBe(200);
    await app.close();
  });

  it('unknown /api path: 401 anonymous, 404 authenticated', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const anon = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(anon.statusCode).toBe(401);

    const authed = await withSession(app)({ method: 'GET', url: '/api/does-not-exist' });
    expect(authed.statusCode).toBe(404);
    await app.close();
  });

  it('retired repo-centric routes are gone: 404 for an authenticated admin, none registered', async () => {
    const app = await createEnumerationApp();
    const admin = withSession(app, TEST_ADMIN);
    // The exact method+URL pairs registered at 4b382282 (repos.ts,
    // the repos/ modules, sandboxes/index.ts, term/term.ts).
    const retired: { method: 'GET' | 'POST' | 'DELETE'; url: string }[] = [
      { method: 'GET', url: '/api/repos' },
      { method: 'POST', url: '/api/repos/clone' },
      { method: 'GET', url: '/api/repos/clone/:name/status' },
      { method: 'GET', url: '/api/sandboxes' },
      { method: 'GET', url: '/api/sandboxes/:name' },
      { method: 'GET', url: '/api/sandboxes/:name/logs' },
      { method: 'DELETE', url: '/api/sandboxes/:name' },
      { method: 'POST', url: '/api/sandboxes/:name/stop' },
      { method: 'POST', url: '/api/sandboxes/:name/start' },
      { method: 'POST', url: '/api/term/ticket' },
    ];
    for (const { method, url } of retired) {
      // hasRoute matches the registered pattern, so this fails if the
      // route is re-registered, whatever its handler does.
      expect(app.hasRoute({ method, url }), `${method} ${url} registered`).toBe(false);
      const concrete = url.replace(/:name/, 'sb-1');
      const res =
        method === 'GET'
          ? await admin({ method, url: concrete })
          : await admin({
              method,
              url: concrete,
              headers: { origin: TEST_PUBLIC_URL },
              payload: {},
            });
      expect(res.statusCode, `${method} ${concrete}`).toBe(404);
    }
    await app.close();
  });

  it('path tricks and a query string do not bypass the gate', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const tricky = await app.inject({ method: 'GET', url: '/api/health/../auth/me' });
    expect(tricky.statusCode).toBe(401);
    const withQuery = await app.inject({ method: 'GET', url: '/api/auth/me?x=1' });
    expect(withQuery.statusCode).toBe(401);
    await app.close();
  });

  it('H1 regression: a percent-encoded path that still matches a protected route is gated', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    // '/%61pi/auth/me' decodes to '/api/auth/me' and find-my-way matches it
    // to the GET /api/auth/me route — the gate must see that, not bail out
    // early because the RAW path doesn't start with '/api/'.
    const res = await app.inject({ method: 'GET', url: '/%61pi/auth/me' });
    expect(res.statusCode).toBe(401);
    expect((await res.json()).error.code).toBe('unauthenticated');
    // #182 — /api/ready is now public; its ENCODED form must stay gated.
    const ready = await app.inject({ method: 'GET', url: '/%61pi/ready' });
    expect(ready.statusCode).toBe(401);
    expect((await ready.json()).error.code).toBe('unauthenticated');
    await app.close();
  });

  it('H1 regression: POST /%61pi/agents/:id/term/ticket is gated (401, never reaches the Origin check bypassed)', async () => {
    const app = await createEnumerationApp();
    const res = await app.inject({
      method: 'POST',
      url: '/%61pi/agents/a0000000-0000-4000-8000-000000000001/term/ticket',
      headers: { origin: 'https://evil.example.com' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect((await res.json()).error.code).toBe('unauthenticated');
    await app.close();
  });

  it('H1 regression: case, trailing-slash and double-slash variants never bypass the gate', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    for (const url of ['/API/auth/me', '/api/auth/me/', '//api/auth/me', '/api//auth/me']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).not.toBe(200);
    }
    await app.close();
  });

  it('H1 regression: an absolute-form request target over a real socket is gated', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(address.split(':').pop());
    try {
      const response = await new Promise<string>((resolve, reject) => {
        const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
          socket.write(
            `GET ${TEST_PUBLIC_URL}/api/auth/me HTTP/1.1\r\n` +
              `Host: ${new URL(TEST_PUBLIC_URL).host}\r\n` +
              'Connection: close\r\n\r\n',
          );
        });
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        socket.on('error', reject);
      });
      expect(response).toMatch(/^HTTP\/1\.1 401/);
    } finally {
      await app.close();
    }
  });

  it('POST with a foreign Origin is rejected with 403 origin_mismatch', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const { cookie } = sessionHeaders(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, origin: 'https://evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect((await res.json()).error.code).toBe('origin_mismatch');
    await app.close();
  });

  it('POST with no Origin but Sec-Fetch-Site: same-origin passes', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('POST with neither Origin nor Sec-Fetch-Site is rejected with 403', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('requireAdmin probe route: 403 for a regular user, 200 for an admin', async () => {
    const auth = await testAuthDeps();
    const probe = Fastify({ logger: false });
    await registerAuth(probe, auth);
    probe.get('/api/_probe/admin', { preHandler: probe.requireAdmin }, async () => ({ ok: true }));
    await probe.ready();

    const userRes = await withSession(
      probe,
      TEST_USER,
    )({ method: 'GET', url: '/api/_probe/admin' });
    expect(userRes.statusCode).toBe(403);

    const adminRes = await withSession(
      probe,
      TEST_ADMIN,
    )({ method: 'GET', url: '/api/_probe/admin' });
    expect(adminRes.statusCode).toBe(200);
    await probe.close();
  });

  // #196 — a session minted before the realm flip carries short group
  // names (the stateless JWT snapshots login-time `groups`): it loses admin
  // and group-share access until re-login, while the same subject re-signed
  // with full paths passes. The runbook's re-login contract, in code.
  it('a pre-flip session token is denied on admin and group-share surfaces until re-login (#196)', async () => {
    const auth = await testAuthDeps();
    const probe = Fastify({ logger: false });
    await registerAuth(probe, auth);
    probe.get('/api/_probe/admin', { preHandler: probe.requireAdmin }, async () => ({ ok: true }));
    await probe.ready();

    const shortNameAdmin = await withSession(probe, {
      sub: 'dev-sub',
      username: 'dev',
      groups: ['agents-jukebox-admins'],
    })({ method: 'GET', url: '/api/_probe/admin' });
    expect(shortNameAdmin.statusCode).toBe(403);

    const fullPathAdmin = await withSession(probe, {
      sub: 'dev-sub',
      username: 'dev',
      groups: ['/agents-jukebox-admins'],
    })({ method: 'GET', url: '/api/_probe/admin' });
    expect(fullPathAdmin.statusCode).toBe(200);
    await probe.close();

    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
    });

    const preFlip = await withSession(app, {
      sub: 'dev-sub',
      username: 'dev',
      groups: ['agents-jukebox-admins'],
    })({ method: 'GET', url: `/api/agents/${agentA.id}` });
    expect(preFlip.statusCode).toBe(404);

    const reLoggedIn = await withSession(app, {
      sub: 'dev-sub',
      username: 'dev',
      groups: ['/team-a'],
    })({ method: 'GET', url: `/api/agents/${agentA.id}` });
    expect(reLoggedIn.statusCode).toBe(200);
    expect(reLoggedIn.json().role).toBe('shared');
    await app.close();
  });

  it('no auth deps: non-public routes 401 (fail-closed)', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    await app.close();
  });

  it('SPA/static paths are unaffected by the auth gate', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/' });
    // No staticDir configured in this test, so the SPA fallback itself
    // 404s — the point is that it's a plain 404, not a 401 from the gate.
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('delegated bearer authentication (#364)', () => {
  const BEARER_AUDIENCE = 'agents-jukebox-api';
  const BEARER_CLIENT = 'record-store-artie';

  async function bearerAuth(): Promise<TestAuthDeps> {
    return testAuthDeps({
      config: {
        delegatedAudience: BEARER_AUDIENCE,
        delegatedClients: [BEARER_CLIENT],
      },
    });
  }

  function bearerClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sub: 'owner-sub',
      preferred_username: 'owner',
      email: 'owner@example.com',
      groups: [],
      aud: BEARER_AUDIENCE,
      azp: BEARER_CLIENT,
      ...overrides,
    };
  }

  function bearer(token: string): { authorization: string } {
    return { authorization: `Bearer ${token}` };
  }

  async function bearerAgentsApp(
    auth: TestAuthDeps,
    logger?: FastifyServerOptions['logger'],
    runtime: AgentRuntime = createFakeAgentRuntime(),
  ) {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const app = await createApp({
      auth,
      ...(logger === undefined ? {} : { logger }),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime,
      },
    });
    return { app, agentA, agentB };
  }

  it('a valid token on a listed route acts as its subject; the users row is upserted', async () => {
    const auth = await bearerAuth();
    const upserts: Array<{ sub: string; username: string; email?: string; groups: string[] }> = [];
    const realUpsert = auth.stores.upsertUser.bind(auth.stores);
    auth.stores.upsertUser = async (u) => {
      upserts.push(u);
      return realUpsert(u);
    };
    const { app, agentA } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims());
      const list = await app.inject({ method: 'GET', url: '/api/agents', headers: bearer(token) });
      expect(list.statusCode).toBe(200);
      expect(list.json().agents.map((a: { id: string }) => a.id)).toEqual([agentA.id]);

      const detail = await app.inject({
        method: 'GET',
        url: `/api/agents/${agentA.id}`,
        headers: bearer(token),
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().role).toBe('owner');

      // S20 §4 — Keycloak emits a bare string for a single audience; the
      // exact one-element array is the same token shape.
      const arrayAud = await auth.idp.signAccessToken(bearerClaims({ aud: [BEARER_AUDIENCE] }));
      const listArrayAud = await app.inject({
        method: 'GET',
        url: '/api/agents',
        headers: bearer(arrayAud),
      });
      expect(listArrayAud.statusCode).toBe(200);

      expect(upserts).toEqual([
        { sub: 'owner-sub', username: 'owner', email: 'owner@example.com', groups: [] },
        { sub: 'owner-sub', username: 'owner', email: 'owner@example.com', groups: [] },
        { sub: 'owner-sub', username: 'owner', email: 'owner@example.com', groups: [] },
      ]);
    } finally {
      await app.close();
    }
  });

  it('the start route is delegable and its audit line carries via (admin claim stays non-admin)', async () => {
    const { stream, lines } = captureStream();
    const auth = await bearerAuth();
    const { app, agentA } = await bearerAgentsApp(auth, buildLoggerOptions('info', stream));
    try {
      const token = await auth.idp.signAccessToken(
        bearerClaims({ groups: ['/agents-jukebox-admins'] }),
      );
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(200);
      const audit = (lines() as Array<Record<string, unknown>>).filter((l) => l.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor: 'owner-sub',
        actorName: 'owner',
        admin: false,
        via: BEARER_CLIENT,
        event: 'agent.start',
        agentId: agentA.id,
      });
    } finally {
      await app.close();
    }
  });

  it('rejects a body that names an owner on a listed unsafe route (400 owner_not_allowed)', async () => {
    const auth = await bearerAuth();
    const runtime = createFakeAgentRuntime();
    let starts = 0;
    const realStart = runtime.requestStart.bind(runtime);
    runtime.requestStart = async (agent, actor) => {
      starts += 1;
      return realStart(agent, actor);
    };
    const { app, agentA } = await bearerAgentsApp(auth, undefined, runtime);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims());
      for (const payload of [{ owner: 'someone-else' }, { ownerSub: 'someone-else' }]) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/agents/${agentA.id}/start`,
          headers: bearer(token),
          payload,
        });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        expect(res.json().error.code, JSON.stringify(payload)).toBe('owner_not_allowed');
      }
      expect(starts).toBe(0);

      // A body without an owner field keeps today's behaviour.
      const ok = await app.inject({
        method: 'POST',
        url: `/api/agents/${agentA.id}/start`,
        headers: bearer(token),
        payload: { reason: 'delegated start' },
      });
      expect(ok.statusCode).toBe(200);
      expect(starts).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('refuses a wrong audience, the fallback login-token shape, an unknown azp, an expired, foreign-key or foreign-issuer token (401)', async () => {
    const auth = await bearerAuth();
    const { app, agentA } = await bearerAgentsApp(auth);
    try {
      const tokens: Array<[string, string]> = [
        [
          'wrong audience',
          await auth.idp.signAccessToken(bearerClaims({ aud: 'agents-jukebox-gateway' })),
        ],
        [
          'fallback login token (aud also carries account)',
          await auth.idp.signAccessToken(bearerClaims({ aud: [BEARER_AUDIENCE, 'account'] })),
        ],
        [
          'audience array with a trailing non-string member',
          await auth.idp.signAccessToken(bearerClaims({ aud: [BEARER_AUDIENCE, 123] })),
        ],
        [
          'audience array with a leading non-string member',
          await auth.idp.signAccessToken(bearerClaims({ aud: [123, BEARER_AUDIENCE] })),
        ],
        ['unknown azp', await auth.idp.signAccessToken(bearerClaims({ azp: 'some-other-client' }))],
        ['missing azp', await auth.idp.signAccessToken(bearerClaims({ azp: undefined }))],
        ['expired', await auth.idp.signAccessToken(bearerClaims(), { expiresInSeconds: -3600 })],
        ['foreign signing key', await auth.idp.signAccessToken(bearerClaims(), { wrongKey: true })],
        [
          'foreign issuer',
          await auth.idp.signAccessToken(
            bearerClaims({ iss: 'https://evil.example.com/realms/agents-jukebox' }),
          ),
        ],
      ];
      for (const [label, token] of tokens) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/agents/${agentA.id}`,
          headers: bearer(token),
        });
        expect(res.statusCode, label).toBe(401);
        expect(res.json().error.code, label).toBe('unauthenticated');
      }
    } finally {
      await app.close();
    }
  });

  it('refuses off-list routes with 403 route_not_delegable, before any upsert (encoded paths and 404s included)', async () => {
    const auth = await bearerAuth();
    const upserted: string[] = [];
    auth.stores.upsertUser = async (u) => {
      upserted.push(u.sub);
      throw new Error('an off-list route must never reach the users upsert');
    };
    const { app, agentA } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims());
      const cases: Array<[string, string]> = [
        ['GET', '/api/auth/me'],
        ['POST', `/api/agents/${agentA.id}/stop`],
        ['DELETE', `/api/agents/${agentA.id}`],
        ['GET', '/api/does-not-exist'],
        ['GET', '/%61pi/agents'],
        ['GET', '/api/channels/telegram/service/feed'],
      ];
      for (const [method, url] of cases) {
        const res = await app.inject({
          method: method as 'GET',
          url,
          headers: { ...bearer(token), origin: TEST_PUBLIC_URL },
        });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json().error.code, `${method} ${url}`).toBe('route_not_delegable');
      }
      expect(upserted).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('refuses percent-encoded dot segments in the :id position over a raw socket (403)', async () => {
    const auth = await bearerAuth();
    const { app } = await bearerAgentsApp(auth);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(address.split(':').pop());
    const token = await auth.idp.signAccessToken(bearerClaims());
    try {
      // light-my-request (inject) normalizes the request target before the
      // app sees it; over a real socket the bytes reach the gate unchanged.
      for (const [method, path] of [
        ['GET', '/api/agents/%2e'],
        ['GET', '/api/agents/%2E'],
        ['POST', '/api/agents/%2e%2E/start'],
      ] as const) {
        const response = await rawRequest(port, method, path, {
          authorization: `Bearer ${token}`,
        });
        expect(response, `${method} ${path}`).toMatch(/^HTTP\/1\.1 403/);
        expect(response, `${method} ${path}`).toContain('route_not_delegable');
      }
    } finally {
      await app.close();
    }
  });

  it('an absolute-form public target stays public with and without delegation, any bearer', async () => {
    for (const auth of [await bearerAuth(), await testAuthDeps()]) {
      const { app } = await bearerAgentsApp(auth);
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const port = Number(address.split(':').pop());
      const token = await auth.idp.signAccessToken(bearerClaims());
      try {
        const variants: Array<Record<string, string>> = [
          {},
          { authorization: 'Bearer not-a-jwt' },
          { authorization: `Bearer ${token}` },
        ];
        for (const headers of variants) {
          const response = await rawRequest(port, 'GET', `${TEST_PUBLIC_URL}/api/health`, headers);
          expect(response, JSON.stringify(headers)).toMatch(/^HTTP\/1\.1 200/);
        }
      } finally {
        await app.close();
      }
    }
  });

  it('a bearer token with the admin group is refused on a registered admin route (403 route_not_delegable)', async () => {
    const auth = await bearerAuth();
    const app = await createEnumerationApp({ auth });
    try {
      // A real registered admin route (the harness catalog, `requireAdmin`)
      // — not a probe — so the allow-list, not just the admin check, is what
      // answers.
      expect(app.hasRoute({ method: 'GET', url: '/api/admin/harnesses' })).toBe(true);
      const token = await auth.idp.signAccessToken(
        bearerClaims({ groups: ['/agents-jukebox-admins'] }),
      );
      const res = await app.inject({
        method: 'GET',
        url: '/api/admin/harnesses',
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('route_not_delegable');
    } finally {
      await app.close();
    }
  });

  it('a token outside the allowed groups answers 403 group_required before any upsert (#627)', async () => {
    const auth = await testAuthDeps({
      config: {
        delegatedAudience: BEARER_AUDIENCE,
        delegatedClients: [BEARER_CLIENT],
        allowedGroups: ['/agents-jukebox-users'],
      },
    });
    const upserts: unknown[] = [];
    auth.stores.upsertUser = async (u) => {
      upserts.push(u);
      throw new Error('must not be reached');
    };
    const { app } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims({ groups: ['/other'] }));
      const res = await app.inject({ method: 'GET', url: '/api/agents', headers: bearer(token) });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('group_required');
      expect(upserts).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('an admin-group token is let in under allowed groups but stays non-admin (#627)', async () => {
    const auth = await testAuthDeps({
      config: {
        delegatedAudience: BEARER_AUDIENCE,
        delegatedClients: [BEARER_CLIENT],
        allowedGroups: ['/agents-jukebox-users'],
      },
    });
    const { app } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(
        bearerClaims({ groups: ['/agents-jukebox-admins'] }),
      );
      // Let in by the admin-group membership (not 403 group_required)...
      const list = await app.inject({ method: 'GET', url: '/api/agents', headers: bearer(token) });
      expect(list.statusCode).toBe(200);
      // ...yet never an administrator.
      const res = await app.inject({
        method: 'GET',
        url: '/api/admin/harnesses',
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('route_not_delegable');
      // A member of an allowed group is let in too.
      const member = await auth.idp.signAccessToken(
        bearerClaims({ groups: ['/agents-jukebox-users'] }),
      );
      const memberList = await app.inject({
        method: 'GET',
        url: '/api/agents',
        headers: bearer(member),
      });
      expect(memberList.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('an off-list route still answers route_not_delegable first (#627)', async () => {
    const auth = await testAuthDeps({
      config: {
        delegatedAudience: BEARER_AUDIENCE,
        delegatedClients: [BEARER_CLIENT],
        allowedGroups: ['/agents-jukebox-users'],
      },
    });
    const app = await createEnumerationApp({ auth });
    try {
      const token = await auth.idp.signAccessToken(bearerClaims({ groups: ['/other'] }));
      const res = await app.inject({
        method: 'GET',
        url: '/api/admin/harnesses',
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('route_not_delegable');
    } finally {
      await app.close();
    }
  });

  it('a bearer token with the admin group is never an administrator', async () => {
    const auth = await bearerAuth();
    const { app, agentA, agentB } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(
        bearerClaims({ groups: ['/agents-jukebox-admins'] }),
      );
      const list = await app.inject({ method: 'GET', url: '/api/agents', headers: bearer(token) });
      expect(list.statusCode).toBe(200);
      // An admin would list both fixture agents; a delegated caller sees
      // only what its own sub owns/is shared with.
      expect(list.json().agents.map((a: { id: string }) => a.id)).toEqual([agentA.id]);

      const other = await app.inject({
        method: 'GET',
        url: `/api/agents/${agentB.id}`,
        headers: bearer(token),
      });
      expect(other.statusCode).toBe(404);
      expect(other.json().error.code).toBe('agent_not_found');
    } finally {
      await app.close();
    }
  });

  it('a request with both a cookie and a bearer header is treated as bearer, and a bad bearer never falls back to the cookie', async () => {
    const auth = await bearerAuth();
    const { app, agentA } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims());
      // TEST_ADMIN's cookie would list every agent; the bearer identity must
      // win (the cookie is ignored).
      const admin = withSession(app, TEST_ADMIN);
      const res = await admin({
        method: 'GET',
        url: '/api/agents',
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().agents.map((a: { id: string }) => a.id)).toEqual([agentA.id]);

      const invalid = await admin({
        method: 'GET',
        url: '/api/agents',
        headers: { authorization: 'Bearer not-a-jwt' },
      });
      expect(invalid.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('a Bearer header on a public route leaves it public (no 401/403)', async () => {
    const auth = await bearerAuth();
    const { app } = await bearerAgentsApp(auth);
    try {
      for (const url of ['/api/health', '/api/auth/info']) {
        const bogus = await app.inject({
          method: 'GET',
          url,
          headers: { authorization: 'Bearer not-a-jwt' },
        });
        expect(bogus.statusCode, url).toBe(200);

        // Even a VALID delegated token must not turn a public route into a
        // delegated one (not on the allow-list) — the header is simply not
        // consumed there.
        const valid = await auth.idp.signAccessToken(bearerClaims());
        const res = await app.inject({
          method: 'GET',
          url,
          headers: bearer(valid),
        });
        expect(res.statusCode, url).toBe(200);
      }
    } finally {
      await app.close();
    }
  });

  it('with the settings unset the Authorization header is ignored and the cookie path is unchanged', async () => {
    const auth = await testAuthDeps();
    const { app } = await bearerAgentsApp(auth);
    try {
      const token = await auth.idp.signAccessToken(bearerClaims());
      const headerOnly = await app.inject({
        method: 'GET',
        url: '/api/agents',
        headers: bearer(token),
      });
      expect(headerOnly.statusCode).toBe(401);

      const cookie = await withSession(app, {
        sub: 'owner-sub',
        username: 'owner',
        groups: [],
      })({ method: 'GET', url: '/api/agents', headers: bearer(token) });
      expect(cookie.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('telegram channel service authentication (#390)', () => {
  const channelHeaders = { authorization: `Jukebox-Channel ${TEST_CHANNEL_SERVICE_TOKEN}` };

  async function channelAuth(): Promise<TestAuthDeps> {
    return testAuthDeps({ config: { channelServiceToken: TEST_CHANNEL_SERVICE_TOKEN } });
  }

  async function channelApp(
    auth: TestAuthDeps,
    opts?: {
      logger?: FastifyServerOptions['logger'];
      authorizeAgentOwner?: (agentId: string, userSub: string) => Promise<AgentLookup>;
    },
  ) {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const channelStore = createMemoryTelegramChannelStore();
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
          // The gate answers before any handler in most cases; the audit
          // case supplies the owner decision.
          authorizeAgentOwner:
            opts?.authorizeAgentOwner ??
            (async () => ({
              ok: false,
              status: 404,
              body: { error: { code: 'agent_not_found', message: 'agent not found' } },
            })),
        },
      },
    });
    return { app, agentA, agentB, channelStore };
  }

  /** Percent-encode the first character of every path segment and one
   *  hyphen: aliases find-my-way decodes before matching the same route
   *  (the gate-1 bypass class). */
  function encodedAlias(url: string): string {
    const [path = '', query] = url.split('?');
    const alias = path
      .split('/')
      .map((segment) => {
        if (segment.length === 0) return segment;
        const head = `%${segment.charCodeAt(0).toString(16)}`;
        return head + segment.slice(1).replace('-', '%2D');
      })
      .join('/');
    return query === undefined ? alias : `${alias}?${query}`;
  }

  it('a session cookie never reaches a service route, whatever the role', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const principals = [
        ['owner', OWNER],
        ['stranger', STRANGER],
        ['admin', TEST_ADMIN],
      ] as const;
      const cases: Array<InjectOptions & { url: string }> = [
        { method: 'GET', url: '/api/channels/telegram/service/feed' },
        {
          method: 'GET',
          url: '/api/channels/telegram/service/link-status?telegramUserId=12345',
        },
        {
          method: 'POST',
          url: '/api/channels/telegram/service/link-claims',
          payload: { telegramUserId: '12345', code: 'ABCDEFGH1K' },
        },
      ];
      for (const [label, principal] of principals) {
        const session = withSession(app, principal);
        for (const opts of cases) {
          for (const url of [opts.url, encodedAlias(opts.url)]) {
            const res = await session({ ...opts, url });
            expect(res.statusCode, `${label} ${opts.method} ${url}`).toBe(403);
            expect(res.json().error.code, `${label} ${opts.method} ${url}`).toBe(
              'route_not_delegable',
            );
          }
          // gate-1 — HEAD must never run a service handler: the GET
          // routes' auto HEAD sibling carries the same `channelService`
          // flag, so the gate refuses it 405 and the feed read cannot
          // advance the cursor. The POST route has no HEAD route at all,
          // so it falls through to the 404 handler.
          for (const url of [opts.url, encodedAlias(opts.url)]) {
            const head = await session({ method: 'HEAD', url });
            expect(head.statusCode, `${label} HEAD ${url}`).toBe(opts.method === 'GET' ? 405 : 404);
          }
        }
      }

      // The service credential alone still reaches the same handlers.
      const feed = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: channelHeaders,
      });
      expect(feed.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('reaches every allow-listed handler with the service credential, aliases included', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const feedPaths = [
        '/api/channels/telegram/service/feed',
        encodedAlias('/api/channels/telegram/service/feed'),
      ];
      for (const url of feedPaths) {
        const feed = await app.inject({ method: 'GET', url, headers: channelHeaders });
        expect(feed.statusCode, url).toBe(200);
        expect(feed.json()).toEqual({ chats: [] });
      }

      const statusPaths = [
        '/api/channels/telegram/service/link-status?telegramUserId=12345',
        encodedAlias('/api/channels/telegram/service/link-status?telegramUserId=12345'),
      ];
      for (const url of statusPaths) {
        const status = await app.inject({ method: 'GET', url, headers: channelHeaders });
        expect(status.statusCode, url).toBe(200);
        expect(status.json()).toEqual({ pending: false, linked: false });
      }

      const claimPaths = [
        '/api/channels/telegram/service/link-claims',
        encodedAlias('/api/channels/telegram/service/link-claims'),
      ];
      for (const url of claimPaths) {
        const claim = await app.inject({
          method: 'POST',
          url,
          headers: channelHeaders,
          payload: { telegramUserId: '12345', code: 'ABCDEFGH1K' },
        });
        expect(claim.statusCode, url).toBe(404);
        expect(claim.json().error.code).toBe('link_code_not_found');
      }
    } finally {
      await app.close();
    }
  });

  it('a wrong token answers 401 before any handler', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: { authorization: 'Jukebox-Channel wrong-token-wrong-token-wrong-token-wrong-tok' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
    } finally {
      await app.close();
    }
  });

  it('an absent or empty channel token answers 401', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const anonymous: Array<{ method: 'GET' | 'POST'; url: string }> = [
        { method: 'GET', url: '/api/channels/telegram/service/feed' },
        { method: 'GET', url: encodedAlias('/api/channels/telegram/service/feed') },
        { method: 'GET', url: '/api/channels/telegram/service/link-status?telegramUserId=12345' },
        { method: 'POST', url: '/api/channels/telegram/service/link-claims' },
      ];
      for (const { method, url } of anonymous) {
        const absent = await app.inject({
          method,
          url,
          ...(method === 'POST'
            ? { payload: { telegramUserId: '12345', code: 'ABCDEFGH1K' } }
            : {}),
        });
        expect(absent.statusCode, `${method} ${url}`).toBe(401);
      }

      const empty = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: { authorization: 'Jukebox-Channel ' },
      });
      expect(empty.statusCode).toBe(401);
      expect(empty.json().error.code).toBe('unauthenticated');
    } finally {
      await app.close();
    }
  });

  it('every other route answers 403 route_not_delegable with the valid token', async () => {
    const auth = await channelAuth();
    const { app, agentA } = await channelApp(auth);
    try {
      const cases: Array<[string, string]> = [
        ['GET', '/api/agents'],
        ['POST', `/api/agents/${agentA.id}/stop`],
        ['GET', '/api/admin/harnesses'],
        ['GET', '/api/does-not-exist'],
        ['GET', '/%61pi/agents'],
        ['GET', `/api/agents/${agentA.id}/channels/telegram`],
      ];
      for (const [method, url] of cases) {
        const res = await app.inject({
          method: method as 'GET',
          url,
          headers: channelHeaders,
        });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json().error.code, `${method} ${url}`).toBe('route_not_delegable');
      }
    } finally {
      await app.close();
    }
  });

  it('HEAD never runs a service handler: the feed cursor cannot advance', async () => {
    const auth = await channelAuth();
    const { app, agentA, channelStore } = await channelApp(auth);
    try {
      channelStore.seedAgent(agentA.id, 'Agent A');
      const notificationId = channelStore.seedNotification({
        agentId: agentA.id,
        sessionId: 'session-1',
        kind: 'turn_finished',
      });
      await channelStore.mintLinkCode({
        agentId: agentA.id,
        userSub: OWNER.sub,
        codeHash: 'head-cursor-code-hash',
        ttlSeconds: 600,
      });
      const claimed = await channelStore.claimLinkCode({
        codeHash: 'head-cursor-code-hash',
        telegramUserId: '424242',
        telegramUsername: 'alice_tg',
      });
      expect(claimed.outcome).toBe('claimed');
      if (claimed.outcome !== 'claimed') throw new Error('fixture: claim failed');
      const confirmed = await channelStore.confirmClaim({
        claimId: claimed.claimId,
        agentId: agentA.id,
        userSub: OWNER.sub,
      });
      expect(confirmed.outcome).toBe('confirmed');

      const feedUrl = encodedAlias('/api/channels/telegram/service/feed');
      // gate-1 — a signed-in owner: the old method-keyed guard let HEAD
      // through and the auto HEAD sibling ran the feed read, advancing the
      // cursor with no body returned. The matched route's flag now refuses
      // it 405 for every principal.
      const ownerHead = await withSession(app, OWNER)({ method: 'HEAD', url: feedUrl });
      expect(ownerHead.statusCode).toBe(405);
      const tokenHead = await app.inject({
        method: 'HEAD',
        url: feedUrl,
        headers: channelHeaders,
      });
      expect(tokenHead.statusCode).toBe(405);
      // The cursor is still 0: this first real GET is what delivers the item.
      const feed = await app.inject({ method: 'GET', url: feedUrl, headers: channelHeaders });
      expect(feed.statusCode).toBe(200);
      const chats = feed.json().chats as Array<{
        telegramUserId: string;
        cursor: string;
        items: unknown[];
      }>;
      expect(chats).toHaveLength(1);
      expect(chats[0]).toMatchObject({ telegramUserId: '424242', cursor: notificationId });
      expect(chats[0]?.items).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('admin claims are irrelevant: bearer on a channel route is 403; the channel principal is never admin', async () => {
    const auth = await testAuthDeps({
      config: {
        channelServiceToken: TEST_CHANNEL_SERVICE_TOKEN,
        delegatedAudience: 'agents-jukebox-api',
        delegatedClients: ['record-store-artie'],
      },
    });
    const { app } = await channelApp(auth);
    try {
      const bearerToken = await auth.idp.signAccessToken({
        sub: 'owner-sub',
        preferred_username: 'owner',
        aud: 'agents-jukebox-api',
        azp: 'record-store-artie',
      });
      const bearerOnChannel = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: { authorization: `Bearer ${bearerToken}` },
      });
      expect(bearerOnChannel.statusCode).toBe(403);
      expect(bearerOnChannel.json().error.code).toBe('route_not_delegable');

      const channelOnAdmin = await app.inject({
        method: 'GET',
        url: '/api/admin/harnesses',
        headers: channelHeaders,
      });
      expect(channelOnAdmin.statusCode).toBe(403);
      expect(channelOnAdmin.json().error.code).toBe('route_not_delegable');

      const { cookie } = sessionHeaders(app, TEST_ADMIN);
      const channelCookieAdmin = await app.inject({
        method: 'GET',
        url: '/api/admin/harnesses',
        headers: { ...channelHeaders, cookie },
      });
      expect(channelCookieAdmin.statusCode).toBe(403);
      expect(channelCookieAdmin.json().error.code).toBe('route_not_delegable');
    } finally {
      await app.close();
    }
  });

  it('the channel branch never calls the users upsert', async () => {
    const auth = await channelAuth();
    auth.stores.upsertUser = async () => {
      throw new Error('a channel request must never upsert a user');
    };
    const { app } = await channelApp(auth);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: channelHeaders,
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('binds the service actor and admin:false and audits the claim with ids only', async () => {
    const { stream, lines } = captureStream();
    const auth = await channelAuth();
    const { app, agentA } = await channelApp(auth, {
      logger: buildLoggerOptions('info', stream),
      authorizeAgentOwner: async () => ({
        ok: true,
        agent: agentA,
        shares: [],
        role: 'owner',
      }),
    });
    try {
      const mint = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/channels/telegram/link-codes`,
      });
      expect(mint.statusCode).toBe(201);
      const code = mint.json().code as string;

      const claim = await app.inject({
        method: 'POST',
        url: '/api/channels/telegram/service/link-claims',
        headers: channelHeaders,
        payload: { telegramUserId: '424242', telegramUsername: 'alice_tg', code },
      });
      expect(claim.statusCode).toBe(200);
      expect(Object.keys(claim.json())).toEqual(['claimId']);

      const audits = (lines() as Array<Record<string, unknown>>).filter(
        (line) => line.msg === 'audit' && line.event === 'channel.link_claim',
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor: 'service:telegram-channel',
        actorName: 'telegram-channel',
        admin: false,
        via: 'telegram-channel',
        agentId: agentA.id,
        userSub: OWNER.sub,
        telegramUserId: '424242',
      });
      // The username and the code never enter the audit line.
      expect(JSON.stringify(audits[0])).not.toContain('alice_tg');
      expect(JSON.stringify(audits[0])).not.toContain(code);
    } finally {
      await app.close();
    }
  });

  it('a cross-origin Origin header does not apply to a channel-authenticated unsafe request', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/channels/telegram/service/link-claims',
        headers: { ...channelHeaders, origin: 'https://evil.example.com' },
        payload: { telegramUserId: '12345', code: 'ABCDEFGH1K' },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('link_code_not_found');
    } finally {
      await app.close();
    }
  });

  it('public routes are never diverted by a channel header', async () => {
    const auth = await channelAuth();
    const { app } = await channelApp(auth);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: channelHeaders,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    } finally {
      await app.close();
    }
  });

  it('without the configured token the same service request answers 401 on the enumeration app', async () => {
    const app = await createEnumerationApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/channels/telegram/service/feed',
        headers: channelHeaders,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
    } finally {
      await app.close();
    }
  });
});
