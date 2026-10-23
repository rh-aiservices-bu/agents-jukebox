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
 * route — a 401 there also ends the SPA session. Only the legacy name-based
 * ticket (`term/Terminal.tsx`'s plain `fetch(TERM_TICKET_PATH, …)`,
 * admin-only until 8.7, #83) keeps its own 401 banner instead.
 */
export const AUTH_UNAUTHORIZED_EVENT = 'auth:unauthorized';

export class ApiError extends Error {
  readonly status: number; // 0 for a network failure
  readonly code: string; // API error.code, or 'network_error' / `http_${status}`

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

// Same shape as `src/lib/sandboxStore.ts:156-170`'s `errorText`, but returns
// the full `{ code, message }` pair instead of just the message.
async function toApiError(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } | string };
    const error =
      body.error !== undefined && typeof body.error === 'object' && body.error !== null
        ? body.error
        : undefined;
    if (
      error !== undefined &&
      typeof error.code === 'string' &&
      typeof error.message === 'string'
    ) {
      return new ApiError(res.status, error.code, error.message);
    }
  } catch {
    // non-JSON or missing body — fall through to the fixed message
  }
  return new ApiError(res.status, `http_${res.status}`, `The server answered HTTP ${res.status}.`);
}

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
    throw await toApiError(res);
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
