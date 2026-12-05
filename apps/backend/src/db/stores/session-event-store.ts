// Session events (#351, M23 W1; ADR-016, migration `019-session-events.sql`).
// `appendSessionEvent` is the only writer: it bumps `sessions.next_seq` and
// inserts the row in one transaction, so `seq` is per session and gap-free even
// under concurrent appends (the row lock serialises them). A duplicate
// `hostEventId` returns the first `seq` and rolls the counter bump back — no
// gap. The payload is conversation content: never log it (invariant 9).
import type { SessionEvent, SessionEventDraft, SessionEventType } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';
import { type EnqueueOutboxInput, enqueueOutbox } from './session-outbox-store.js';

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export interface AppendSessionEventResult {
  seq: number;
  /** True when `(session_id, host_event_id)` already existed. */
  duplicate: boolean;
}

interface SessionEventDbRow {
  session_id: string;
  seq: string | number;
  host_event_id: string;
  type: string;
  payload: unknown;
  created_at: Date;
}

const EVENT_COLUMNS = 'session_id, seq, host_event_id, type, payload, created_at';

function toEvent(row: SessionEventDbRow): SessionEvent {
  return {
    sessionId: row.session_id,
    seq: Number(row.seq),
    hostEventId: row.host_event_id,
    type: row.type as SessionEventType,
    at: row.created_at.toISOString(),
    payload: row.payload,
  } as SessionEvent;
}

/** The append body on an ALREADY-OPEN transaction: bump `next_seq` (the row
 *  lock serialises concurrent appends), insert the event, and on a duplicate
 *  `hostEventId` return the stored seq without consuming the assigned
 *  number. It must NOT BEGIN/COMMIT/ROLLBACK — #356's decision and expiry
 *  transactions append their event under the same lock as their state row.
 *  A duplicate inside such an outer transaction leaves the counter bump for
 *  the caller to roll back (the permission store treats a duplicate as an
 *  error, so its transaction never commits one). */
export async function appendSessionEventTo(
  client: Queryable,
  draft: SessionEventDraft,
): Promise<AppendSessionEventResult> {
  const bumped = await client.query<{ seq: string | number }>(
    `UPDATE sessions
        SET next_seq = next_seq + 1, last_event_at = now()
      WHERE id = $1
      RETURNING next_seq - 1 AS seq`,
    [draft.sessionId],
  );
  const assigned = bumped.rows[0];
  if (assigned === undefined) {
    throw new SessionNotFoundError(draft.sessionId);
  }
  const inserted = await client.query<{ seq: string | number }>(
    `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))
     ON CONFLICT (session_id, host_event_id) DO NOTHING
     RETURNING seq`,
    [
      draft.sessionId,
      assigned.seq,
      draft.hostEventId,
      draft.type,
      JSON.stringify(draft.payload),
      draft.at,
    ],
  );
  const row = inserted.rows[0];
  if (row !== undefined) {
    return { seq: Number(row.seq), duplicate: false };
  }
  const existing = await client.query<{ seq: string | number }>(
    'SELECT seq FROM session_events WHERE session_id = $1 AND host_event_id = $2',
    [draft.sessionId, draft.hostEventId],
  );
  const stored = existing.rows[0];
  if (stored === undefined) {
    throw new Error('appendSessionEvent: conflict row not found');
  }
  return { seq: Number(stored.seq), duplicate: true };
}

/** The one transaction body. `afterInsert` runs only in the new-row branch,
 *  between the INSERT and the COMMIT — #355's prompt command and #356's
 *  permission row ride there so the event and its side row are atomic. The
 *  duplicate branch rolls the counter bump back and never calls it. */
export async function appendSessionEventWithEffect(
  db: TransactionalDb,
  draft: SessionEventDraft,
  afterInsert?: (client: Queryable) => Promise<void>,
): Promise<AppendSessionEventResult> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const appended = await appendSessionEventTo(client, draft);
      if (!appended.duplicate) {
        await afterInsert?.(client);
        await client.query('COMMIT');
        return appended;
      }
      await client.query('ROLLBACK');
      return appended;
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

export async function appendSessionEvent(
  db: TransactionalDb,
  draft: SessionEventDraft,
): Promise<AppendSessionEventResult> {
  return appendSessionEventWithEffect(db, draft);
}

/** #355 — the user message event and its prompt command commit in one
 *  transaction (exactly-once delivery starts at the durable write). */
export async function appendSessionEventWithOutbox(
  db: TransactionalDb,
  draft: SessionEventDraft,
  outbox: EnqueueOutboxInput,
): Promise<AppendSessionEventResult> {
  return appendSessionEventWithEffect(db, draft, async (client) => {
    await enqueueOutbox(client, outbox);
  });
}

export async function listSessionEvents(
  db: Queryable,
  sessionId: string,
  afterSeq?: number,
  limit?: number,
): Promise<SessionEvent[]> {
  const bounded = limit === undefined ? null : limit;
  const result = await db.query<SessionEventDbRow>(
    `SELECT ${EVENT_COLUMNS} FROM session_events
      WHERE session_id = $1 AND ($2::bigint IS NULL OR seq > $2)
      ORDER BY seq
      LIMIT COALESCE($3::int, 2147483647)`,
    [sessionId, afterSeq === undefined ? null : afterSeq, bounded],
  );
  return result.rows.map(toEvent);
}

export async function countSessionEvents(db: Queryable, sessionId: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM session_events WHERE session_id = $1',
    [sessionId],
  );
  return result.rows[0]?.n ?? 0;
}
