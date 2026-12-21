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
  agentFileDownloadPath,
  agentFileListPath,
  agentFileUploadPath,
  agentSessionCancelPath,
  agentSessionEventsPath,
  agentSessionMessagesPath,
  agentSessionPath,
  agentSessionPermissionPath,
  agentSessionStreamPath,
  agentSessionsPath,
  type FileListResponse,
  type FileUploadResponse,
  type PermissionDecisionRequest,
  type PermissionOption,
  type SessionAcceptedResponse,
  type SessionActionResponse,
  type SessionEventsResponse,
  type SessionFileDir,
  type SessionListResponse,
  type SessionMessageRequest,
  type SessionSummary,
} from '@agents-jukebox/shared';
import { AGENT_GONE_MESSAGE, UNEXPECTED_ERROR_MESSAGE } from './agentApi';
import {
  ApiError,
  AUTH_GROUP_REQUIRED_EVENT,
  AUTH_UNAUTHORIZED_EVENT,
  apiFetch,
  apiJson,
  errorFromJson,
  jsonRequest,
} from './api';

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

// #379 — the Files API. Lists are small JSON; an upload is one raw-body POST
// through the app's ONLY `XMLHttpRequest` (progress events), and a download is
// a same-origin anchor so the browser streams the body to disk.
export function listFiles(agentId: string, dir: SessionFileDir): Promise<FileListResponse> {
  return apiJson<FileListResponse>(agentFileListPath(agentId, dir));
}

/** Same-origin URL for an `<a download>`; `path` is home-relative. */
export function downloadFileUrl(agentId: string, path: string): string {
  return agentFileDownloadPath(agentId, path);
}

export function uploadFile(input: {
  agentId: string;
  /** uploads-relative */
  path: string;
  sessionId: string;
  count: number;
  file: Blob;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<FileUploadResponse> {
  // Executor form (the frontend's ES2022 lib predates `Promise.withResolvers`);
  // an XHR's event callbacks are the resolver owners.
  return new Promise<FileUploadResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(
      'POST',
      agentFileUploadPath(input.agentId, {
        path: input.path,
        sessionId: input.sessionId,
        count: input.count,
      }),
    );
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        input.onProgress?.(event.loaded, event.total);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as FileUploadResponse);
        } catch {
          reject(
            new ApiError(xhr.status, 'invalid_response', 'The server answered an unreadable body.'),
          );
        }
        return;
      }
      if (xhr.status === 401) {
        window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT));
      }
      let body: unknown;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = undefined;
      }
      const err = errorFromJson(xhr.status, body);
      if (xhr.status === 403 && err.code === 'group_required') {
        window.dispatchEvent(new CustomEvent(AUTH_GROUP_REQUIRED_EVENT));
      }
      reject(err);
    };
    xhr.onerror = () =>
      reject(new ApiError(0, 'network_error', 'The server could not be reached.'));
    xhr.onabort = () => reject(new ApiError(0, 'network_error', 'The upload was cancelled.'));
    xhr.send(input.file);
  });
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

// #379 — the Files copy (fixed strings, no submitted value). Exported for the
// panel's pre-checks and the tests.
export const INVALID_FILE_MESSAGE = 'That file is not available.';
export const FILE_TOO_LARGE_MESSAGE = 'That file is larger than this deployment allows.';
export const TOO_MANY_FILES_MESSAGE = 'Too many files in one upload. Choose fewer files.';
export const FILE_TRANSFER_BUSY_MESSAGE =
  'Another file is being transferred. Wait for it to finish.';
export const FILE_TRANSFER_FAILED_MESSAGE = 'The file transfer failed. Try again.';
export const FILE_TRANSFER_TIMEOUT_MESSAGE = 'The agent did not answer in time. Try again.';
export const FILES_UNSUPPORTED_MESSAGE =
  "This agent's image cannot transfer files. Recreate the agent with the current image.";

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
    case 'invalid_file_path':
    case 'file_not_found':
      return INVALID_FILE_MESSAGE;
    case 'file_too_large':
      return FILE_TOO_LARGE_MESSAGE;
    case 'too_many_files':
      return TOO_MANY_FILES_MESSAGE;
    case 'file_transfer_busy':
      return FILE_TRANSFER_BUSY_MESSAGE;
    case 'file_transfer_failed':
      return FILE_TRANSFER_FAILED_MESSAGE;
    case 'file_transfer_timeout':
      return FILE_TRANSFER_TIMEOUT_MESSAGE;
    case 'files_unsupported':
      return FILES_UNSUPPORTED_MESSAGE;
    case 'file_length_required':
      return INVALID_REQUEST_MESSAGE;
    // #94/#375 — the max-running cap: the backend's fixed copy names the
    // limit and the remedy (stop an agent); never re-derive it client-side.
    case 'running_limit_reached':
      return err.message;
    default:
      return err.message;
  }
}
