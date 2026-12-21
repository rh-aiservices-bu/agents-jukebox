// #632 — a refused request must stop before its handler even while an onSend
// hook waits. Fastify runs the handler after an async hook that only calls
// `reply.send()` when `reply.sent` is still false, i.e. while an onSend hook
// is pending; every wait below is a 10 ms timer in such a hook.
import net from 'node:net';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { PUBLIC_API_ROUTES } from '../auth/plugin.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_CHANNEL_SERVICE_TOKEN,
  TEST_PUBLIC_URL,
  TEST_USER,
  type TestAuthDeps,
  testAuthDeps,
} from './helpers/auth.js';
import { deferred } from './helpers/deferred.js';
import { createEnumerationApp } from './helpers/enumeration-app.js';

function waitingOnSend(app: FastifyInstance): { count: () => number } {
  let sent = 0;
  app.addHook('onSend', async (_request, _reply, payload) => {
    sent += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return payload;
  });
  return { count: () => sent };
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

const ALLOWED = ['/agents-jukebox-users'];
const MEMBER = { ...TEST_USER, groups: ALLOWED };
const AUDIENCE = 'agents-jukebox-api';
const CLIENT = 'record-store-artie';
const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const CHANNEL = { authorization: `Jukebox-Channel ${TEST_CHANNEL_SERVICE_TOKEN}` };

function authDeps(): Promise<TestAuthDeps> {
  return testAuthDeps({
    config: {
      allowedGroups: ALLOWED,
      delegatedAudience: AUDIENCE,
      delegatedClients: [CLIENT],
      channelServiceToken: TEST_CHANNEL_SERVICE_TOKEN,
    },
  });
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: 'owner-sub',
    preferred_username: 'owner',
    groups: ALLOWED,
    aud: AUDIENCE,
    azp: CLIENT,
    ...overrides,
  };
}

async function probeApp(auth?: TestAuthDeps) {
  const app = await createApp(auth === undefined ? undefined : { auth });
  const onSend = waitingOnSend(app);
  let handled = 0;
  const handler = async () => {
    handled += 1;
    return { ok: true };
  };
  app.post('/api/_probe/write', handler);
  if (auth !== undefined) {
    app.post('/api/_probe/admin', { preHandler: app.requireAdmin }, handler);
  }
  // Same pattern as a delegable route (BEARER_API_ROUTES keys the pattern).
  app.post('/api/agents/:id/start', handler);
  app.get('/api/_probe/service', { config: { channelService: true } }, handler);
  app.post('/api/_probe/service', { config: { channelService: true } }, handler);
  return { app, onSend, handled: () => handled };
}

describe('a refusal stops the request while an onSend hook waits (#632)', () => {
  type Case = {
    name: string;
    method: 'POST' | 'HEAD';
    url: string;
    headers: (app: FastifyInstance, auth: TestAuthDeps) => Promise<Record<string, string>>;
    payload?: unknown;
    status: number;
    code?: string;
  };
  const origin = { origin: TEST_PUBLIC_URL };
  const bearer = async (auth: TestAuthDeps, o: Record<string, unknown> = {}) => ({
    authorization: `Bearer ${await auth.idp.signAccessToken(claims(o))}`,
  });
  const cases: Case[] = [
    {
      name: 'no cookie',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async () => origin,
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'invalid cookie',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async () => ({ ...origin, cookie: 'aj_session=x' }),
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'outside the allowed groups',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async (app) => ({ ...sessionHeaders(app, TEST_USER) }),
      status: 403,
      code: 'group_required',
    },
    {
      name: 'foreign Origin',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async (app) => ({
        ...sessionHeaders(app, MEMBER),
        origin: 'https://evil.example',
      }),
      status: 403,
      code: 'origin_mismatch',
    },
    {
      name: 'not an administrator',
      method: 'POST',
      url: '/api/_probe/admin',
      headers: async (app) => ({ ...sessionHeaders(app, MEMBER) }),
      status: 403,
      code: 'forbidden',
    },
    {
      name: 'invalid bearer',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async () => ({ authorization: 'Bearer nope' }),
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'bearer off the list',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async (_app, auth) => bearer(auth),
      status: 403,
      code: 'route_not_delegable',
    },
    {
      name: 'bearer outside the groups',
      method: 'POST',
      url: `/api/agents/${AGENT_ID}/start`,
      headers: async (_app, auth) => bearer(auth, { groups: ['/other'] }),
      status: 403,
      code: 'group_required',
    },
    {
      name: 'bearer names an owner',
      method: 'POST',
      url: `/api/agents/${AGENT_ID}/start`,
      headers: async (_app, auth) => bearer(auth),
      payload: { owner: 'x' },
      status: 400,
      code: 'owner_not_allowed',
    },
    {
      name: 'wrong channel token',
      method: 'POST',
      url: '/api/_probe/service',
      headers: async () => ({ authorization: 'Jukebox-Channel wrong' }),
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'channel token off its routes',
      method: 'POST',
      url: '/api/_probe/write',
      headers: async () => CHANNEL,
      status: 403,
      code: 'route_not_delegable',
    },
    {
      name: 'channel HEAD',
      method: 'HEAD',
      url: '/api/_probe/service',
      headers: async () => CHANNEL,
      status: 405,
    },
    {
      name: 'cookie on a service route',
      method: 'POST',
      url: '/api/_probe/service',
      headers: async (app) => ({ ...sessionHeaders(app, TEST_ADMIN) }),
      status: 403,
      code: 'route_not_delegable',
    },
    {
      name: 'cookie HEAD on a service route',
      method: 'HEAD',
      url: '/api/_probe/service',
      headers: async (app) => ({ cookie: sessionHeaders(app, TEST_ADMIN).cookie }),
      status: 405,
    },
  ];

  it.each(cases)('$name', async (c) => {
    const auth = await authDeps();
    const { app, onSend, handled } = await probeApp(auth);
    try {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        headers: await c.headers(app, auth),
        ...(c.payload === undefined ? {} : { payload: c.payload as object }),
      });
      await settle();
      expect(res.statusCode).toBe(c.status);
      if (c.code !== undefined) expect(res.json().error.code).toBe(c.code);
      expect(handled()).toBe(0);
      expect(onSend.count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('without auth deps every protected route answers 401 and stops there', async () => {
    const { app, onSend, handled } = await probeApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/_probe/write', payload: {} });
      await settle();
      expect(res.statusCode).toBe(401);
      expect(handled()).toBe(0);
      expect(onSend.count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('a failed delegated upsert answers 500 and stops there', async () => {
    const auth = await authDeps();
    auth.stores.upsertUser = async () => {
      throw new Error('down');
    };
    const { app, onSend, handled } = await probeApp(auth);
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${AGENT_ID}/start`,
        headers: await bearer(auth),
        payload: {},
      });
      await settle();
      expect(res.statusCode).toBe(500);
      expect(res.json().error.code).toBe('internal');
      expect(handled()).toBe(0);
      expect(onSend.count()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('a request that is let through still reaches its handler once', async () => {
    const auth = await authDeps();
    const { app, onSend, handled } = await probeApp(auth);
    try {
      const steps: Array<[string, InjectOptions]> = [
        [
          'member',
          {
            method: 'POST',
            url: '/api/_probe/write',
            headers: sessionHeaders(app, MEMBER),
            payload: {},
          },
        ],
        [
          'admin',
          {
            method: 'POST',
            url: '/api/_probe/admin',
            headers: sessionHeaders(app, TEST_ADMIN),
            payload: {},
          },
        ],
        [
          'bearer',
          {
            method: 'POST',
            url: `/api/agents/${AGENT_ID}/start`,
            headers: await bearer(auth),
            payload: {},
          },
        ],
        ['channel', { method: 'GET', url: '/api/_probe/service', headers: CHANNEL }],
      ];
      let expected = 0;
      for (const [name, opts] of steps) {
        const res = await app.inject(opts);
        await settle();
        expected += 1;
        expect(res.statusCode, name).toBe(200);
        expect(handled(), name).toBe(expected);
        expect(onSend.count(), name).toBe(expected);
      }
    } finally {
      await app.close();
    }
  });

  it('every non-public unsafe /api route refuses a session outside the groups before any preHandler', async () => {
    const app = await createEnumerationApp({
      auth: await testAuthDeps({ config: { allowedGroups: ALLOWED } }),
    });
    const onSend = waitingOnSend(app);
    let reached = 0;
    app.addHook('preHandler', async () => {
      reached += 1;
    });
    try {
      const headers = sessionHeaders(app, TEST_USER);
      let checked = 0;
      for (const route of app.authRouteTable) {
        if (route.url !== '/api' && !route.url.startsWith('/api/')) continue;
        if (PUBLIC_API_ROUTES.has(route.url)) continue;
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method)) continue;
        const before = onSend.count();
        const res = await app.inject({ method: route.method as 'POST', url: route.url, headers });
        await settle();
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
        expect(onSend.count() - before, `${route.method} ${route.url}`).toBe(1);
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
      expect(reached).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('a client that disconnects while the refusal is being sent never reaches the handler', async () => {
    const auth = await testAuthDeps({ config: { allowedGroups: ALLOWED } });
    const app = await createApp({ auth });
    let handled = 0;
    const entered = deferred();
    const release = deferred();
    const closed = deferred();
    app.addHook('onSend', async (request, _reply, payload) => {
      request.raw.socket.once('close', () => closed.resolve());
      entered.resolve();
      await release.promise;
      return payload;
    });
    app.post('/api/_probe/write', async () => {
      handled += 1;
      return { ok: true };
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(address.split(':').pop());
    try {
      const { cookie, origin } = sessionHeaders(app, TEST_USER);
      const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
        socket.write(
          [
            'POST /api/_probe/write HTTP/1.1',
            'Host: 127.0.0.1',
            'Content-Length: 0',
            `Cookie: ${cookie}`,
            `Origin: ${origin}`,
            '',
            '',
          ].join('\r\n'),
        );
      });
      socket.on('error', () => {});
      await entered.promise;
      socket.destroy();
      await closed.promise;
      release.resolve();
      await settle();
      expect(handled).toBe(0);
    } finally {
      release.resolve();
      await app.close();
    }
  });
});
