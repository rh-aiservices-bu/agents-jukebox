import type { AuthInfoResponse, CurrentUserResponse } from '@agents-jukebox/shared';
import { vi } from 'vitest';
import type { AuthContextValue } from '../contexts/AuthContext';
import type { StubReply } from './api';

export const ME_USER: CurrentUserResponse = {
  sub: 'user-1',
  username: 'alice',
  groups: ['team-a'],
  roles: [],
  authMode: 'oauth',
  expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
};

export const ME_ADMIN: CurrentUserResponse = {
  ...ME_USER,
  sub: 'admin-1',
  username: 'carol',
  groups: ['agents-jukebox-admins'],
  roles: ['admin'],
};

export const AUTH_INFO: AuthInfoResponse = { mode: 'oauth', oauthLoginUrl: '/api/auth/login' };

export function authenticatedApi(
  user: CurrentUserResponse = ME_USER,
  extra: Record<string, StubReply> = {},
): Record<string, StubReply> {
  return {
    'GET /api/health': { status: 200, body: { status: 'ok' } },
    'GET /api/auth/info': { status: 200, body: AUTH_INFO },
    'GET /api/auth/me': { status: 200, body: user },
    ...extra,
  };
}

export function anonymousApi(extra: Record<string, StubReply> = {}): Record<string, StubReply> {
  return {
    'GET /api/health': { status: 200, body: { status: 'ok' } },
    'GET /api/auth/info': { status: 200, body: AUTH_INFO },
    'GET /api/auth/me': {
      status: 401,
      body: { error: { code: 'unauthenticated', message: 'sign-in required' } },
    },
    ...extra,
  };
}

export function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    status: 'authenticated',
    isLoading: false,
    isAuthenticated: true,
    user: ME_USER,
    isAdmin: false,
    hasRole: (role) => ME_USER.roles.includes(role),
    canLogin: true,
    notice: null,
    login: vi.fn(),
    logout: vi.fn(async () => {}),
    clearNotice: vi.fn(),
    ...overrides,
  };
}
