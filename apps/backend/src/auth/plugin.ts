import { createHash, timingSafeEqual } from 'node:crypto';
import { AUTH_ERROR_QUERY_PARAM } from '@agents-jukebox/shared';
import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { AuthConfig } from './config.js';
import type { DelegatedClaims, OidcClient } from './oidc.js';
import { isSameOrigin } from './origin.js';
import { registerAuthRoutes } from './routes.js';
import {
  HOST_SESSION_COOKIE,
  isAdmin,
  mayUseConsole,
  SESSION_AUDIENCE,
  SESSION_COOKIE,
  SESSION_ISSUER,
  type SessionClaims,
  sessionCookieName,
} from './session.js';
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

/** #364 — the only routes a delegated bearer caller may reach, keyed
 *  `"METHOD <matched route pattern>"`. A reviewed code change is the only
 *  way a route becomes delegable; #367 (25.4) adds its own
 *  provisioning/setup entries (`POST /api/agents/from-offering`,
 *  `GET /api/agents/:id/setup`) with its diff. Bearer callers are also never
 *  administrators — see `isAdmin` in `session.ts`. */
export const BEARER_API_ROUTES: Readonly<Record<string, true>> = {
  'GET /api/agents': true,
  'GET /api/agents/:id': true,
  // #367 — delegated clients provision from an offering document and poll
  // the setup status; the owner is the token's `sub` (per-owner idempotency).
  'POST /api/agents/from-offering': true,
  'GET /api/agents/:id/setup': true,
  'POST /api/agents/:id/start': true,
};

/** Parses `Authorization: Bearer …`. `present` distinguishes "no bearer
 *  scheme" (the cookie path is unchanged) from a bearer request whose token
 *  is empty (which fails verification and answers 401). */
function readBearerHeader(header: string | string[] | undefined): {
  present: boolean;
  token: string;
} {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') {
    return { present: false, token: '' };
  }
  const match = /^\s*Bearer(?:\s+(.*))?$/i.exec(value);
  if (match === null) {
    return { present: false, token: '' };
  }
  return { present: true, token: (match[1] ?? '').trim() };
}

/** Parses `Authorization: Jukebox-Channel …` (#390). Same contract as
 *  `readBearerHeader`: `present` separates "no channel scheme" (the cookie
 *  path is unchanged) from a channel request whose token is empty (which
 *  fails verification and answers 401). */
function readChannelHeader(header: string | string[] | undefined): {
  present: boolean;
  token: string;
} {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') {
    return { present: false, token: '' };
  }
  const match = /^\s*Jukebox-Channel(?:\s+(.*))?$/i.exec(value);
  if (match === null) {
    return { present: false, token: '' };
  }
  return { present: true, token: (match[1] ?? '').trim() };
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** #627 — the one refusal body for an identity outside the allowed groups. */
const GROUP_REQUIRED = {
  error: {
    code: 'group_required',
    message: 'your account is not in a group allowed to use this console',
  },
};

/** #390 gate-1 — Fastify auto-registers HEAD for GET routes. The service
 *  routes are GET/POST only, and a HEAD on a GET route would run the
 *  handler (for the feed: advance the per-link cursor) with no body
 *  returned, so the gate refuses it by route identity. */
const HEAD_NOT_ALLOWED = {
  error: { code: 'method_not_allowed', message: 'this route does not serve HEAD' },
};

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
  interface FastifyContextConfig {
    /** #390 — set by the three Telegram channel service route registrations
     *  (`channels/telegram/service-routes.ts`). The auth gate keys the
     *  channel-service allow-list on the MATCHED route's flag — route
     *  identity, never request path text — so an alias the router decodes
     *  cannot sidestep the check. Absent on every other route and on 404s. */
    channelService?: boolean;
  }
  interface FastifyInstance {
    /** Resolves `undefined` when the request may go on. On a refusal it sends
     *  the answer and returns the reply, so an `await` resolves only once the
     *  response has ended (and never if the client disconnects first). A caller
     *  then checks `reply.sent` and returns the reply (#632). */
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
      opts?: AuthenticateOptions,
    ) => Promise<FastifyReply | undefined>;
    /** Same contract as `authenticate`. */
    requireAdmin: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<FastifyReply | undefined>;
    authRouteTable: Array<{ method: string; url: string }>;
  }
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

/** Best-effort percent-decode; an undecodable path is kept raw (still
 *  checked against isApiPath, so it never slips through as "not API"). */
function tryDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The request target's pathname for the public/bearer equality checks.
 *  Origin-form targets are returned verbatim (query stripped, no URL
 *  normalization). An absolute-form target (`GET https://host/api/health
 *  HTTP/1.1`) has its scheme and authority stripped and keeps the
 *  origin-form path — RFC 9112 §3.2.2 — so a public route stays public
 *  however the caller addressed it (round 3). An empty path is "/". */
function targetPathname(rawTarget: string): string {
  const withoutQuery = rawTarget.split('?')[0] ?? '/';
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*(\/.*)?$/.exec(withoutQuery);
  if (absolute !== null) {
    return absolute[1] ?? '/';
  }
  return withoutQuery.length === 0 ? '/' : withoutQuery;
}

async function gate(app: FastifyInstance, opts: { deps?: AuthDeps }): Promise<void> {
  const { deps } = opts;
  const routeTable: Array<{ method: string; url: string }> = [];
  app.decorate('authRouteTable', routeTable);

  // #390 — the channel service credential is compared by sha256 with
  // `timingSafeEqual` (equal-size digests, no length oracle). Absent = the
  // scheme is not recognized at all.
  const configuredChannelToken = deps?.config.channelServiceToken;
  const channelTokenHash =
    configuredChannelToken === undefined || configuredChannelToken.length === 0
      ? undefined
      : createHash('sha256').update(configuredChannelToken, 'utf8').digest();

  // #364 round 2 — requests admitted by the delegated bearer path on an
  // allow-listed unsafe route, for the preValidation owner guard below.
  const delegatedUnsafe = new WeakSet<FastifyRequest>();

  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routeTable.push({ method, url: route.url });
    }
  });

  if (deps) {
    await app.register(fastifyCookie);
    // #634 — cookie name follows secureCookies: https uses __Host- prefix.
    await app.register(fastifyJwt, {
      secret: deps.config.sessionSecret,
      cookie: { cookieName: sessionCookieName(deps.config.secureCookies), signed: false },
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
    async (
      request: FastifyRequest,
      reply: FastifyReply,
      opts?: AuthenticateOptions,
    ): Promise<FastifyReply | undefined> => {
      let verified: boolean;
      try {
        await request.jwtVerify();
        // #632 — the callback always signs a `groups` array; a cookie without
        // one is not a console session (it used to reach `isAdmin` and 500).
        verified = Array.isArray(request.user.groups);
      } catch {
        verified = false;
      }
      // #634 — rolling-deploy tolerance: if jwtVerify fails, try the other
      // cookie name's token so an old cookie (plain) still works under the
      // new code (Host) and vice versa until the next sign-in.
      if (!verified && deps !== undefined) {
        const wanted = sessionCookieName(deps.config.secureCookies);
        const alternate = wanted === HOST_SESSION_COOKIE ? SESSION_COOKIE : HOST_SESSION_COOKIE;
        const cookies = request.cookies as Record<string, string | undefined>;
        const altToken = cookies[alternate];
        if (typeof altToken === 'string' && altToken.length > 0) {
          try {
            const claims = app.jwt.verify<SessionClaims>(altToken);
            if (Array.isArray(claims.groups)) {
              // authenticate fallback: jwtVerify missed the alternate cookie name
              const authenticatedRequest = request as FastifyRequest & {
                user: SessionClaims & { exp: number; iat: number };
              };
              authenticatedRequest.user = claims as SessionClaims & { exp: number; iat: number };
              verified = true;
            }
          } catch {
            // keep verified = false
          }
        }
      }
      if (!verified) {
        if (opts?.redirectTo !== undefined && isNavigationRequest(request)) {
          return reply.header('location', opts.redirectTo).code(302).send();
        }
        return reply
          .code(401)
          .send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
      }
      // #627 — a session issued before the setting was turned on (or narrowed)
      // is refused on its next request: the cookie carries its login-time
      // groups, so this is a pure check, no store read.
      if (deps !== undefined && !mayUseConsole(request.user.groups, deps.config)) {
        // A refused /apps navigation gets the login page's refusal notice, not
        // a bare JSON body. A fixed relative path: no request data in it.
        if (opts?.redirectTo !== undefined && isNavigationRequest(request)) {
          return reply
            .header('location', `/?${AUTH_ERROR_QUERY_PARAM}=group_required`)
            .code(302)
            .send();
        }
        return reply.code(403).send(GROUP_REQUIRED);
      }
      return undefined;
    },
  );

  app.decorate(
    'requireAdmin',
    async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
      await app.authenticate(request, reply);
      if (reply.sent) {
        return reply;
      }
      if (!deps || !isAdmin(request.user, deps.config)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden', message: 'admin role required' } });
      }
      return undefined;
    },
  );

  // #632 — every refusal below ends `return reply…send(…)`: an async hook that
  // only calls send() lets Fastify run the handler while an onSend hook waits.
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // Two path views, each with one job:
    //
    // - `rawPath` is the incoming target's ORIGIN-FORM pathname: the raw
    //   target split at "?", with an absolute-form target's scheme/authority
    //   stripped and NO URL normalization. It is the byte-level contract for
    //   the public-route and bearer-allow-list equality checks: the WHATWG
    //   URL parser folds percent-encoded dot segments (`%2e%2e`) while
    //   find-my-way matches from the target itself, so a normalized
    //   pathname could equal a route the target's own bytes do not name
    //   (acceptance #364 rounds 2-3). An absolute-form target keeps its
    //   origin-form path, so a public route stays public however addressed.
    // - `normalizedPath` is the URL-parsed pathname, used ONLY to keep the
    //   `isApi` decision fail-closed (it resolves absolute-form targets and
    //   folds dot segments). It is authoritative for nothing else.
    //
    // "Is this an API request" is decided fail-closed from any one of four
    // signals: the raw target path, its percent-decoded form, the
    // normalized path and (authoritative — it is what will actually run)
    // the matched route's pattern. find-my-way decodes percent-escapes and
    // accepts absolute-form request targets (`GET http://host/api/x`) when
    // matching, so a raw-only check could see a non-"/api" path while the
    // handler that is about to run is a protected /api/* route
    // (`GET /%61pi/auth/me`, `GET http://host/api/auth/me`). The raw path
    // is still required for 404s, where no routeOptions.url exists yet.
    const rawTarget = request.raw.url ?? request.url;
    const rawPath = targetPathname(rawTarget);
    const decodedPath = tryDecode(rawPath);
    let normalizedPath: string;
    try {
      normalizedPath = new URL(rawTarget, 'http://localhost').pathname;
    } catch {
      normalizedPath = rawPath;
    }
    const routeUrl = request.routeOptions?.url;
    // #390 gate-1 — the channel-service allow-list is the MATCHED route's
    // own registration flag, never the request path text: find-my-way
    // decodes percent-escapes before matching, so an encoded alias
    // (`…/%66eed`, `link%2Dstatus`) dispatches the same route and must be
    // judged by identity. A 404 has no route config and is never a service
    // route.
    const channelServiceRoute = request.routeOptions?.config?.channelService === true;

    const isApi =
      isApiPath(rawPath) ||
      isApiPath(decodedPath) ||
      isApiPath(normalizedPath) ||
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

    // #390 — the Telegram channel service principal. Load-bearing order
    // (mirrors the bearer branch below): verify first (401), then the
    // matched-route allow-list — the route's own `channelService`
    // registration flag (403 `route_not_delegable`), so every path spelling
    // the router resolves to the route (percent-encoded aliases included)
    // and every other route (a 404 included) are judged by identity rather
    // than path text. The branch returns BEFORE the cookie path
    // and the Origin rule (a bot has no ambient credential and no browser
    // Origin), never upserts a user, and never marks the request
    // `delegatedUnsafe` (the handlers' strict body parsers reject unknown
    // keys). The principal is never an administrator: `via` is set, so
    // `isAdmin` answers false.
    const channel =
      channelTokenHash === undefined
        ? { present: false, token: '' }
        : readChannelHeader(request.headers.authorization);
    if (channel.present && deps !== undefined && !isPublic) {
      const presented = createHash('sha256').update(channel.token, 'utf8').digest();
      if (channelTokenHash === undefined || !timingSafeEqual(presented, channelTokenHash)) {
        return reply
          .code(401)
          .send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
      }
      if (!channelServiceRoute) {
        return reply.code(403).send({
          error: {
            code: 'route_not_delegable',
            message: 'this route is not available to this service credential',
          },
        });
      }
      if (request.method === 'HEAD') {
        return reply.code(405).header('allow', 'GET').send(HEAD_NOT_ALLOWED);
      }
      request.user = {
        sub: 'service:telegram-channel',
        username: 'telegram-channel',
        groups: [],
        exp: 0,
        iat: 0,
        via: 'telegram-channel',
      };
      const child = request.log.child({
        actor: 'service:telegram-channel',
        actorName: 'telegram-channel',
        admin: false,
        via: 'telegram-channel',
      });
      request.log = child;
      reply.log = child;
      return;
    }

    // #364 — the delegated bearer path. On when both settings are
    // configured; a request carrying `Authorization: Bearer …` is then a
    // bearer request and the cookie is ignored. It has no ambient
    // credential, so the Origin rule below never applies to it. Load-bearing
    // order (reviewed in R4): verify first (401), then the allow-list on the
    // SAME three-path resolution the rest of this hook uses — the matched
    // route pattern must be keyed in `BEARER_API_ROUTES` and the raw and
    // decoded paths must be identical, so an encoded path the router still
    // matches (`/%61pi/agents`) or a 404 (no matched route) is refused 403.
    // A public route keeps its public behaviour whatever the header says
    // (round 1): the bearer branch is skipped, never a 401/403 for a header
    // the route does not consume.
    const bearerConfigured =
      deps?.config.delegatedAudience !== undefined && deps.config.delegatedClients !== undefined;
    const bearer = bearerConfigured
      ? readBearerHeader(request.headers.authorization)
      : { present: false, token: '' };
    if (bearer.present && deps !== undefined && !isPublic) {
      let claims: DelegatedClaims;
      try {
        claims = await deps.oidc.verifyDelegatedToken(bearer.token);
      } catch {
        return reply
          .code(401)
          .send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
      }
      const delegable =
        routeUrl !== undefined &&
        rawPath === decodedPath &&
        BEARER_API_ROUTES[`${request.method} ${routeUrl}`] === true;
      if (!delegable) {
        return reply.code(403).send({
          error: {
            code: 'route_not_delegable',
            message: 'this route is not available to delegated callers',
          },
        });
      }
      // #627 — the token's groups decide, as for a session; before the upsert so
      // a refused subject never gets a users row. Admin-group membership lets
      // the subject in even though a bearer caller is never an administrator.
      if (!mayUseConsole(claims.groups, deps.config)) {
        return reply.code(403).send(GROUP_REQUIRED);
      }
      if (UNSAFE_METHODS.has(request.method)) {
        delegatedUnsafe.add(request);
      }
      try {
        await deps.stores.upsertUser({
          sub: claims.sub,
          username: claims.username,
          email: claims.email,
          groups: claims.groups,
        });
      } catch (err) {
        request.log.error({ err }, 'failed to upsert delegated user');
        return reply.code(500).send({ error: { code: 'internal', message: 'internal error' } });
      }
      // The principal mirrors a session user, minus ambient authority: `via`
      // marks the caller as delegated, and `isAdmin` reads it as never-admin.
      const principal: SessionClaims & { exp: number; iat: number } = {
        sub: claims.sub,
        username: claims.username,
        groups: claims.groups,
        exp: claims.exp,
        iat: claims.iat,
        via: claims.client,
      };
      if (claims.email !== undefined) {
        principal.email = claims.email;
      }
      request.user = principal;
      // #194/#364 — one child logger per request, carrying the delegated
      // actor and the calling client, so every handler/audit/completion line
      // names both.
      const child = request.log.child({
        actor: claims.sub,
        actorName: claims.username,
        admin: false,
        via: claims.client,
      });
      request.log = child;
      reply.log = child;
      return;
    }

    if (!isPublic) {
      if (!deps) {
        return reply
          .code(401)
          .send({ error: { code: 'unauthenticated', message: 'sign-in required' } });
      }
      await app.authenticate(request, reply);
      if (reply.sent) {
        return reply;
      }
      // #390 acceptance gate-1 — the channel service routes are NEVER
      // reachable with an ambient (cookie/bearer) principal: the handlers
      // take `userSub` from the service principal and treat the asserted
      // Telegram id as theirs, so a signed-in user must not read the feed,
      // poll another user's link status or spend a code. Placed after
      // `authenticate` so an anonymous request keeps its 401. The allow-list
      // is the matched route's own `channelService` registration flag, so a
      // percent-encoded alias the router decodes (`…/%66eed`,
      // `link%2Dstatus`) is refused exactly like the plain path — path text
      // is never the authority. HEAD is refused first (405): the GET
      // registrations keep Fastify's auto HEAD sibling, whose matched route
      // carries the same flag, and running the feed read for a HEAD would
      // advance the poller cursor with no body. `route_not_delegable` is
      // this gate's one refusal body for both directions of the
      // credential/allow-list mismatch.
      if (channelServiceRoute) {
        if (request.method === 'HEAD') {
          return reply.code(405).header('allow', 'GET').send(HEAD_NOT_ALLOWED);
        }
        return reply.code(403).send({
          error: {
            code: 'route_not_delegable',
            message: 'this route requires the channel service credential',
          },
        });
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
        return reply
          .code(403)
          .send({ error: { code: 'origin_mismatch', message: 'origin check failed' } });
      }
    }
  });

  // #364 round 2 — the owner-field rejection (spec: "Reject any request body
  // that carries an owner field"). A delegated unsafe route reaches this hook
  // with Fastify's body already parsed (body-limit-bounded; a body parser
  // failure keeps its own 400/413/415 answer). An own top-level `owner` or
  // `ownerSub` key answers the unified 400 `owner_not_allowed` before the
  // handler; a non-object body (string, array, Buffer, undefined) keeps
  // today's behaviour. Only bearer-admitted unsafe requests are marked, so
  // cookie routes are unchanged.
  app.addHook('preValidation', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!delegatedUnsafe.has(request)) {
      return;
    }
    const body = request.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return;
    }
    const record = body as Record<string, unknown>;
    if (Object.hasOwn(record, 'owner') || Object.hasOwn(record, 'ownerSub')) {
      return reply.code(400).send({
        error: {
          code: 'owner_not_allowed',
          message: 'the owner is the verified token subject; a request body cannot name it',
        },
      });
    }
  });

  if (deps) {
    await registerAuthRoutes(app, deps);
  }
}

export async function registerAuth(app: FastifyInstance, deps?: AuthDeps): Promise<void> {
  await app.register(fp(gate, { name: 'agents-jukebox-auth-gate' }), { deps });
}
