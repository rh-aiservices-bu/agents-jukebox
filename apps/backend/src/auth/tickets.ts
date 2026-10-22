import { randomBytes } from 'node:crypto';

export interface TermTicket {
  sandbox: string;
  sub: string;
  expiresAt: number;
}

export interface TicketStore {
  issue(p: { sandbox: string; sub: string }): { ticket: string; expiresAt: number };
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
    issue(p): { ticket: string; expiresAt: number } {
      purgeExpired();
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = now() + ttlMs;
      tickets.set(ticket, { sandbox: p.sandbox, sub: p.sub, expiresAt });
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
