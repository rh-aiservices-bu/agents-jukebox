import { describe, expect, it, vi } from 'vitest';

import { createTicketStore, hashTermTicket, TICKET_TTL_MS } from '../auth/tickets.js';
import type { Queryable } from '../db/connection.js';
import { deleteExpiredTermTickets } from '../db/stores/term-ticket-store.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const PRINCIPAL = { sub: 'user-1', groups: ['/team-a'], admin: false };
const BINDING = { kind: 'agent' as const, agentId: AGENT_ID, principal: PRINCIPAL };

interface Call {
  text: string;
  params: unknown[];
}

interface StubResult {
  rows: unknown[];
  rowCount?: number | null;
}

/** A `Queryable` that records every statement and answers through `handler`
 * — the unit-level proof of the SQL shape; the DB suite is the production
 * evidence. */
function stubDb(handler: (call: Call) => StubResult): { db: Queryable; calls: Call[] } {
  const calls: Call[] = [];
  const query = vi.fn(async (text: string, params: unknown[] = []): Promise<StubResult> => {
    const call = { text, params };
    calls.push(call);
    return handler(call);
  });
  return { db: { query } as unknown as Queryable, calls };
}

function isPurge(call: Call): boolean {
  return call.text.includes('DELETE FROM term_tickets WHERE expires_at <= now()');
}

function isInsert(call: Call): boolean {
  return call.text.includes('INSERT INTO term_tickets');
}

describe('createTicketStore (#101)', () => {
  it('issue returns a 43-char base64url ticket and stores only its sha256 hash (#101)', async () => {
    const expiresAtRow = new Date(1_700_000_030_000);
    const { db, calls } = stubDb((call) =>
      isInsert(call)
        ? { rows: [{ expires_at: expiresAtRow }], rowCount: 1 }
        : { rows: [], rowCount: 0 },
    );
    const store = createTicketStore({ db });

    const { ticket, expiresAt } = await store.issue(BINDING);

    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const insert = calls.find(isInsert);
    if (insert === undefined) throw new Error('no INSERT issued');
    expect(insert.params[0]).toBe(hashTermTicket(ticket));
    expect(insert.params[0]).toMatch(/^[0-9a-f]{64}$/);
    // The "a DB dump yields no usable ticket" assertion: the plaintext is
    // never a bound parameter.
    expect(insert.params).not.toContain(ticket);
    expect(insert.params[1]).toBe(AGENT_ID);
    expect(JSON.parse(String(insert.params[2]))).toEqual(PRINCIPAL);
    expect(insert.params[3]).toBe(TICKET_TTL_MS / 1000);
    // The reported expiry is the DB clock's row value, not a local clock.
    expect(expiresAt).toBe(expiresAtRow.getTime());
  });

  it('hashTermTicket is sha256-hex of the utf8 ticket and differs per input', () => {
    // Known vector (sha256 of 'abc').
    expect(hashTermTicket('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(hashTermTicket('abc')).not.toBe(hashTermTicket('abd'));
  });

  it('consume is one atomic DELETE … RETURNING and maps the row (#101)', async () => {
    const row = {
      agent_id: AGENT_ID,
      principal: PRINCIPAL,
      expires_at: new Date(1_700_000_030_000),
    };
    const { db, calls } = stubDb(() => ({ rows: [row], rowCount: 1 }));
    const store = createTicketStore({ db });
    const ticket = 'a'.repeat(43);

    const consumed = await store.consume(ticket);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) throw new Error('no statement issued');
    expect(call.text).toContain('DELETE FROM term_tickets');
    expect(call.text).toContain('ticket_hash = $1');
    expect(call.text).toContain('expires_at > now()');
    expect(call.text).toContain('RETURNING agent_id, principal, expires_at');
    expect(call.params).toEqual([hashTermTicket(ticket)]);
    expect(consumed).toEqual({
      kind: 'agent',
      agentId: AGENT_ID,
      principal: PRINCIPAL,
      expiresAt: row.expires_at.getTime(),
    });
  });

  it('consume returns undefined when no row matched', async () => {
    const { db } = stubDb(() => ({ rows: [], rowCount: 0 }));
    const store = createTicketStore({ db });
    await expect(store.consume('b'.repeat(43))).resolves.toBeUndefined();
  });

  it('issue purges expired rows before inserting (#101)', async () => {
    const { db, calls } = stubDb((call) =>
      isInsert(call)
        ? { rows: [{ expires_at: new Date(1_700_000_030_000) }], rowCount: 1 }
        : { rows: [], rowCount: 0 },
    );
    const store = createTicketStore({ db });

    await store.issue(BINDING);

    // Two statements, purge first: the statement-level proof of the table's
    // bound (the 30 s TTL alone bounds nothing).
    expect(calls).toHaveLength(2);
    expect(isPurge(calls[0] as Call)).toBe(true);
    expect(isInsert(calls[1] as Call)).toBe(true);
  });

  it('deleteExpiredTermTickets deletes expired rows and returns rowCount', async () => {
    const { db, calls } = stubDb(() => ({ rows: [], rowCount: 3 }));
    await expect(deleteExpiredTermTickets(db)).resolves.toBe(3);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe('DELETE FROM term_tickets WHERE expires_at <= now()');
  });

  it('a failing purge aborts the issue (no insert, no ticket)', async () => {
    const { db, calls } = stubDb((call) => {
      if (isPurge(call)) throw new Error('purge failed');
      return { rows: [{ expires_at: new Date(1_700_000_030_000) }], rowCount: 1 };
    });
    const store = createTicketStore({ db });

    await expect(store.issue(BINDING)).rejects.toThrow('purge failed');
    expect(calls.filter(isInsert)).toEqual([]);
  });
});
