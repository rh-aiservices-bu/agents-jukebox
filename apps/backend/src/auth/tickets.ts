import { randomBytes } from 'node:crypto';

// #81 (D3): a ticket now binds either to a per-agent terminal (the caller's
// principal snapshot taken at mint, re-checked at upgrade against a fresh
// row — F2) or, legacy, to a bare sandbox name (admin-only until 8.7). The
// discriminated union keeps the two kinds from being confused at the
// upgrade listener (F4).
export interface TermPrincipal {
  sub: string;
  groups: string[];
  admin: boolean;
}

export type TermTicketBinding =
  | { kind: 'agent'; agentId: string; principal: TermPrincipal }
  | { kind: 'sandbox'; sandbox: string; sub: string }; // legacy, admin-only, removed in 8.7

export type TermTicket = TermTicketBinding & { expiresAt: number };

export interface TicketStore {
  issue(binding: TermTicketBinding): { ticket: string; expiresAt: number };
  consume(ticket: string): TermTicket | undefined;
}

const DEFAULT_TTL_MS = 30_000;

export function createTicketStore(opts?: { ttlMs?: number; now?: () => number }): TicketStore {
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const now = opts?.now ?? Date.now;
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
