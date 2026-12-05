// Session rows (#351, M23 W1; ADR-016, migration `018-sessions.sql`). The
// conversation's content is in `session-event-store.ts`; this store carries
// metadata only. `lastSeq` is derived (`next_seq - 1`) so a caller never has
// to remember the counter's off-by-one. #353's channel handler owns
// `bindHarnessSession`/`endSession`; #362 owns `deleteSessionContent`.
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

/** Retention (#362): delete the content in one transaction, keep the row,
 *  and never reset `next_seq` — a stale resume cursor must not resurrect an
 *  old sequence number. Idempotent: a second call keeps the first timestamp. */
export async function deleteSessionContent(
  db: TransactionalDb,
  sessionId: string,
): Promise<SessionRow | undefined> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const updated = await client.query<SessionDbRow>(
        `UPDATE sessions
            SET content_deleted_at = COALESCE(content_deleted_at, now()),
                state = 'ended'
          WHERE id = $1
          RETURNING ${SESSION_COLUMNS}`,
        [sessionId],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return undefined;
      }
      await client.query('DELETE FROM session_events WHERE session_id = $1', [sessionId]);
      await client.query('DELETE FROM session_outbox WHERE session_id = $1', [sessionId]);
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
