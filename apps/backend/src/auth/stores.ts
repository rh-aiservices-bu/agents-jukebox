import type { Queryable } from '../db/connection.js';
import {
  consumeOAuthState,
  deleteExpiredOAuthStates,
  deleteExpiredTermTickets,
  saveOAuthState,
  type User,
  upsertUser,
} from '../db/index.js';

export interface AuthStores {
  upsertUser(u: { sub: string; username: string; email?: string; groups: string[] }): Promise<User>;
  saveOAuthState(p: {
    state: string;
    codeVerifier: string;
    nonce: string;
    ttlSeconds: number;
    maxRows?: number; // #105 — Postgres store's row cap (tests only)
  }): Promise<void>;
  consumeOAuthState(
    state: string,
  ): Promise<{ codeVerifier: string; nonce: string; live: boolean } | undefined>;
  deleteExpiredOAuthStates(): Promise<number>;
  deleteExpiredTermTickets(): Promise<number>;
}

export function bindAuthStores(db: Queryable): AuthStores {
  return {
    upsertUser: (u) => upsertUser(db, u),
    saveOAuthState: (p) => saveOAuthState(db, p),
    consumeOAuthState: (state) => consumeOAuthState(db, state),
    deleteExpiredOAuthStates: () => deleteExpiredOAuthStates(db),
    deleteExpiredTermTickets: () => deleteExpiredTermTickets(db),
  };
}
