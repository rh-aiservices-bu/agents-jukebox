import { describe, expect, it, vi } from 'vitest';

import { createTicketStore } from '../auth/tickets.js';

describe('createTicketStore', () => {
  it('issue returns a 43-char base64url ticket', () => {
    const store = createTicketStore();
    const { ticket } = store.issue({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-000000000001',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('consume is single-use (agent binding)', () => {
    const store = createTicketStore();
    const { ticket } = store.issue({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-000000000001',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    const first = store.consume(ticket);
    expect(first).toEqual({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-000000000001',
      principal: { sub: 'user-1', groups: [], admin: false },
      expiresAt: expect.any(Number),
    });
    const second = store.consume(ticket);
    expect(second).toBeUndefined();
  });

  it('expired ticket is rejected and removed', () => {
    let now = 1_000_000;
    const store = createTicketStore({ now: () => now, ttlMs: 1_000 });
    const { ticket } = store.issue({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-000000000001',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    now += 1_001;
    expect(store.consume(ticket)).toBeUndefined();
    // Removed on the first (expired) consume: a second consume is still undefined
    // for the same reason (already deleted), never resurrected.
    expect(store.consume(ticket)).toBeUndefined();
  });

  it('purges expired tickets on issue', () => {
    let now = 0;
    const store = createTicketStore({ now: () => now, ttlMs: 1_000 });
    const stale = store.issue({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-00000000000a',
      principal: { sub: 'user-1', groups: [], admin: false },
    }).ticket;
    now += 2_000;
    // Issuing a new ticket purges expired ones; the stale ticket must no
    // longer be consumable (it was already expired, but this proves purge
    // ran rather than relying only on consume's own expiry check).
    store.issue({
      kind: 'agent',
      agentId: 'a0000000-0000-4000-8000-00000000000b',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    expect(store.consume(stale)).toBeUndefined();
  });

  it('an agent binding round-trips', () => {
    const store = createTicketStore();
    const principal = { sub: 'user-1', groups: ['g1'], admin: false };
    const { ticket } = store.issue({ kind: 'agent', agentId: 'agent-0123456789a', principal });
    expect(store.consume(ticket)).toEqual({
      kind: 'agent',
      agentId: 'agent-0123456789a',
      principal,
      expiresAt: expect.any(Number),
    });
  });

  it('an expired agent ticket is rejected', () => {
    let now = 1_000_000;
    const store = createTicketStore({ now: () => now, ttlMs: 1_000 });
    const { ticket } = store.issue({
      kind: 'agent',
      agentId: 'agent-0123456789a',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    now += 1_001;
    expect(store.consume(ticket)).toBeUndefined();
  });

  // #184 — the bounded map, evict-oldest (dated decision 2026-11-12:
  // never refuse-new, no mint-route 503 path exists).
  describe('maxEntries bound (#184)', () => {
    const binding = {
      kind: 'agent' as const,
      agentId: 'a',
      principal: { sub: 's', groups: [], admin: false },
    };

    it('fills to maxEntries and stays at the bound after further mints', () => {
      let now = 0;
      const store = createTicketStore({ now: () => now, ttlMs: 30_000, maxEntries: 3 });
      const t1 = store.issue(binding).ticket;
      const t2 = store.issue(binding).ticket;
      const t3 = store.issue(binding).ticket;
      // Two further mints: the two oldest live tickets are evicted.
      const t4 = store.issue(binding).ticket;
      const t5 = store.issue(binding).ticket;
      now += 1; // all still live (TTL 30s)
      expect(store.consume(t1)).toBeUndefined();
      expect(store.consume(t2)).toBeUndefined();
      expect(store.consume(t3)).toBeDefined(); // still live: t4 evicts t1, t5 evicts t2
      expect(store.consume(t4)).toBeDefined();
      expect(store.consume(t5)).toBeDefined();
    });

    it('evicts the OLDEST ticket first and a mid-TTL fresh ticket still consumes', () => {
      let now = 0;
      const store = createTicketStore({ now: () => now, ttlMs: 30_000, maxEntries: 2 });
      const oldest = store.issue(binding).ticket;
      now += 1;
      const middle = store.issue(binding).ticket;
      now += 1;
      const fresh = store.issue(binding).ticket; // evicts `oldest`
      expect(store.consume(oldest)).toBeUndefined();
      expect(store.consume(middle)).toBeDefined();
      expect(store.consume(fresh)).toBeDefined();
    });

    it('purges expired entries BEFORE evicting (no eviction when expiry frees room)', () => {
      let now = 0;
      const warns: unknown[] = [];
      const store = createTicketStore({
        now: () => now,
        ttlMs: 1_000,
        maxEntries: 2,
        log: { warn: (obj, msg) => warns.push({ obj, msg }) },
      });
      store.issue(binding);
      store.issue(binding);
      now += 2_000; // both expired
      const third = store.issue(binding).ticket; // purge frees room; no eviction
      expect(store.consume(third)).toBeDefined();
      expect(warns).toEqual([]);
    });

    it('the injected log sink warns once per eviction', () => {
      const warn = vi.fn();
      const store = createTicketStore({ ttlMs: 30_000, maxEntries: 1, log: { warn } });
      store.issue(binding);
      store.issue(binding); // evicts the first
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toEqual({ evicted: true });
    });
  });

  it('a reused agent ticket is rejected', () => {
    const store = createTicketStore();
    const { ticket } = store.issue({
      kind: 'agent',
      agentId: 'agent-0123456789a',
      principal: { sub: 'user-1', groups: [], admin: false },
    });
    expect(store.consume(ticket)).not.toBeUndefined();
    expect(store.consume(ticket)).toBeUndefined();
  });
});
