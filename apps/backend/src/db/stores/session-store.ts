// Session rows (#351, M23 W1; ADR-016, migration `018-sessions.sql`). The
// conversation's content is in `session-event-store.ts`; this store carries
// metadata only. `lastSeq` is derived (`next_seq - 1`) so a caller never has
// to remember the counter's off-by-one. #353's channel handler owns
// `bindHarnessSession`/`endSession`; #362 owns `deleteSessionContent` and
// the owner's `deleteSession` row delete.
import type { Queryable, TransactionalDb } from '../connection.js';
import { type EnqueueOutboxInput, enqueueOutbox } from './session-outbox-store.js';

export interface SessionRow {
  id: string;
  agentId: string;
  harnessSessionId: string | null;
  title: string;
  state: 'active' | 'ended';
  nextSeq: number;
  /** The highest assigned `seq`; 0 before the first event. */
  lastSeq: number;
  createdBy: string;
  createdAt: string;
  lastEventAt: string | null;
  contentDeletedAt: string | null;
}

interface SessionDbRow {
  id: string;
  agent_id: string;
  harness_session_id: string | null;
  title: string;
  state: 'active' | 'ended';
  next_seq: string | number;
  created_by: string;
  created_at: Date;
  last_event_at: Date | null;
  content_deleted_at: Date | null;
}

const SESSION_COLUMNS = `id, agent_id, harness_session_id, title, state, next_seq,
  created_by, created_at, last_event_at, content_deleted_at`;

function toSession(row: SessionDbRow): SessionRow {
  const nextSeq = Number(row.next_seq);
  return {
    id: row.id,
    agentId: row.agent_id,
    harnessSessionId: row.harness_session_id,
    title: row.title,
    state: row.state,
    nextSeq,
    lastSeq: nextSeq - 1,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    lastEventAt: row.last_event_at === null ? null : row.last_event_at.toISOString(),
    contentDeletedAt: row.content_deleted_at === null ? null : row.content_deleted_at.toISOString(),
  };
}

/** The bare insert, shared by the single-statement and transactional paths. */
async function insertSession(
  db: Queryable,
  input: { id: string; agentId: string; title?: string; createdBy: string },
): Promise<SessionRow> {
  const result = await db.query<SessionDbRow>(
    `INSERT INTO sessions (id, agent_id, title, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING ${SESSION_COLUMNS}`,
    [input.id, input.agentId, input.title ?? '', input.createdBy],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('createSession: no row returned');
  }
  return toSession(row);
}

export async function createSession(
  db: Queryable,
  input: { id: string; agentId: string; title?: string; createdBy: string },
): Promise<SessionRow> {
  return insertSession(db, input);
}

/** #355 — the session row and its `session_new` command commit together, so
 *  a crash between the two writes can never leave a session the host was
 *  never told about (or a command for a session that does not exist). */
export async function createSessionWithOutbox(
  db: TransactionalDb,
  input: { id: string; agentId: string; title?: string; createdBy: string },
  outbox: EnqueueOutboxInput,
): Promise<SessionRow> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const row = await insertSession(client, input);
      await enqueueOutbox(client, outbox);
      await client.query('COMMIT');
      return row;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw err;
    }
  } finally {
    client.release(destroy ? true : undefined);
  }
}

export async function getSessionForAgent(
  db: Queryable,
  agentId: string,
  sessionId: string,
): Promise<SessionRow | undefined> {
  const result = await db.query<SessionDbRow>(
    `SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = $1 AND agent_id = $2`,
    [sessionId, agentId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSession(row);
}

export async function listSessionsForAgent(
  db: Queryable,
  agentId: string,
  limit: number,
): Promise<SessionRow[]> {
  const result = await db.query<SessionDbRow>(
    `SELECT ${SESSION_COLUMNS} FROM sessions
      WHERE agent_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [agentId, limit],
  );
  return result.rows.map(toSession);
}

/** The first non-null harness session id wins; a later bind is a no-op that
 *  returns the row already stored (#353 calls this from lifecycle events). */
export async function bindHarnessSession(
  db: Queryable,
  sessionId: string,
  harnessSessionId: string,
): Promise<SessionRow | undefined> {
  const updated = await db.query<SessionDbRow>(
    `UPDATE sessions SET harness_session_id = $2
      WHERE id = $1 AND harness_session_id IS NULL
      RETURNING ${SESSION_COLUMNS}`,
    [sessionId, harnessSessionId],
  );
  const row = updated.rows[0];
  if (row !== undefined) {
    return toSession(row);
  }
  const existing = await db.query<SessionDbRow>(
    `SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = $1`,
    [sessionId],
  );
  const stored = existing.rows[0];
  return stored === undefined ? undefined : toSession(stored);
}

/** #376 — a `started` carrying `continuesFrom` means the host replaced the
 *  stored harness session (a failed/unsupported `session/load`, or the
 *  catalog declined resume): the new id must win so the next prompt and the
 *  next connect gate use it. Every other lifecycle event keeps
 *  `bindHarnessSession`'s first-wins rule, which is what makes a replayed
 *  started/resumed event idempotent. */
export async function replaceHarnessSession(
  db: Queryable,
  sessionId: string,
  harnessSessionId: string,
): Promise<SessionRow | undefined> {
  const result = await db.query<SessionDbRow>(
    `UPDATE sessions SET harness_session_id = $2
      WHERE id = $1
      RETURNING ${SESSION_COLUMNS}`,
    [sessionId, harnessSessionId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSession(row);
}

export async function endSession(
  db: Queryable,
  sessionId: string,
): Promise<SessionRow | undefined> {
  const result = await db.query<SessionDbRow>(
    `UPDATE sessions SET state = 'ended' WHERE id = $1 RETURNING ${SESSION_COLUMNS}`,
    [sessionId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSession(row);
}

/** Retention (#362) — the cross-replica sweep mutex ('ajrt' as int4,
 *  distinct from migrate.ts' 'ajdb'). Holds one pool client. */
export const SESSION_RETENTION_LOCK_KEY = 1634366068;

const SESSION_RETENTION_LOCK_SQL = 'SELECT pg_try_advisory_lock($1) AS locked';
const SESSION_RETENTION_UNLOCK_SQL = 'SELECT pg_advisory_unlock($1)';

/** Retention (#362): the cross-replica sweep lock. The pool must allow at
 *  least two clients (one for the lock, one for the work); `undefined` means
 *  another replica holds the tick. A failed acquire or unlock destroys the
 *  client (its session state is unknown) and rethrows. */
export async function tryAcquireSessionRetentionLock(
  db: TransactionalDb,
): Promise<{ release(): Promise<void> } | undefined> {
  const client = await db.connect();
  try {
    const result = await client.query<{ locked: boolean }>(SESSION_RETENTION_LOCK_SQL, [
      SESSION_RETENTION_LOCK_KEY,
    ]);
    if (result.rows[0]?.locked !== true) {
      client.release();
      return undefined;
    }
  } catch (err) {
    client.release(true);
    throw err;
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        await client.query(SESSION_RETENTION_UNLOCK_SQL, [SESSION_RETENTION_LOCK_KEY]);
      } catch (err) {
        client.release(true);
        throw err;
      }
      client.release();
    },
  };
}

/** Retention (#362): the next bounded batch, oldest activity first. A row
 *  with no events yet ages by created_at. `excludeIds` is the sweeper's
 *  in-tick exclusion (§ 0.5): an id whose `deleteContent` threw is left out
 *  of every later candidate query in that tick, so a poison row cannot be
 *  re-selected ahead of later rows. The bound is the tick's own
 *  `SESSION_RETENTION_MAX_BATCHES × SESSION_RETENTION_BATCH` = 10 000 ids
 *  in one bind; the default `[]` keeps every other call site unchanged. */
export async function listExpiredSessionIds(
  db: Queryable,
  olderThanDays: number,
  limit: number,
  excludeIds: readonly string[] = [],
): Promise<string[]> {
  const result = await db.query<{ id: string }>(
    `SELECT id FROM sessions
      WHERE content_deleted_at IS NULL
        AND COALESCE(last_event_at, created_at) < now() - make_interval(days => $1::int)
        AND id <> ALL($3::uuid[])
      ORDER BY COALESCE(last_event_at, created_at)
      LIMIT $2`,
    [olderThanDays, limit, excludeIds],
  );
  return result.rows.map((row) => row.id);
}

/** Title (#362): first user message wins; never overwrites a set title. */
export async function setSessionTitleIfEmpty(
  db: Queryable,
  sessionId: string,
  title: string,
): Promise<void> {
  await db.query("UPDATE sessions SET title = $2 WHERE id = $1 AND title = ''", [sessionId, title]);
}

/** Retention (#362): rows per `DELETE` statement inside the one content
 *  transaction. A long-lived session's event history is the only unbounded
 *  table, so it is deleted in bounded chunks instead of one statement that
 *  could trip the pool's `statement_timeout` and stall the whole sweep. */
export const SESSION_CONTENT_DELETE_CHUNK = 1000;

/** Retention (#362): delete the content in one transaction, keep the row,
 *  clear the title and never reset `next_seq` — a stale resume cursor must
 *  not resurrect an old sequence number.
 *
 *  The transition is ONE conditional `UPDATE`: `content_deleted_at IS NULL`
 *  plus the age cutoff. Under READ COMMITTED PostgreSQL re-evaluates the
 *  predicate against the latest committed row after the row-lock wait
 *  (EvalPlanQual), so a message that committed between the candidate
 *  `SELECT` and this statement makes the row look newer and the predicate
 *  fail — the failure direction is always "keep content", never "delete
 *  fresh content". The candidate `SELECT` alone never authorizes a delete.
 *
 *  Not idempotent in its return value: a second call matches no row and is
 *  a no-op `undefined` (the first timestamp is unchanged); the sweeper never
 *  calls it twice. `retentionDays` is the deployment value; `0` would mean
 *  "no age" and is not a supported sweep input (the sweeper's own guard
 *  returns before the store). */
export async function deleteSessionContent(
  db: TransactionalDb,
  sessionId: string,
  retentionDays: number,
): Promise<SessionRow | undefined> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const updated = await client.query<SessionDbRow>(
        `UPDATE sessions
            SET content_deleted_at = COALESCE(content_deleted_at, now()),
                state = 'ended',
                title = ''
          WHERE id = $1
            AND content_deleted_at IS NULL
            AND COALESCE(last_event_at, created_at) < now() - make_interval(days => $2::int)
          RETURNING ${SESSION_COLUMNS}`,
        [sessionId, retentionDays],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return undefined;
      }
      for (;;) {
        const deleted = await client.query(
          `DELETE FROM session_events
            WHERE ctid IN (
              SELECT ctid FROM session_events WHERE session_id = $1 LIMIT $2
            )`,
          [sessionId, SESSION_CONTENT_DELETE_CHUNK],
        );
        if ((deleted.rowCount ?? 0) < SESSION_CONTENT_DELETE_CHUNK) break;
      }
      await client.query('DELETE FROM session_outbox WHERE session_id = $1', [sessionId]);
      // Migration 023 promises retention removes a session's requests: the
      // rows carry no description, but leaving them alive would keep
      // who-asked-what ids forever (invariant 9 comment in 023).
      await client.query('DELETE FROM session_permission_requests WHERE session_id = $1', [
        sessionId,
      ]);
      // #369 r3 — the archived first task is conversation content too: the
      // session content deletion clears its delivered text in the same
      // transaction (the row and its delivered marker stay; migration 032's
      // `content_deleted` flag is what allows the empty text).
      await client.query(
        `UPDATE first_tasks
            SET text = '', content_deleted = true
          WHERE agent_id = $1
            AND session_id = $2
            AND delivered_at IS NOT NULL
            AND NOT content_deleted`,
        [row.agent_id, sessionId],
      );
      await client.query('COMMIT');
      return toSession(row);
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw err;
    }
  } finally {
    client.release(destroy ? true : undefined);
  }
}

/** Owner delete (#362, D1): the agent-scoped row delete. The schema's
 *  foreign keys (`019`, `020`, `023`) cascade the session's events, outbox
 *  rows and permission requests; no console statement touches them.
 *  Deliberately unconditional — unlike retention, the owner may delete a
 *  session at any time, including one whose content retention already
 *  deleted (D1: erasing just-accepted history is the point, not an
 *  accident). A message append racing this delete is serialized by the
 *  session row lock; whichever commits last wins. */
export async function deleteSession(
  db: TransactionalDb,
  agentId: string,
  sessionId: string,
): Promise<boolean> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      // #369 r6 — the SAME lock order as `deleteSessionContent`: the session
      // row first, then `first_tasks`. A concurrent expiry and owner delete
      // can therefore never hold each other's row (no deadlock); the plain
      // uuid link in migration 033 permits acting on `first_tasks` afterwards.
      const locked = await client.query<{ id: string }>(
        'SELECT id FROM sessions WHERE id = $1 AND agent_id = $2 FOR UPDATE',
        [sessionId, agentId],
      );
      if (locked.rows[0] === undefined) {
        await client.query('ROLLBACK');
        return false;
      }
      // #369 r5 — the archived first task's text follows the originating
      // session's content: the owner's immediate delete scrubs it in the
      // same transaction (the row and its delivered marker stay).
      await client.query(
        `UPDATE first_tasks
            SET text = '', content_deleted = true
          WHERE agent_id = $1
            AND session_id = $2
            AND delivered_at IS NOT NULL
            AND NOT content_deleted`,
        [agentId, sessionId],
      );
      await client.query('DELETE FROM sessions WHERE id = $1 AND agent_id = $2', [
        sessionId,
        agentId,
      ]);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw err;
    }
  } finally {
    client.release(destroy ? true : undefined);
  }
}
