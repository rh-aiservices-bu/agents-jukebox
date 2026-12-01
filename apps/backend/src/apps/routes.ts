// #113 — the proxied-app HTTP surface. One encapsulated plugin owns
// `/apps/:agentId/*`: it replaces the scope's content-type parsers with a
// single streaming catch-all (the root's `/api` parsers stay intact — a
// child scope gets a COPY of the parent's parser maps), registers the two
// routes, pushes its upgrade entry into the shared dispatcher table, and
// answers every error with a constant body (never the gateway's text).
//
// Authorization is per request and ordered (ADR-011): authenticate → the
// unsafe-method Origin rule → `loadAgentForUser` → the exposure decision
// (catalog, then the cached status sweep, then the endpoint). Nothing
// before the decision touches the network.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Agent } from '@agents-jukebox/shared';
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  AGENT_NOT_RUNNING,
  agentError,
  decideAgentAccess,
  type LoadAgentForUser,
} from '../agents/access.js';
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { isSameOrigin } from '../auth/origin.js';
import { isAdmin, SESSION_COOKIE, type SessionClaims } from '../auth/session.js';
import { APP_PROXY_DEFAULTS, type BackendConfig } from '../config.js';
import type { TermRevocation } from '../term/revocation.js';
import {
  awaitUpgradeLookup,
  rejectUpgrade,
  type UpgradeLookup,
  type UpgradeRoute,
} from '../upgrade.js';
import { type AppDecision, type AppExposure, readSandboxState } from './exposure.js';
import { APPS_PREFIX, upstreamTarget } from './prefix.js';
import { forwardHttp, forwardUpgrade } from './proxy.js';

const LOGIN_PATH = '/api/auth/login';

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const UNSAFE_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };

const ROUTE_NOT_FOUND = agentError('route_not_found', 'route not found');
const ORIGIN_MISMATCH = agentError('origin_mismatch', 'origin check failed');
const APP_NOT_FOUND = agentError('app_not_found', 'this agent does not serve a web app');
const APP_UNAVAILABLE = agentError('app_unavailable', 'the agent app is unavailable');
const RATE_LIMITED = agentError('rate_limited', 'too many requests; retry later');
const APP_LIMIT_REACHED = agentError(
  'app_limit_reached',
  'too many open app connections for this agent or user',
);
const INTERNAL = agentError('internal', 'internal error');

export interface AppProxyDeps {
  config: BackendConfig;
  store: Pick<AgentStore, 'getAgentWithShares'>;
  loadAgentForUser: LoadAgentForUser;
  runtime: Pick<AgentRuntime, 'statusMap'>;
  /** Absent = the feature is unwired: every authenticated request answers
   *  404 `app_not_found` (the fail-closed default, N-L9). */
  appExposure?: Pick<AppExposure, 'decide'>;
  /** The SAME registry `/term` uses: an app socket is closed 4403 when a
   *  share replacement or the agent's deletion de-authorizes it. */
  revocation?: Pick<TermRevocation, 'register'>;
  upgradeRoutes: UpgradeRoute[];
  allowedOrigin?: string;
  /** The console's public origin (`AUTH_PUBLIC_URL`): only its scheme feeds
   *  `X-Forwarded-Proto`; the proxied app never sees the origin itself. */
  publicOrigin?: string;
  adminGroup: string | undefined;
}

function appRouteErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply): void {
  req.log.error({ err }, 'app proxy route failed');
  if (!reply.raw.headersSent) {
    reply.code(500).send(INTERNAL);
  } else {
    reply.raw.destroy();
  }
}

export async function appProxyPlugin(scope: FastifyInstance, deps: AppProxyDeps): Promise<void> {
  const appProxy = deps.config.appProxy ?? APP_PROXY_DEFAULTS;
  // Per-agent HTTP in-flight counters (a looping app page must not exhaust
  // console fds/upstream sockets) and the per-agent/per-user websocket caps
  // (the `term.ts` policy: admins exempt from the per-user bound only).
  const inflightByAgent = new Map<string, number>();
  const socketsByAgent = new Map<string, Set<WebSocket>>();
  const socketsBySub = new Map<string, Set<WebSocket>>();

  function trackSocket(sub: string, agentId: string, ws: WebSocket): void {
    for (const [map, key] of [
      [socketsByAgent, agentId],
      [socketsBySub, sub],
    ] as const) {
      let set = map.get(key);
      if (set === undefined) {
        set = new Set<WebSocket>();
        map.set(key, set);
      }
      set.add(ws);
    }
    ws.once('close', () => {
      for (const [map, key] of [
        [socketsByAgent, agentId],
        [socketsBySub, sub],
      ] as const) {
        const set = map.get(key);
        if (set === undefined) continue;
        set.delete(ws);
        if (set.size === 0) map.delete(key);
      }
    });
  }

  async function decideFor(agent: Agent): Promise<AppDecision> {
    const exposure = deps.appExposure;
    if (exposure === undefined) {
      return { kind: 'none' };
    }
    return exposure.decide(agent, async () =>
      readSandboxState(await deps.runtime.statusMap(), agent, (sandboxName) => {
        scope.log.warn(
          `app proxy: sandbox ${sandboxName} belongs to another agent; refusing to proxy`,
        );
      }),
    );
  }

  function rejectDecision(reply: FastifyReply, decision: AppDecision): void {
    switch (decision.kind) {
      case 'none':
        reply.code(404).send(APP_NOT_FOUND);
        return;
      case 'not_running':
        reply.code(409).send(AGENT_NOT_RUNNING);
        return;
      case 'unavailable':
        reply.code(503).send(APP_UNAVAILABLE);
        return;
      case 'endpoint':
        return;
    }
  }

  async function proxyHttp(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const startedAt = process.hrtime.bigint();
    let agentId: string | undefined;
    let counted = false;
    try {
      await scope.authenticate(req, reply, { redirectTo: LOGIN_PATH });
      if (reply.sent) return;
      if (UNSAFE_METHODS[req.method] === true && !isSameOrigin(req, deps.allowedOrigin)) {
        reply.code(403).send(ORIGIN_MISMATCH);
        return;
      }
      const target = upstreamTarget(req.raw.url ?? '');
      if (target === undefined || !AGENT_ID_PATTERN.test(target.agentId)) {
        reply.code(404).send(ROUTE_NOT_FOUND);
        return;
      }
      const lookup = await deps.loadAgentForUser(req, target.agentId, { requireOwner: false });
      if (!lookup.ok) {
        reply.code(lookup.status).send(lookup.body);
        return;
      }
      agentId = lookup.agent.id;
      const decision = await decideFor(lookup.agent);
      if (decision.kind !== 'endpoint') {
        rejectDecision(reply, decision);
        return;
      }
      const inflight = inflightByAgent.get(agentId) ?? 0;
      if (inflight >= appProxy.maxInflightPerAgent) {
        reply.header('retry-after', '1').code(429).send(RATE_LIMITED);
        return;
      }
      inflightByAgent.set(agentId, inflight + 1);
      counted = true;
      await forwardHttp({
        req,
        reply,
        endpoint: decision.endpoint,
        upstreamPath: target.upstreamPath,
        rawId: target.rawId,
        publicOrigin: deps.publicOrigin,
        config: deps.config,
      });
    } catch (err) {
      appRouteErrorHandler(err as FastifyError, req, reply);
    } finally {
      if (counted && agentId !== undefined) {
        const next = (inflightByAgent.get(agentId) ?? 1) - 1;
        if (next <= 0) {
          inflightByAgent.delete(agentId);
        } else {
          inflightByAgent.set(agentId, next);
        }
      }
      const status = reply.raw.headersSent ? reply.raw.statusCode : reply.statusCode;
      req.log.info(
        {
          agentId,
          method: req.method,
          status,
          statusClass: `${Math.floor(status / 100)}xx`,
          durationMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
        },
        'app proxy request',
      );
    }
  }

  // The trailing-slash redirect exists because a browser resolving a
  // relative asset URL from `/apps/<id>` would request `/apps/assets/x.js`.
  // It carries no agent data (a well-formed id redirects whether or not the
  // agent exists — no existence oracle), needs only the session, preserves
  // the raw query and never reflects an origin.
  async function redirectToSlash(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    await scope.authenticate(req, reply, { redirectTo: LOGIN_PATH });
    if (reply.sent) return;
    const rawUrl = req.raw.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
    const match = /^\/apps\/([^/]+)$/.exec(rawPath);
    const rawId = match?.[1];
    let agentId: string | undefined;
    try {
      agentId = rawId === undefined ? undefined : decodeURIComponent(rawId);
    } catch {
      agentId = undefined;
    }
    if (rawId === undefined || agentId === undefined || !AGENT_ID_PATTERN.test(agentId)) {
      reply.code(404).send(ROUTE_NOT_FOUND);
      return;
    }
    reply.header('location', `${APPS_PREFIX}/${rawId}/${search}`).code(308).send();
  }

  async function appUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
  ): Promise<void> {
    try {
      // 1. Session cookie — a proxied third-party UI cannot mint a /term
      // ticket, so the upgrade authenticates with what a browser sends
      // automatically, verified with the REAL registered verify options.
      const token = scope.parseCookie(req.headers.cookie ?? '')[SESSION_COOKIE];
      if (typeof token !== 'string' || token === '') {
        rejectUpgrade(socket, 401, 'unauthenticated');
        return;
      }
      let claims: SessionClaims;
      try {
        claims = scope.jwt.verify<SessionClaims>(token);
      } catch {
        rejectUpgrade(socket, 401, 'unauthenticated');
        return;
      }
      const groups = Array.isArray(claims.groups) ? claims.groups : [];
      const admin =
        deps.adminGroup !== undefined && isAdmin(claims, { adminGroup: deps.adminGroup });
      // 2. The raw pathname split: `/apps/<rawId>/...` — the raw id keys
      // the cookie path and the upstream target; the decoded id keys the
      // store lookup.
      const rawRest = url.pathname.slice(APPS_PREFIX.length + 1);
      const slash = rawRest.indexOf('/');
      const rawId = slash === -1 ? rawRest : rawRest.slice(0, slash);
      let agentId: string;
      try {
        agentId = decodeURIComponent(rawId);
      } catch {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      if (!AGENT_ID_PATTERN.test(agentId)) {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      const upstreamPath = `${rawRest.slice(rawId.length)}${url.search}`;
      const upstream = upstreamPath === '' ? '/' : upstreamPath;
      // 3. Fresh-row re-authorization (the /term TOCTOU close).
      let outcome: UpgradeLookup;
      try {
        outcome = await awaitUpgradeLookup(socket, deps.store.getAgentWithShares(agentId));
      } catch (err) {
        scope.log.error({ agentId, err }, 'app upgrade: authorization failed');
        rejectUpgrade(socket, 500, 'internal');
        return;
      }
      if (outcome.kind === 'gone') {
        socket.destroy();
        return;
      }
      if (outcome.kind === 'timeout') {
        rejectUpgrade(socket, 503, 'agent_lookup_timeout');
        return;
      }
      const principal = { sub: claims.sub, groups, admin };
      const lookup = decideAgentAccess(outcome.found, principal, { requireOwner: false });
      if (!lookup.ok) {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      // The client may have reset during the await above.
      if (socket.destroyed || !socket.writable) {
        socket.destroy();
        return;
      }
      // 4. Connection caps — after authorization, before any dial.
      const agentSet = socketsByAgent.get(lookup.agent.id);
      if (agentSet !== undefined && agentSet.size >= appProxy.maxSocketsPerAgent) {
        rejectUpgrade(socket, 503, APP_LIMIT_REACHED.error.code);
        return;
      }
      if (!principal.admin) {
        const subSet = socketsBySub.get(principal.sub);
        if (subSet !== undefined && subSet.size >= appProxy.maxSocketsPerUser) {
          rejectUpgrade(socket, 503, APP_LIMIT_REACHED.error.code);
          return;
        }
      }
      // 5. The same exposure decision as the HTTP path (raw rejection: a
      // stopped agent reconnecting an open tab sees the console's 409, not
      // the gateway's 412).
      const decision = await decideFor(lookup.agent);
      switch (decision.kind) {
        case 'none':
          rejectUpgrade(socket, 404, 'app_not_found');
          return;
        case 'not_running':
          rejectUpgrade(socket, 409, 'agent_not_running');
          return;
        case 'unavailable':
          rejectUpgrade(socket, 503, 'app_unavailable');
          return;
        default:
          break;
      }
      forwardUpgrade({
        req,
        socket,
        head,
        endpoint: decision.endpoint,
        upstreamPath: upstream,
        rawId,
        publicOrigin: deps.publicOrigin,
        config: deps.config,
        onOpen: (ws) => {
          // #150 parity: the socket becomes revocable the moment it exists,
          // with a surface label so the close log never reads as a terminal
          // bug.
          deps.revocation?.register(lookup.agent.id, principal, ws, 'app');
          trackSocket(principal.sub, lookup.agent.id, ws);
        },
      });
    } catch (err) {
      scope.log.error({ err }, 'app upgrade: unexpected failure');
      rejectUpgrade(socket, 500, 'internal');
    }
  }

  // The encapsulated scope's OWN parsers: `'*'` is registered as the `''`
  // FALLBACK (exact/media-type parsers win), so the default JSON parser must
  // be removed first or a JSON POST would be buffered (and 413 above 1 MiB)
  // before the handler could pipe it. `removeAllContentTypeParsers` only
  // touches this scope's copy of the maps.
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*', (_req, payload, done) => {
    done(null, payload);
  });
  scope.setErrorHandler(appRouteErrorHandler);
  scope.route({ method: [...HTTP_METHODS], url: '/apps/:agentId/*', handler: proxyHttp });
  scope.route({ method: ['GET', 'HEAD'], url: '/apps/:agentId', handler: redirectToSlash });
  deps.upgradeRoutes.push({
    pathPrefix: `${APPS_PREFIX}/`,
    handle: (req, socket, head, url): void => {
      void appUpgrade(req, socket, head, url);
    },
  });
}
