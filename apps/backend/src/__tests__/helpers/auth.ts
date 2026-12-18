import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type { AuthConfig } from '../../auth/config.js';
import { createOidcClient } from '../../auth/oidc.js';
import type { AuthDeps } from '../../auth/plugin.js';
import type { SessionClaims } from '../../auth/session.js';
import type { AuthStores } from '../../auth/stores.js';
import type { TicketStore } from '../../auth/tickets.js';
import { createFakeIdp, type FakeIdp } from './fake-idp.js';
import { createMemoryTicketStore } from './ticket-store.js';

export const TEST_PUBLIC_URL = 'https://console.test';
export const TEST_ISSUER = 'https://idp.test/realms/agents-jukebox';
export const TEST_CLIENT_ID = 'agents-jukebox-console';
export const TEST_ADMIN_GROUP = '/agents-jukebox-admins';

/** #390 — a 54-char value (>= the 43-char floor), never a production token. */
export const TEST_CHANNEL_SERVICE_TOKEN = 'test-channel-service-token-at-least-43-characters-long';

export const TEST_USER: SessionClaims = {
  sub: 'user-sub',
  username: 'alice',
  email: 'alice@example.com',
  groups: [],
};

export const TEST_ADMIN: SessionClaims = {
  sub: 'admin-sub',
  username: 'admin',
  email: 'admin@example.com',
  groups: [TEST_ADMIN_GROUP],
};

export function testAuthConfig(overrides?: Partial<AuthConfig>): AuthConfig {
  return {
    issuer: TEST_ISSUER,
    clientId: TEST_CLIENT_ID,
    adminGroup: TEST_ADMIN_GROUP,
    sessionSecret: 'test-session-secret-at-least-32-characters-long',
    sessionHours: 8,
    publicUrl: TEST_PUBLIC_URL,
    publicOrigin: TEST_PUBLIC_URL,
    secureCookies: true,
    ...overrides,
  };
}

export function createMemoryAuthStores(opts?: { now?: () => number }): AuthStores {
  const now = opts?.now ?? Date.now;
  const users = new Map<
    string,
    { sub: string; username: string; email?: string; groups: string[] }
  >();
  const states = new Map<string, { codeVerifier: string; nonce: string; expiresAt: number }>();

  return {
    async upsertUser(u) {
      const existing = users.get(u.sub);
      const merged = { ...existing, ...u };
      users.set(u.sub, merged);
      return {
        sub: merged.sub,
        username: merged.username,
        email: merged.email,
        groups: merged.groups,
        lastLoginAt: new Date(now()),
        createdAt: new Date(now()),
      };
    },
    async saveOAuthState(p) {
      // #105 — the row cap is a Postgres-store bound; this per-test double
      // stays unbounded (the DB suite proves the trim).
      states.set(p.state, {
        codeVerifier: p.codeVerifier,
        nonce: p.nonce,
        expiresAt: now() + p.ttlSeconds * 1000,
      });
    },
    async consumeOAuthState(state) {
      const entry = states.get(state);
      states.delete(state);
      if (entry === undefined) return undefined;
      return {
        codeVerifier: entry.codeVerifier,
        nonce: entry.nonce,
        live: entry.expiresAt > now(),
      };
    },
    async deleteExpiredOAuthStates() {
      let count = 0;
      for (const [key, value] of states) {
        if (value.expiresAt <= now()) {
          states.delete(key);
          count += 1;
        }
      }
      return count;
    },
    async deleteExpiredTermTickets() {
      return 0;
    },
  };
}

export interface TestAuthDeps extends AuthDeps {
  idp: FakeIdp;
}

export async function testAuthDeps(overrides?: {
  config?: Partial<AuthConfig>;
  now?: () => number;
  tickets?: TicketStore;
}): Promise<TestAuthDeps> {
  const config = testAuthConfig(overrides?.config);
  const idp = await createFakeIdp({
    issuer: config.issuer,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
  });
  const oidc = createOidcClient(config, { fetch: idp.fetch });
  return {
    config,
    oidc,
    stores: createMemoryAuthStores({ now: overrides?.now }),
    tickets: overrides?.tickets ?? createMemoryTicketStore({ now: overrides?.now }),
    idp,
  };
}

export function sessionHeaders(
  app: FastifyInstance,
  user: SessionClaims = TEST_USER,
): { cookie: string; origin: string } {
  const token = app.jwt.sign(user);
  return { cookie: `__Host-aj_session=${token}`, origin: TEST_PUBLIC_URL };
}

export function withSession(
  app: FastifyInstance,
  user: SessionClaims = TEST_USER,
): (opts: InjectOptions) => Promise<LightMyRequestResponse> {
  const { cookie, origin } = sessionHeaders(app, user);
  return (opts: InjectOptions) =>
    app.inject({
      ...opts,
      headers: { ...opts.headers, cookie, origin },
    });
}
