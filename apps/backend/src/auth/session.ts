import type { AuthRole } from '@agents-jukebox/shared';
import type { AuthConfig } from './config.js';

export const SESSION_COOKIE = 'aj_session';
export const STATE_COOKIE = 'aj_oauth_state';
export const SESSION_ISSUER = 'agents-jukebox';
export const SESSION_AUDIENCE = 'agents-jukebox-session';
export const MAX_SESSION_TOKEN_BYTES = 3800;
export const STATE_TTL_SECONDS = 600;
// #105 — hard cap on the login-state table. Every `GET /api/auth/login`
// inserts one row; saveOAuthState trims to this many after the insert,
// keeping the latest-expiring rows (the newest login under the fixed TTL).
// Cross-pod bound for the one replica (#179); the expiry sweep stays.
export const OAUTH_STATE_MAX_ROWS = 1000;

export interface SessionClaims {
  sub: string;
  username: string;
  email?: string;
  // Full Keycloak group paths (`/agents-jukebox-admins`, `/team/devs`) — the
  // mapper writes full paths (full.path=true, #196), so every comparison in
  // the console is an exact path match.
  groups: string[];
}

// Both sides are full Keycloak group paths (#196): `/team-a/agents-jukebox-admins`
// (a nested group the caller can mint) and a short `agents-jukebox-admins`
// can never match `/agents-jukebox-admins`, so nested-group spoofing and
// legacy short-name cookies both resolve to "not admin".
export function isAdmin(claims: SessionClaims, cfg: Pick<AuthConfig, 'adminGroup'>): boolean {
  return claims.groups.includes(cfg.adminGroup);
}

export function rolesOf(claims: SessionClaims, cfg: Pick<AuthConfig, 'adminGroup'>): AuthRole[] {
  return isAdmin(claims, cfg) ? ['admin'] : [];
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: SessionClaims;
    user: SessionClaims & { exp: number; iat: number };
  }
}
