// Session outbox (#351, M23 W1; ADR-016, migration `020-session-outbox.sql`).
// Commands are delivered at least once: the row stays undelivered until the
// host's `command_ack { id }` arrives, and every unacked row replays after the
// next `hello`. The row id is the command id, so the host de-duplicates a
// replay from its journal (#352). Payload is conversation-adjacent content:
// never log it (invariant 9).
import { randomUUID } from 'node:crypto';

import type { SessionCommand, SessionCommandKind } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

export interface OutboxRow {
  id: string;
  agentId: string;
  sessionId: string;
  kind: SessionCommandKind;
  /** The whole command body; `kind` above mirrors `payload.kind`. */
  payload: SessionCommand;
  createdBy: string;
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
  created_at: Date;
  delivered_at: Date | null;
}

const OUTBOX_COLUMNS =
  'id, agent_id, session_id, kind, payload, created_by, created_at, delivered_at';

function toOutbox(row: OutboxDbRow): OutboxRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    kind: row.kind,
    payload: row.payload,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    deliveredAt: row.delivered_at === null ? null : row.delivered_at.toISOString(),
  };
}

export async function enqueueOutbox(db: Queryable, input: EnqueueOutboxInput): Promise<OutboxRow> {
  const result = await db.query<OutboxDbRow>(
    `INSERT INTO session_outbox (id, agent_id, session_id, kind, payload, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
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

/** Oldest first; the channel replays this list after every `hello`. */
export async function listUndeliveredOutbox(
  db: Queryable,
  agentId: string,
  limit: number,
): Promise<OutboxRow[]> {
  const result = await db.query<OutboxDbRow>(
    `SELECT ${OUTBOX_COLUMNS} FROM session_outbox
      WHERE agent_id = $1 AND delivered_at IS NULL
      ORDER BY created_at, id
      LIMIT $2`,
    [agentId, limit],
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
