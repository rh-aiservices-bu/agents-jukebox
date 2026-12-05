// Session API routes (#355/#356, M23; ADR-016, ADR-011). Seven routes under
// `/api/agents/:id` — list, create, events, stream, messages, cancel and the
// permission decision — all resolved through the one
// `loadAgentForUser({ requireOwner: false })` gate.
// The owner and the principals an agent is shared with may list, read
// content, create sessions and send; administrators see metadata only (the
// list), and every content or write route answers `403 admin_metadata_only`.
// A stranger's probe is the agent gate's own `404 agent_not_found`; after
// the gate, a malformed, unknown or another agent's session id is one
// `404 session_not_found` body (ADR-011: never "exists but not yours").
//
// Transport (ADR-016 § D7): server-sent events on a GET plus POST for
// messages/cancel is final; the ticketed-WebSocket fallback on the `/term`
// pattern is noted there and not built. The SSE GET is a safe method, so the
// gate's Origin rule does not apply to it and it performs no writes.
//
// Audit (ADR-015): create/message/cancel/permission each emit exactly one
// event; the lines carry ids, the seq, the text's byte length and the chosen
// option — never the text or the request's description.
import type { Agent, AgentStatus } from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ADMIN_METADATA_ONLY,
  callerFromRequest,
  INVALID_BODY,
  type LoadAgentForUser,
  RATE_LIMIT_BODY,
  routeErrorHandlerFor,
} from '../agents/access.js';
import { parseListLimit } from '../agents/validation.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { SessionBus } from './bus.js';
import {
  createPermissionDecision,
  PERMISSION_REQUEST_ID_MAX_LENGTH,
  PERMISSION_REQUEST_NOT_FOUND,
  parsePermissionDecisionBody,
  type SessionPermissionStore,
} from './permissions.js';
import type { ChannelRegistry } from './registry.js';
import {
  createSessionService,
  parseAfterValue,
  parseSessionCreateBody,
  parseSessionMessageBody,
  SESSION_NOT_FOUND,
  type SessionApiStores,
  toSessionSummary,
} from './service.js';
import type { SessionStreams } from './stream.js';

export interface SessionRouteDeps {
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  statusOf(agent: Agent): Promise<AgentStatus>;
  api: SessionApiStores;
  bus: SessionBus;
  channels: Pick<ChannelRegistry, 'has' | 'send'>;
  streams: SessionStreams;
  /** #356 — the permission state row's bound store (decision route). */
  permissions: SessionPermissionStore;
}

const session500 = routeErrorHandlerFor('session', INVALID_BODY);

/** The shared session route error handler: the rate limiter's thrown plain
 *  object (statusCode 429 + an `error` key, app.ts) is answered with the
 *  family's unified `rate_limited` body first; everything else follows the
 *  #185 4xx/500 tail. */
function sessionRouteErrorHandler(
  err: FastifyError,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (err.statusCode === 429 && 'error' in err && err.error !== undefined) {
    reply.code(429).send(RATE_LIMIT_BODY);
    return;
  }
  session500(err, req, reply);
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
  const service = createSessionService({
    stores: deps.api,
    bus: deps.bus,
    channels: deps.channels,
    statusOf: deps.statusOf,
    log: app.log,
  });
  const permissions = createPermissionDecision({
    stores: deps.permissions,
    bus: deps.bus,
    channels: deps.channels,
    log: app.log,
  });

  // 1. List the agent's sessions, newest first — admins see metadata.
  app.get<{ Params: { id: string }; Querystring: unknown }>(
    '/api/agents/:id/sessions',
    { errorHandler: sessionRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const limit = parseListLimit(req.query);
      if (!limit.ok) {
        return reply.code(400).send(limit.body);
      }
      const rows = await service.list(lookup.agent.id, limit.value);
      return reply.code(200).send({ sessions: rows.map(toSessionSummary) });
    },
  );

  // 2. Create a session and queue `session_new` — owner/shared only.
  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/sessions',
    {
      errorHandler: sessionRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const parsed = parseSessionCreateBody(req.body);
      if (!parsed.ok) {
        return reply.code(parsed.status).send(parsed.body);
      }
      const created = await service.create({
        agentId: lookup.agent.id,
        createdBy: req.user.sub,
        title: parsed.value.title,
      });
      if (!created.ok) {
        return reply.code(created.status).send(created.body);
      }
      auditWrite(req, AUDIT_EVENTS.sessionCreate, {
        agentId: lookup.agent.id,
        sessionId: created.value.id,
      });
      return reply.code(201).send(toSessionSummary(created.value));
    },
  );

  // 3. Stored events after a sequence — owner/shared only.
  app.get<{
    Params: { id: string; sid: string };
    Querystring: { after?: unknown; limit?: unknown };
  }>(
    '/api/agents/:id/sessions/:sid/events',
    { errorHandler: sessionRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const after = parseAfterValue(req.query.after);
      if (!after.ok) {
        return reply.code(after.status).send(after.body);
      }
      const limit = parseListLimit(req.query);
      if (!limit.ok) {
        return reply.code(400).send(limit.body);
      }
      const result = await service.events({
        agentId: lookup.agent.id,
        sessionId: req.params.sid,
        after: after.value,
        limit: limit.value,
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      return reply.code(200).send(result.value);
    },
  );

  // 4. The live event stream — owner/shared only. `Last-Event-ID` wins over
  //    `?after=`; admission happens before any SSE header is written.
  app.get<{
    Params: { id: string; sid: string };
    Querystring: { after?: unknown };
  }>(
    '/api/agents/:id/sessions/:sid/stream',
    { errorHandler: sessionRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const after = parseAfterValue(req.headers['last-event-id'] ?? req.query.after);
      if (!after.ok) {
        return reply.code(after.status).send(after.body);
      }
      const session = await service.get(lookup.agent.id, req.params.sid);
      if (session === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const caller = callerFromRequest(req, deps.adminGroup);
      const opened = await deps.streams.open({
        req,
        reply,
        agentId: lookup.agent.id,
        sessionId: session.id,
        // A copy: the stream's principal snapshot is a TermPrincipal
        // (mutable groups) while the access helper projects readonly ones.
        principal: { sub: caller.sub, groups: [...caller.groups], admin: caller.admin },
        after: after.value,
      });
      if (!opened.ok) {
        return reply.code(opened.status).send(opened.body);
      }
      // The stream owns the reply now (hijacked); never send after open.
      return;
    },
  );

  // 5. Send a user message — owner/shared only; 202 `{ sessionId, seq }`.
  app.post<{ Params: { id: string; sid: string }; Body: unknown }>(
    '/api/agents/:id/sessions/:sid/messages',
    {
      errorHandler: sessionRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const parsed = parseSessionMessageBody(req.body);
      if (!parsed.ok) {
        return reply.code(parsed.status).send(parsed.body);
      }
      const result = await service.message({
        agent: lookup.agent,
        sessionId: req.params.sid,
        text: parsed.value.text,
        author: { sub: req.user.sub, name: req.user.username },
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      auditWrite(req, AUDIT_EVENTS.sessionMessage, {
        agentId: lookup.agent.id,
        sessionId: req.params.sid,
        textBytes: result.value.textBytes,
      });
      return reply.code(202).send({ sessionId: req.params.sid, seq: result.value.seq });
    },
  );

  // 6. Cancel the current turn — owner/shared only; 202 `{ sessionId }`.
  app.post<{ Params: { id: string; sid: string }; Body: unknown }>(
    '/api/agents/:id/sessions/:sid/cancel',
    {
      errorHandler: sessionRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const result = await service.cancel({
        agent: lookup.agent,
        sessionId: req.params.sid,
        createdBy: req.user.sub,
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      auditWrite(req, AUDIT_EVENTS.sessionCancel, {
        agentId: lookup.agent.id,
        sessionId: req.params.sid,
      });
      return reply.code(202).send({ sessionId: req.params.sid });
    },
  );

  // 7. Decide a pending permission request — owner/shared only (D-F: an
  //    administrator who is not the owner gets `403 admin_metadata_only`;
  //    a decision requires reading what the harness asked, which the content
  //    routes already refuse admins). One accepted decision → one `decided`
  //    event, one `permission_decision` command, one audit line; the commit
  //    is the durable fact, so the answer is always `200` (delivery rides
  //    the outbox id and does not gate the status).
  app.post<{ Params: { id: string; sid: string; requestId: string }; Body: unknown }>(
    '/api/agents/:id/sessions/:sid/permissions/:requestId',
    {
      errorHandler: sessionRouteErrorHandler,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (lookup.role === 'admin') {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const parsed = parsePermissionDecisionBody(req.body);
      if (!parsed.ok) {
        return reply.code(parsed.status).send(parsed.body);
      }
      const session = await service.get(lookup.agent.id, req.params.sid);
      if (session === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const requestId = req.params.requestId;
      if (requestId.length === 0 || requestId.length > PERMISSION_REQUEST_ID_MAX_LENGTH) {
        // Never reaches SQL. The empty case is unreachable through Fastify;
        // the bound keeps an opaque host id out of the statement.
        return reply.code(404).send(PERMISSION_REQUEST_NOT_FOUND);
      }
      const result = await permissions.decide({
        agentId: lookup.agent.id,
        sessionId: req.params.sid,
        requestId,
        option: parsed.value.decision,
        decidedBy: req.user.sub,
        decidedByName: req.user.username,
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      auditWrite(req, AUDIT_EVENTS.sessionPermission, {
        agentId: lookup.agent.id,
        sessionId: req.params.sid,
        requestId,
        option: parsed.value.decision,
      });
      return reply.code(200).send({
        requestId,
        option: parsed.value.decision,
        seq: result.value.seq,
      });
    },
  );

  // #355 — graceful shutdown: close every open stream (final `revoked` frame,
  // reason `shutdown`) before `app.close()` waits on connections. The sync
  // preClose form is the `term/term.ts:322` caveat (no `done` argument).
  app.addHook('preClose', () => {
    deps.streams.closeAll('shutdown');
  });
}
