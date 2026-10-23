// Keycloak login on the console (#74). Types shared between the backend
// auth module (apps/backend/src/auth/) and the frontend Terminal ticket
// flow. No credential material ever flows through these shapes — only
// claims, URLs and fixed error codes (invariant 3).

export type AuthMode = 'oauth';
export type AuthRole = 'admin';

export interface AuthInfoResponse {
  mode: AuthMode;
  oauthLoginUrl: string;
}

export interface CurrentUserResponse {
  sub: string;
  username: string;
  email?: string;
  groups: string[];
  roles: AuthRole[];
  authMode: AuthMode;
  expiresAt: string; // ISO
}

export interface LogoutResponse {
  status: 'success';
  endSessionUrl?: string;
}

// Legacy admin-only name-based ticket; removed in 8.7 (#83).
export interface TermTicketRequest {
  sandbox: string;
}

export interface TermTicketResponse {
  ticket: string;
  expiresAt: string;
}

export const AUTH_ERROR_CODES = [
  'idp_unavailable',
  'provider_error',
  'invalid_callback',
  'state_mismatch',
  'state_expired',
  'login_failed',
  'session_too_large',
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

// The callback redirects to `${publicUrl}/?auth_error=<code>` on failure
// (apps/backend/src/auth/routes.ts) — name the query param here so a
// consumer (#75's login UI) reads it from the contract instead of
// hardcoding the string.
export const AUTH_ERROR_QUERY_PARAM = 'auth_error';

// Legacy admin-only name-based ticket route; removed in 8.7 (#83).
export const TERM_TICKET_PATH = '/api/term/ticket';
