import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { AuthConfig } from './config.js';
import type { OidcClient } from './oidc.js';
import { isSameOrigin } from './origin.js';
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
  '/api/ready',
  '/api/auth/info',
  '/api/auth/login',
  '/api/auth/callback',
  '/api/auth/logout',
]);

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** #113 — the optional third argument of `authenticate`: a document
 *  navigation gets a 302 to the sign-in route instead of the raw 401 JSON
 *  (the proxied app's tabs are plain browser navigations). `/api` callers
 *  never pass it, so their behaviour is unchanged. */
export interface AuthenticateOptions {
  redirectTo?: string;
}

/** A browser document navigation: GET/HEAD with `Sec-Fetch-Mode: navigate`,
 *  or (no such header) an `Accept` that includes `text/html`. */
function isNavigationRequest(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return false;
  }
  const mode = request.headers['sec-fetch-mode'];
  if (mode !== undefined) {
    return mode === 'navigate';
  }
  const accept = request.headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
      opts?: AuthenticateOptions,
    ) => Promise<void>;
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authRouteTable: Array<{ method: string; url: string }>;
  }
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

/** Best-effort percent-decode; an undecodable path is kept raw (still
 * checked against isApiPath, so it never slips through as "not API"). */
function tryDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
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

  app.decorate(
    'authenticate',
    async (request: FastifyRequest, reply: FastifyReply, opts?: AuthenticateOptions) => {
      try {
        await request.jwtVerify();
      } catch {
        if (opts?.redirectTo !== undefined && isNavigationRequest(request)) {
          reply.header('location', opts.redirectTo).code(302).send();
          return;
        }
        reply.code(401).send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
      }
    },
  );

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
    // Decide "is this an API request" fail-closed from THREE signals, any
    // one of which is enough: the raw path, the percent-decoded path, and
    // (authoritative — it is what will actually run) the matched route's
    // pattern. find-my-way decodes percent-escapes and accepts absolute-
    // form request targets (`GET http://host/api/x`) when matching, so a
    // raw-url-only check here could see a non-"/api" path while the
    // handler that is about to run is a protected /api/* route
    // (`GET /%61pi/auth/me`, `GET http://host/api/auth/me`). Matching on the
    // raw path alone is still required for 404s, where no route (and so no
    // routeOptions.url) exists yet.
    let rawPath: string;
    try {
      rawPath = new URL(request.url, 'http://localhost').pathname;
    } catch {
      rawPath = request.url.split('?')[0] ?? '/';
    }
    const decodedPath = tryDecode(rawPath);
    const routeUrl = request.routeOptions?.url;

    const isApi =
      isApiPath(rawPath) ||
      isApiPath(decodedPath) ||
      (routeUrl !== undefined && isApiPath(routeUrl));
    if (!isApi) {
      return;
    }

    // Public only when the matched route IS one of the exact public
    // routes AND the raw and decoded request paths are that exact route
    // too — an encoded or absolute-form request for a public route still
    // requires a session, it never becomes public.
    const isPublic =
      routeUrl !== undefined &&
      PUBLIC_API_ROUTES.has(routeUrl) &&
      rawPath === routeUrl &&
      decodedPath === routeUrl;

    if (!isPublic) {
      if (!deps) {
        reply.code(401).send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
        return;
      }
      await app.authenticate(request, reply);
      if (reply.sent) {
        return;
      }
      // #194 — one child logger per session-bearing request: every line a
      // handler writes (`req.log`) and Fastify's own completion/error lines
      // (`reply.log`, captured at Reply construction — fastify lib/route.js:523-524,
      // lib/reply.js:65-78 — and used by lib/log-controller.js:66-68) name the
      // acting user. Both are plain instance properties (`log` is in
      // Request/Reply.instanceProperties, lib/request.js:31-41), so assignment
      // is the hook — `decorateRequest` runs before the session exists.
      // `email` is deliberately not bound: identity, not PII. Public routes
      // never reach this branch. A `logger: false` app uses abstract-logging,
      // whose `child()` is a no-op (lib/logger-factory.js:86-91), so tests stay
      // silent and `auditWrite` still runs.
      const child = request.log.child({
        actor: request.user.sub,
        actorName: request.user.username,
        admin: isAdmin(request.user, deps.config),
      });
      request.log = child;
      reply.log = child;
    }

    if (UNSAFE_METHODS.has(request.method)) {
      // The ONE same-origin rule — shared with the upgrade dispatcher
      // (`auth/origin.ts`), so the two surfaces cannot drift.
      if (!isSameOrigin(request, deps?.config.publicOrigin)) {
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
