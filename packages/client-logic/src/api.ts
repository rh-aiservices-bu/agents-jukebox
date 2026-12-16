/**
 * Fetch wrapper (#82, #106 item 1) — every agent API call goes through
 * `apiFetch`/`apiJson` instead of plain `fetch`. A 401 on any call means the
 * session ended mid-use (expiry, logout elsewhere, a DB rebuild); dispatching
 * `auth:unauthorized` lets `AuthContext` end the SPA session the same way its
 * own expiry timer does (sardeenz `services/api.ts:380-386`, ported from
 * axios interceptors to `fetch`). The auth bootstrap (`AuthContext.tsx`) keeps
 * plain `fetch`: an anonymous `/api/auth/me` 401 is the normal unauthenticated
 * path. The per-agent terminal ticket (`lib/agentApi.ts`'s
 * `getAgentTermTicket`, #81) goes through `apiJson` like every other agent
 * route — a 401 there also ends the SPA session.
 */
export const AUTH_UNAUTHORIZED_EVENT = 'auth:unauthorized';
/** #627 — a 403 `group_required` mid-session: the console's allowed-groups
 *  setting now refuses this person. Dispatched for that code only; any other
 *  403 is an ordinary refusal and dispatches nothing. */
export const AUTH_GROUP_REQUIRED_EVENT = 'auth:group-required';
const GROUP_REQUIRED_CODE = 'group_required';

export class ApiError extends Error {
  readonly status: number; // 0 for a network failure
  readonly code: string; // API error.code, or 'network_error' / `http_${status}`
  // #370 — the 422 refusals (`offering_unsupported`, `binding_unresolved`)
  // carry a top-level `requirements` array naming the rule that failed; the
  // from-offering modal renders those names. Other errors carry none.
  readonly requirements: readonly string[];

  /** #375 — carried by the message route's cap refusal (409): the
   *  deploy-time wake wait, so the client bounds its retried start exactly as
   *  it would the 202's waking state. Absent on every other error. */
  readonly wakeTimeoutMs?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    requirements: readonly string[] = [],
    wakeTimeoutMs?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requirements = requirements;
    if (wakeTimeoutMs !== undefined) {
      this.wakeTimeoutMs = wakeTimeoutMs;
    }
  }
}

// Reads the backend's `{ error: { code, message } }` pair into an
// `ApiError`; a non-JSON or malformed body falls back to a fixed
// per-status message. Exported (#379): the XHR upload path parses its own
// `responseText`, and the app keeps ONE body mapping.
export function errorFromJson(status: number, body: unknown): ApiError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = body.error;
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      'message' in error &&
      typeof error.code === 'string' &&
      typeof error.message === 'string'
    ) {
      const requirements =
        'requirements' in body && Array.isArray(body.requirements)
          ? body.requirements.filter((rule): rule is string => typeof rule === 'string')
          : [];
      /** #375 — additive on the cap refusal only. */
      const wait = 'wakeTimeoutMs' in body ? body.wakeTimeoutMs : undefined;
      return new ApiError(
        status,
        error.code,
        error.message,
        requirements,
        typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? wait : undefined,
      );
    }
  }
  return new ApiError(status, `http_${status}`, `The server answered HTTP ${status}.`);
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // non-JSON or missing body — the fixed per-status message
    body = undefined;
  }
  return errorFromJson(res.status, body);
}

/**
 * The session cookie is host-scoped (`SameSite=Lax`), not path-scoped: the
 * console and `/next` share the host, so every API call is same-origin and
 * carries `credentials: 'same-origin'`. A future cross-origin backend mode
 * (e.g. a `VITE_BACKEND_URL`) would silently stop sending the cookie — it
 * needs its own credentialed fetch plus CORS/`SameSite` decisions, never a
 * path-prefix change here.
 */
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'network_error', 'The server could not be reached.');
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT));
  }
  if (!res.ok) {
    const err = await toApiError(res);
    if (res.status === 403 && err.code === GROUP_REQUIRED_CODE) {
      window.dispatchEvent(new CustomEvent(AUTH_GROUP_REQUIRED_EVENT));
    }
    throw err;
  }
  return res;
}

export async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  return (await res.json()) as T;
}

// Content-Type is set ONLY when a body is sent: a DELETE with that header
// and an empty body is a Fastify 400.
export function jsonRequest(method: 'POST' | 'PATCH' | 'PUT', body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}
