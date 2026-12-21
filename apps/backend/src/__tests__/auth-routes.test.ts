import { Writable } from 'node:stream';
import type { FastifyServerOptions, LightMyRequestResponse } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import {
  HOST_SESSION_COOKIE,
  HOST_STATE_COOKIE,
  SESSION_COOKIE,
  STATE_COOKIE,
  STATE_TTL_SECONDS,
} from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import {
  sessionHeaders,
  TEST_ADMIN_GROUP,
  TEST_PUBLIC_URL,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';

function cookie(res: LightMyRequestResponse, name: string) {
  return res.cookies.find((c) => c.name === name);
}

/** Drives a full login → authorize → callback round trip and returns the
 * app, idp and the callback response (cookies, redirect). */
async function fullLogin(overrides?: {
  claims?: Record<string, unknown>;
  config?: Partial<AuthConfig>;
  logger?: FastifyServerOptions['logger'];
}) {
  const auth = await testAuthDeps(overrides?.config ? { config: overrides.config } : undefined);
  if (overrides?.claims) {
    auth.idp.overrides.claims = overrides.claims;
  }
  const app = await createApp({
    auth,
    ...(overrides?.logger === undefined ? {} : { logger: overrides.logger }),
  });

  const loginRes = await app.inject({
    method: 'GET',
    url: '/api/auth/login',
    headers: { origin: TEST_PUBLIC_URL },
  });
  const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
  if (stateCookie === undefined) throw new Error('no state cookie set by login');
  const location = loginRes.headers.location as string;

  const code = await auth.idp.authorize(location);
  const callbackUrl = new URL(location);
  const state = callbackUrl.searchParams.get('state') ?? '';

  const callbackRes = await app.inject({
    method: 'GET',
    url: `/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    headers: {
      cookie: `${stateCookie.name}=${stateCookie.value}`,
      origin: TEST_PUBLIC_URL,
    },
  });

  return { app, auth, loginRes, callbackRes, state, code, stateCookieValue: stateCookie.value };
}

describe('GET /api/auth/info', () => {
  it('is public and returns oauth mode', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/auth/info' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ mode: 'oauth', oauthLoginUrl: '/api/auth/login' });
    await app.close();
  });

  // #380 — the address is served only when configured; absent = no key.
  it('includes the configured recordStoreUrl', async () => {
    const app = await createApp({
      auth: await testAuthDeps({ config: { recordStoreUrl: 'https://record-store.example.com' } }),
    });
    const res = await app.inject({ method: 'GET', url: '/api/auth/info' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({
      mode: 'oauth',
      oauthLoginUrl: '/api/auth/login',
      recordStoreUrl: 'https://record-store.example.com',
    });
    await app.close();
  });
});

describe('GET /api/auth/login', () => {
  it('sets an HttpOnly state cookie scoped to the callback path and 302s to the IdP', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' });
    expect(res.statusCode).toBe(302);
    // #634 — secure (https) uses __Host- prefix with Path=/, insecure uses plain path
    const state = cookie(res, HOST_STATE_COOKIE) ?? cookie(res, STATE_COOKIE);
    expect(state?.httpOnly).toBe(true);
    expect(state?.path).toBe('/');
    expect(state?.secure).toBe(true);
    expect(res.headers.location).toContain('/protocol/openid-connect/auth');
    await app.close();
  });

  it('with plain http the state cookie keeps the plain name and callback path', async () => {
    const app = await createApp({
      auth: await testAuthDeps({
        config: {
          publicUrl: 'http://localhost:3000',
          publicOrigin: 'http://localhost:3000',
          secureCookies: false,
        },
      }),
    });
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' });
    expect(res.statusCode).toBe(302);
    const state = cookie(res, STATE_COOKIE);
    expect(state).toBeDefined();
    expect(state?.path).toBe('/api/auth/callback');
    // insecure: no Secure flag (fastify cookies omit it, undefined is correct)
    expect(state?.secure === false || state?.secure === undefined).toBe(true);
    expect(cookie(res, HOST_STATE_COOKIE)).toBeUndefined();
    await app.close();
  });

  it('writes exactly one oauth state per login (#105)', async () => {
    const auth = await testAuthDeps();
    const save = vi.spyOn(auth.stores, 'saveOAuthState');
    const app = await createApp({ auth });
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' });
    expect(res.statusCode).toBe(302);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toMatchObject({ ttlSeconds: STATE_TTL_SECONDS });
    await app.close();
  });

  it('redirects to ?auth_error=idp_unavailable when the IdP is down', async () => {
    const auth = await testAuthDeps();
    auth.idp.discoveryDown = true;
    const app = await createApp({ auth });
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=idp_unavailable`);
    await app.close();
  });
});

describe('GET /api/auth/callback', () => {
  it('full flow sets aj_session (HttpOnly, Secure, SameSite=Lax) and upserts the user', async () => {
    const { app, callbackRes } = await fullLogin();
    expect(callbackRes.statusCode).toBe(302);
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/`);
    const session = cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE);
    expect(session?.httpOnly).toBe(true);
    expect(session?.secure).toBe(true);
    expect(session?.sameSite).toBe('Lax');
    expect(session?.path).toBe('/');

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${session?.name}=${session?.value}` },
    });
    expect(me.statusCode).toBe(200);
    expect((await me.json()).sub).toBe('user-sub');
    await app.close();
  });

  it('a state-cookie mismatch fails with state_mismatch and does not consume the real state', async () => {
    const auth = await testAuthDeps();
    const app = await createApp({ auth });
    const loginRes = await app.inject({ method: 'GET', url: '/api/auth/login' });
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';

    const bad = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${HOST_STATE_COOKIE}=not-the-real-state-cookie` },
    });
    expect(bad.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=state_mismatch`);

    // The real state must still be live for a legitimate retry.
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
    const good = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${stateCookie?.name}=${stateCookie?.value}` },
    });
    expect(good.statusCode).toBe(302);
    expect(good.headers.location).toBe(`${TEST_PUBLIC_URL}/`);
    await app.close();
  });

  it('replaying the same callback fails with state_mismatch', async () => {
    const { app, state, code, stateCookieValue } = await fullLogin();
    const replay = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${HOST_STATE_COOKIE}=${stateCookieValue}` },
    });
    expect(replay.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=state_mismatch`);
    await app.close();
  });

  it('an expired state fails with state_expired', async () => {
    let now = Date.now();
    const auth = await testAuthDeps({ now: () => now });
    const app = await createApp({ auth });
    const loginRes = await app.inject({ method: 'GET', url: '/api/auth/login' });
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);

    now += 700_000; // past STATE_TTL_SECONDS (600s)

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${stateCookie?.name}=${stateCookie?.value}` },
    });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=state_expired`);
    await app.close();
  });

  it('an IdP error query param fails with provider_error', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/auth/callback?error=access_denied' });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=provider_error`);
    await app.close();
  });

  it('a missing code fails with invalid_callback', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/auth/callback?state=whatever' });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=invalid_callback`);
    await app.close();
  });

  it.each([
    ['code', '/api/auth/callback?code=a&code=b&state=x'],
    ['state', '/api/auth/callback?code=a&state=x&state=y'],
    ['error', '/api/auth/callback?error=a&error=b'],
  ] as const)(
    'a repeated %s query parameter answers 400 invalid_callback (#105)',
    async (_param, url) => {
      const app = await createApp({ auth: await testAuthDeps() });
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(await res.json()).toEqual({
        error: {
          code: 'invalid_callback',
          message: 'callback query parameters must be single-valued',
        },
      });
      await app.close();
    },
  );

  it('a bad id token fails with login_failed', async () => {
    const auth = await testAuthDeps();
    auth.idp.overrides.wrongKey = true;
    const app = await createApp({ auth });
    const loginRes = await app.inject({ method: 'GET', url: '/api/auth/login' });
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${stateCookie?.name}=${stateCookie?.value}` },
    });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=login_failed`);
    await app.close();
  });

  it('oversized groups fail with session_too_large', async () => {
    const hugeGroups = Array.from({ length: 400 }, (_, i) => `group-with-a-long-name-${i}`);
    const { callbackRes } = await fullLogin({ claims: { groups: hugeGroups } });
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=session_too_large`);
  });
});

// #627 — the sign-in refusal. `captureStream` is declared further down; it is
// a hoisted function declaration, so it is usable here.
describe('GET /api/auth/callback — allowed groups (#627)', () => {
  const allowed = { allowedGroups: ['/agents-jukebox-users'] };

  it('a non-member is redirected to ?auth_error=group_required and the session cookie is cleared', async () => {
    const { app, callbackRes } = await fullLogin({
      claims: { groups: ['/somewhere-else'] },
      config: allowed,
    });
    expect(callbackRes.statusCode).toBe(302);
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=group_required`);
    const clearedSession =
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE);
    expect(clearedSession?.value).toBe('');
    expect(clearedSession?.path).toBe('/');
    const clearedState =
      cookie(callbackRes, HOST_STATE_COOKIE) ?? cookie(callbackRes, STATE_COOKIE);
    expect(clearedState?.value).toBe('');
    await app.close();
  });

  it('a refused sign-in clears an older session cookie in the browser (#632)', async () => {
    const auth = await testAuthDeps({ config: allowed });
    auth.idp.overrides.claims = { groups: [] };
    const app = await createApp({ auth });
    const loginRes = await app.inject({
      method: 'GET',
      url: '/api/auth/login',
      headers: { origin: TEST_PUBLIC_URL },
    });
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
    if (stateCookie === undefined) throw new Error('no state cookie set by login');
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';
    const older = app.jwt.sign({
      sub: 'user-sub',
      username: 'alice',
      groups: allowed.allowedGroups,
    });
    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers: {
        cookie: `${stateCookie.name}=${stateCookie.value}; ${HOST_SESSION_COOKIE}=${older}`,
        origin: TEST_PUBLIC_URL,
      },
    });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=group_required`);
    const cleared = cookie(res, HOST_SESSION_COOKIE) ?? cookie(res, SESSION_COOKIE);
    expect(cleared?.value).toBe('');
    expect(cleared?.path).toBe('/');
    expect(cleared?.expires?.getTime()).toBeLessThan(Date.now());
    await app.close();
  });

  it('other callback failures leave the session cookie alone (#632)', async () => {
    const auth = await testAuthDeps();
    const app = await createApp({ auth });
    const older = app.jwt.sign({ sub: 'user-sub', username: 'alice', groups: [] });
    const session = `${HOST_SESSION_COOKIE}=${older}`;
    const providerError = await app.inject({
      method: 'GET',
      url: '/api/auth/callback?error=access_denied',
      headers: { cookie: session },
    });
    expect(providerError.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=provider_error`);
    const noParams = await app.inject({
      method: 'GET',
      url: '/api/auth/callback',
      headers: { cookie: session },
    });
    expect(noParams.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=invalid_callback`);
    const loginRes = await app.inject({ method: 'GET', url: '/api/auth/login' });
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';
    const mismatch = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: `${HOST_STATE_COOKIE}=not-the-real-state-cookie; ${session}` },
    });
    expect(mismatch.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=state_mismatch`);
    for (const res of [providerError, noParams, mismatch]) {
      expect(cookie(res, SESSION_COOKIE)).toBeUndefined();
    }
    await app.close();
  });

  it('writes no users row for a refused sign-in', async () => {
    const auth = await testAuthDeps({ config: allowed });
    auth.idp.overrides.claims = { groups: [] };
    const upserts: unknown[] = [];
    const real = auth.stores.upsertUser.bind(auth.stores);
    auth.stores.upsertUser = async (u) => {
      upserts.push(u);
      return real(u);
    };
    const app = await createApp({ auth });
    const loginRes = await app.inject({
      method: 'GET',
      url: '/api/auth/login',
      headers: { origin: TEST_PUBLIC_URL },
    });
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
    if (stateCookie === undefined) throw new Error('no state cookie set by login');
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const state = new URL(location).searchParams.get('state') ?? '';
    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers: { cookie: `${stateCookie.name}=${stateCookie.value}`, origin: TEST_PUBLIC_URL },
    });
    expect(res.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=group_required`);
    expect(upserts).toEqual([]);
    await app.close();
  });

  it('a member of an allowed group signs in', async () => {
    const { app, callbackRes } = await fullLogin({
      claims: { groups: ['/agents-jukebox-users'] },
      config: allowed,
    });
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/`);
    expect(
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE),
    ).toBeDefined();
    await app.close();
  });

  it('an administrator not in any allowed group signs in', async () => {
    const { app, callbackRes } = await fullLogin({
      claims: { groups: [TEST_ADMIN_GROUP] },
      config: allowed,
    });
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/`);
    expect(
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE),
    ).toBeDefined();
    await app.close();
  });

  it('a token without a groups claim is refused when the setting is on', async () => {
    const { stream, text } = captureStream();
    const { app, callbackRes } = await fullLogin({
      claims: { groups: undefined },
      config: allowed,
      logger: buildLoggerOptions('info', stream),
    });
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/?auth_error=group_required`);
    expect(text()).toContain('id token carries no groups claim');
    expect(text()).toContain('sign-in refused');
    await app.close();
  });

  it('the refusal logs a count and a code only', async () => {
    const { stream, text } = captureStream();
    const { app, code } = await fullLogin({
      claims: { groups: ['/team-secret-name'] },
      config: allowed,
      logger: buildLoggerOptions('info', stream),
    });
    const out = text();
    expect(code.length).toBeGreaterThan(0);
    expect(out).not.toContain(code);
    expect(out).toContain('group_required');
    expect(out).toContain('groupCount');
    for (const leaked of [
      'alice',
      'user-sub',
      '/team-secret-name',
      '/agents-jukebox-users',
      'alice@example.com',
    ]) {
      expect(out, leaked).not.toContain(leaked);
    }
    await app.close();
  });
});

describe('GET /api/auth/me', () => {
  it('returns CurrentUserResponse with roles: ["admin"] for the admin group', async () => {
    // Real flow end to end: the admin group comes off the fake IdP's ID
    // token through verifyIdToken → the session JWT minted by the
    // callback, not a separately-minted test cookie (quality review L1 —
    // the groups → roles chain must be proven through the actual login,
    // not just through `sessionHeaders`' shortcut).
    const { callbackRes, app } = await fullLogin({
      claims: { groups: [TEST_ADMIN_GROUP] },
    });
    const sessionCookie =
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE);
    if (sessionCookie === undefined) throw new Error('no session cookie set by callback');
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${sessionCookie.name}=${sessionCookie.value}` },
    });
    expect(res.statusCode).toBe(200);
    const body = await res.json();
    expect(body.groups).toEqual([TEST_ADMIN_GROUP]);
    expect(body.roles).toEqual(['admin']);
    await app.close();
  });

  it('401s without a cookie', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('401s with a tampered token', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const { cookie: good } = sessionHeaders(app);
    const tampered = `${good.slice(0, -2)}xx`;
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: tampered },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('401s with an expired token', async () => {
    const auth = await testAuthDeps({ config: { sessionHours: 1 } });
    const app = await createApp({ auth });
    // Already-expired at mint time (negative expiresIn) — no wall-clock
    // sleep needed (quality review L2).
    const token = app.jwt.sign({ sub: 'u', username: 'u', groups: [] }, { expiresIn: '-1s' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${HOST_SESSION_COOKIE}=${token}` },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('401s with a wrong-audience token', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const token = app.jwt.sign({ sub: 'u', username: 'u', groups: [] }, { aud: 'someone-else' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `__Host-aj_session=${token}` },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('POST /api/auth/logout', () => {
  it('clears the cookie and returns the end-session URL', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'POST', url: '/api/auth/logout' });
    expect(res.statusCode).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('success');
    expect(body.endSessionUrl).toContain('/protocol/openid-connect/logout');
    const cleared = cookie(res, HOST_SESSION_COOKIE) ?? cookie(res, SESSION_COOKIE);
    expect(cleared?.value).toBe('');
    await app.close();
  });

  it('403s without a matching Origin', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

// The pino line JSON-escapes inner quotes, so anchor on a quote-free slice
// of the message (the missing-claim case does the same).
const SHORT_NAME_WARNING = 'id token groups carry short names';

describe('GET /api/auth/callback — missing groups claim (boundary #74)', () => {
  it('logs a warning naming the claim, never its value, and still completes login with empty roles', async () => {
    const { stream, text } = captureStream();
    const auth = await testAuthDeps();
    // No `groups` override: the fake IdP's default claims already omit a
    // literal `groups: []` value distinct from "absent" — force absence
    // explicitly so the assertion is unambiguous.
    auth.idp.overrides.claims = { groups: undefined };
    const app = await createApp({ auth, logger: buildLoggerOptions('info', stream) });

    const loginRes = await app.inject({
      method: 'GET',
      url: '/api/auth/login',
      headers: { origin: TEST_PUBLIC_URL },
    });
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
    if (stateCookie === undefined) throw new Error('no state cookie set by login');
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const callbackUrl = new URL(location);
    const state = callbackUrl.searchParams.get('state') ?? '';

    const callbackRes = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers: { cookie: `${stateCookie.name}=${stateCookie.value}`, origin: TEST_PUBLIC_URL },
    });
    expect(callbackRes.statusCode).toBe(302);
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/`);

    const sessionCookie =
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE);
    if (sessionCookie === undefined) throw new Error('no session cookie set by callback');
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${sessionCookie.name}=${sessionCookie.value}` },
    });
    const body = await meRes.json();
    expect(body.groups).toEqual([]);
    expect(body.roles).toEqual([]);

    const logText = text();
    expect(logText).toContain('no groups claim');
    expect(logText).toContain('groups mapper');
    // Exactly one warning record — the missing-claim one above — and no
    // short-name warning for the empty groups claim (#196, blueprint §4
    // item 3). Pino writes each record as one JSON line with a numeric
    // level (40 = warn), so splitting on the level marker counts records.
    expect(logText.split('"level":40')).toHaveLength(2);
    expect(logText).not.toContain(SHORT_NAME_WARNING);
    // Never the token, a group name, or any other claim value.
    expect(logText).not.toContain(code);
    expect(logText).not.toContain(sessionCookie.value);

    await app.close();
  });
});

// #196 — a realm still on the old mapper (full.path=false) sends leaf
// names; the login must warn with a COUNT only (invariant 3) and grant no
// admin role, so a missed realm flip is visible in the logs.
describe('GET /api/auth/callback — short-name groups (#196)', () => {
  it('warns once with a count for short-name groups and grants no roles', async () => {
    const { stream, text } = captureStream();
    const auth = await testAuthDeps();
    auth.idp.overrides.claims = { groups: ['agents-jukebox-users'] };
    const app = await createApp({ auth, logger: buildLoggerOptions('info', stream) });

    const loginRes = await app.inject({
      method: 'GET',
      url: '/api/auth/login',
      headers: { origin: TEST_PUBLIC_URL },
    });
    const stateCookie = cookie(loginRes, HOST_STATE_COOKIE) ?? cookie(loginRes, STATE_COOKIE);
    if (stateCookie === undefined) throw new Error('no state cookie set by login');
    const location = loginRes.headers.location as string;
    const code = await auth.idp.authorize(location);
    const callbackUrl = new URL(location);
    const state = callbackUrl.searchParams.get('state') ?? '';

    const callbackRes = await app.inject({
      method: 'GET',
      url: `/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers: { cookie: `${stateCookie.name}=${stateCookie.value}`, origin: TEST_PUBLIC_URL },
    });
    expect(callbackRes.statusCode).toBe(302);
    expect(callbackRes.headers.location).toBe(`${TEST_PUBLIC_URL}/`);

    const sessionCookie =
      cookie(callbackRes, HOST_SESSION_COOKIE) ?? cookie(callbackRes, SESSION_COOKIE);
    if (sessionCookie === undefined) throw new Error('no session cookie set by callback');
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${sessionCookie.name}=${sessionCookie.value}` },
    });
    const body = await meRes.json();
    // The claim is carried verbatim into the session (it just matches
    // nothing configured), and no role is granted.
    expect(body.groups).toEqual(['agents-jukebox-users']);
    expect(body.roles).toEqual([]);

    const logText = text();
    expect(logText.split(SHORT_NAME_WARNING)).toHaveLength(2);
    expect(logText).toContain('Full group path');
    // Count only — never a group value, the code or the session token.
    expect(logText).not.toContain('agents-jukebox-users');
    expect(logText).not.toContain(code);
    expect(logText).not.toContain(sessionCookie.value);

    await app.close();
  });
});
