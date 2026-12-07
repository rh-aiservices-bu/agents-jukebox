// Pending session permission requests (#356, M23; ADR-016, D-F; migration
// `023-session-permission-requests.sql`). One state row per approval ask:
// `requested` → `decided` | `expired`, consumed with ONE conditional UPDATE
// (`… WHERE state = 'requested'`), the `term_tickets` pattern. The row is
// the lock; the `permission` session event is the durable record.
//
// Invariant 9: the row carries ids, the offered option names and the chosen
// option only. The request's description (what the harness asked to do) is
// conversation content and lives in the `requested` event payload — this
// module never reads or writes it, and no function here logs a payload.
import { randomUUID } from 'node:crypto';

import type {
  PermissionOption,
  SessionCommand,
  SessionEvent,
  SessionEventDraft,
} from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';
import { appendSessionEventTo } from './session-event-store.js';
import { type EnqueueOutboxInput, enqueueOutbox } from './session-outbox-store.js';

/** The sweep has no acting user: this principal is stored as the deny
 *  command's `created_by` (never a user `sub` shape). */
export const PERMISSION_SWEEPER_PRINCIPAL = 'system:permission-sweeper';

/** One sweeper tick's candidate bound; the next tick takes the rest. */
export const PERMISSION_SWEEP_BATCH = 100;

export interface PermissionRequestRow {
  sessionId: string;
  requestId: string;
  agentId: string;
  state: 'requested' | 'decided' | 'expired';
  options: PermissionOption[];
  option: PermissionOption | null;
  decidedBy: string | null;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
}

export interface InsertPermissionRequestInput {
  sessionId: string;
  agentId: string;
  requestId: string;
  options: PermissionOption[];
  timeoutS: number;
}

/** The `decided` branch carries the console-assigned `seq`; the three
 *  refusals are terminal outcomes the route maps to its error bodies. */
export type DecidePermissionOutcome =
  | { outcome: 'decided'; seq: number }
  | { outcome: 'not_found' | 'already_decided' | 'invalid_option' };

export interface DecidePermissionInput {
  sessionId: string;
  requestId: string;
  option: PermissionOption;
  decidedBy: string;
  /** The console-authored `decided` event (`console:<uuid>` host id). */
  event: SessionEventDraft;
  /** The `permission_decision` command; its id is the outbox row id. */
  outbox: EnqueueOutboxInput;
}

/** A swept request's committed artefacts, published/flushed/audited by the
 *  sweeper AFTER the transaction commits. */
export interface ExpiredPermission {
  agentId: string;
  sessionId: string;
  requestId: string;
  event: SessionEvent;
  command: { id: string; payload: SessionCommand };
}

interface CandidateRow {
  session_id: string;
  request_id: string;
  agent_id: string;
}

/** The requested-row insert. Called only inside the event-append transaction
 *  (`sessions/index.ts` binds it as the effect), so the event and the row
 *  commit together. `ON CONFLICT DO NOTHING`: a replay of a requested event
 *  with a new `hostEventId` cannot duplicate the row, and the first ask's
 *  offered options stay the set decisions are checked against. */
export async function insertPermissionRequest(
  db: Queryable,
  input: InsertPermissionRequestInput,
): Promise<void> {
  await db.query(
    `INSERT INTO session_permission_requests
       (session_id, request_id, agent_id, state, options, expires_at)
     VALUES ($1, $2, $3, 'requested', $4, now() + make_interval(secs => $5))
     ON CONFLICT (session_id, request_id) DO NOTHING`,
    [input.sessionId, input.requestId, input.agentId, input.options, input.timeoutS],
  );
}

/** First decision wins. One transaction: pre-read (absent/terminal/outside
 *  the offered set are refusals that write nothing), the ONE conditional
 *  update, the `decided` event append and the `permission_decision` outbox
 *  row. A losing concurrent decision finds no `requested` row and its whole
 *  transaction rolls back — never a second event or command. */
export async function decidePermissionRequest(
  db: TransactionalDb,
  input: DecidePermissionInput,
): Promise<DecidePermissionOutcome> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const found = await client.query<{ state: string; options: string[] }>(
        'SELECT state, options FROM session_permission_requests WHERE session_id = $1 AND request_id = $2',
        [input.sessionId, input.requestId],
      );
      const row = found.rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      if (row.state !== 'requested') {
        await client.query('ROLLBACK');
        return { outcome: 'already_decided' };
      }
      // The offered set is immutable after insert, so this read is race-free;
      // a client may not grant something the harness never asked for.
      if (!row.options.includes(input.option)) {
        await client.query('ROLLBACK');
        return { outcome: 'invalid_option' };
      }
      const updated = await client.query<{ state: string }>(
        `UPDATE session_permission_requests
            SET state = 'decided', option = $3, decided_by = $4, decided_at = now()
          WHERE session_id = $1 AND request_id = $2 AND state = 'requested'
          RETURNING state`,
        [input.sessionId, input.requestId, input.option, input.decidedBy],
      );
      if (updated.rows[0] === undefined) {
        // A concurrent decision or the sweep won between the read and here.
        await client.query('ROLLBACK');
        return { outcome: 'already_decided' };
      }
      const appended = await appendSessionEventTo(client, input.event);
      if (appended.duplicate) {
        // A console uuid cannot repeat; a stored id means a second decision
        // would create a second command, so roll the whole transaction back.
        throw new Error('decidePermissionRequest: decided event already stored');
      }
      await enqueueOutbox(client, input.outbox, appended.seq);
      await client.query('COMMIT');
      return { outcome: 'decided', seq: appended.seq };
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

/** One sweeper tick: every due `requested` row (past `expires_at`, or its
 *  session already `ended`) is moved to `expired` with the same conditional
 *  update, gets a console-authored `expired` event and a `deny` command, all
 *  in one transaction. A row another actor just decided is skipped (0 rows
 *  updated ⇒ no second terminal event). A mid-batch failure rolls the tick
 *  back; the rows stay due for the next tick. */
export async function expireDuePermissionRequests(
  db: TransactionalDb,
  limit: number,
): Promise<ExpiredPermission[]> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const candidates = await client.query<CandidateRow>(
        `SELECT r.session_id, r.request_id, r.agent_id
           FROM session_permission_requests r
           JOIN sessions s ON s.id = r.session_id
          WHERE r.state = 'requested'
            AND (r.expires_at <= now() OR s.state = 'ended')
          ORDER BY r.expires_at
          LIMIT $1`,
        [limit],
      );
      const expired: ExpiredPermission[] = [];
      for (const candidate of candidates.rows) {
        const updated = await client.query<{ request_id: string }>(
          `UPDATE session_permission_requests
              SET state = 'expired', decided_at = now()
            WHERE session_id = $1 AND request_id = $2 AND state = 'requested'
            RETURNING request_id`,
          [candidate.session_id, candidate.request_id],
        );
        if (updated.rows[0] === undefined) {
          continue; // the decision won — no double terminal event
        }
        const draft: SessionEventDraft = {
          sessionId: candidate.session_id,
          hostEventId: `console:${randomUUID()}`,
          type: 'permission',
          at: new Date().toISOString(),
          payload: { requestId: candidate.request_id, state: 'expired' },
        };
        const appended = await appendSessionEventTo(client, draft);
        if (appended.duplicate) {
          throw new Error('expireDuePermissionRequests: expired event already stored');
        }
        const commandId = randomUUID();
        const payload: SessionCommand = {
          kind: 'permission_decision',
          sessionId: candidate.session_id,
          requestId: candidate.request_id,
          decision: 'deny',
        };
        await enqueueOutbox(
          client,
          {
            id: commandId,
            agentId: candidate.agent_id,
            sessionId: candidate.session_id,
            kind: 'permission_decision',
            payload,
            createdBy: PERMISSION_SWEEPER_PRINCIPAL,
          },
          appended.seq,
        );
        expired.push({
          agentId: candidate.agent_id,
          sessionId: candidate.session_id,
          requestId: candidate.request_id,
          event: { ...draft, seq: appended.seq } as SessionEvent,
          command: { id: commandId, payload },
        });
      }
      await client.query('COMMIT');
      return expired;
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
