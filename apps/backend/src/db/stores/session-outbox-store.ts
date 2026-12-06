// Session outbox (#351, M23 W1; ADR-016, migration `020-session-outbox.sql`).
// Commands are delivered at least once: the row stays undelivered until the
// host's `command_ack { id }` arrives, and every unacked row replays after the
// next `hello`. The row id is the command id, so the host de-duplicates a
// replay from its journal (#352). Payload is conversation-adjacent content:
// never log it (invariant 9).
import { randomUUID } from 'node:crypto';

import type { SessionCommand, SessionCommandKind } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';

export interface OutboxRow {
  id: string;
  agentId: string;
  sessionId: string;
  kind: SessionCommandKind;
  /** The whole command body; `kind` above mirrors `payload.kind`. */
  payload: SessionCommand;
  createdBy: string;
  /** #375 — the per-agent acceptance order (migration `029`): assigned under
   *  the `session_outbox_acceptance` counter row's lock inside the accepting
   *  transaction, so it orders by the accepting commit (the `202` follows
   *  it), not by the transaction start `createdAt` records. */
  acceptSeq: number;
  /** The transaction start; kept for display/tests, never the drain order. */
  createdAt: string;
  deliveredAt: string | null;
}

export interface EnqueueOutboxInput {
  /** Defaults to a fresh uuid; the caller supplies one only in tests. */
  id?: string;
  agentId: string;
  sessionId: string;
  kind: SessionCommandKind;
  payload: SessionCommand;
  createdBy: string;
}

interface OutboxDbRow {
  id: string;
  agent_id: string;
  session_id: string;
  kind: SessionCommandKind;
  payload: SessionCommand;
  created_by: string;
  accept_seq: string;
  created_at: Date;
  delivered_at: Date | null;
}

const OUTBOX_COLUMNS =
  'id, agent_id, session_id, kind, payload, created_by, accept_seq, created_at, delivered_at';

function toOutbox(row: OutboxDbRow): OutboxRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    kind: row.kind,
    payload: row.payload,
    createdBy: row.created_by,
    // `bigint` arrives as a string from `pg`; one agent would need 2^53
    // acceptances before this conversion could lose an ordering step.
    acceptSeq: Number(row.accept_seq),
    createdAt: row.created_at.toISOString(),
    deliveredAt: row.delivered_at === null ? null : row.delivered_at.toISOString(),
  };
}

/** #375 — one statement: take the next per-agent acceptance number (the
 *  counter row's lock is held until this transaction commits or rolls back)
 *  and insert the row with it. A later acceptance for the same agent cannot
 *  take its number before an earlier one ends, so the sequence is the commit
 *  order (the `202` is answered only after that commit) and the drain can
 *  trust that a committed row's number is a complete prefix (see `029`).
 *  Callers pass the accepting transaction's client, never the pool. */
export async function enqueueOutbox(db: Queryable, input: EnqueueOutboxInput): Promise<OutboxRow> {
  const result = await db.query<OutboxDbRow>(
    `WITH accept AS (
       INSERT INTO session_outbox_acceptance (agent_id, next_seq)
       VALUES ($2, 1)
       ON CONFLICT (agent_id) DO UPDATE
         SET next_seq = session_outbox_acceptance.next_seq + 1
       RETURNING next_seq
     )
     INSERT INTO session_outbox
       (id, agent_id, session_id, kind, payload, created_by, accept_seq)
     SELECT $1, $2, $3, $4, $5, $6, accept.next_seq FROM accept
     RETURNING ${OUTBOX_COLUMNS}`,
    [
      input.id ?? randomUUID(),
      input.agentId,
      input.sessionId,
      input.kind,
      JSON.stringify(input.payload),
      input.createdBy,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('enqueueOutbox: no row returned');
  }
  return toOutbox(row);
}

export type EnqueueOutboxForActiveSessionResult =
  | { ok: true; row: OutboxRow }
  | { ok: false; reason: 'not_found' | 'ended' };

/** #362 — the guarded command write (the cancel path): re-read the session's
 *  state under its row lock and insert the outbox row in the same
 *  transaction. Retention's `UPDATE` and the owner's `DELETE` take that same
 *  lock, so a cancel that loses the race answers `ended`/`not_found` and
 *  leaves no queued command behind. The unguarded insert could otherwise
 *  recreate a row after expiry (the retained parent still satisfies the FK)
 *  or turn an owner delete into a 500 (the FK rejects the insert). */
export async function enqueueOutboxForActiveSession(
  db: TransactionalDb,
  input: EnqueueOutboxInput,
): Promise<EnqueueOutboxForActiveSessionResult> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const current = await client.query<{ state: string; content_deleted_at: Date | null }>(
        'SELECT state, content_deleted_at FROM sessions WHERE id = $1 AND agent_id = $2 FOR UPDATE',
        [input.sessionId, input.agentId],
      );
      const row = current.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      // The message ladder's order: every non-active arm is the family's one
      // 409 `session_ended`, never a separate content-deleted body.
      if (row.state !== 'active' || row.content_deleted_at !== null) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'ended' };
      }
      const inserted = await enqueueOutbox(client, input);
      await client.query('COMMIT');
      return { ok: true, row: inserted };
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

/** Acceptance order (#375); the channel replays this list after every
 *  `hello`, one page at a time. `after` is the previous page's last row's
 *  `acceptSeq` — a plain monotone number, so the boundary is exact and a row
 *  that commits later can never sort behind the cursor (the counter row
 *  serialises acceptance with commit, migration `029`). */
export async function listUndeliveredOutbox(
  db: Queryable,
  agentId: string,
  limit: number,
  after?: number,
): Promise<OutboxRow[]> {
  const result = await db.query<OutboxDbRow>(
    `SELECT ${OUTBOX_COLUMNS}
       FROM session_outbox
      WHERE agent_id = $1 AND delivered_at IS NULL
        AND ($3::bigint IS NULL OR accept_seq > $3)
      ORDER BY accept_seq
      LIMIT $2`,
    [agentId, limit, after ?? null],
  );
  return result.rows.map(toOutbox);
}

/** The `command_ack` path: true only for the call that flips the row. When
 *  `agentId` is given, the row must belong to that agent — the channel scopes
 *  the ack so one sandbox cannot suppress another agent's command. */
export async function markOutboxDelivered(
  db: Queryable,
  id: string,
  agentId?: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE session_outbox SET delivered_at = now()
      WHERE id = $1 AND delivered_at IS NULL AND ($2::uuid IS NULL OR agent_id = $2)`,
    [id, agentId ?? null],
  );
  return (result.rowCount ?? 0) > 0;
}
