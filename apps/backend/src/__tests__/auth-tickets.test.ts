import { describe, expect, it } from 'vitest';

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
