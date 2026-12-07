// #362 — the retention sweep against real PostgreSQL. The CI Test job
// provides `TEST_DATABASE_URL` (the postgres:16 job); locally the suite skips
// when it is unset. Every case builds its own throwaway schema and drops it.
import { randomUUID } from 'node:crypto';
import type { SessionEventDraft } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  appendSessionEvent,
  createAgent,
  createSession,
  deleteSessionContent,
  enqueueOutbox,
  getSessionForAgent,
  insertPermissionRequest,
  listExpiredSessionIds,
  listSessionEvents,
  listSessionsForAgent,
  listUndeliveredOutbox,
  SESSION_CONTENT_DELETE_CHUNK,
  type TransactionalDb,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  bindSessionRetention,
  createRetentionSweeper,
  type RetentionSweeper,
} from '../sessions/index.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

let hostEventCounter = 0;

function messageDraft(sessionId: string, text = 'hello'): SessionEventDraft {
  hostEventCounter += 1;
  return {
    sessionId,
    hostEventId: `retention-host-${hostEventCounter}`,
    type: 'message',
    at: new Date().toISOString(),
    payload: { role: 'user', text, final: true },
  };
}

function sweeperFor(pool: Pool, retentionDays = 90): RetentionSweeper {
  return createRetentionSweeper({
    ...bindSessionRetention(pool),
    retentionDays,
    log: { info: () => undefined, warn: () => undefined },
  });
}

async function age(pool: Pool, sessionId: string, days: number): Promise<void> {
  await pool.query(
    `UPDATE sessions
        SET created_at = now() - make_interval(days => $2::int),
            last_event_at = now() - make_interval(days => $2::int)
      WHERE id = $1`,
    [sessionId, days],
  );
}

async function setup(max = 4): Promise<{ s: TestSchema; pool: Pool; agentId: string }> {
  const s = await createTestSchema();
  const pool = s.createPool(max);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentId = randomUUID();
  await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  return { s, pool, agentId };
}

async function permissionRows(pool: Pool, sessionId: string): Promise<number> {
  const result = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1',
    [sessionId],
  );
  return result.rows[0]?.n ?? -1;
}

describeWithDatabase('session content retention (integration, #362)', () => {
  it('expires content older than the limit, keeps the row and next_seq, clears the title', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, {
        id: sessionId,
        agentId,
        title: 'kept title',
        createdBy: 'alice',
      });
      await appendSessionEvent(pool, messageDraft(sessionId, 'first'));
      await appendSessionEvent(pool, messageDraft(sessionId, 'second'));
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'hi' },
        createdBy: 'alice',
      });
      await insertPermissionRequest(pool, {
        sessionId,
        agentId,
        requestId: 'req-1',
        options: ['allow_once', 'deny'],
        timeoutS: 300,
      });
      await age(pool, sessionId, 100);
      const before = await getSessionForAgent(pool, agentId, sessionId);
      expect(before?.nextSeq).toBe(3);
      expect(await listExpiredSessionIds(pool, 90, 10)).toEqual([sessionId]);

      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(1);

      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored).toBeDefined();
      expect(stored?.contentDeletedAt).not.toBeNull();
      expect(stored?.state).toBe('ended');
      expect(stored?.nextSeq).toBe(3);
      expect(stored?.title).toBe('');
      expect(await listSessionEvents(pool, sessionId)).toEqual([]);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);
      expect(await permissionRows(pool, sessionId)).toBe(0);

      // The row is still listed (ended, empty history): no session delete.
      const listed = await listSessionsForAgent(pool, agentId, 10);
      expect(listed.map((row) => row.id)).toEqual([sessionId]);
      const count = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions');
      expect(count.rows[0]?.n).toBe(1);
      // A second tick finds nothing due.
      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(0);
    } finally {
      await s.drop();
    }
  });

  it('keeps a recent session untouched', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      await appendSessionEvent(pool, messageDraft(sessionId));
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'hi' },
        createdBy: 'alice',
      });
      await insertPermissionRequest(pool, {
        sessionId,
        agentId,
        requestId: 'req-1',
        options: ['deny'],
        timeoutS: 300,
      });

      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(0);
      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).toBeNull();
      expect(stored?.state).toBe('active');
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(1);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toHaveLength(1);
      expect(await permissionRows(pool, sessionId)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('ages a never-used session by created_at', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      await pool.query(
        `UPDATE sessions SET created_at = now() - interval '100 days' WHERE id = $1`,
        [sessionId],
      );

      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(1);
      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored).toBeDefined();
      expect(stored?.contentDeletedAt).not.toBeNull();
      expect(stored?.state).toBe('ended');
      // No events were ever appended: the counter is still at its start.
      expect(stored?.nextSeq).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('retention 0 keeps everything', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      await appendSessionEvent(pool, messageDraft(sessionId));
      await age(pool, sessionId, 10_000);

      await expect(sweeperFor(pool, 0).sweepOnce()).resolves.toBe(0);
      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).toBeNull();
      expect(stored?.state).toBe('active');
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(1);
    } finally {
      await s.drop();
    }
  });

  it('lists candidates oldest-first, by last event or creation time, skipping deleted content', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const olderByEvent = randomUUID();
      const olderByCreation = randomUUID();
      const recent = randomUUID();
      const alreadyDeleted = randomUUID();
      for (const id of [olderByEvent, olderByCreation, recent, alreadyDeleted]) {
        await createSession(pool, { id, agentId, createdBy: 'alice' });
      }
      await appendSessionEvent(pool, messageDraft(olderByEvent));
      await pool.query(
        `UPDATE sessions SET last_event_at = now() - interval '200 days' WHERE id = $1`,
        [olderByEvent],
      );
      await pool.query(
        `UPDATE sessions SET created_at = now() - interval '150 days' WHERE id = $1`,
        [olderByCreation],
      );
      await pool.query(
        `UPDATE sessions SET created_at = now() - interval '300 days' WHERE id = $1`,
        [alreadyDeleted],
      );
      await deleteSessionContent(pool, alreadyDeleted, 90);

      expect(await listExpiredSessionIds(pool, 90, 10)).toEqual([olderByEvent, olderByCreation]);
      // The limit bounds the batch, oldest first.
      expect(await listExpiredSessionIds(pool, 90, 1)).toEqual([olderByEvent]);
    } finally {
      await s.drop();
    }
  });

  it('a message accepted after candidate selection keeps the session content (#362 acceptance fix)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      await appendSessionEvent(pool, messageDraft(sessionId, 'first'));
      await age(pool, sessionId, 100);

      const bound = bindSessionRetention(pool);
      let injected = false;
      const sweeper = createRetentionSweeper({
        stores: {
          ...bound.stores,
          listExpired: async (days, limit, exclude) => {
            const candidates = await bound.stores.listExpired(days, limit, exclude);
            if (!injected) {
              injected = true;
              // Deterministic between the candidate query and the delete: the
              // accepted message commits, so the delete's conditional UPDATE
              // must find the row fresh and keep everything.
              await appendSessionEvent(pool, messageDraft(sessionId, 'late but accepted'));
            }
            return candidates;
          },
        },
        tryLock: bound.tryLock,
        retentionDays: 90,
        log: { info: () => undefined, warn: () => undefined },
      });

      await expect(sweeper.sweepOnce()).resolves.toBe(0);

      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).toBeNull();
      expect(stored?.state).toBe('active');
      expect(stored?.nextSeq).toBe(3);
      const events = await listSessionEvents(pool, sessionId);
      expect(events.map((event) => event.payload)).toEqual([
        { role: 'user', text: 'first', final: true },
        { role: 'user', text: 'late but accepted', final: true },
      ]);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);

      // The same guard applies to a direct store call: the candidate list is
      // an optimization, never an authorization.
      await expect(deleteSessionContent(pool, sessionId, 90)).resolves.toBeUndefined();
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(2);
    } finally {
      await s.drop();
    }
  });

  it('candidate exclusion skips the failed ids (#362 acceptance fix)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const first = randomUUID();
      const second = randomUUID();
      const third = randomUUID();
      for (const id of [first, second, third]) {
        await createSession(pool, { id, agentId, createdBy: 'alice' });
      }
      await age(pool, first, 200);
      await age(pool, second, 150);
      await age(pool, third, 100);

      expect(await listExpiredSessionIds(pool, 90, 10)).toEqual([first, second, third]);
      expect(await listExpiredSessionIds(pool, 90, 10, [first])).toEqual([second, third]);
      expect(await listExpiredSessionIds(pool, 90, 10, [first, second])).toEqual([third]);
    } finally {
      await s.drop();
    }
  });

  it('two concurrent sweepers on two pools expire each session once', async () => {
    const { s, pool, agentId } = await setup();
    const second = s.createPool(4);
    try {
      const sessionA = randomUUID();
      const sessionB = randomUUID();
      for (const id of [sessionA, sessionB]) {
        await createSession(pool, { id, agentId, createdBy: 'alice' });
        await appendSessionEvent(pool, messageDraft(id));
        await age(pool, id, 100);
      }

      const [first, other] = await Promise.all([
        sweeperFor(pool).sweepOnce(),
        sweeperFor(second).sweepOnce(),
      ]);
      expect(first + other).toBe(2);
      for (const id of [sessionA, sessionB]) {
        const stored = await getSessionForAgent(pool, agentId, id);
        expect(stored?.contentDeletedAt).not.toBeNull();
        expect(await listSessionEvents(pool, id)).toEqual([]);
      }

      // Nothing is due afterwards; the timestamps do not move.
      const before = await getSessionForAgent(pool, agentId, sessionA);
      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(0);
      const after = await getSessionForAgent(pool, agentId, sessionA);
      expect(after?.contentDeletedAt).toBe(before?.contentDeletedAt);
    } finally {
      await s.drop();
    }
  });

  it('a second deleteSessionContent is a no-op and keeps the first timestamp', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      await appendSessionEvent(pool, messageDraft(sessionId));
      await age(pool, sessionId, 100);

      await expect(sweeperFor(pool).sweepOnce()).resolves.toBe(1);
      const firstDeleted = await getSessionForAgent(pool, agentId, sessionId);
      await expect(deleteSessionContent(pool, sessionId, 90)).resolves.toBeUndefined();
      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).toBe(firstDeleted?.contentDeletedAt);
    } finally {
      await s.drop();
    }
  });

  it('deletes a large history in bounded chunks inside one transaction (#362 review)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const sessionId = randomUUID();
      await createSession(pool, { id: sessionId, agentId, createdBy: 'alice' });
      const total = SESSION_CONTENT_DELETE_CHUNK * 2 + 7;
      // Bulk-seed past the chunk bound in one statement (the fixture's own
      // write path would need thousands of appends).
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
         SELECT $1, g, 'bulk-' || g, 'message',
                '{"role":"user","text":"x","final":true}'::jsonb
           FROM generate_series(1, $2::int) AS g`,
        [sessionId, total],
      );
      await age(pool, sessionId, 100);

      // Count the DELETE statements the store issues through its client: a
      // single giant DELETE (the pre-fix shape) is the bug this pins.
      let eventDeletes = 0;
      const counting = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect();
          const original = client.query.bind(client);
          client.query = (async (...args: unknown[]) => {
            if (typeof args[0] === 'string' && args[0].includes('DELETE FROM session_events')) {
              eventDeletes += 1;
            }
            return (original as (...rest: unknown[]) => Promise<unknown>)(...args);
          }) as typeof client.query;
          return client;
        },
      } as unknown as TransactionalDb;

      await expect(deleteSessionContent(counting, sessionId, 90)).resolves.toBeDefined();
      expect(eventDeletes).toBeGreaterThan(1);
      expect(await listSessionEvents(pool, sessionId)).toEqual([]);
      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).not.toBeNull();
      expect(stored?.state).toBe('ended');
      // The row itself is kept (no session delete, ever).
      expect((await listSessionsForAgent(pool, agentId, 10)).map((row) => row.id)).toEqual([
        sessionId,
      ]);
    } finally {
      await s.drop();
    }
  });
});
