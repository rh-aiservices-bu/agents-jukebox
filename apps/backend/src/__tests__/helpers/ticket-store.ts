import { randomBytes } from 'node:crypto';

import {
  type TermTicket,
  type TermTicketBinding,
  TICKET_TTL_MS,
  type TicketStore,
} from '../../auth/tickets.js';

interface Entry {
  binding: TermTicketBinding;
  expiresAt: number;
}

/** Async in-memory `TicketStore` with the production TTL and single-use
 * semantics, so the route and raw-socket suites need no PostgreSQL. */
export function createMemoryTicketStore(opts?: {
  now?: () => number;
  ttlMs?: number;
}): TicketStore {
  const now = opts?.now ?? Date.now;
  const ttlMs = opts?.ttlMs ?? TICKET_TTL_MS;
  const tickets = new Map<string, Entry>();
  return {
    async issue(binding) {
      const t = now();
      for (const [key, value] of tickets) {
        if (value.expiresAt <= t) tickets.delete(key);
      }
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = t + ttlMs;
      tickets.set(ticket, { binding, expiresAt });
      return { ticket, expiresAt };
    },
    async consume(ticket) {
      const entry = tickets.get(ticket);
      tickets.delete(ticket);
      if (entry === undefined || entry.expiresAt <= now()) return undefined;
      return { ...entry.binding, expiresAt: entry.expiresAt } satisfies TermTicket;
    },
  };
}

/** Both methods reject with `err`: the mint-503 and the upgrade-401 cases. */
export function createFailingTicketStore(
  err: Error = new Error('ticket store unavailable'),
): TicketStore {
  return {
    async issue() {
      throw err;
    },
    async consume() {
      throw err;
    },
  };
}
