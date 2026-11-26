import net from 'node:net';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createAgentAccess } from '../agents/index.js';
import { createApp } from '../app.js';
import { registerAuth } from '../auth/index.js';
import { PUBLIC_API_ROUTES } from '../auth/plugin.js';
import { type BackendConfig, DEFAULT_HARNESS_CATALOG, DEFAULT_PROVIDERS } from '../config.js';
import type { GatewayClient } from '../gateway/client.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_ADMIN_GROUP,
  TEST_PUBLIC_URL,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { createFakeCredentialGateway, createMemoryCredentialStore } from './helpers/credentials.js';
import { createFakeHarnessProfileRefresh, createMemoryHarnessStore } from './helpers/harnesses.js';
import { createMemoryNetworkPolicyStore } from './helpers/network-policy.js';
// #192 — the network-policy route block's REQUIRED push deps.
import { createFakePolicyPush } from './helpers/policy-push.js';

// The gate is global today, so these routes never reach a handler — the
// stub below is never actually called. It exists so EVERY route module is
// wired (M1): a module registered without stub deps would be silently
// absent from app.authRouteTable, and this test's sentinel-url assertion
// below would catch that regression.
function stubGatewayClient(): GatewayClient {
  return {} as GatewayClient;
}

function stubConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    networkGlobalAllow: ['*'],
    networkPolicyPushMaxAgents: 100,
    networkPolicyPushBudgetMs: 45_000,
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4_194_304,
    termIdleCloseMs: 55_000,
    presencePollMs: 5000,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
  };
}

/** Enumeration app: every route module wired with stub deps, so
 * `authRouteTable` reflects the FULL set of registered /api routes, not
 * just the handful the default `createApp()` call wires. A module added
 * later without being plugged in here makes the sentinel-url assertion
 * fail, instead of silently enumerating fewer routes (M1). */
async function createEnumerationApp(): Promise<FastifyInstance> {
  const auth = await testAuthDeps();
  const gateway = stubGatewayClient();
  const config = stubConfig();
  // #93 — one store shared by the agents block and the admin policy routes.
  const agentsStore = createMemoryAgentStore();
  return createApp({
    auth,
    term: { gateway, config },
    agents: {
      store: agentsStore,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
      // #87 — the credential routes register with stub deps so the
      // sentinel-url assertion below covers them.
      credentials: {
        store: createMemoryCredentialStore(),
        gateway: createFakeCredentialGateway(),
        credentialMaxPerAgent: 20,
      },
    },
    // #90 — the harness catalog routes register with the in-memory store.
    // #91 — the global network policy routes (in-memory store, env fallback)
    // so the sentinel-url assertion below covers them.
    admin: {
      refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
      harnessStore: createMemoryHarnessStore(),
      networkPolicy: {
        store: createMemoryNetworkPolicyStore(),
        envGlobalAllow: ['*'],
        adminGroup: TEST_ADMIN_GROUP,
        push: createFakePolicyPush(),
      },
      // #93 — the per-agent policy panel routes, same store as the agents
      // block so the sentinel-url assertion below covers them.
      policy: {
        store: agentsStore,
        loadAgentForUser: createAgentAccess({
          store: agentsStore,
          adminGroup: TEST_ADMIN_GROUP,
        }),
        adminGroup: TEST_ADMIN_GROUP,
        envGlobalAllow: ['*'],
      },
    },
  });
}

const KNOWN_NON_PUBLIC_ROUTES = [
  '/api/auth/me',
  '/api/agents',
  '/api/agents/:id',
  '/api/agents/:id/config',
  '/api/agents/:id/effective-policy',
  '/api/agents/:id/shares',
  '/api/agents/:id/start',
  '/api/agents/:id/stop',
  '/api/agents/:id/recreate',
  '/api/agents/:id/term/ticket',
  // #87 — the three credential relay routes.
  '/api/agents/:id/credentials',
  '/api/agents/:id/credentials/:credId',
  // #90 — the harness catalog: the enabled-only read and the four admin routes.
  '/api/harnesses',
  '/api/admin/harnesses',
  '/api/admin/harnesses/:key',
  // #91 — the global network policy read/write pair.
  '/api/admin/network-policy',
  // #93 — the per-agent policy panel: the composed-policy report and the
  // override write.
  '/api/admin/agents/:id/policy',
  '/api/admin/agents/:id/policy-override',
  // #143 — the kept-volume surfaces: the caller's own list, the by-name
  // purge, and the admin list across owners.
  '/api/kept-volumes',
  '/api/kept-volumes/:pvcName',
  '/api/admin/kept-volumes',
];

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
        socket.on('data', (chunk) => chunks.push(chunk));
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
