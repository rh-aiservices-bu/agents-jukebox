import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { AuthConfig } from './config.js';
import type { OidcClient } from './oidc.js';
import { registerAuthRoutes } from './routes.js';
import { isAdmin, SESSION_AUDIENCE, SESSION_COOKIE, SESSION_ISSUER } from './session.js';
import type { AuthStores } from './stores.js';
import type { TicketStore } from './tickets.js';

export interface AuthDeps {
  config: AuthConfig;
  oidc: OidcClient;
  stores: AuthStores;
  tickets: TicketStore;
}

/** The only `/api/*` routes reachable without a session (exact match). */
export const PUBLIC_API_ROUTES: ReadonlySet<string> = new Set([
  '/api/health',
  '/api/auth/info',
  '/api/auth/login',
  '/api/auth/callback',
  '/api/auth/logout',
]);

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authRouteTable: Array<{ method: string; url: string }>;
  }
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

async function gate(app: FastifyInstance, opts: { deps?: AuthDeps }): Promise<void> {
  const { deps } = opts;
  const routeTable: Array<{ method: string; url: string }> = [];
  app.decorate('authRouteTable', routeTable);

  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routeTable.push({ method, url: route.url });
    }
  });

  if (deps) {
    await app.register(fastifyCookie);
    await app.register(fastifyJwt, {
      secret: deps.config.sessionSecret,
      cookie: { cookieName: SESSION_COOKIE, signed: false },
      sign: {
        algorithm: 'HS256',
        iss: SESSION_ISSUER,
        aud: SESSION_AUDIENCE,
        expiresIn: `${deps.config.sessionHours}h`,
      },
      verify: {
        onlyCookie: true,
        algorithms: ['HS256'],
        allowedIss: SESSION_ISSUER,
        allowedAud: SESSION_AUDIENCE,
      },
    });
  }

  app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
    }
  });

  app.decorate('requireAdmin', async (request: FastifyRequest, reply: FastifyReply) => {
    await app.authenticate(request, reply);
    if (reply.sent) {
      return;
    }
    if (!deps || !isAdmin(request.user, deps.config)) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'admin role required' } });
    }
  });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split('?')[0] ?? '/';
    if (!isApiPath(path)) {
      return;
    }

    const routeUrl = request.routeOptions?.url ?? '';
    const isPublic = PUBLIC_API_ROUTES.has(routeUrl) && path === routeUrl;

    if (!isPublic) {
      if (!deps) {
        reply.code(401).send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
        return;
      }
      await app.authenticate(request, reply);
      if (reply.sent) {
        return;
      }
    }

    if (UNSAFE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      const secFetchSite = request.headers['sec-fetch-site'];
      const publicOrigin = deps?.config.publicOrigin;
      const sameOrigin =
        (origin !== undefined && origin === publicOrigin) ||
        (origin === undefined && secFetchSite === 'same-origin');
      if (!sameOrigin) {
        reply
          .code(403)
          .send({ error: { code: 'origin_mismatch', message: 'origin check failed' } });
        return;
      }
    }
  });

  if (deps) {
    await registerAuthRoutes(app, deps);
  }
}

export async function registerAuth(app: FastifyInstance, deps?: AuthDeps): Promise<void> {
  await app.register(fp(gate, { name: 'agents-jukebox-auth-gate' }), { deps });
}
