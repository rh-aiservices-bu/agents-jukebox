/**
 * Typed session API routes (#359, M24) plus the session error mapper.
 * Wire types and path builders come only from `@agents-jukebox/shared`
 * (`sessions.ts`, the ADR-016 § D7 session API) — see
 * `docs/architecture/api.md` § Session API for the route contracts this
 * mirrors. Every call goes through `apiJson`/`jsonRequest` (`./api`), so a
 * 401 still dispatches `auth:unauthorized`; components never call `fetch`.
 *
 * The permission decision route is #360's: `decidePermission` answers one
 * pending approval, and its three error codes are mapped by this module's
 * single session error mapper.
 */
import {
  AGENTS_LIST_MAX,
  agentSessionCancelPath,
  agentSessionEventsPath,
  agentSessionMessagesPath,
  agentSessionPath,
  agentSessionPermissionPath,
  agentSessionStreamPath,
  agentSessionsPath,
  type PermissionDecisionRequest,
  type PermissionOption,
  type SessionAcceptedResponse,
  type SessionActionResponse,
  type SessionEventsResponse,
  type SessionListResponse,
  type SessionMessageRequest,
  type SessionSummary,
} from '@agents-jukebox/shared';
import { AGENT_GONE_MESSAGE, UNEXPECTED_ERROR_MESSAGE } from './agentApi';
import { ApiError, apiFetch, apiJson, jsonRequest } from './api';

// The server's GET cap for both collections and stored events
// (`AGENTS_LIST_MAX`); a backlog page shorter than this is the last one.
export const SESSION_BACKLOG_PAGE_SIZE = AGENTS_LIST_MAX;

// `GET /api/agents/:id/sessions?limit=` — `limit` 1–500, default 500.
export function listSessions(agentId: string, limit?: number): Promise<SessionListResponse> {
  const path = agentSessionsPath(agentId);
  return apiJson<SessionListResponse>(limit === undefined ? path : `${path}?limit=${limit}`);
}

// `POST /api/agents/:id/sessions` — the body is optional; `{}` avoids the
// Fastify empty-body 400 and answers `201 SessionSummary`.
export function createSession(agentId: string): Promise<SessionSummary> {
  return apiJson<SessionSummary>(agentSessionsPath(agentId), jsonRequest('POST', {}));
}

// `GET /api/agents/:id/sessions/:sid/events?after=<seq>&limit=` — stored
// events; pass `nextSeq` back as `after` to continue.
export function listEvents(
  agentId: string,
  sessionId: string,
  after?: number,
  limit?: number,
): Promise<SessionEventsResponse> {
  let path = agentSessionEventsPath(agentId, sessionId, after);
  if (limit !== undefined) {
    path += `${path.includes('?') ? '&' : '?'}limit=${limit}`;
  }
  return apiJson<SessionEventsResponse>(path);
}

// `POST /api/agents/:id/sessions/:sid/messages` — `202 { sessionId, seq,
// agentStatus, wakeTimeoutMs? }`. The user event is stored and published
// before the 202 reaches us.
export function sendMessage(
  agentId: string,
  sessionId: string,
  text: string,
): Promise<SessionAcceptedResponse> {
  const body: SessionMessageRequest = { text };
  return apiJson<SessionAcceptedResponse>(
    agentSessionMessagesPath(agentId, sessionId),
    jsonRequest('POST', body),
  );
}

// `POST /api/agents/:id/sessions/:sid/cancel` — no body (a DELETE-shaped
// bare init; never add `Content-Type` to an empty body), `202 { sessionId }`.
export function cancelTurn(agentId: string, sessionId: string): Promise<SessionActionResponse> {
  return apiJson<SessionActionResponse>(agentSessionCancelPath(agentId, sessionId), {
    method: 'POST',
  });
}

// `POST /api/agents/:id/sessions/:sid/permissions/:requestId` — `{ decision }`
// answers one pending approval; `200 { requestId, option, seq }` after the
// durable commit (delivery rides the outbox and does not gate the status).
// The outcome itself arrives as the stream's `decided` event, so callers never
// render the decision optimistically.
export interface PermissionDecisionResponse {
  requestId: string;
  option: PermissionOption;
  seq: number;
}

export function decidePermission(
  agentId: string,
  sessionId: string,
  requestId: string,
  decision: PermissionOption,
): Promise<PermissionDecisionResponse> {
  const body: PermissionDecisionRequest = { decision };
  return apiJson<PermissionDecisionResponse>(
    agentSessionPermissionPath(agentId, sessionId, requestId),
    jsonRequest('POST', body),
  );
}

// `DELETE /api/agents/:id/sessions/:sid` — owner-only; `204` with an empty
// body (the row is gone synchronously). A bare DELETE init, no
// Content-Type (see `deleteAgent`); `session_not_found` means already gone.
export async function deleteSession(agentId: string, sessionId: string): Promise<void> {
  await apiFetch(agentSessionPath(agentId, sessionId), { method: 'DELETE' });
}

// Same-origin path for the browser's `EventSource`; ids and seq only, never
// message text.
export function sessionStreamUrl(agentId: string, sessionId: string, afterSeq?: number): string {
  return agentSessionStreamPath(agentId, sessionId, afterSeq);
}

// Fixed copy for the mapped codes. Exported for the tests; the copy never
// carries a submitted value (invariant 3).
export const AGENT_NOT_RUNNING_MESSAGE =
  'The agent is not running. Start it, then send your message again.';
export const SESSION_ENDED_MESSAGE = 'This session has ended. Start a new session to keep talking.';
export const SESSION_GONE_MESSAGE = 'This session no longer exists.';
export const ADMIN_METADATA_ONLY_MESSAGE =
  "Only the agent's owner or people it is shared with can read the conversation.";
export const OWNER_REQUIRED_MESSAGE = 'Only the agent owner can do this.';
export const RATE_LIMITED_MESSAGE = 'Too many requests. Wait a moment and try again.';
export const STREAM_LIMIT_MESSAGE =
  'Too many conversations are open for this agent or account. Close another chat and try again.';
export const INVALID_MESSAGE_MESSAGE = 'The message is empty or too long.';
export const INVALID_REQUEST_MESSAGE =
  'The request was not accepted. Reload the page and try again.';
export const RUNTIME_FAILED_MESSAGE = 'The agent runtime could not be reached. Try again.';
export const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Reload the page to sign in.';
export const INVALID_DECISION_MESSAGE = 'That answer is not one this approval request offered.';
export const PERMISSION_GONE_MESSAGE = 'This approval request no longer exists.';
export const PERMISSION_DECIDED_MESSAGE = 'This approval request was already answered.';

// #375 — the waking state's failure copy (fixed strings, no submitted value).
export const WAKE_TIMEOUT_MESSAGE =
  'The agent did not start in time. Your message is saved; retry to start the agent.';
export const WAKE_FAILED_MESSAGE =
  'The agent failed to start. Your message is saved; retry to start it.';

// The session API's single error mapper (the `mapLifecycleError` pattern):
// every documented session code gets fixed copy; a network failure keeps the
// wrapper's own message; any other `ApiError` surfaces the backend's fixed
// message (never a submitted value — invariant 3); a non-`ApiError` is
// unexpected.
export function mapSessionError(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return UNEXPECTED_ERROR_MESSAGE;
  }
  switch (err.code) {
    case 'agent_not_running':
      return AGENT_NOT_RUNNING_MESSAGE;
    case 'session_ended':
      return SESSION_ENDED_MESSAGE;
    case 'session_not_found':
      return SESSION_GONE_MESSAGE;
    case 'agent_not_found':
      return AGENT_GONE_MESSAGE;
    case 'admin_metadata_only':
      return ADMIN_METADATA_ONLY_MESSAGE;
    case 'agent_owner_required':
      return OWNER_REQUIRED_MESSAGE;
    case 'rate_limited':
      return RATE_LIMITED_MESSAGE;
    case 'stream_limit_reached':
      return STREAM_LIMIT_MESSAGE;
    case 'invalid_message':
      return INVALID_MESSAGE_MESSAGE;
    case 'invalid_body':
    case 'invalid_after':
    case 'invalid_limit':
      return INVALID_REQUEST_MESSAGE;
    case 'agent_runtime_failed':
      return RUNTIME_FAILED_MESSAGE;
    case 'unauthenticated':
      return SESSION_EXPIRED_MESSAGE;
    case 'network_error':
      return err.message;
    case 'invalid_decision':
      return INVALID_DECISION_MESSAGE;
    case 'permission_request_not_found':
      return PERMISSION_GONE_MESSAGE;
    case 'permission_already_decided':
      return PERMISSION_DECIDED_MESSAGE;
    // #94/#375 — the max-running cap: the backend's fixed copy names the
    // limit and the remedy (stop an agent); never re-derive it client-side.
    case 'running_limit_reached':
      return err.message;
    default:
      return err.message;
  }
}
