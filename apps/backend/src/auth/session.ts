import type { AuthRole } from '@agents-jukebox/shared';
import type { AuthConfig } from './config.js';

export const SESSION_COOKIE = 'aj_session';
export const STATE_COOKIE = 'aj_oauth_state';
export const HOST_SESSION_COOKIE = '__Host-aj_session';
export const HOST_STATE_COOKIE = '__Host-aj_oauth_state';

/**
 * #634 — console cookie names vary by transport: when secureCookies is on
 * (https) both use the `__Host-` prefix with `Path=/`/`Secure`/no Domain so
 * a sibling host on the parent domain cannot plant them; when off (plain
 * http) the plain names are used because browsers reject `__Host-` without
 * `Secure`.
 */
export function sessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

export function stateCookieName(secure: boolean): string {
  return secure ? HOST_STATE_COOKIE : STATE_COOKIE;
}

/** Lower-cased console cookie names for case-insensitive comparisons. */
export const CONSOLE_COOKIE_LOWER_SET: ReadonlySet<string> = new Set([
  SESSION_COOKIE.toLowerCase(),
  STATE_COOKIE.toLowerCase(),
  HOST_SESSION_COOKIE.toLowerCase(),
  HOST_STATE_COOKIE.toLowerCase(),
]);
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
  // #364 — present only on a delegated bearer principal: the calling client
  // (`azp`). #390 adds the Telegram channel service principal (the literal
  // `telegram-channel`); a signed session JWT never carries it (routes.ts
  // signs sub/username/email/groups only).
  via?: string;
}

// Both sides are full Keycloak group paths (#196): `/team-a/agents-jukebox-admins`
// (a nested group the caller can mint) and a short `agents-jukebox-admins`
// can never match `/agents-jukebox-admins`, so nested-group spoofing and
// legacy short-name cookies both resolve to "not admin".
// #364 — a delegated bearer caller is NEVER an administrator, whatever groups
// its token carries: `via` is set only by the bearer path of the ONE gate,
// and every admin/role decision funnels through here.
export function isAdmin(claims: SessionClaims, cfg: Pick<AuthConfig, 'adminGroup'>): boolean {
  if (claims.via !== undefined) {
    return false;
  }
  return claims.groups.includes(cfg.adminGroup);
}

export function rolesOf(claims: SessionClaims, cfg: Pick<AuthConfig, 'adminGroup'>): AuthRole[] {
  return isAdmin(claims, cfg) ? ['admin'] : [];
}

// #627 — may this identity use the console at all? Off (no allowedGroups) =
// yes, the pre-#627 behaviour. On = a member of the admin group or of any
// allowed group, compared as exact full paths like isAdmin and group shares
// (a nested `/x/agents-jukebox-users` matches nothing configured). Takes the
// GROUPS, not the claims: a delegated bearer caller (`via` set) is never an
// administrator, but its token's admin-group membership still lets it in.
export function mayUseConsole(
  groups: readonly string[],
  cfg: { adminGroup: string | undefined; allowedGroups?: readonly string[] | undefined },
): boolean {
  const allowed = cfg.allowedGroups;
  if (allowed === undefined) {
    return true;
  }
  return (
    (cfg.adminGroup !== undefined && groups.includes(cfg.adminGroup)) ||
    groups.some((group) => allowed.includes(group))
  );
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: SessionClaims;
    user: SessionClaims & { exp: number; iat: number };
  }
}
