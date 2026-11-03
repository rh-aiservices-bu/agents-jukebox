// Pending network-request review routes (#111, ADR-012 § Amendment
// 2026-10-22): GET /api/agents/:id/network-requests and POST
// /api/agents/:id/network-requests/:chunkId/{approve,reject}.
//
// Authorized roles: `loadAgentForUser(req, id, { requireOwner: false })`
// FIRST on all three routes — owner, admin and shared principals may read
// and decide (the ADR-012 amendment governs over the issue title); only
// `role === 'admin'` bypasses the ceiling refusal below (invariant 8: the
// backend always re-decides, the UI is never the only gate).
//
// applyNote mapping — one source, `deriveApplyNote()`: derived from #86's
// shipped `NETWORK_POLICY_APPLY` (policy/network.ts) —
// `{ mode: 'live', runningHarnessPicksUp: 'immediately' }` → `'live'`;
// `runningHarnessPicksUp: 'new-connections'` → `'new-connections-only'`;
// `mode: 'restart-required'` or `'not-until-restart'` →
// `'restart-required'`.
//
// Restart semantics (pinned): an approval is a host change under the
// shipped #85/#86 semantics — the gateway merges the rule live (S11 Q4:
// supervisor reload + immediate re-connect success), `agent_config` is
// NOT written, `restartRequired`/the banner is unaffected, `applyNote`
// stays `'live'`.
//
// Review token: backend-only (facade → route), re-read from the gateway at
// decide time, never serialized to a response and never logged (the
// `redact.paths` belt-and-braces in logging.ts + a sentinel test).
import {
  NETWORK_REQUEST_REASON_MAX_LENGTH,
  type NetworkApplyNote,
  type NetworkRequest,
  type NetworkRequestDecisionResponse,
  type NetworkRequestsResponse,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  type DraftChunkView,
  type DraftDecisionResult,
  type DraftPolicyView,
  errorCode,
  type GatewayClient,
  isStaleDraftDecision,
} from '../gateway/client.js';
import { adminCeilingAllows, NETWORK_POLICY_APPLY } from '../policy/network.js';
import {
  type AgentErrorBody,
  agentError,
  callerFromRequest,
  type LoadAgentForUser,
  NETWORK_REQUEST_BLOCKED_BY_POLICY,
  NETWORK_REQUEST_NOT_FOUND,
  NETWORK_REQUEST_STALE,
  NETWORK_REQUESTS_UNAVAILABLE,
} from './access.js';
import type { PendingNetworkRequestCounts } from './network-request-counts.js';
import type { AgentStore } from './store.js';
// AgentRuntimeGateway pattern (runtime.ts): the slice of GatewayClient the
// routes need — tests fake exactly this.
export type DraftPolicyGateway = Pick<
  GatewayClient,
  'getDraftPolicy' | 'approveDraftChunk' | 'rejectDraftChunk'
>;

// The admin ceiling seam: delegates to `adminCeilingAllows`
// (policy/network.ts) — never a second matcher.
export interface NetworkCeiling {
  allows(host: string): boolean;
}

export function createNetworkCeiling(opts: { globalAllow: readonly string[] }): NetworkCeiling {
  return {
    allows: (host) => adminCeilingAllows(opts.globalAllow, host),
  };
}

export interface NetworkRequestRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  drafts: DraftPolicyGateway;
  ceiling: NetworkCeiling;
  counts: PendingNetworkRequestCounts;
}

export function deriveApplyNote(apply: {
  mode: 'live' | 'restart-required';
  runningHarnessPicksUp: 'immediately' | 'new-connections' | 'not-until-restart';
}): NetworkApplyNote {
  if (apply.mode === 'restart-required' || apply.mode === ('not-until-restart' as never)) {
    return 'restart-required';
  }
  if (apply.runningHarnessPicksUp === 'new-connections') {
    return 'new-connections-only';
  }
  return 'live';
}

const APPLY_NOTE: NetworkApplyNote = deriveApplyNote(NETWORK_POLICY_APPLY);

// Cut + ellipsis: the four free-text fields are bounded at 4096 chars on
// the wire (the proto fields are unbounded text; a runaway gateway string
// would otherwise flood the UI card).
function boundText(v: string, max = 4096): string {
  return v.length > max ? `${v.slice(0, max)}…` : v;
}

// Local twin of validation.ts's module-private helpers (validation.ts stays
// untouched; the loop pattern is validation.ts:69-77 — noControlCharactersInRegex
// is why it is a loop).
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

type Validated<T> = { ok: true; value: T } | { ok: false; body: AgentErrorBody };

function parseRejectBody(body: unknown): Validated<string | undefined> {
  if (body === undefined || (isPlainObject(body) && Object.keys(body).length === 0)) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(body)) {
    return {
      ok: false,
      body: agentError('invalid_body', 'request body must be a JSON object'),
    };
  }
  if (!Object.keys(body).every((k) => k === 'reason')) {
    return { ok: false, body: agentError('invalid_body', 'unknown body key') };
  }
  const reason = body.reason;
  if (reason === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof reason !== 'string') {
    return { ok: false, body: agentError('invalid_body', 'reason must be a string') };
  }
  if (hasControlChar(reason)) {
    return {
      ok: false,
      body: agentError('invalid_body', 'reason must not contain control characters'),
    };
  }
  if (reason.length > NETWORK_REQUEST_REASON_MAX_LENGTH) {
    return {
      ok: false,
      body: agentError(
        'invalid_body',
        `reason must be at most ${NETWORK_REQUEST_REASON_MAX_LENGTH} characters`,
      ),
    };
  }
  return { ok: true, value: reason };
}

// Same body for a malformed chunk id and an unknown id — a caller can't
// tell the two apart (ADR-011), and the id never reaches the gateway.
const CHUNK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function projectChunk(chunk: DraftChunkView, ceiling: NetworkCeiling): NetworkRequest {
  const endpoints = chunk.endpoints.map(({ host, port }) => ({ host, port }));
  const blockedHosts = Array.from(
    new Set(endpoints.map((e) => e.host).filter((h) => !ceiling.allows(h))),
  );
  const request: NetworkRequest = {
    chunkId: chunk.chunkId,
    ruleName: chunk.ruleName,
    endpoints,
    binary: chunk.binary,
    origin: chunk.origin,
    stage: chunk.stage,
    rationale: boundText(chunk.rationale),
    securityNotes: boundText(chunk.securityNotes),
    validationResult: boundText(chunk.validationResult),
    applicationError: boundText(chunk.applicationError),
    hitCount: chunk.hitCount,
    firstSeen: chunk.firstSeen,
    lastSeen: chunk.lastSeen,
    blockedHosts,
    blockedByPolicy: blockedHosts.length > 0,
  };
  if (chunk.supersedesChunkId !== '') {
    request.supersedesChunkId = chunk.supersedesChunkId;
  }
  return request;
}

function projectRequests(
  chunks: DraftChunkView[],
  ceiling: NetworkCeiling,
): { requests: NetworkRequest[]; pendingCount: number } {
  const requests = chunks.map((chunk) => projectChunk(chunk, ceiling));
  return { requests, pendingCount: requests.length };
}

// Local twin of agentRouteErrorHandler (routes.ts) with the INVALID_BODY
// fixed body: 4xx → invalid_body, everything else → logged + 500.
function networkRequestRouteErrorHandler(
  err: FastifyError,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    reply
      .code(err.statusCode)
      .send(agentError('invalid_body', 'request body must be a JSON object within the size limit'));
    return;
  }
  req.log.error({ err }, 'network request route failed');
  reply.code(500).send(agentError('internal', 'internal error'));
}

export function registerNetworkRequestRoutes(
  app: FastifyInstance,
  deps: NetworkRequestRouteDeps,
): void {
  const { store, loadAgentForUser, adminGroup, drafts, ceiling, counts } = deps;

  // 1. List — the pending set for one agent. A vanished sandbox
  // (`not_found`) answers 200 with `sandboxPresent: false` (unprobed on a
  // stopped sandbox → the documented empty behaviour); any other gateway
  // error is a 502 with a warn (a gateway blip is not an app fault; never
  // the token in the log).
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/network-requests',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          const response: NetworkRequestsResponse = {
            requests: [],
            pendingCount: 0,
            sandboxPresent: false,
            applyNote: APPLY_NOTE,
          };
          return reply.code(200).send(response);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network requests: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      const projected = projectRequests(policy.chunks, ceiling);
      const response: NetworkRequestsResponse = {
        ...projected,
        sandboxPresent: true,
        applyNote: APPLY_NOTE,
      };
      return reply.code(200).send(response);
    },
  );

  // 2. Approve — owner/admin/shared may decide (the ADR-012 amendment);
  // only the admin ceiling blocks a non-admin's Approve of a blocked host.
  // Body ignored (`{}`) — the term/ticket precedent.
  app.post<{ Params: { id: string; chunkId: string }; Body: unknown }>(
    '/api/agents/:id/network-requests/:chunkId/approve',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (!CHUNK_ID_PATTERN.test(req.params.chunkId)) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network request approve: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      const chunk = policy.chunks.find((c) => c.chunkId === req.params.chunkId);
      if (chunk === undefined) {
        // Unknown id or already decided — the role check already happened,
        // nothing leaks.
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      // Ceiling (approve only): a non-admin may not approve a host the
      // admin policy blocks. An admin may: the row is recorded and the
      // gateway merges the rule, but #86's ceiling filter keeps the
      // composed rule off the sandbox until the admin policy admits the
      // host — no composition special-case.
      const blockedHosts = Array.from(
        new Set(chunk.endpoints.map((e) => e.host).filter((h) => !ceiling.allows(h))),
      );
      if (lookup.role !== 'admin' && blockedHosts.length > 0) {
        return reply.code(403).send(NETWORK_REQUEST_BLOCKED_BY_POLICY);
      }
      let result: DraftDecisionResult;
      try {
        result = await drafts.approveDraftChunk(
          lookup.agent.sandboxName,
          req.params.chunkId,
          chunk.reviewToken,
        );
      } catch (err) {
        if (isStaleDraftDecision(err)) {
          return reply.code(409).send(NETWORK_REQUEST_STALE);
        }
        req.log.error(
          { agentId: lookup.agent.id, chunkId: req.params.chunkId, code: errorCode(err) },
          'network request approve: gateway decision failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      // Record (after the gateway confirmed — the gateway is the decision
      // authority). A failed record is logged at error and absorbed: the
      // decision already succeeded gateway-side and a retry would 404 (the
      // chunk left the pending set), so success must never turn into an
      // error; the recreate-copy loss is visible in the effective-policy
      // report.
      try {
        await store.recordApprovedNetworkRule({
          agentId: lookup.agent.id,
          chunkId: req.params.chunkId,
          ruleName: chunk.ruleName,
          endpoints: chunk.endpoints.map(({ host, port }) => ({ host, port })),
          binaries: chunk.binaries.length > 0 ? chunk.binaries : [chunk.binary].filter(Boolean),
          approvedBy: callerFromRequest(req, adminGroup).sub,
        });
      } catch (err) {
        req.log.error(
          { agentId: lookup.agent.id, chunkId: req.params.chunkId, err },
          'network request approve: recording the approved rule failed',
        );
      }
      // Response computed locally — remaining chunks (fetched set minus
      // the decided one), no second RPC.
      const remaining = policy.chunks.filter((c) => c.chunkId !== req.params.chunkId);
      const projected = projectRequests(remaining, ceiling);
      const response: NetworkRequestDecisionResponse = {
        ...projected,
        sandboxPresent: true,
        applyNote: APPLY_NOTE,
        decision: 'approved',
        policyVersion: String(result.policyVersion),
        policyHash: result.policyHash,
      };
      counts.invalidate(lookup.agent.id);
      return reply.code(200).send(response);
    },
  );

  // 3. Reject — body `{ reason? }`: unknown keys, control chars or an
  // over-length reason are 400 `invalid_body`; the reason rides the RPC.
  app.post<{ Params: { id: string; chunkId: string }; Body: unknown }>(
    '/api/agents/:id/network-requests/:chunkId/reject',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseRejectBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      if (!CHUNK_ID_PATTERN.test(req.params.chunkId)) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network request reject: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      const chunk = policy.chunks.find((c) => c.chunkId === req.params.chunkId);
      if (chunk === undefined) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      try {
        await drafts.rejectDraftChunk(lookup.agent.sandboxName, req.params.chunkId, v.value);
      } catch (err) {
        if (isStaleDraftDecision(err)) {
          return reply.code(409).send(NETWORK_REQUEST_STALE);
        }
        req.log.error(
          { agentId: lookup.agent.id, chunkId: req.params.chunkId, code: errorCode(err) },
          'network request reject: gateway decision failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      // Reject writes nothing (no row, no config bump).
      const remaining = policy.chunks.filter((c) => c.chunkId !== req.params.chunkId);
      const projected = projectRequests(remaining, ceiling);
      const response: NetworkRequestDecisionResponse = {
        ...projected,
        sandboxPresent: true,
        applyNote: APPLY_NOTE,
        decision: 'rejected',
        policyVersion: null,
        policyHash: null,
      };
      counts.invalidate(lookup.agent.id);
      return reply.code(200).send(response);
    },
  );
}
