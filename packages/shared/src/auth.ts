// Keycloak login on the console (#74). Types shared between the backend
// auth module (apps/backend/src/auth/) and the frontend Terminal ticket
// flow. No credential material ever flows through these shapes — only
// claims, URLs and fixed error codes (invariant 3).

export type AuthMode = 'oauth';
export type AuthRole = 'admin';

export interface AuthInfoResponse {
  mode: AuthMode;
  oauthLoginUrl: string;
  /** #380 — the Record Store address the SPA links "New agent" to.
   *  Non-secret operator configuration; absent = off. */
  recordStoreUrl?: string;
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
  'group_required',
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

// The callback redirects to `${publicUrl}/?auth_error=<code>` on failure
// (apps/backend/src/auth/routes.ts) — name the query param here so a
// consumer (#75's login UI) reads it from the contract instead of
// hardcoding the string.
export const AUTH_ERROR_QUERY_PARAM = 'auth_error';

// #627 — the classic console's sign-in page posts a refused callback's code on
// this same-origin channel so console-next's popup flow can show the refusal
// (the popup lands on the classic page, which strips the query parameter).
// Other pages under /apps share the origin: a receiver treats a message as
// untrusted input and acts only on the exact `group_required` value.
export const AUTH_ERROR_CHANNEL = 'agents-jukebox:auth-error';
