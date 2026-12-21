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
  ADMIN_METADATA_ONLY,
  AGENT_NOT_RUNNING,
  agentError,
  contentDeniedFor,
  decideAgentAccess,
  type LoadAgentForUser,
} from '../agents/access.js';
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { isSameOrigin } from '../auth/origin.js';
import {
  HOST_SESSION_COOKIE,
  isAdmin,
  mayUseConsole,
  SESSION_COOKIE,
  type SessionClaims,
} from '../auth/session.js';
import { APP_PROXY_DEFAULTS, type BackendConfig } from '../config.js';
import { errorCode, type SandboxSummary } from '../gateway/client.js';
import type { TermRevocation } from '../term/revocation.js';
import {
  awaitUpgradeLookup,
  rejectUpgrade,
  type UpgradeLookup,
  type UpgradeRoute,
} from '../upgrade.js';
import { type AppDecision, type AppExposure, readSandboxState } from './exposure.js';
import { APPS_PREFIX, appsRedirectTarget, upstreamTarget } from './prefix.js';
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
  /** #627 — `AUTH_ALLOWED_GROUPS`; absent = everyone the realm authenticates. */
  allowedGroups?: readonly string[];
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

  // A slot is reserved SYNCHRONOUSLY at the cap check (before any await), so
  // a concurrent burst cannot all pass the check before the first socket is
  // tracked — the `/term` exactness rule. The reservation is released when
  // the browser handshake completes (`onOpen` transfers it to the tracked
  // set), on every rejection after the check, and on a socket close before
  // the handshake.
  const pendingByAgent = new Map<string, number>();
  const pendingBySub = new Map<string, number>();

  function unreserve(pending: Map<string, number>, key: string): void {
    const next = (pending.get(key) ?? 1) - 1;
    if (next <= 0) {
      pending.delete(key);
    } else {
      pending.set(key, next);
    }
  }

  function reserveSocketSlot(agentId: string, sub: string, admin: boolean): () => void {
    pendingByAgent.set(agentId, (pendingByAgent.get(agentId) ?? 0) + 1);
    if (!admin) {
      pendingBySub.set(sub, (pendingBySub.get(sub) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unreserve(pendingByAgent, agentId);
      if (!admin) {
        unreserve(pendingBySub, sub);
      }
    };
  }

  async function decideFor(agent: Agent): Promise<AppDecision> {
    if (appProxy.enabled === false) {
      return { kind: 'none' };
    }
    const exposure = deps.appExposure;
    if (exposure === undefined) {
      return { kind: 'none' };
    }
    return exposure.decide(agent, async () => {
      let statusMap: Map<string, SandboxSummary>;
      try {
        statusMap = await deps.runtime.statusMap();
      } catch (err) {
        // Blueprint §2: a sweep that failed cold is an unavailable app (503
        // `app_unavailable`), never a 500 — the reader never rejects. Only
        // the error CODE is logged (never the gateway's text), once per
        // resolution (the decision cache holds the 503 for its TTL).
        scope.log.warn(
          `app proxy: status sweep failed; treating the sandbox state as unknown (${errorCode(err) ?? 'unknown'})`,
        );
        return { kind: 'unknown' };
      }
      return readSandboxState(statusMap, agent, (sandboxName) => {
        scope.log.warn(
          `app proxy: sandbox ${sandboxName} belongs to another agent; refusing to proxy`,
        );
      });
    });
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

  async function proxyHttp(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const startedAt = process.hrtime.bigint();
    let agentId: string | undefined;
    let counted = false;
    try {
      await scope.authenticate(req, reply, { redirectTo: LOGIN_PATH });
      if (reply.sent) return reply;
      if (UNSAFE_METHODS[req.method] === true && !isSameOrigin(req, deps.allowedOrigin)) {
        return reply.code(403).send(ORIGIN_MISMATCH);
      }
      const target = upstreamTarget(req.raw.url ?? '');
      if (target === undefined || !AGENT_ID_PATTERN.test(target.agentId)) {
        return reply.code(404).send(ROUTE_NOT_FOUND);
      }
      const lookup = await deps.loadAgentForUser(req, target.agentId, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #581 — the proxied harness UI is content; a non-owner administrator
      // is metadata-only, like the session API and the terminal.
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      agentId = lookup.agent.id;
      if (appProxy.enabled === false) {
        return reply.code(404).send(APP_NOT_FOUND);
      }
      // Reserve BEFORE the exposure decision (released in `finally`): a cold
      // decision cache must not fan out one gateway resolution per concurrent
      // request — the cap is what bounds a client's concurrency, so it has to
      // precede the work it protects. The decision itself is single-flight.
      const inflight = inflightByAgent.get(agentId) ?? 0;
      if (inflight >= appProxy.maxInflightPerAgent) {
        return reply.header('retry-after', '1').code(429).send(RATE_LIMITED);
      }
      inflightByAgent.set(agentId, inflight + 1);
      counted = true;
      const decision = await decideFor(lookup.agent);
      if (decision.kind !== 'endpoint') {
        rejectDecision(reply, decision);
        return reply;
      }
      // forwardHttp always answers: a 502/504, or a hijacked stream.
      await forwardHttp({
        req,
        reply,
        endpoint: decision.endpoint,
        upstreamPath: target.upstreamPath,
        rawId: target.rawId,
        publicOrigin: deps.publicOrigin,
        config: deps.config,
      });
      return reply;
    } catch (err) {
      appRouteErrorHandler(err as FastifyError, req, reply);
      return reply;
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
  async function redirectToSlash(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    await scope.authenticate(req, reply, { redirectTo: LOGIN_PATH });
    if (reply.sent) return reply;
    const target = appsRedirectTarget(req.raw.url ?? '');
    if (target === undefined || !AGENT_ID_PATTERN.test(target.agentId)) {
      return reply.code(404).send(ROUTE_NOT_FOUND);
    }
    return reply
      .header('location', `${APPS_PREFIX}/${target.rawId}/${target.search}`)
      .code(308)
      .send();
  }

  async function appUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (appProxy.enabled === false) {
      rejectUpgrade(socket, 404, 'app_not_found');
      return;
    }
    // The reservation outlives the `try` so a failure after it is released
    // exactly once (a socket close covers the same case asynchronously).
    let releaseSlot: (() => void) | undefined;
    try {
      // 1. Session cookie — a proxied third-party UI cannot mint a /term
      // ticket, so the upgrade authenticates with what a browser sends
      // automatically, verified with the REAL registered verify options.
      // #634 — accept either cookie name on the upgrade so a rolling deploy
      // does not break open WebSockets; the next sign-in overwrites with the
      // correct name.
      const parsedCookies = scope.parseCookie(req.headers.cookie ?? '') as Record<
        string,
        string | undefined
      >;
      const token = parsedCookies[SESSION_COOKIE] ?? parsedCookies[HOST_SESSION_COOKIE];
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
      // #632 — the same rule as `authenticate`: no `groups` array, no session.
      if (!Array.isArray(claims.groups)) {
        rejectUpgrade(socket, 401, 'unauthenticated');
        return;
      }
      const groups = claims.groups;
      const admin =
        deps.adminGroup !== undefined && isAdmin(claims, { adminGroup: deps.adminGroup });
      // #627 — the upgrade verifies the cookie itself (no `authenticate`), so it
      // applies the same membership rule: a raw 403 before any lookup or dial.
      if (!mayUseConsole(groups, deps)) {
        rejectUpgrade(socket, 403, 'group_required');
        return;
      }
      // 2. The ONE parser both legs share (`prefix.ts`): the raw id keys the
      // cookie path and the upstream remainder, the decoded id keys the store
      // lookup, and a malformed id is the same 404 `route_not_found` the HTTP
      // leg answers (never the stranger's `agent_not_found`).
      const target = upstreamTarget(req.url ?? '');
      if (target === undefined || !AGENT_ID_PATTERN.test(target.agentId)) {
        rejectUpgrade(socket, 404, 'route_not_found');
        return;
      }
      const { rawId, agentId } = target;
      const upstream = target.upstreamPath;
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
      // #581 — same content boundary on the app socket.
      if (contentDeniedFor(lookup.role)) {
        rejectUpgrade(socket, 403, 'admin_metadata_only');
        return;
      }
      // The client may have reset during the await above.
      if (socket.destroyed || !socket.writable) {
        socket.destroy();
        return;
      }
      // 4. Connection caps — after authorization, before any dial. The slot
      // is reserved synchronously here (pending + tracked), so a burst of
      // concurrent upgrades cannot all pass before the first socket opens.
      const agentSet = socketsByAgent.get(lookup.agent.id);
      const agentPending = pendingByAgent.get(lookup.agent.id) ?? 0;
      if ((agentSet?.size ?? 0) + agentPending >= appProxy.maxSocketsPerAgent) {
        rejectUpgrade(socket, 503, APP_LIMIT_REACHED.error.code);
        return;
      }
      // #581 refuses a NON-OWNER admin above, so the admin exemption from
      // the per-user bound now reaches only an admin who owns the agent.
      if (!principal.admin) {
        const subSet = socketsBySub.get(principal.sub);
        const subPending = pendingBySub.get(principal.sub) ?? 0;
        if ((subSet?.size ?? 0) + subPending >= appProxy.maxSocketsPerUser) {
          rejectUpgrade(socket, 503, APP_LIMIT_REACHED.error.code);
          return;
        }
      }
      releaseSlot = reserveSocketSlot(lookup.agent.id, principal.sub, principal.admin);
      socket.once('close', releaseSlot);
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
          // bug. `releaseSlot` then transfers the reservation to the tracked
          // set (idempotent: the socket's close listener may run first).
          deps.revocation?.register(lookup.agent.id, principal, ws, 'app');
          trackSocket(principal.sub, lookup.agent.id, ws);
          releaseSlot?.();
        },
      });
    } catch (err) {
      releaseSlot?.();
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
    // The dispatcher's decoded `url` is not used: the ONE shared parser reads
    // the RAW `req.url` exactly like the HTTP leg (WHATWG pathname
    // normalisation would resolve dot segments the raw target must keep).
    handle: (req, socket, head): void => {
      void appUpgrade(req, socket, head);
    },
  });
}
