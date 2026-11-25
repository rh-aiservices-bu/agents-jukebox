import { createHash, randomBytes } from 'node:crypto';

import type { Queryable } from '../db/connection.js';
import {
  consumeTermTicket,
  deleteExpiredTermTickets,
  insertTermTicket,
} from '../db/stores/term-ticket-store.js';

// #81 (D3): a ticket binds to one per-agent terminal — the caller's
// principal snapshot taken at mint, re-checked at upgrade against a fresh
// row (F2). The `kind` literal is kept so the ticket shape stays stable
// should a future binding kind appear.
export interface TermPrincipal {
  sub: string;
  groups: string[];
  admin: boolean;
}

export type TermTicketBinding = { kind: 'agent'; agentId: string; principal: TermPrincipal };

export type TermTicket = TermTicketBinding & { expiresAt: number };

/** #101 — the ticket TTL (30 s). Not env-tunable; tests override through the factory. */
export const TICKET_TTL_MS = 30_000;

export interface TicketStore {
  issue(binding: TermTicketBinding): Promise<{ ticket: string; expiresAt: number }>;
  consume(ticket: string): Promise<TermTicket | undefined>;
}

/** sha256(ticket), lowercase hex — the only form the database ever sees. */
export function hashTermTicket(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex');
}

// #101 — tickets live in the shared `term_tickets` table (migration 016), so
// a mint on one pod is consumable on any other and stays single-use under
// concurrency (one atomic `DELETE … RETURNING`). Only `sha256(ticket)` is
// stored, never the ticket (invariant 4); the plaintext leaves this module
// only as the returned ticket string. The row's expiry is the database's
// clock, so the mint response and the row cannot disagree.
export function createTicketStore(opts: { db: Queryable; ttlMs?: number }): TicketStore {
  const { db } = opts;
  const ttlMs = opts.ttlMs ?? TICKET_TTL_MS;
  return {
    async issue(binding) {
      // #101 — the purge is the table's bound: the 30 s TTL plus the mint
      // route's 30/min bucket caps the table at roughly the last 30 s of
      // mints, even when no one ever hits /api/auth/login. It is a plain
      // DELETE before the INSERT (not a transaction): losing a race with
      // another replica's purge is harmless, both remove only expired rows.
      await deleteExpiredTermTickets(db);
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = await insertTermTicket(db, {
        ticketHash: hashTermTicket(ticket),
        agentId: binding.agentId,
        principal: binding.principal,
        ttlSeconds: Math.ceil(ttlMs / 1000),
      });
      return { ticket, expiresAt: expiresAt.getTime() };
    },
    async consume(ticket) {
      const row = await consumeTermTicket(db, hashTermTicket(ticket));
      if (row === undefined) {
        return undefined;
      }
      return {
        kind: 'agent',
        agentId: row.agentId,
        principal: row.principal,
        expiresAt: row.expiresAt.getTime(),
      };
    },
  };
}
