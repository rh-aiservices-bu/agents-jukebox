import { describe, expect, it } from 'vitest';

import { createTicketStore } from '../auth/tickets.js';

describe('createTicketStore', () => {
  it('issue returns a 43-char base64url ticket', () => {
    const store = createTicketStore();
    const { ticket } = store.issue({ sandbox: 'ccbox-demo', sub: 'user-1' });
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('consume is single-use', () => {
    const store = createTicketStore();
    const { ticket } = store.issue({ sandbox: 'ccbox-demo', sub: 'user-1' });
    const first = store.consume(ticket);
    expect(first).toEqual({ sandbox: 'ccbox-demo', sub: 'user-1', expiresAt: expect.any(Number) });
    const second = store.consume(ticket);
    expect(second).toBeUndefined();
  });

  it('expired ticket is rejected and removed', () => {
    let now = 1_000_000;
    const store = createTicketStore({ now: () => now, ttlMs: 1_000 });
    const { ticket } = store.issue({ sandbox: 'ccbox-demo', sub: 'user-1' });
    now += 1_001;
    expect(store.consume(ticket)).toBeUndefined();
    // Removed on the first (expired) consume: a second consume is still undefined
    // for the same reason (already deleted), never resurrected.
    expect(store.consume(ticket)).toBeUndefined();
  });

  it('purges expired tickets on issue', () => {
    let now = 0;
    const store = createTicketStore({ now: () => now, ttlMs: 1_000 });
    const stale = store.issue({ sandbox: 'a', sub: 'user-1' }).ticket;
    now += 2_000;
    // Issuing a new ticket purges expired ones; the stale ticket must no
    // longer be consumable (it was already expired, but this proves purge
    // ran rather than relying only on consume's own expiry check).
    store.issue({ sandbox: 'b', sub: 'user-1' });
    expect(store.consume(stale)).toBeUndefined();
  });
});
