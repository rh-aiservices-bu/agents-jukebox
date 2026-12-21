// Session API routes (#355/#356, M23; #362, M24; ADR-016, ADR-011). Eight
// routes under `/api/agents/:id` — list, create, events, stream, messages,
// cancel, the owner-only session DELETE and the permission decision — all
// resolved through the one `loadAgentForUser({ requireOwner: false })` gate.
// The owner and the principals an agent is shared with may list, read
// content, create sessions and send; administrators see metadata only (the
// list, with every `title` blanked), and every content or write route
// answers `403 admin_metadata_only`.
// The session DELETE is the family's one owner-only route
// (`requireOwner: true`): a shared principal gets `403
// agent_owner_required`, a non-owner administrator `403
// admin_metadata_only` (D1 — deleting is identity management, not
// "operable", and administrators stay metadata-only); an administrator who
// owns the agent is `role: 'owner'`. A stranger's probe is the agent gate's
// own `404 agent_not_found`; after the gate, a malformed, unknown or another
// agent's session id is one `404 session_not_found` body (ADR-011: never
// "exists but not yours").
//
// Transport (ADR-016 § D7): server-sent events on a GET plus POST for
// messages/cancel is final; the ticketed-WebSocket fallback on the `/term`
// pattern is noted there and not built. The SSE GET is a safe method, so the
// gate's Origin rule does not apply to it and it performs no writes.
//
// Audit (ADR-015): create/message/cancel/delete/permission each emit exactly
// one event; the lines carry ids, the seq, the text's byte length and the
// chosen option — never the text, the title or the request's description.
//
// #379 — the Files routes: list/download/upload. Bulk content travels over the
// session channel (`sessions/files.ts`); the upload route streams the request
// body slice by slice, so the console never holds a whole file. Uploads land
// in `uploads/`, the agent's products in `outputs/`; a download is always
// `Content-Disposition: attachment` with a generic content type, so an
// agent-authored HTML file is never rendered on the console origin.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Agent, AgentStatus, MemoryRemote } from '@agents-jukebox/shared';
import {
  parseArchiveDir,
  parseMemoryRemoteUrl,
  parseSavePointCommit,
  parseSavePointTag,
  SESSION_FILE_CHUNK_BYTES,
  SESSION_FILE_DIRS,
  type SessionFileDir,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ADMIN_METADATA_ONLY,
  AGENT_NOT_RUNNING,
  type AgentCaller,
  type AgentErrorBody,
  agentError,
  callerFromRequest,
  contentDeniedFor,
  INVALID_BODY,
  type LoadAgentForUser,
  RATE_LIMIT_BODY,
  routeErrorHandlerFor,
} from '../agents/access.js';
import type { PvcHealOutcome } from '../agents/pvc-heal.js';
import type { WakeIntent } from '../agents/runtime.js';
import { parseListLimit } from '../agents/validation.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { LifecycleActor } from '../db/stores/agent-runtime-store.js';
import type { SessionBus } from './bus.js';
import type { FirstTaskStore } from './channel.js';
import {
  contentDisposition,
  FILE_LENGTH_REQUIRED,
  FILE_TOO_LARGE,
  FILE_TRANSFER_FAILED,
  FILES_UNSUPPORTED,
  type FileTransfers,
  fileFailureResponse,
  INVALID_DIR,
  INVALID_FILE_PATH,
  parseDownloadPath,
  parseUploadPath,
  TOO_MANY_FILES,
  uploadedFileNote,
} from './files.js';
import type { MemoryBroker, MemoryBrokerCode } from './memory.js';
import {
  createPermissionDecision,
  PERMISSION_REQUEST_ID_MAX_LENGTH,
  PERMISSION_REQUEST_NOT_FOUND,
  parsePermissionDecisionBody,
  type SessionPermissionStore,
} from './permissions.js';
import type { ChannelRegistry } from './registry.js';
import {
  canonicalSessionId,
  createSessionService,
  parseAfterValue,
  parseSessionCreateBody,
  parseSessionMessageBody,
  SESSION_ENDED,
  SESSION_NOT_FOUND,
  type SessionApiStores,
  type SessionService,
  toSessionSummary,
} from './service.js';
import type { SessionStreams } from './stream.js';

export interface SessionRouteDeps {
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  /** #375 — the durable projection (runtime.projectionOf). */
  projectionOf(agentId: string): Promise<AgentStatus | undefined>;
  /** #375 — the wake intent (runtime.requestWake); `wrote` is the transition
   *  the one `session.message` line's marker records. */
  wakeAgent(agent: Agent, actor: LifecycleActor): Promise<WakeIntent | undefined>;
  /** #375 — the start route's #180 PVC self-heal (healAgentPvc), bound in
   *  app.ts with the agent volumes + catalog reader. */
  healAgentPvc?: (agent: Agent) => Promise<PvcHealOutcome>;
  /** #375 — the owner's running cap, bound in app.ts when quotas exist. */
  checkWakeCap?: (agent: Agent, caller: AgentCaller) => Promise<AgentErrorBody | undefined>;
  /** #375 — SESSION_WAKE_TIMEOUT_S × 1000. */
  wakeTimeoutMs: number;
  api: SessionApiStores;
  bus: SessionBus;
  channels: Pick<ChannelRegistry, 'has' | 'send' | 'canExecute' | 'requestDrain'>;
  streams: SessionStreams;
  /** #356 — the permission state row's bound store (decision route). */
  permissions: SessionPermissionStore;
  /** #379 — the file transfer broker (one process-wide instance). Required:
   *  a forgotten production wiring is a compile error, the `permissions`
   *  precedent. */
  files: FileTransfers;
  /** #381 — the save-point/memory broker. Absent = the routes answer
   *  `409 memory_unsupported` (DB-free test apps and pre-#381 deployments). */
  memory?: MemoryBroker;
  /** #381 — the one-row memory remote store, bound to the pool in app.ts. */
  memoryRemote?: {
    get(agentId: string): Promise<MemoryRemote | undefined>;
    set(
      agentId: string,
      input: { url: string; credentialName: string | null },
    ): Promise<MemoryRemote>;
    clear(agentId: string): Promise<void>;
    record(agentId: string, outcome: { at: Date; errorCode: string | null }): Promise<void>;
  };
  /** #381 — the bounded in-memory relay the credential create route fills. */
  credentialValue?: (agentId: string, name: string) => string | undefined;
  /** #514 — recompose + live-apply the agent's policy after the remote
   *  changes, so a running agent's push endpoint (git's HTTPS helper, the
   *  named host only) is allowed without a recreate. Absent = DB-free test
   *  apps; a failure only warns (the row is saved and the next recreate
   *  composes the rule). */
  applyMemoryRemotePolicy?: (agentId: string) => Promise<void>;
  /** #369 r6 — the readiness-recovery delivery attempt (live executable
   *  channel only). Absent = no attempt (test apps). */
  firstTasks?: FirstTaskStore;
  isSetupReady?: (agentId: string) => Promise<boolean>;
  firstTaskAgent?: (agentId: string) => Promise<{ id: string; name: string } | undefined>;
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

/** #379 — the files routes' handler. Same 429 recognition as the session
 *  handler; a 5xx line carries the agent id and a fixed code only, NEVER
 *  `err.message` (a filesystem or URL error message can embed a path). */
function filesRouteErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply): void {
  if (err.statusCode === 429 && 'error' in err && err.error !== undefined) {
    reply.code(429).send(RATE_LIMIT_BODY);
    return;
  }
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    reply.code(err.statusCode).send(INVALID_BODY);
    return;
  }
  let agentId: string | undefined;
  if (typeof req.params === 'object' && req.params !== null && 'id' in req.params) {
    agentId = typeof req.params.id === 'string' ? req.params.id : undefined;
  }
  req.log.error({ agentId, code: 'file_route_failed' }, 'files route failed');
  reply.code(500).send(agentError('internal', 'internal error'));
}

export function registerSessionRoutes(
  app: FastifyInstance,
  deps: SessionRouteDeps,
): SessionService {
  const service = createSessionService({
    stores: deps.api,
    bus: deps.bus,
    channels: deps.channels,
    projectionOf: deps.projectionOf,
    wakeAgent: deps.wakeAgent,
    ...(deps.healAgentPvc === undefined ? {} : { healAgentPvc: deps.healAgentPvc }),
    ...(deps.checkWakeCap === undefined ? {} : { checkWakeCap: deps.checkWakeCap }),
    wakeTimeoutMs: deps.wakeTimeoutMs,
    log: app.log,
    ...(deps.firstTasks === undefined ? {} : { firstTasks: deps.firstTasks }),
    ...(deps.isSetupReady === undefined ? {} : { isSetupReady: deps.isSetupReady }),
    ...(deps.firstTaskAgent === undefined ? {} : { firstTaskAgent: deps.firstTaskAgent }),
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
      return reply.code(200).send({
        sessions: rows.map((row) =>
          toSessionSummary(row, { redactTitle: lookup.role === 'admin' }),
        ),
      });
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
      if (contentDeniedFor(lookup.role)) {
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
      if (contentDeniedFor(lookup.role)) {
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
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const result = await service.events({
        agentId: lookup.agent.id,
        sessionId,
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
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const after = parseAfterValue(req.headers['last-event-id'] ?? req.query.after);
      if (!after.ok) {
        return reply.code(after.status).send(after.body);
      }
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const session = await service.get(lookup.agent.id, sessionId);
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

  // 5. Send a user message — owner/shared only; wakes a stopped agent.
  //    202 `{ sessionId, seq, agentStatus, wakeTimeoutMs? }`; the cap
  //    refusal keeps the message (event + undelivered prompt committed).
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
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const parsed = parseSessionMessageBody(req.body);
      if (!parsed.ok) {
        return reply.code(parsed.status).send(parsed.body);
      }
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const caller = callerFromRequest(req, deps.adminGroup);
      const result = await service.message({
        agent: lookup.agent,
        sessionId,
        text: parsed.value.text,
        author: { sub: req.user.sub, name: req.user.username },
        caller,
      });
      // #375 — one line for the whole message: `woke` marks the lifecycle
      // intent this message committed, so the wake never needs its own
      // `agent.start` event. The actor is the sender, bound by the gate.
      const auditMessage = (textBytes: number, woke = false): void =>
        auditWrite(req, AUDIT_EVENTS.sessionMessage, {
          agentId: lookup.agent.id,
          sessionId,
          textBytes,
          ...(woke ? { woke: true } : {}),
        });
      if (!result.ok) {
        // D4 — the cap refusal still committed the event + prompt. #375 fix —
        // the refusal also carries the deploy-time wake wait, so the client's
        // Retry (a start) is bounded exactly like the 202's waking state even
        // when the gateway never answers: the message stays queued, the UI
        // still ends in the failure state with Retry.
        if (result.committed !== undefined) {
          auditMessage(result.committed.textBytes);
          return reply
            .code(result.status)
            .send({ ...result.body, wakeTimeoutMs: deps.wakeTimeoutMs });
        }
        return reply.code(result.status).send(result.body);
      }
      auditMessage(result.value.textBytes, result.value.woke === true);
      return reply.code(202).send({
        sessionId,
        seq: result.value.seq,
        agentStatus: result.value.agentStatus,
        ...(result.value.wakeTimeoutMs !== undefined
          ? { wakeTimeoutMs: result.value.wakeTimeoutMs }
          : {}),
      });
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
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const result = await service.cancel({
        agent: lookup.agent,
        sessionId,
        createdBy: req.user.sub,
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      auditWrite(req, AUDIT_EVENTS.sessionCancel, {
        agentId: lookup.agent.id,
        sessionId,
      });
      return reply.code(202).send({ sessionId });
    },
  );

  // 7. Owner delete — one row, cascade, 204 (#362, D1). The gate runs first
  //    with `requireOwner: true` (shared principals get
  //    `agent_owner_required`, strangers the gate's `agent_not_found`); a
  //    non-owner administrator is then refused `admin_metadata_only` because
  //    the generic helper lets `role: 'admin'` through and this family does
  //    not. Deleting is unconditional (no age recheck — the deliberate
  //    difference from retention). The row is gone synchronously, so the
  //    status is 204 (the family's 202 writes are "accepted, delivery
  //    later"); exactly one audit line, after the commit and before the
  //    response; no audit on any refusal.
  app.delete<{ Params: { id: string; sid: string } }>(
    '/api/agents/:id/sessions/:sid',
    {
      errorHandler: sessionRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      // #362 — the stored row and every revocation key use the canonical
      // spelling: PostgreSQL accepts an upper-case UUID but returns the
      // lower-case standard form, while `closeSession` matches by equality.
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const result = await service.delete({
        agentId: lookup.agent.id,
        sessionId,
      });
      if (!result.ok) {
        return reply.code(result.status).send(result.body);
      }
      // Every open stream for this session gets the final `revoked` frame and
      // a terminal close (never `closeAll`: the agent's other sessions stay).
      deps.streams.closeSession(lookup.agent.id, sessionId);
      // #362 — the host is told the session is terminal, so it drops that
      // session's unacknowledged journal events and never replays them. A
      // channel that is down at delete time learns the same from the
      // per-session `revoked` answer to its next replay (channel.ts).
      try {
        deps.channels.send(lookup.agent.id, {
          type: 'revoked',
          sessionId,
          reason: 'session_deleted',
        });
      } catch (err) {
        req.log.warn(
          { agentId: lookup.agent.id, code: (err as NodeJS.ErrnoException).code ?? null },
          'session revoke delivery failed',
        );
      }
      auditWrite(req, AUDIT_EVENTS.sessionDelete, {
        agentId: lookup.agent.id,
        sessionId,
      });
      return reply.code(204).send();
    },
  );

  // 8. Decide a pending permission request — owner/shared only (D-F: an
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
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const parsed = parsePermissionDecisionBody(req.body);
      if (!parsed.ok) {
        return reply.code(parsed.status).send(parsed.body);
      }
      const sessionId = canonicalSessionId(req.params.sid);
      if (sessionId === undefined) {
        return reply.code(404).send(SESSION_NOT_FOUND);
      }
      const session = await service.get(lookup.agent.id, sessionId);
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
        sessionId,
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
        sessionId,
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

  const MEMORY_UNSUPPORTED: AgentErrorBody = agentError(
    'memory_unsupported',
    'this agent\u2019s image has no save points; recreate the agent',
  );
  const INVALID_ARCHIVE_DIR: AgentErrorBody = agentError(
    'invalid_dir',
    'dir must be a safe directory under the agent home',
  );

  // 8b. #381 — save points and the memory remote. The owner writes; shared
  // principals read the list; administrators see the list only (metadata) and
  // every other route answers `403 admin_metadata_only`. A stranger gets the
  // agent gate's 404. The URL is owner content and is never audited or logged;
  // the push credential value rides one frame and is never echoed.
  const memoryFailure = (code: MemoryBrokerCode): { status: number; body: AgentErrorBody } => {
    if (code === 'invalid_commit' || code === 'invalid_tag') {
      return { status: 400, body: agentError(code, 'the save point parameter is not valid') };
    }
    if (
      code === 'unknown_commit' ||
      code === 'unknown_tag' ||
      code === 'tag_exists' ||
      code === 'no_remote' ||
      code === 'credential_unavailable' ||
      code === 'busy' ||
      code === 'agent_not_running'
    ) {
      return { status: 409, body: agentError(code, 'the save point operation did not run') };
    }
    if (code === 'unsupported') {
      return { status: 409, body: MEMORY_UNSUPPORTED };
    }
    return { status: 502, body: agentError(code, 'the agent could not complete the operation') };
  };

  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/save-points',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #581 — a save point carries file counts and the owner's own tags:
      // content, so the non-owner administrator is refused like every other
      // content read.
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      if (!deps.channels.has(agentId)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const memory = deps.memory;
      if (memory === undefined || !memory.isSupported(agentId)) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      const result = await memory.list(agentId);
      if (!result.ok) {
        const mapped = memoryFailure(result.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      return reply.code(200).send({
        savePoints: result.value.savePoints,
        memory: memory.status(agentId),
      });
    },
  );

  app.post<{ Params: { id: string; commit: string } }>(
    '/api/agents/:id/save-points/:commit/revert',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      const commit = parseSavePointCommit(req.params.commit);
      if (commit === undefined) {
        return reply.code(400).send(agentError('invalid_commit', 'the commit id is not valid'));
      }
      if (!deps.channels.has(agentId)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const memory = deps.memory;
      if (memory === undefined || !memory.isSupported(agentId)) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      const result = await memory.revert(agentId, commit);
      if (!result.ok) {
        const mapped = memoryFailure(result.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      auditWrite(req, AUDIT_EVENTS.savePointRevert, {
        agentId,
        commit: commit.slice(0, 12),
        outcome: 'reverted',
      });
      return reply.code(200).send({
        commit: result.value.commit,
        ...(result.value.savePoint === undefined ? {} : { savePoint: result.value.savePoint }),
      });
    },
  );

  app.post<{ Params: { id: string; commit: string }; Body: unknown }>(
    '/api/agents/:id/save-points/:commit/tag',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      const commit = parseSavePointCommit(req.params.commit);
      if (commit === undefined) {
        return reply.code(400).send(agentError('invalid_commit', 'the commit id is not valid'));
      }
      const body = req.body;
      const name =
        typeof body === 'object' && body !== null && 'name' in body
          ? parseSavePointTag((body as { name?: unknown }).name)
          : undefined;
      if (name === undefined) {
        return reply.code(400).send(agentError('invalid_tag', 'the tag is not valid'));
      }
      if (!deps.channels.has(agentId)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const memory = deps.memory;
      if (memory === undefined || !memory.isSupported(agentId)) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      const result = await memory.tag(agentId, commit, name);
      if (!result.ok) {
        const mapped = memoryFailure(result.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      auditWrite(req, AUDIT_EVENTS.savePointTag, {
        agentId,
        commit: commit.slice(0, 12),
        tag: name,
        outcome: 'tagged',
      });
      return reply.code(200).send({ commit: result.value.commit, tag: result.value.tag });
    },
  );

  /** #514 — a failed live apply never fails the PUT (the row is durable and
   *  the next recreate converges); the cause is logged once, sanitized. */
  const applyMemoryPolicy = async (agentId: string): Promise<void> => {
    if (deps.applyMemoryRemotePolicy === undefined) {
      return;
    }
    try {
      await deps.applyMemoryRemotePolicy(agentId);
    } catch {
      app.log.warn(
        { agentId },
        'memory remote: live policy apply failed; the next recreate converges',
      );
    }
  };

  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/memory-remote',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const store = deps.memoryRemote;
      if (store === undefined) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      const row = await store.get(lookup.agent.id);
      return reply
        .code(200)
        .send(row ?? { url: null, credentialName: null, lastPushAt: null, lastErrorCode: null });
    },
  );

  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/memory-remote',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      const body = req.body;
      if (typeof body !== 'object' || body === null || !('url' in body)) {
        return reply.code(400).send(INVALID_BODY);
      }
      const raw = body as { url?: unknown; credentialName?: unknown };
      const url = raw.url === null ? null : parseMemoryRemoteUrl(raw.url);
      if (url === undefined) {
        return reply.code(400).send(agentError('invalid_url', 'the remote URL is not valid'));
      }
      const credentialNameRaw = raw.credentialName;
      if (
        credentialNameRaw !== undefined &&
        credentialNameRaw !== null &&
        (typeof credentialNameRaw !== 'string' ||
          credentialNameRaw.length === 0 ||
          credentialNameRaw.length > 128)
      ) {
        return reply.code(400).send(INVALID_BODY);
      }
      const credentialName = (credentialNameRaw as string | null | undefined) ?? null;
      const store = deps.memoryRemote;
      if (store === undefined) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      if (url === null) {
        await store.clear(agentId);
        deps.memory?.setRemote(agentId, null);
        await applyMemoryPolicy(agentId);
        auditWrite(req, AUDIT_EVENTS.memoryRemoteSet, {
          agentId,
          haveUrl: false,
          haveCredential: false,
          outcome: 'cleared',
        });
        return reply
          .code(200)
          .send({ url: null, credentialName: null, lastPushAt: null, lastErrorCode: null });
      }
      const saved = await store.set(agentId, { url, credentialName });
      // A live host pushes after every commit; it holds only the URL and the
      // credential NAME (the value is requested frame-by-frame at push time).
      deps.memory?.setRemote(agentId, { url, credentialName });
      await applyMemoryPolicy(agentId);
      auditWrite(req, AUDIT_EVENTS.memoryRemoteSet, {
        agentId,
        haveUrl: true,
        haveCredential: credentialName !== null,
        outcome: 'set',
      });
      return reply.code(200).send(saved);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/memory-remote/push',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      const store = deps.memoryRemote;
      const memory = deps.memory;
      if (store === undefined || memory === undefined) {
        return reply.code(409).send(MEMORY_UNSUPPORTED);
      }
      const row = await store.get(agentId);
      if (row === undefined || row.url === null) {
        return reply.code(409).send(agentError('no_remote', 'no memory remote is configured'));
      }
      if (!deps.channels.has(agentId)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      memory.setRemote(agentId, { url: row.url, credentialName: row.credentialName });
      let credential: string | undefined;
      if (row.credentialName !== null) {
        credential = deps.credentialValue?.(agentId, row.credentialName);
        if (credential === undefined) {
          await store.record(agentId, { at: new Date(), errorCode: 'credential_unavailable' });
          auditWrite(req, AUDIT_EVENTS.memoryRemotePush, {
            agentId,
            haveUrl: true,
            haveCredential: true,
            outcome: 'credential_unavailable',
          });
          return reply
            .code(409)
            .send(agentError('credential_unavailable', 'save the credential again to push'));
        }
      }
      const result = await memory.push(agentId, {
        url: row.url,
        ...(row.credentialName === null ? {} : { credentialName: row.credentialName as string }),
        ...(credential === undefined ? {} : { credential }),
      });
      if (!result.ok) {
        const mapped = memoryFailure(result.code);
        await store.record(agentId, { at: new Date(), errorCode: result.code });
        auditWrite(req, AUDIT_EVENTS.memoryRemotePush, {
          agentId,
          haveUrl: true,
          haveCredential: credential !== undefined,
          outcome: result.code,
        });
        return reply.code(mapped.status).send(mapped.body);
      }
      await store.record(agentId, { at: new Date(), errorCode: null });
      auditWrite(req, AUDIT_EVENTS.memoryRemotePush, {
        agentId,
        haveUrl: true,
        haveCredential: credential !== undefined,
        outcome: 'pushed',
      });
      return reply.code(200).send({ pushed: true });
    },
  );

  // 9-11. #379 — the Files routes. All three resolve the agent through the
  // same gate as the session family and refuse a non-owner administrator
  // (`403 admin_metadata_only`); a stranger gets the gate's `404`. The upload
  // needs an active session of this agent and a live channel that advertises
  // the `files` feature.
  app.get<{ Params: { id: string }; Querystring: { dir?: unknown } }>(
    '/api/agents/:id/files/list',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const dir = req.query.dir;
      if (typeof dir !== 'string' || !(SESSION_FILE_DIRS as readonly string[]).includes(dir)) {
        return reply.code(400).send(INVALID_DIR);
      }
      if (!deps.channels.has(lookup.agent.id)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const result = await deps.files.list(lookup.agent.id, dir as SessionFileDir);
      if (!result.ok) {
        const mapped = fileFailureResponse(result.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      return reply.code(200).send({
        dir,
        entries: result.value.entries,
        truncated: result.value.truncated,
        limits: {
          maxFileBytes: deps.files.limits.maxBytes,
          maxPerRequest: deps.files.limits.maxPerRequest,
        },
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: unknown } }>(
    '/api/agents/:id/files',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const path = parseDownloadPath(req.query.path);
      if (path === undefined) {
        return reply.code(400).send(INVALID_FILE_PATH);
      }
      if (!deps.channels.has(lookup.agent.id)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const started = await deps.files.startDownload(lookup.agent.id, path);
      if (!started.ok) {
        const mapped = fileFailureResponse(started.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      const download = started.value;
      // The reply is claimed: a failure after this point can only destroy the
      // connection (the client sees a truncated download, never a mixture).
      reply.hijack();
      try {
        reply.raw.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': contentDisposition(path.split('/').at(-1) ?? ''),
          'content-length': String(download.bytes),
          'cache-control': 'no-store',
          // The global onSend headers never run for a hijacked reply.
          'x-content-type-options': 'nosniff',
        });
        reply.raw.flushHeaders();
        for await (const chunk of download.chunks) {
          if (!reply.raw.write(chunk)) {
            await once(reply.raw, 'drain');
          }
        }
        reply.raw.end();
      } catch {
        reply.raw.destroy();
      } finally {
        download.close();
      }
      return;
    },
  );

  // #381 — archive export: one directory under the agent home as a tar
  // stream. Owner and shared principals may read it; an administrator is
  // metadata-only. The tar is streamed (never buffered) and the audit line
  // carries the byte count only — never a path.
  app.get<{ Params: { id: string }; Querystring: { dir?: unknown } }>(
    '/api/agents/:id/files/export',
    { errorHandler: filesRouteErrorHandler },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      const agentId = lookup.agent.id;
      const dir = parseArchiveDir(req.query.dir);
      if (dir === undefined) {
        return reply.code(400).send(INVALID_ARCHIVE_DIR);
      }
      if (!deps.channels.has(agentId)) {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      if (!deps.files.supports(agentId)) {
        return reply.code(409).send(FILES_UNSUPPORTED);
      }
      const started = await deps.files.startExport(agentId, dir);
      if (!started.ok) {
        const mapped = fileFailureResponse(started.code);
        return reply.code(mapped.status).send(mapped.body);
      }
      const download = started.value;
      reply.hijack();
      try {
        reply.raw.writeHead(200, {
          'content-type': 'application/x-tar',
          'content-disposition': contentDisposition(`${dir.split('/').at(-1) ?? 'archive'}.tar`),
          'content-length': String(download.bytes),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        reply.raw.flushHeaders();
        let bytes = 0;
        for await (const chunk of download.chunks) {
          bytes += chunk.length;
          if (!reply.raw.write(chunk)) {
            await once(reply.raw, 'drain');
          }
        }
        reply.raw.end();
        auditWrite(req, AUDIT_EVENTS.fileExport, { agentId, bytes });
      } catch {
        reply.raw.destroy();
      } finally {
        download.close();
      }
      return;
    },
  );

  // The raw-body form (A1): one file per request, `application/octet-stream`,
  // `Content-Length` required. The parser hands the raw stream through; the
  // handler slices it (one frame at a time) so the console never buffers the
  // body. Its own encapsulated scope keeps the parser local (the root JSON
  // parser is untouched).
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
      done(null, payload);
    });
    scope.post<{
      Params: { id: string };
      Querystring: { path?: unknown; sessionId?: unknown; count?: unknown };
    }>(
      '/api/agents/:id/files',
      {
        errorHandler: filesRouteErrorHandler,
        config: { rateLimit: { max: deps.files.limits.ratePerMinute, timeWindow: 60_000 } },
      },
      async (req, reply) => {
        const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
        if (!lookup.ok) {
          return reply.code(lookup.status).send(lookup.body);
        }
        if (contentDeniedFor(lookup.role)) {
          return reply.code(403).send(ADMIN_METADATA_ONLY);
        }
        const agentId = lookup.agent.id;
        const path = parseUploadPath(req.query.path);
        if (path === undefined) {
          return reply.code(400).send(INVALID_FILE_PATH);
        }
        const sessionId =
          typeof req.query.sessionId === 'string'
            ? canonicalSessionId(req.query.sessionId)
            : undefined;
        if (sessionId === undefined) {
          return reply.code(404).send(SESSION_NOT_FOUND);
        }
        let count = 1;
        if (req.query.count !== undefined) {
          const raw = req.query.count;
          const parsed =
            typeof raw === 'string' && /^[1-9][0-9]{0,2}$/.test(raw) ? Number(raw) : Number.NaN;
          if (!Number.isInteger(parsed) || parsed > deps.files.limits.maxPerRequest) {
            return reply.code(413).send(TOO_MANY_FILES);
          }
          count = parsed;
        }
        const lengthHeader = req.headers['content-length'];
        const length =
          typeof lengthHeader === 'string' && /^[0-9]+$/.test(lengthHeader)
            ? Number(lengthHeader)
            : Number.NaN;
        if (!Number.isInteger(length) || length < 0) {
          return reply.code(411).send(FILE_LENGTH_REQUIRED);
        }
        if (length > deps.files.limits.maxBytes) {
          return reply.code(413).send(FILE_TOO_LARGE);
        }
        const session = await service.get(agentId, sessionId);
        if (session === undefined) {
          return reply.code(404).send(SESSION_NOT_FOUND);
        }
        if (session.state !== 'active' || session.contentDeletedAt !== null) {
          return reply.code(409).send(SESSION_ENDED);
        }
        if (!deps.channels.has(agentId)) {
          return reply.code(409).send(AGENT_NOT_RUNNING);
        }
        if (!deps.files.supports(agentId)) {
          return reply.code(409).send(FILES_UNSUPPORTED);
        }
        const started = await deps.files.startUpload(agentId, {
          path: `uploads/${path}`,
          bytes: length,
          sessionId,
        });
        if (!started.ok) {
          const mapped = fileFailureResponse(started.code);
          return reply.code(mapped.status).send(mapped.body);
        }
        const upload = started.value;
        const hash = createHash('sha256');
        let received = 0;
        try {
          for await (const chunk of req.raw) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            received += buffer.length;
            if (received > deps.files.limits.maxBytes) {
              upload.abort();
              return reply.code(413).send(FILE_TOO_LARGE);
            }
            hash.update(buffer);
            for (let off = 0; off < buffer.length; off += SESSION_FILE_CHUNK_BYTES) {
              await upload.write(
                buffer.subarray(off, Math.min(off + SESSION_FILE_CHUNK_BYTES, buffer.length)),
              );
            }
          }
          if (received !== length) {
            upload.abort();
            return reply.code(502).send(FILE_TRANSFER_FAILED);
          }
          const sha256 = hash.digest('hex');
          const result = await upload.finish(sha256);
          if (!result.ok) {
            const mapped = fileFailureResponse(result.code);
            return reply.code(mapped.status).send(mapped.body);
          }
          // Exactly one line per committed upload: sizes and counts only —
          // never the path, the name, the digest or the content (invariant 9).
          auditWrite(req, AUDIT_EVENTS.fileUpload, {
            agentId,
            sessionId,
            bytes: received,
            count,
          });
          let notified = true;
          try {
            const note = await service.message({
              agent: lookup.agent,
              sessionId,
              text: uploadedFileNote(`uploads/${path}`, received),
              author: { sub: req.user.sub, name: req.user.username },
              caller: callerFromRequest(req, deps.adminGroup),
            });
            notified = note.ok;
          } catch {
            notified = false;
          }
          if (!notified) {
            req.log.warn({ agentId, code: 'file_notify_failed' }, 'file notification failed');
          }
          return reply.code(201).send({ path, bytes: received, sha256, notified });
        } catch {
          upload.abort();
          return reply.code(502).send(FILE_TRANSFER_FAILED);
        }
      },
    );

    // #381 — archive import: the body is a tar of regular files/directories
    // only. The host parses it into a temp tree, re-walks it and renames it
    // into `dir`; a refused entry writes nothing. Owner only (an archive can
    // replace the agent's memory), admin 403, shared 403.
    scope.post<{ Params: { id: string }; Querystring: { dir?: unknown } }>(
      '/api/agents/:id/files/import',
      {
        errorHandler: filesRouteErrorHandler,
        config: { rateLimit: { max: deps.files.limits.ratePerMinute, timeWindow: 60_000 } },
      },
      async (req, reply) => {
        const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
        if (!lookup.ok) {
          return reply.code(lookup.status).send(lookup.body);
        }
        if (contentDeniedFor(lookup.role)) {
          return reply.code(403).send(ADMIN_METADATA_ONLY);
        }
        const agentId = lookup.agent.id;
        const dir = parseArchiveDir(req.query.dir);
        if (dir === undefined) {
          return reply.code(400).send(INVALID_ARCHIVE_DIR);
        }
        const lengthHeader = req.headers['content-length'];
        const length =
          typeof lengthHeader === 'string' && /^[0-9]+$/.test(lengthHeader)
            ? Number(lengthHeader)
            : Number.NaN;
        if (!Number.isInteger(length) || length < 0) {
          return reply.code(411).send(FILE_LENGTH_REQUIRED);
        }
        if (length > deps.files.limits.maxBytes) {
          return reply.code(413).send(FILE_TOO_LARGE);
        }
        if (!deps.channels.has(agentId)) {
          return reply.code(409).send(AGENT_NOT_RUNNING);
        }
        if (!deps.files.supports(agentId)) {
          return reply.code(409).send(FILES_UNSUPPORTED);
        }
        const started = await deps.files.startImport(agentId, dir, { bytes: length });
        if (!started.ok) {
          const mapped = fileFailureResponse(started.code);
          return reply.code(mapped.status).send(mapped.body);
        }
        const upload = started.value;
        const hash = createHash('sha256');
        let received = 0;
        try {
          for await (const chunk of req.raw) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            received += buffer.length;
            if (received > deps.files.limits.maxBytes) {
              upload.abort();
              return reply.code(413).send(FILE_TOO_LARGE);
            }
            hash.update(buffer);
            for (let off = 0; off < buffer.length; off += SESSION_FILE_CHUNK_BYTES) {
              await upload.write(
                buffer.subarray(off, Math.min(off + SESSION_FILE_CHUNK_BYTES, buffer.length)),
              );
            }
          }
          if (received !== length) {
            upload.abort();
            return reply.code(502).send(FILE_TRANSFER_FAILED);
          }
          const sha256 = hash.digest('hex');
          const result = await upload.finish(sha256);
          if (!result.ok) {
            const mapped = fileFailureResponse(result.code);
            return reply.code(mapped.status).send(mapped.body);
          }
          const bytes = result.bytes ?? received;
          const entries = result.entries ?? 0;
          auditWrite(req, AUDIT_EVENTS.fileImport, { agentId, bytes, entries });
          return reply.code(201).send({ dir, bytes, entries, sha256 });
        } catch {
          upload.abort();
          return reply.code(502).send(FILE_TRANSFER_FAILED);
        }
      },
    );
  });

  // #355 — graceful shutdown: close every open stream (final `revoked` frame,
  // reason `shutdown`) before `app.close()` waits on connections. The sync
  // preClose form is the `term/term.ts:322` caveat (no `done` argument).
  app.addHook('preClose', () => {
    deps.streams.closeAll('shutdown');
  });
  // #369 r6 — the start route and the credential auto-start retry delivery
  // through the same service instance when the setup becomes ready while a
  // host is connected.
  return service;
}
