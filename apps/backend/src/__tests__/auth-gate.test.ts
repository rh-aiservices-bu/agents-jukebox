import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { registerAuth } from '../auth/index.js';
import { PUBLIC_API_ROUTES } from '../auth/plugin.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_PUBLIC_URL,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';

describe('auth gate', () => {
  it('every registered /api route except PUBLIC_API_ROUTES returns 401 anonymously', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const apiRoutes = app.authRouteTable.filter(
      (r) => r.url === '/api' || r.url.startsWith('/api/'),
    );
    expect(apiRoutes.length).toBeGreaterThan(0);

    for (const route of apiRoutes) {
      if (PUBLIC_API_ROUTES.has(route.url)) continue;
      const res = await app.inject({ method: route.method as 'GET', url: route.url });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
    }
    await app.close();
  });

  it('public routes are reachable anonymously', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const info = await app.inject({ method: 'GET', url: '/api/auth/info' });
    expect(info.statusCode).toBe(200);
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

  it('path tricks and a query string do not bypass the gate', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const tricky = await app.inject({ method: 'GET', url: '/api/health/../repos' });
    expect(tricky.statusCode).toBe(401);
    const withQuery = await app.inject({ method: 'GET', url: '/api/repos?x=1' });
    expect(withQuery.statusCode).toBe(401);
    await app.close();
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

  it('no auth deps: non-public routes 401 (fail-closed)', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/repos' });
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

  it('TEST_PUBLIC_URL is used consistently as the allowed Origin', () => {
    expect(TEST_PUBLIC_URL).toBe('https://console.test');
  });
});
