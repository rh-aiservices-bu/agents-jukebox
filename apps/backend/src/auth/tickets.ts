import { randomBytes } from 'node:crypto';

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

export interface TicketStore {
  issue(binding: TermTicketBinding): { ticket: string; expiresAt: number };
  consume(ticket: string): TermTicket | undefined;
}

const DEFAULT_TTL_MS = 30_000;
// #184 — the in-memory map's bound (evict-oldest; D4). Configurable per
// deployment via TICKET_MAX_ENTRIES (config.ticketMaxEntries).
const DEFAULT_MAX_ENTRIES = 10_000;

export function createTicketStore(opts?: {
  ttlMs?: number;
  now?: () => number;
  maxEntries?: number;
  log?: { warn(obj: unknown, msg: string): void };
}): TicketStore {
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts?.now ?? Date.now;
  // #184 — the optional injected log sink (the networkCeiling provider
  // pattern): default undefined = silent (structural type, no pino import).
  const log = opts?.log;
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const tickets = new Map<string, TermTicket>();

  function purgeExpired(): void {
    const t = now();
    for (const [key, value] of tickets) {
      if (value.expiresAt <= t) {
        tickets.delete(key);
      }
    }
  }

  return {
    issue(binding): { ticket: string; expiresAt: number } {
      purgeExpired();
      // #184 — evict-oldest when the map is full (Map preserves insertion
      // order; its first key is the oldest live ticket). Tickets are
      // single-use with a 30 s TTL, so an eviction costs the victim one
      // re-mint. Dated decision 2026-11-12: evict-oldest, never refuse-new
      // (no mint-route 503 path exists).
      while (tickets.size >= maxEntries) {
        const oldest = tickets.keys().next().value;
        if (oldest === undefined) break;
        tickets.delete(oldest);
        log?.warn(
          { evicted: true },
          'ticket store: max entries reached, evicted the oldest live ticket',
        );
      }
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = now() + ttlMs;
      tickets.set(ticket, { ...binding, expiresAt });
      return { ticket, expiresAt };
    },
    consume(ticket): TermTicket | undefined {
      const value = tickets.get(ticket);
      tickets.delete(ticket); // single use even when expired
      if (value === undefined) {
        return undefined;
      }
      if (value.expiresAt <= now()) {
        return undefined;
      }
      return value;
    },
  };
}
