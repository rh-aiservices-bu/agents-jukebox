import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { createTicketStore, hashTermTicket } from '../auth/tickets.js';
import type { Queryable } from '../db/connection.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { deleteExpiredTermTickets } from '../db/stores/term-ticket-store.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const PRINCIPAL = { sub: 'user-1', groups: ['/team-a'], admin: false };
const BINDING = { kind: 'agent' as const, agentId: AGENT_ID, principal: PRINCIPAL };

/** Expiry moves only through SQL: the row's clock is the database's, there is
 * no injected `now()` to fake. */
async function expireTicket(db: Queryable, ticket: string): Promise<void> {
  await db.query(
    "UPDATE term_tickets SET expires_at = now() - interval '1 second' WHERE ticket_hash = $1",
    [hashTermTicket(ticket)],
  );
}

describeWithDatabase('term ticket store (integration, #101)', () => {
  it('migration 016 creates term_tickets and its expiry index and re-runs as a no-op (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('016-term-tickets.sql');
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const tables = await pool.query<{ table: string | null; index: string | null }>(
        `SELECT to_regclass('term_tickets')::text AS table,
                to_regclass('term_tickets_expires_at_idx')::text AS index`,
      );
      expect(tables.rows[0]?.table).toBe('term_tickets');
      expect(tables.rows[0]?.index).toBe('term_tickets_expires_at_idx');

      // Additive/re-runnable: the file's own IF NOT EXISTS statements are
      // no-ops on a hand re-run.
      const sql = readFileSync(join(MIGRATIONS_DIR, '016-term-tickets.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('issue → consume round-trips the principal snapshot and is single-use (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const store = createTicketStore({ db: pool });

      const { ticket, expiresAt } = await store.issue(BINDING);
      const consumed = await store.consume(ticket);
      expect(consumed).toEqual({
        kind: 'agent',
        agentId: AGENT_ID,
        principal: PRINCIPAL,
        expiresAt,
      });
      // ~30 s ahead, read from the DB clock.
      expect(expiresAt).toBeGreaterThan(Date.now() + 25_000);
      await expect(store.consume(ticket)).resolves.toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('a ticket minted on instance A is consumed on instance B and burned for A (#101)', async () => {
    const s = await createTestSchema();
    try {
      await runMigrations(s.createPool(), { dir: MIGRATIONS_DIR, log: () => {} });
      // Two pools = two console replicas on the one shared schema.
      const storeA = createTicketStore({ db: s.createPool() });
      const storeB = createTicketStore({ db: s.createPool() });

      const { ticket } = await storeA.issue(BINDING);
      const consumedOnB = await storeB.consume(ticket);
      expect(consumedOnB).toMatchObject({ kind: 'agent', agentId: AGENT_ID });
      await expect(storeA.consume(ticket)).resolves.toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('concurrent consumes on two instances have exactly one winner (#101)', async () => {
    const s = await createTestSchema();
    try {
      await runMigrations(s.createPool(), { dir: MIGRATIONS_DIR, log: () => {} });
      const storeA = createTicketStore({ db: s.createPool() });
      const storeB = createTicketStore({ db: s.createPool() });

      const { ticket } = await storeA.issue(BINDING);
      const results = await Promise.all([storeA.consume(ticket), storeB.consume(ticket)]);
      expect(results.filter((result) => result !== undefined)).toHaveLength(1);
    } finally {
      await s.drop();
    }
  });

  it('an expired ticket is skipped by consume but only removed by the expiry sweep (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const store = createTicketStore({ db: pool });

      const { ticket } = await store.issue(BINDING);
      await expireTicket(pool, ticket);

      await expect(store.consume(ticket)).resolves.toBeUndefined();
      // Consume skipped the row; it did not delete it (an expired row is
      // simply not matched).
      const countBefore = await pool.query<{ n: string }>('SELECT count(*) AS n FROM term_tickets');
      expect(Number(countBefore.rows[0]?.n)).toBe(1);

      await expect(deleteExpiredTermTickets(pool)).resolves.toBe(1);
      const countAfter = await pool.query<{ n: string }>('SELECT count(*) AS n FROM term_tickets');
      expect(Number(countAfter.rows[0]?.n)).toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('issue purges expired rows before inserting, with no login involved (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const store = createTicketStore({ db: pool });

      const stale = await store.issue(BINDING);
      await expireTicket(pool, stale.ticket);

      // The login route is never invoked here: the mint-time purge is what
      // bounds the table (the 30 s TTL alone bounds nothing).
      const fresh = await store.issue(BINDING);

      const rows = await pool.query<{ ticket_hash: string }>(
        'SELECT ticket_hash FROM term_tickets',
      );
      expect(rows.rows.map((row) => row.ticket_hash)).toEqual([hashTermTicket(fresh.ticket)]);
      await expect(store.consume(stale.ticket)).resolves.toBeUndefined();
      await expect(store.consume(fresh.ticket)).resolves.toMatchObject({ agentId: AGENT_ID });
    } finally {
      await s.drop();
    }
  });

  it('the stored ticket_hash is sha256-hex of the ticket, never the ticket (#101)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const store = createTicketStore({ db: pool });

      const { ticket } = await store.issue(BINDING);
      const row = await pool.query<{ ticket_hash: string; agent_id: string }>(
        'SELECT ticket_hash, agent_id FROM term_tickets',
      );
      expect(row.rows[0]?.ticket_hash).not.toBe(ticket);
      expect(row.rows[0]?.ticket_hash).toBe(hashTermTicket(ticket));
      expect(row.rows[0]?.ticket_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.rows[0]?.agent_id).toBe(AGENT_ID);
    } finally {
      await s.drop();
    }
  });
});
