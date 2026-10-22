import type { AuthRole } from '@agents-jukebox/shared';
import type { AuthConfig } from './config.js';

export const SESSION_COOKIE = 'aj_session';
export const STATE_COOKIE = 'aj_oauth_state';
export const SESSION_ISSUER = 'agents-jukebox';
export const SESSION_AUDIENCE = 'agents-jukebox-session';
export const MAX_SESSION_TOKEN_BYTES = 3800;
export const STATE_TTL_SECONDS = 600;

export interface SessionClaims {
  sub: string;
  username: string;
  email?: string;
  groups: string[];
}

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
