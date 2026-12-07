import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionCommand, SessionEventDraft } from '@agents-jukebox/shared';
import type { Pool, PoolClient } from 'pg';
import { expect, it } from 'vitest';

import {
  appendSessionEvent,
  appendSessionEventTo,
  appendSessionEventWithEffect,
  appendSessionEventWithOutbox,
  bindHarnessSession,
  createAgent,
  createSession,
  createSessionWithOutbox,
  deleteSession,
  deleteSessionContent,
  enqueueOutbox,
  enqueueOutboxForActiveSession,
  expireDuePermissionRequests,
  getSessionForAgent,
  insertPermissionRequest,
  listSessionEvents,
  listUndeliveredOutbox,
  listUndeliveredOutboxSessions,
  markOutboxDelivered,
  replaceHarnessSession,
  SessionContentDeletedError,
  SessionEndedError,
  SessionNotFoundError,
  setSessionTitleIfEmpty,
  upsertUser,
} from '../db/index.js';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const MIGRATION_FILES = ['018-sessions.sql', '019-session-events.sql', '020-session-outbox.sql'];

let hostEventCounter = 0;

function messageDraft(sessionId: string, text = 'hello'): SessionEventDraft {
  hostEventCounter += 1;
  return {
    sessionId,
    hostEventId: `host-event-${hostEventCounter}`,
    type: 'message',
    at: new Date().toISOString(),
    payload: { role: 'user', text, final: true },
  };
}

/** Poll `pg_stat_activity` until the backend owns a lock wait (the session
 *  row lock); a timeout means the second write never blocked. */
async function waitForLockWait(pool: Pool, pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await pool.query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (state.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the second acceptance never blocked on the session row lock');
}

/** A concurrency test must fail, not hang, when a lock regression reappears.
 *  Real time is the only bound available: the alternative is the suite
 *  timeout, which cannot say which side stalled. Executor form because the
 *  repo's ES2022 lib predates `Promise.withResolvers`. */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let rejectTimeout: (reason: Error) => void = () => undefined;
  const timeout = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => rejectTimeout(new Error(`${what} did not finish: deadlock`)), ms);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function withAgentDb(
  fn: (pool: Pool, agentId: string, sessionId: string) => Promise<void>,
  max = 4,
): Promise<void> {
  const s = await createTestSchema();
  try {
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
    const session = await createSession(pool, {
      id: randomUUID(),
      agentId,
      title: 'test session',
      createdBy: 'alice',
    });
    await fn(pool, agentId, session.id);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('session stores (integration, #351)', () => {
  it('migrations 018-020 apply from a bare schema, re-run as no-ops, and are idempotent by hand', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      for (const file of MIGRATION_FILES) {
        expect(first.applied).toContain(file);
      }
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const tables = await pool.query<{
        sessions: string | null;
        events: string | null;
        outbox: string | null;
      }>(
        `SELECT to_regclass('sessions')::text AS sessions,
                to_regclass('session_events')::text AS events,
                to_regclass('session_outbox')::text AS outbox`,
      );
      expect(tables.rows[0]).toEqual({
        sessions: 'sessions',
        events: 'session_events',
        outbox: 'session_outbox',
      });

      for (const file of MIGRATION_FILES) {
        const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
        await expect(pool.query(sql)).resolves.toBeDefined();
        await expect(pool.query(sql)).resolves.toBeDefined();
      }
    } finally {
      await s.drop();
    }
  });

  it('create → append three → read back with seq 1,2,3 and lastEventAt set', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const drafts = [
        messageDraft(sessionId, 'one'),
        messageDraft(sessionId, 'two'),
        messageDraft(sessionId, 'three'),
      ];
      for (const draft of drafts) {
        await expect(appendSessionEvent(pool, draft)).resolves.toEqual({
          seq: drafts.indexOf(draft) + 1,
          duplicate: false,
        });
      }

      const events = await listSessionEvents(pool, sessionId);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(events.map((event) => event.hostEventId)).toEqual(
        drafts.map((draft) => draft.hostEventId),
      );
      expect(events[0]?.payload).toEqual({ role: 'user', text: 'one', final: true });

      // Resume cursor: afterSeq is exclusive; a missing afterSeq lists from 1;
      // limit truncates. All three branches are the SSE replay path (#355).
      expect((await listSessionEvents(pool, sessionId, 1)).map((event) => event.seq)).toEqual([
        2, 3,
      ]);
      expect((await listSessionEvents(pool, sessionId, 3)).map((event) => event.seq)).toEqual([]);
      expect(
        (await listSessionEvents(pool, sessionId, undefined, 2)).map((event) => event.seq),
      ).toEqual([1, 2]);

      const session = await getSessionForAgent(pool, agentId, sessionId);
      expect(session?.lastEventAt).not.toBeNull();
      expect(session?.lastSeq).toBe(3);
      expect(session?.nextSeq).toBe(4);
    });
  });

  it('a duplicate hostEventId returns the first seq, stores one row, and consumes no number', async () => {
    await withAgentDb(async (pool, _agentId, sessionId) => {
      const first = messageDraft(sessionId);
      await expect(appendSessionEvent(pool, first)).resolves.toEqual({ seq: 1, duplicate: false });
      await expect(appendSessionEvent(pool, first)).resolves.toEqual({ seq: 1, duplicate: true });
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(1);

      await expect(appendSessionEvent(pool, messageDraft(sessionId))).resolves.toEqual({
        seq: 2,
        duplicate: false,
      });
      expect((await listSessionEvents(pool, sessionId)).map((event) => event.seq)).toEqual([1, 2]);
    });
  });

  it('20 concurrent appends produce 20 consecutive seqs', async () => {
    await withAgentDb(async (pool, _agentId, sessionId) => {
      const drafts = Array.from({ length: 20 }, () => messageDraft(sessionId));
      const results = await Promise.all(drafts.map((draft) => appendSessionEvent(pool, draft)));
      expect(results.every((result) => result.duplicate === false)).toBe(true);
      const seqs = results.map((result) => result.seq).sort((a, b) => a - b);
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(20);
    }, 20);
  });

  it('append on a missing session throws SessionNotFoundError and consumes no row', async () => {
    await withAgentDb(async (pool) => {
      const missing = randomUUID();
      await expect(appendSessionEvent(pool, messageDraft(missing))).rejects.toBeInstanceOf(
        SessionNotFoundError,
      );
      expect(await listSessionEvents(pool, missing)).toEqual([]);
    });
  });

  it('deleting the agent cascades to its sessions, events and outbox rows', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      await appendSessionEvent(pool, messageDraft(sessionId));
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'hi' },
        createdBy: 'alice',
      });

      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      const counts = await pool.query<{ sessions: string; events: string; outbox: string }>(
        `SELECT (SELECT count(*) FROM sessions)::text AS sessions,
                (SELECT count(*) FROM session_events)::text AS events,
                (SELECT count(*) FROM session_outbox)::text AS outbox`,
      );
      expect(counts.rows[0]?.sessions).toBe('0');
      expect(counts.rows[0]?.events).toBe('0');
      expect(counts.rows[0]?.outbox).toBe('0');
    });
  });

  it('deleteSessionContent requires the cutoff and clears the title', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      await appendSessionEvent(pool, messageDraft(sessionId));
      await appendSessionEvent(pool, messageDraft(sessionId));
      const command: SessionCommand = { kind: 'prompt', sessionId, text: 'hi' };
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: command,
        createdBy: 'alice',
      });
      await insertPermissionRequest(pool, {
        sessionId,
        agentId,
        requestId: 'req-retention',
        options: ['allow_once', 'deny'],
        timeoutS: 300,
      });
      const permissionRows = async (): Promise<number> => {
        const result = await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1',
          [sessionId],
        );
        return result.rows[0]?.n ?? -1;
      };
      expect(await permissionRows()).toBe(1);
      const before = await getSessionForAgent(pool, agentId, sessionId);
      expect(before?.nextSeq).toBe(3);
      expect(before?.title).toBe('test session');
      // A fresh session is not authorized: the age test lives in the same
      // statement, not only in the candidate query.
      await expect(deleteSessionContent(pool, sessionId, 90)).resolves.toBeUndefined();
      expect((await getSessionForAgent(pool, agentId, sessionId))?.title).toBe('test session');
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(2);

      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '100 days',
                last_event_at = now() - interval '100 days'
          WHERE id = $1`,
        [sessionId],
      );
      const deleted = await deleteSessionContent(pool, sessionId, 90);
      expect(deleted?.state).toBe('ended');
      expect(deleted?.contentDeletedAt).not.toBeNull();
      expect(deleted?.nextSeq).toBe(3);
      expect(deleted?.title).toBe('');
      expect(await listSessionEvents(pool, sessionId)).toEqual([]);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);
      // 023's contract: retention removes the session's requests too.
      expect(await permissionRows()).toBe(0);

      const stored = await getSessionForAgent(pool, agentId, sessionId);
      expect(stored?.contentDeletedAt).toBe(deleted?.contentDeletedAt);
      expect(stored?.title).toBe('');
      // A second call matches no row: a no-op that keeps the first
      // timestamp (the sweeper never calls it twice).
      await expect(deleteSessionContent(pool, sessionId, 90)).resolves.toBeUndefined();
      expect((await getSessionForAgent(pool, agentId, sessionId))?.contentDeletedAt).toBe(
        deleted?.contentDeletedAt,
      );
      expect(await permissionRows()).toBe(0);
    });
  });

  it('setSessionTitleIfEmpty writes once and never overwrites', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      // The fixture session is created with a title; clear it for the empty
      // branch.
      await pool.query("UPDATE sessions SET title = '' WHERE id = $1", [sessionId]);
      await setSessionTitleIfEmpty(pool, sessionId, 'First title');
      expect((await getSessionForAgent(pool, agentId, sessionId))?.title).toBe('First title');
      await setSessionTitleIfEmpty(pool, sessionId, 'Second title');
      expect((await getSessionForAgent(pool, agentId, sessionId))?.title).toBe('First title');

      // A row created with a title is never touched.
      const preTitled = randomUUID();
      await createSession(pool, {
        id: preTitled,
        agentId,
        title: 'Keep',
        createdBy: 'alice',
      });
      await setSessionTitleIfEmpty(pool, preTitled, 'Overwrite');
      expect((await getSessionForAgent(pool, agentId, preTitled))?.title).toBe('Keep');

      // Two concurrent first titles: one wins, never concatenated.
      const racing = randomUUID();
      await createSession(pool, { id: racing, agentId, createdBy: 'alice' });
      await Promise.all([
        setSessionTitleIfEmpty(pool, racing, 'Alpha'),
        setSessionTitleIfEmpty(pool, racing, 'Beta'),
      ]);
      const raced = (await getSessionForAgent(pool, agentId, racing))?.title;
      expect(['Alpha', 'Beta']).toContain(raced);
    });
  });

  it('createSessionWithOutbox writes both rows or neither (#355)', async () => {
    await withAgentDb(async (pool, agentId) => {
      const sessionId = randomUUID();
      const outboxId = randomUUID();
      const row = await createSessionWithOutbox(
        pool,
        { id: sessionId, agentId, title: 'atomic', createdBy: 'alice' },
        {
          id: outboxId,
          agentId,
          sessionId,
          kind: 'session_new',
          payload: { kind: 'session_new', sessionId },
          createdBy: 'alice',
        },
      );
      expect(row.id).toBe(sessionId);
      expect((await getSessionForAgent(pool, agentId, sessionId))?.title).toBe('atomic');
      const queued = await listUndeliveredOutbox(pool, agentId, sessionId, 10);
      expect(queued.map((r) => r.id)).toContain(outboxId);
      // #375: the eventless session_new still takes the session's next
      // acceptance number from the store, under the same row lock.
      expect(queued.map((r) => r.acceptSeq)).toEqual([1]);

      // A colliding outbox id rolls the session insert back.
      const colliding = randomUUID();
      const cancel = await enqueueOutbox(pool, {
        id: colliding,
        agentId,
        sessionId,
        kind: 'cancel',
        payload: { kind: 'cancel', sessionId },
        createdBy: 'alice',
      });
      // An eventless command follows the counter, not an event seq.
      expect(cancel.acceptSeq).toBe(2);
      const rolledBack = randomUUID();
      await expect(
        createSessionWithOutbox(
          pool,
          { id: rolledBack, agentId, createdBy: 'alice' },
          {
            id: colliding,
            agentId,
            sessionId: rolledBack,
            kind: 'session_new',
            payload: { kind: 'session_new', sessionId: rolledBack },
            createdBy: 'alice',
          },
        ),
      ).rejects.toBeDefined();
      expect(await getSessionForAgent(pool, agentId, rolledBack)).toBeUndefined();
    });
  });

  it('appendSessionEventWithOutbox commits both rows, rolls back together and skips the outbox on a duplicate (#355)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const first = messageDraft(sessionId);
      const outboxId = randomUUID();
      await expect(
        appendSessionEventWithOutbox(pool, first, {
          id: outboxId,
          agentId,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: 'hello' },
          createdBy: 'alice',
        }),
      ).resolves.toEqual({ seq: 1, duplicate: false });
      expect((await listUndeliveredOutbox(pool, agentId, sessionId, 10)).map((r) => r.id)).toEqual([
        outboxId,
      ]);

      // A failing outbox insert rolls the event and the next_seq bump back.
      const colliding = randomUUID();
      await enqueueOutbox(pool, {
        id: colliding,
        agentId,
        sessionId,
        kind: 'cancel',
        payload: { kind: 'cancel', sessionId },
        createdBy: 'alice',
      });
      await expect(
        appendSessionEventWithOutbox(pool, messageDraft(sessionId), {
          id: colliding,
          agentId,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: 'lost' },
          createdBy: 'alice',
        }),
      ).rejects.toBeDefined();
      expect((await listSessionEvents(pool, sessionId)).map((event) => event.seq)).toEqual([1]);
      expect((await getSessionForAgent(pool, agentId, sessionId))?.nextSeq).toBe(2);

      // The duplicate hostEventId branch returns the stored seq and inserts
      // no outbox row (a retry is idempotent end to end).
      const secondOutbox = randomUUID();
      await expect(
        appendSessionEventWithOutbox(pool, first, {
          id: secondOutbox,
          agentId,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: 'hello' },
          createdBy: 'alice',
        }),
      ).resolves.toEqual({ seq: 1, duplicate: true });
      expect(
        (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).map((r) => r.id),
      ).not.toContain(secondOutbox);
    });
  });

  it('a rolled-back append never writes the derived title, requireActive refuses an ended session, and a late host append is refused (#362 review)', async () => {
    await withAgentDb(async (pool, agentId) => {
      // 1. The effects title rides the transaction: an outbox collision
      //    rolls back the event, the seq bump and the title together.
      const untitled = randomUUID();
      await createSession(pool, { id: untitled, agentId, createdBy: 'alice' });
      const colliding = randomUUID();
      await enqueueOutbox(pool, {
        id: colliding,
        agentId,
        sessionId: untitled,
        kind: 'cancel',
        payload: { kind: 'cancel', sessionId: untitled },
        createdBy: 'alice',
      });
      await expect(
        appendSessionEventWithOutbox(
          pool,
          messageDraft(untitled),
          {
            id: colliding,
            agentId,
            sessionId: untitled,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId: untitled, text: 'hello' },
            createdBy: 'alice',
          },
          { sessionTitle: 'derived title' },
        ),
      ).rejects.toBeDefined();
      let row = await getSessionForAgent(pool, agentId, untitled);
      expect(row?.title).toBe('');
      expect(row?.nextSeq).toBe(1);
      expect(await listSessionEvents(pool, untitled)).toEqual([]);

      // The same effects commit the title when the transaction commits.
      await expect(
        appendSessionEventWithOutbox(
          pool,
          messageDraft(untitled),
          {
            id: randomUUID(),
            agentId,
            sessionId: untitled,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId: untitled, text: 'hello' },
            createdBy: 'alice',
          },
          { sessionTitle: 'derived title' },
        ),
      ).resolves.toEqual({ seq: 1, duplicate: false });
      row = await getSessionForAgent(pool, agentId, untitled);
      expect(row?.title).toBe('derived title');

      // 2. `requireActive` is the message path's expiry-vs-append guard: an
      //    ended, content-deleted session refuses under the row lock.
      const ended = randomUUID();
      await createSession(pool, { id: ended, agentId, createdBy: 'alice' });
      await appendSessionEvent(pool, messageDraft(ended));
      await insertPermissionRequest(pool, {
        sessionId: ended,
        agentId,
        requestId: 'req-ended',
        options: ['deny'],
        timeoutS: 300,
      });
      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '100 days',
                last_event_at = now() - interval '100 days'
          WHERE id = $1`,
        [ended],
      );
      await deleteSessionContent(pool, ended, 90);
      await expect(
        appendSessionEventWithOutbox(
          pool,
          messageDraft(ended),
          {
            id: randomUUID(),
            agentId,
            sessionId: ended,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId: ended, text: 'late' },
            createdBy: 'alice',
          },
          undefined,
          { requireActive: true },
        ),
      ).rejects.toBeInstanceOf(SessionEndedError);
      expect((await getSessionForAgent(pool, agentId, ended))?.nextSeq).toBe(2);
      expect(await listSessionEvents(pool, ended)).toEqual([]);
      // Per-session list: the earlier `untitled` outbox rows are still
      // undelivered and do not belong to this session.
      expect(await listUndeliveredOutbox(pool, agentId, ended, 10)).toEqual([]);

      // A late host event is refused by the default-on content guard: no
      // event, no counter bump, no outbox row (#362 acceptance fix).
      await expect(appendSessionEvent(pool, messageDraft(ended))).rejects.toBeInstanceOf(
        SessionContentDeletedError,
      );
      await expect(appendSessionEventWithEffect(pool, messageDraft(ended))).rejects.toBeInstanceOf(
        SessionContentDeletedError,
      );
      expect((await getSessionForAgent(pool, agentId, ended))?.nextSeq).toBe(2);
      expect(await listSessionEvents(pool, ended)).toEqual([]);

      // The permission sweep tolerates without repopulating: the content
      // delete removed the request row in the same transaction, so nothing
      // is due and no `expired` event or deny command is written.
      await expect(expireDuePermissionRequests(pool, 10)).resolves.toEqual([]);
      expect(await listSessionEvents(pool, ended)).toEqual([]);
      expect(await listUndeliveredOutbox(pool, agentId, ended, 10)).toEqual([]);
    });
  });

  it('deleteSession deletes the row, its events, outbox and permission rows and is agent-scoped', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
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
        requestId: 'req-delete',
        options: ['deny'],
        timeoutS: 300,
      });

      // The row write is agent-scoped: another agent id deletes nothing.
      await expect(deleteSession(pool, randomUUID(), sessionId)).resolves.toBe(false);
      expect(await getSessionForAgent(pool, agentId, sessionId)).toBeDefined();

      await expect(deleteSession(pool, agentId, sessionId)).resolves.toBe(true);
      expect(await getSessionForAgent(pool, agentId, sessionId)).toBeUndefined();
      const counts = await pool.query<{
        events: string;
        outbox: string;
        permissions: string;
      }>(
        `SELECT (SELECT count(*) FROM session_events WHERE session_id = $1)::text AS events,
                (SELECT count(*) FROM session_outbox WHERE session_id = $1)::text AS outbox,
                (SELECT count(*) FROM session_permission_requests WHERE session_id = $1)::text AS permissions`,
        [sessionId],
      );
      expect(counts.rows[0]).toEqual({ events: '0', outbox: '0', permissions: '0' });
      // A second delete is the same 404 leg (already gone).
      await expect(deleteSession(pool, agentId, sessionId)).resolves.toBe(false);
    });
  });

  it('outbox lists per session in acceptance order, stays undelivered until markOutboxDelivered, and cascades with the session', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const first = await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'first' },
        createdBy: 'alice',
      });
      const second = await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'cancel',
        payload: { kind: 'cancel', sessionId },
        createdBy: 'alice',
      });

      expect(await listUndeliveredOutboxSessions(pool, agentId)).toEqual([sessionId]);
      const pending = await listUndeliveredOutbox(pool, agentId, sessionId, 10);
      expect(pending.map((row) => row.id)).toEqual([first.id, second.id]);
      expect(pending.map((row) => row.acceptSeq)).toEqual([1, 2]);
      expect(pending[0]?.payload).toEqual({ kind: 'prompt', sessionId, text: 'first' });

      await expect(markOutboxDelivered(pool, first.id)).resolves.toBe(true);
      await expect(markOutboxDelivered(pool, first.id)).resolves.toBe(false);
      expect(
        (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).map((row) => row.id),
      ).toEqual([second.id]);

      await pool.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);
      expect(await listUndeliveredOutboxSessions(pool, agentId)).toEqual([]);
    });
  });

  it('delivers a prompt whose transaction commits behind the first-page timestamp cursor ahead of the later one (#375)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const acceptedFirst = await pool.connect();
      const acceptedLater = await pool.connect();
      try {
        // A starts its transaction before page one is seeded. `created_at`
        // is `now()`, i.e. the transaction START, so A's row will carry the
        // session's oldest timestamp — behind the first-page cursor in the
        // pre-fix `(created_at, id)` order — even though it is only accepted
        // (and committed) later. It takes no session lock until below, so
        // the seeds do not block on it.
        await acceptedFirst.query('BEGIN');

        // Two committed prompts fill page one. Their transactions start
        // after A's, so their timestamps sort after it.
        const seed = async (text: string): Promise<void> => {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            const appended = await appendSessionEventTo(client, messageDraft(sessionId, text));
            await enqueueOutbox(
              client,
              {
                agentId,
                sessionId,
                kind: 'prompt',
                payload: { kind: 'prompt', sessionId, text },
                createdBy: 'alice',
              },
              appended.seq,
            );
            await client.query('COMMIT');
          } finally {
            client.release();
          }
        };
        await seed('q1');
        await seed('q2');

        // A: accepted now — its event seq and outbox number are assigned —
        // but still uncommitted when the drain reads its first page.
        const aSeq = (await appendSessionEventTo(acceptedFirst, messageDraft(sessionId, 'a'))).seq;
        const a = await enqueueOutbox(
          acceptedFirst,
          {
            agentId,
            sessionId,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId, text: 'a' },
            createdBy: 'alice',
          },
          aSeq,
        );

        // The first page (the two committed seeds) is read here: A committed
        // after this snapshot, and its timestamp sits behind this cursor.
        const page1 = await listUndeliveredOutbox(pool, agentId, sessionId, 2);
        expect(page1.map((row) => row.acceptSeq)).toEqual([1, 2]);
        const pageOneLast = page1.at(-1);
        if (pageOneLast === undefined) throw new Error('page one is empty');
        const cursor = pageOneLast.acceptSeq;
        expect(Date.parse(a.createdAt)).toBeLessThan(Date.parse(pageOneLast.createdAt));

        // B: accepted second; the session row lock parks it behind A, so it
        // cannot become visible before A's commit.
        const pid = (await acceptedLater.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]?.pid;
        if (pid === undefined) throw new Error('second connection has no backend pid');
        await acceptedLater.query('BEGIN');
        const pending = (async () => {
          const seq = (await appendSessionEventTo(acceptedLater, messageDraft(sessionId, 'b'))).seq;
          return enqueueOutbox(
            acceptedLater,
            {
              agentId,
              sessionId,
              kind: 'prompt',
              payload: { kind: 'prompt', sessionId, text: 'b' },
              createdBy: 'alice',
            },
            seq,
          );
        })();
        await waitForLockWait(pool, pid);

        // The snapshot was taken before A committed: neither A nor B is
        // visible behind its cursor yet.
        expect(await listUndeliveredOutbox(pool, agentId, sessionId, 2, cursor)).toEqual([]);

        await acceptedFirst.query('COMMIT');
        const b = await pending;
        await acceptedLater.query('COMMIT');

        // A committed behind the snapshot and is still delivered, ahead of
        // the later acceptance B: the keyset is the per-session acceptance
        // number, which A already held under the session row lock.
        expect([a.acceptSeq, b.acceptSeq]).toEqual([cursor + 1, cursor + 2]);
        const page2 = await listUndeliveredOutbox(pool, agentId, sessionId, 2, cursor);
        expect(page2.map((row) => row.payload)).toEqual([
          { kind: 'prompt', sessionId, text: 'a' },
          { kind: 'prompt', sessionId, text: 'b' },
        ]);
        // Each row once on the walk, and the advanced cursor is exhausted.
        expect(new Set(page2.map((row) => row.id)).size).toBe(2);
        expect(await listUndeliveredOutbox(pool, agentId, sessionId, 2, b.acceptSeq)).toEqual([]);

        // The regression: the pre-#375 `(created_at, id)` keyset resolved
        // from the same page-one row misses A (already behind the cursor)
        // and would deliver B first. Reverting only the ordering key fails
        // the acceptance-order assertion above.
        const oldCursorPage = await pool.query<{ id: string }>(
          `SELECT o.id
             FROM session_outbox o
             LEFT JOIN session_outbox c ON c.id = $3
            WHERE o.agent_id = $1 AND o.session_id = $2 AND o.delivered_at IS NULL
              AND (c.id IS NULL OR (o.created_at, o.id) > (c.created_at, c.id))
            ORDER BY o.created_at, o.id`,
          [agentId, sessionId, pageOneLast.id],
        );
        expect(oldCursorPage.rows.map((row) => row.id)).toEqual([b.id]);
      } finally {
        await acceptedFirst.query('ROLLBACK');
        await acceptedLater.query('ROLLBACK');
        acceptedFirst.release();
        acceptedLater.release();
      }
    });
  });

  it('serialises acceptance on the session row: a later prompt cannot take its number before the earlier commits (#375)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const first = await pool.connect();
      const second = await pool.connect();
      try {
        await first.query('BEGIN');
        const aSeq = (await appendSessionEventTo(first, messageDraft(sessionId, 'a'))).seq;
        const a = await enqueueOutbox(
          first,
          {
            agentId,
            sessionId,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId, text: 'a' },
            createdBy: 'alice',
          },
          aSeq,
        );
        const pid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
          ?.pid;
        if (pid === undefined) throw new Error('second connection has no backend pid');

        await second.query('BEGIN');
        const pending = (async () => {
          const seq = (await appendSessionEventTo(second, messageDraft(sessionId, 'b'))).seq;
          return enqueueOutbox(
            second,
            {
              agentId,
              sessionId,
              kind: 'prompt',
              payload: { kind: 'prompt', sessionId, text: 'b' },
              createdBy: 'alice',
            },
            seq,
          );
        })();
        // The session row's lock is held to commit: the second acceptance
        // waits instead of taking a number whose earlier row is invisible.
        await waitForLockWait(pool, pid);

        await first.query('COMMIT');
        const b = await pending;
        await second.query('COMMIT');
        expect(b.acceptSeq).toBe(a.acceptSeq + 1);
        expect(
          (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).map((row) => row.id),
        ).toEqual([a.id, b.id]);
      } finally {
        // Release the session row's holder first: a failed run may still
        // have the second acceptance queued behind it.
        await first.query('ROLLBACK');
        await second.query('ROLLBACK');
        first.release();
        second.release();
      }
    });
  });

  it('migration 030 backfills per-session acceptance order, drops the counter and continues above it (#375)', async () => {
    const s = await createTestSchema();
    const dir = await mkdtemp(join(tmpdir(), 'mig-030-'));
    try {
      const pool = s.createPool();
      for (const migration of listMigrations(MIGRATIONS_DIR).filter((m) => m.version < 29)) {
        await copyFile(migration.path, join(dir, migration.filename));
      }
      await runMigrations(pool, { dir, log: () => {} });
      await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      // Pre-030 schema: insert with the columns that exist at 028. The current
      // `createAgent` also writes the post-037 offering labels, which this
      // schema deliberately does not have yet.
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name, shared_volume_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          agentId,
          `agent-${agentId.slice(0, 8)}`,
          '',
          'alice',
          'ccbox',
          'private',
          `agent-${agentId}`,
          null,
        ],
      );
      const session = await createSession(pool, {
        id: randomUUID(),
        agentId,
        title: 'backlog',
        createdBy: 'alice',
      });
      const other = await createSession(pool, {
        id: randomUUID(),
        agentId,
        title: 'other',
        createdBy: 'alice',
      });
      // Pre-030 rows: no accept_seq column exists yet. Explicit timestamps
      // put the third row's transaction start first; the backfill must keep
      // the historical (created_at, id) drain order within each session.
      const inserted = [
        { sessionId: session.id, id: randomUUID(), at: '2026-01-01T00:00:02.000Z' },
        { sessionId: session.id, id: randomUUID(), at: '2026-01-01T00:00:03.000Z' },
        { sessionId: session.id, id: randomUUID(), at: '2026-01-01T00:00:01.000Z' },
        { sessionId: other.id, id: randomUUID(), at: '2026-01-01T00:00:01.000Z' },
      ];
      for (const [index, row] of inserted.entries()) {
        await pool.query(
          `INSERT INTO session_outbox
             (id, agent_id, session_id, kind, payload, created_by, created_at)
           VALUES ($1, $2, $3, 'prompt', $4, 'alice', $5)`,
          [
            row.id,
            agentId,
            row.sessionId,
            JSON.stringify({ kind: 'prompt', sessionId: row.sessionId, text: `p${index}` }),
            row.at,
          ],
        );
      }

      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const backfilled = await pool.query<{ id: string; session_id: string; seq: string }>(
        `SELECT id, session_id, accept_seq AS seq FROM session_outbox
          ORDER BY session_id, accept_seq`,
      );
      expect(
        backfilled.rows.filter((row) => row.session_id === session.id).map((row) => row.id),
      ).toEqual([inserted[2]?.id, inserted[0]?.id, inserted[1]?.id]);
      expect(
        backfilled.rows.filter((row) => row.session_id === session.id).map((row) => row.seq),
      ).toEqual(['1', '2', '3']);
      // Numbering is per session: the other session starts at 1 too.
      expect(
        backfilled.rows.filter((row) => row.session_id === other.id).map((row) => row.seq),
      ).toEqual(['1']);
      const counters = await pool.query<{ id: string; outbox_seq: string }>(
        'SELECT id, outbox_seq FROM sessions ORDER BY id',
      );
      expect(counters.rows.find((row) => row.id === session.id)?.outbox_seq).toBe('3');
      expect(counters.rows.find((row) => row.id === other.id)?.outbox_seq).toBe('1');
      // The unreleased per-agent counter table is gone.
      const dropped = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass('session_outbox_acceptance') AS reg",
      );
      expect(dropped.rows[0]?.reg).toBeNull();

      // The next acceptance continues above the backfill even though this
      // session's first event carries seq 1: a session with more commands
      // than events must never reuse a historical number.
      const client = await pool.connect();
      let nextAccept: number | undefined;
      try {
        await client.query('BEGIN');
        const seq = (await appendSessionEventTo(client, messageDraft(session.id, 'next'))).seq;
        const next = await enqueueOutbox(
          client,
          {
            agentId,
            sessionId: session.id,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId: session.id, text: 'next' },
            createdBy: 'alice',
          },
          seq,
        );
        await client.query('COMMIT');
        expect(seq).toBe(1);
        nextAccept = next.acceptSeq;
      } finally {
        client.release();
      }
      expect(nextAccept).toBe(4);

      // A hand re-run of the shipped text (the project's re-runnability
      // convention) changes neither the existing numbers nor the counter.
      const sql = readFileSync(join(MIGRATIONS_DIR, '030-session-outbox-accept-seq.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();
      expect(
        (await listUndeliveredOutbox(pool, agentId, session.id, 10)).map((row) => row.acceptSeq),
      ).toEqual([1, 2, 3, 4]);
      const again = await pool.query<{ outbox_seq: string }>(
        'SELECT outbox_seq FROM sessions WHERE id = $1',
        [session.id],
      );
      expect(again.rows[0]?.outbox_seq).toBe('4');
    } finally {
      await s.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enqueueOutboxForActiveSession writes only for an active row and refuses ended/content-deleted/absent sessions (#362 acceptance fix)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const input = {
        agentId,
        sessionId,
        kind: 'cancel' as const,
        payload: { kind: 'cancel' as const, sessionId },
        createdBy: 'alice',
      };
      const queued = await enqueueOutboxForActiveSession(pool, input);
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error('expected the cancel to queue');
      expect(queued.row.acceptSeq).toBe(1);
      const listed = await listUndeliveredOutbox(pool, agentId, sessionId, 10);
      expect(listed.map((row) => row.kind)).toEqual(['cancel']);
      expect(listed.map((row) => row.acceptSeq)).toEqual([1]);

      // Retention commits first: the row stays (FK intact) but is terminal.
      await pool.query(
        "UPDATE sessions SET state = 'ended', content_deleted_at = now() WHERE id = $1",
        [sessionId],
      );
      await expect(enqueueOutboxForActiveSession(pool, input)).resolves.toEqual({
        ok: false,
        reason: 'ended',
      });
      expect(
        (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).map((row) => row.kind),
      ).toEqual(['cancel']);

      // The owner DELETE commits first: no row to attach the command to.
      await expect(deleteSession(pool, agentId, sessionId)).resolves.toBe(true);
      await expect(enqueueOutboxForActiveSession(pool, input)).resolves.toEqual({
        ok: false,
        reason: 'not_found',
      });
    });
  });

  it('a duplicate command_ack flips delivered_at once; a second ack and a wrong agent are no-ops (#355)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const row = await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'ack me' },
        createdBy: 'alice',
      });
      const deliveredAt = async (): Promise<Date | null> => {
        const result = await pool.query<{ delivered_at: Date | null }>(
          'SELECT delivered_at FROM session_outbox WHERE id = $1',
          [row.id],
        );
        return result.rows[0]?.delivered_at ?? null;
      };
      expect(await deliveredAt()).toBeNull();

      // The channel scopes an ack by agent: a foreign agent's ack cannot
      // suppress this agent's queued command.
      await expect(markOutboxDelivered(pool, row.id, randomUUID())).resolves.toBe(false);
      expect(await deliveredAt()).toBeNull();

      // The first ack flips the timestamp; replaying it (a reconnect)
      // changes nothing, so `delivered_at` is written exactly once.
      await expect(markOutboxDelivered(pool, row.id, agentId)).resolves.toBe(true);
      const first = await deliveredAt();
      expect(first).not.toBeNull();
      await expect(markOutboxDelivered(pool, row.id, agentId)).resolves.toBe(false);
      expect(await deliveredAt()).toEqual(first);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);
    });
  });

  it('a message and the permission sweep never deadlock on acceptance (two pools) (#375)', async () => {
    const s = await createTestSchema();
    const setupPool = s.createPool(4);
    const sweepPool = s.createPool(1);
    const messagePool = s.createPool(1);
    let holder: PoolClient | undefined;
    let sweepWork: Promise<unknown> | undefined;
    let messageWork: Promise<unknown> | undefined;
    try {
      await runMigrations(setupPool, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(setupPool, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      await createAgent(setupPool, {
        id: agentId,
        name: `agent-${agentId.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      const firstSession = randomUUID();
      const secondSession = randomUUID();
      await createSession(setupPool, {
        id: firstSession,
        agentId,
        title: '',
        createdBy: 'alice',
      });
      await createSession(setupPool, {
        id: secondSession,
        agentId,
        title: '',
        createdBy: 'alice',
      });
      const firstRequest = `req-${randomUUID()}`;
      const secondRequest = `req-${randomUUID()}`;
      await insertPermissionRequest(setupPool, {
        sessionId: firstSession,
        agentId,
        requestId: firstRequest,
        options: ['deny'],
        timeoutS: 300,
      });
      await insertPermissionRequest(setupPool, {
        sessionId: secondSession,
        agentId,
        requestId: secondRequest,
        options: ['deny'],
        timeoutS: 300,
      });
      // Both due; the first session is the sweep's first candidate.
      await setupPool.query(
        `UPDATE session_permission_requests SET expires_at = now() - interval '2 seconds'
          WHERE session_id = $1 AND request_id = $2`,
        [firstSession, firstRequest],
      );
      await setupPool.query(
        `UPDATE session_permission_requests SET expires_at = now() - interval '1 second'
          WHERE session_id = $1 AND request_id = $2`,
        [secondSession, secondRequest],
      );

      // The sweep processes the first candidate, then parks on the second
      // request's row while still holding the first session.
      const holderClient = await setupPool.connect();
      holder = holderClient;
      await holderClient.query('BEGIN');
      await holderClient.query(
        'SELECT 1 FROM session_permission_requests WHERE session_id = $1 AND request_id = $2 FOR UPDATE',
        [secondSession, secondRequest],
      );
      const sweepPid = (await sweepPool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]?.pid;
      if (sweepPid === undefined) throw new Error('sweep pool has no backend pid');
      const sweep = expireDuePermissionRequests(sweepPool, 10);
      sweepWork = sweep;
      await waitForLockWait(setupPool, sweepPid);

      // A message on the session the sweep will take second: it locks that
      // session's row and takes its outbox number on the same row. With the
      // earlier per-agent counter this write waited on the sweep (which held
      // the counter) while the sweep waited on this session — a deadlock;
      // here it commits while the sweep is still parked.
      const message = (async () => {
        const client = await messagePool.connect();
        try {
          await client.query('BEGIN');
          const seq = (await appendSessionEventTo(client, messageDraft(secondSession, 'hello')))
            .seq;
          const row = await enqueueOutbox(
            client,
            {
              agentId,
              sessionId: secondSession,
              kind: 'prompt',
              payload: { kind: 'prompt', sessionId: secondSession, text: 'hello' },
              createdBy: 'alice',
            },
            seq,
          );
          await client.query('COMMIT');
          return row;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      })();
      messageWork = message;
      await withTimeout(message, 5_000, 'the message transaction');

      await holderClient.query('COMMIT');
      const expired = await withTimeout(sweep, 5_000, 'the permission sweep');
      expect(expired.map((row) => row.sessionId).sort()).toEqual(
        [firstSession, secondSession].sort(),
      );

      // The prompt was accepted before the sweep's deny command, so the
      // per-session acceptance order delivers it first — and nothing was
      // lost behind a lock wait.
      const second = await listUndeliveredOutbox(setupPool, agentId, secondSession, 10);
      expect(second.map((row) => row.kind)).toEqual(['prompt', 'permission_decision']);
      expect(second.map((row) => row.acceptSeq)).toEqual([1, 2]);
      expect((await listSessionEvents(setupPool, secondSession)).map((event) => event.seq)).toEqual(
        [1, 2],
      );
      const first = await listUndeliveredOutbox(setupPool, agentId, firstSession, 10);
      expect(first.map((row) => row.kind)).toEqual(['permission_decision']);
    } finally {
      // Release the holder first so a failed run cannot wedge the pools in
      // `drop()`; then let both racing transactions settle.
      await holder?.query('COMMIT').catch(() => undefined);
      holder?.release();
      await sweepWork?.catch(() => undefined);
      await messageWork?.catch(() => undefined);
      await s.drop();
    }
  }, 15_000);

  // #376 — the connect gate's fallback writes the replacement id through
  // `replaceHarnessSession`; the ordinary first-wins bind must not undo it.
  it('replaceHarnessSession stores the newest id and bindHarnessSession stays first-wins (#376)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      expect((await bindHarnessSession(pool, sessionId, 'ses_1'))?.harnessSessionId).toBe('ses_1');
      expect((await replaceHarnessSession(pool, sessionId, 'ses_2'))?.harnessSessionId).toBe(
        'ses_2',
      );
      expect((await getSessionForAgent(pool, agentId, sessionId))?.harnessSessionId).toBe('ses_2');
      // A replayed create-route echo is still a no-op.
      expect((await bindHarnessSession(pool, sessionId, 'ses_3'))?.harnessSessionId).toBe('ses_2');
      expect((await getSessionForAgent(pool, agentId, sessionId))?.harnessSessionId).toBe('ses_2');
      // A missing row answers undefined, no throw.
      await expect(replaceHarnessSession(pool, randomUUID(), 'ses_x')).resolves.toBeUndefined();
    });
  });
});
