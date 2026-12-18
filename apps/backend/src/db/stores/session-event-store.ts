// Session events (#351, M23 W1; ADR-016, migration `019-session-events.sql`).
// `appendSessionEvent` is the only writer: it bumps `sessions.next_seq` and
// inserts the row in one transaction, so `seq` is per session and gap-free even
// under concurrent appends (the row lock serialises them). A duplicate
// `hostEventId` returns the first `seq` and rolls the counter bump back — no
// gap. The payload is conversation content: never log it (invariant 9).
//
// #388 — a stored `usage` event also upserts the metering rollup
// (`agent_usage_daily`) inside the SAME transaction, in the new-row branch
// only: a duplicate `host_event_id` rolls the whole append back and never
// reaches the upsert, so replay stays exactly-once. The upsert reads token
// counts and the model id only; never the content fields.
//
// #374 (fix r8) — a message accept asks for the agent's `agents` row lock
// (`AppendSessionOptions.agentLock`) and takes it BEFORE its projection read
// and append: the idle stop locks that same row first, so the two serialize.
// The accept either commits its prompt while holding the lock (the stop's
// post-lock re-read sees it and aborts) or waits for a committed stop and
// reads `stopped` in its own locked snapshot (the caller wakes the agent).
import type {
  AgentStatus,
  SessionEvent,
  SessionEventDraft,
  SessionEventType,
} from '@agents-jukebox/shared';

import { projectAgentStatus } from '../../agents/lifecycle-projection.js';
import type { Queryable, TransactionalDb } from '../connection.js';
import { AgentNotFoundError } from './agent-store.js';
import { type EnqueueOutboxInput, enqueueOutbox } from './session-outbox-store.js';
import { setSessionTitleIfEmpty } from './session-store.js';
import { recordSessionUsage } from './usage-store.js';

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

/** #362 — `requireActive` re-checked the state under the append's row lock
 *  and the session was no longer `active` (retention or the host ended it
 *  between the caller's read and the append). The caller answers 409. */
export class SessionEndedError extends Error {
  constructor(sessionId: string) {
    super(`session has ended: ${sessionId}`);
    this.name = 'SessionEndedError';
  }
}

/** #362 — the host may replay unacknowledged events after a reconnect
 *  (`apps/session-host/src/host.ts`), so the production append wrappers
 *  re-check the retention marker under the same row lock. Content is gone;
 *  the event is refused instead of repopulating a deleted session. Carries
 *  the session id only — never a payload or title. */
export class SessionContentDeletedError extends Error {
  constructor(sessionId: string) {
    super(`session content has been deleted: ${sessionId}`);
    this.name = 'SessionContentDeletedError';
  }
}

/** #607 — per-agent byte cap exceeded. Carries ids and sizes only (invariant
 *  9): never a payload, title, or file name. Thrown inside the same
 *  transaction as the insert so concurrent appends serialize in Postgres. */
export class SessionEventLimitError extends Error {
  public readonly agentId: string;
  public readonly sessionId: string;
  public readonly currentBytes: number;
  public readonly limitBytes: number;
  public readonly incomingBytes: number;
  constructor(input: {
    agentId: string;
    sessionId: string;
    currentBytes: number;
    limitBytes: number;
    incomingBytes: number;
  }) {
    super(
      `session event limit reached for agent ${input.agentId}: ${input.currentBytes} + ${input.incomingBytes} > ${input.limitBytes}`,
    );
    this.name = 'SessionEventLimitError';
    this.agentId = input.agentId;
    this.sessionId = input.sessionId;
    this.currentBytes = input.currentBytes;
    this.limitBytes = input.limitBytes;
    this.incomingBytes = input.incomingBytes;
  }
}

export interface AppendSessionEventResult {
  seq: number;
  /** True when `(session_id, host_event_id)` already existed. */
  duplicate: boolean;
  /** #374 (fix r8) — present only when the caller asked for `agentLock`: the
   *  durable projection read under that locked `agents` row. The transport
   *  decision (`running`/`starting` accept, off/error/stopping wake) is taken
   *  on THIS value by the caller after the commit. */
  acceptedAgent?: { status: AgentStatus };
}

/** #362 — append options. `requireActive` makes the `next_seq` bump succeed
 *  only on an `active` session, so a user message can never commit after
 *  retention ended and emptied the session (the expiry-vs-message race).
 *  `requireContent` makes it succeed only while `content_deleted_at IS NULL`,
 *  so a late host event (a replay after reconnect) can never repopulate a
 *  content-deleted session. Both are opt-in HERE and default-on at the
 *  production wrappers (`appendSessionEvent`, `appendSessionEventWithEffect`
 *  and `appendSessionEventWithOutbox`); `appendSessionEventTo` itself stays
 *  permissive because the permission store's own transactions call it and
 *  content deletion removes their rows in the same transaction, so their
 *  sweep never has a content-deleted candidate. */
export interface AppendSessionOptions {
  requireActive?: boolean;
  requireContent?: boolean;
  /** #607 — enforce the per-agent cap. When set, the append checks the
   *  stored event count and byte sum for this agent inside the same
   *  transaction (advisory lock per agent) and throws
   *  `SessionEventLimitError` when either dimension would exceed its cap.
   *  `0` for a dimension is handled by the caller (no `enforceLimit` = no
   *  check). */
  enforceLimit?: { agentId: string; limitBytes: number; maxCount?: number };
  /** #374 (fix r8) — the message accept's serialization against the
   *  lifecycle intents: lock this agent's `agents` row BEFORE the projection
   *  read and hold the lock through the commit. `FOR NO KEY UPDATE` (the
   *  `agent-store` precedent): two such locks serialize the accepts
   *  themselves and still conflict with every intent's `FOR UPDATE`, while a
   *  cancel's guarded insert (session row, then the outbox FK's key-share on
   *  this row) cannot deadlock the other way around. */
  agentLock?: { agentId: string };
}

/** #362 — side writes that ride the same transaction as the new event row. */
export interface SessionAppendEffects {
  /** Write the session's title in the same transaction, only when empty. */
  sessionTitle?: string;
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
  options?: AppendSessionOptions,
): Promise<AppendSessionEventResult> {
  // #607 — per-agent cap: check count and byte sum inside this transaction.
  // The transaction already holds the advisory lock (appendSessionEventWithEffect).
  // A duplicate hostEventId never stores new bytes and skips the check.
  if (options?.enforceLimit !== undefined) {
    const { agentId, limitBytes, maxCount } = options.enforceLimit;
    const dupCheck = await client.query<{ exists: boolean }>(
      'SELECT true AS exists FROM session_events WHERE session_id = $1 AND host_event_id = $2',
      [draft.sessionId, draft.hostEventId],
    );
    if (dupCheck.rows[0] === undefined) {
      const payloadBytes = Buffer.byteLength(JSON.stringify(draft.payload), 'utf8');
      const current = await client.query<{ total: string; count: string }>(
        `SELECT COALESCE(sum(octet_length(payload::text)), 0)::text AS total,
                count(*)::text AS count
           FROM session_events
          WHERE session_id IN (SELECT id FROM sessions WHERE agent_id = $1)`,
        [agentId],
      );
      const currentBytes = Number(current.rows[0]?.total ?? 0);
      const currentCount = Number(current.rows[0]?.count ?? 0);
      if (limitBytes > 0 && currentBytes + payloadBytes > limitBytes) {
        throw new SessionEventLimitError({
          agentId,
          sessionId: draft.sessionId,
          currentBytes,
          limitBytes,
          incomingBytes: payloadBytes,
        });
      }
      if (maxCount !== undefined && maxCount > 0 && currentCount + 1 > maxCount) {
        throw new SessionEventLimitError({
          agentId,
          sessionId: draft.sessionId,
          currentBytes: currentCount,
          limitBytes: maxCount,
          incomingBytes: 1,
        });
      }
    }
  }
  const requireActive = options?.requireActive === true;
  const requireContent = options?.requireContent === true;
  const predicates = ['id = $1'];
  if (requireActive) predicates.push("state = 'active'");
  if (requireContent) predicates.push('content_deleted_at IS NULL');
  const bumped = await client.query<{ seq: string | number }>(
    `UPDATE sessions
        SET next_seq = next_seq + 1, last_event_at = now()
      WHERE ${predicates.join(' AND ')}
      RETURNING next_seq - 1 AS seq`,
    [draft.sessionId],
  );
  const assigned = bumped.rows[0];
  if (assigned === undefined) {
    if (requireActive || requireContent) {
      // The decision ladder: absent ⇒ not found; the message path's state
      // guard fires before the retention guard, so a content-deleted session
      // still answers 409 `session_ended`; otherwise the row left between the
      // bump and this read.
      const exists = await client.query<{ state: string; content_deleted_at: Date | null }>(
        'SELECT state, content_deleted_at FROM sessions WHERE id = $1',
        [draft.sessionId],
      );
      const current = exists.rows[0];
      if (current === undefined) {
        throw new SessionNotFoundError(draft.sessionId);
      }
      if (requireActive && current.state !== 'active') {
        throw new SessionEndedError(draft.sessionId);
      }
      if (requireContent && current.content_deleted_at !== null) {
        throw new SessionContentDeletedError(draft.sessionId);
      }
    }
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
    // #388 — the usage rollup commits with the event (new-row branch only: a
    // duplicate host_event_id rolls the whole transaction back and never
    // reaches this upsert). Reads only token counts and the model id.
    if (draft.type === 'usage') {
      await recordSessionUsage(client, draft);
    }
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

interface LockedProjectionRow {
  desired_state: string;
  generation: number;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  stop_intent: string | null;
}

/** #374 (fix r8) — the accept's locked decision: lock the `agents` row
 *  FIRST, then read the projection inputs in a SECOND statement. A lock wait
 *  re-checks only the row the waiting statement locked, so a single joined
 *  `… FOR NO KEY UPDATE` would keep its pre-wait snapshot of
 *  `agent_runtime`; `ensureRunning`/`setDesiredState` use the same two-step
 *  shape. A vanished row throws `AgentNotFoundError` (the caller's 404): the
 *  transaction then rolls back, so a message to a deleted agent writes
 *  nothing. */
async function lockAgentAndProject(client: Queryable, agentId: string): Promise<AgentStatus> {
  const locked = await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [
    agentId,
  ]);
  if (locked.rowCount === 0) {
    throw new AgentNotFoundError();
  }
  const projected = await client.query<LockedProjectionRow>(
    `SELECT a.desired_state, a.generation,
            COALESCE(ar.observed_state, 'off') AS observed_state,
            ar.applied_generation,
            COALESCE(ar.attempts, 0) AS attempts,
            ar.stop_intent
       FROM agents a
       LEFT JOIN agent_runtime ar ON ar.agent_id = a.id
      WHERE a.id = $1`,
    [agentId],
  );
  const row = projected.rows[0];
  if (row === undefined) {
    // The lock above proved the row exists; only a bug reaches this.
    throw new AgentNotFoundError();
  }
  // #462 — a claimed stop that passed its pre-dispatch guard is dispatching:
  // the old host is being retired, whatever the (stale) observed word says.
  // Reporting `stopping` routes the accept through the wake branch, so no
  // prompt is flushed into the socket `stopSandbox` is about to cut. An
  // OBSERVED stopping sandbox is the same target after the token's finish
  // cleared it (desired running + observed stopping): the old socket may still
  // be open briefly, so it must not receive a direct flush either.
  if (row.stop_intent !== null || row.observed_state === 'stopping') {
    return 'stopping';
  }
  return projectAgentStatus({
    desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
    observedState: row.observed_state as AgentStatus,
    appliedGeneration: row.applied_generation,
    generation: row.generation,
    attempts: row.attempts,
  });
}

/** The one transaction body. `afterInsert` runs only in the new-row branch,
 *  between the INSERT and the COMMIT — #355's prompt command and #356's
 *  permission row ride there so the event and its side row are atomic. It
 *  receives the append result: #375's outbox write takes the event's `seq` as
 *  its per-session acceptance number. The duplicate branch rolls the counter
 *  bump back and never calls it.
 *  `requireContent` defaults ON here (and in both other production
 *  wrappers): a host replay after reconnect may not repopulate a
 *  content-deleted session. The permission store's own transactions call
 *  `appendSessionEventTo` directly and stay tolerant.
 *  #607 — `enforceLimit` is resolved BEFORE the projection lock: the limit
 *  check's advisory lock must not contend with the agents-row lock. When
 *  `enforceLimit.agentId` is absent (channel path) the caller already knows
 *  the agent from the hello; the service path passes it explicitly. */
export async function appendSessionEventWithEffect(
  db: TransactionalDb,
  draft: SessionEventDraft,
  afterInsert?: (client: Queryable, appended: AppendSessionEventResult) => Promise<void>,
  options?: AppendSessionOptions,
): Promise<AppendSessionEventResult> {
  const guarded: AppendSessionOptions = { requireContent: true, ...options };
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      // #607 — take the advisory lock before the projection lock to avoid
      // lock-order inversion with the agents row lock (both are xact-scoped,
      // held until COMMIT).
      if (guarded.enforceLimit !== undefined) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          guarded.enforceLimit.agentId,
        ]);
      }
      // #374 (fix r8) — the lock BEFORE the projection read and the append:
      // a concurrent stop either waits here and re-reads the committed
      // prompt, or commits first and is what this read sees.
      const acceptedAgent =
        guarded.agentLock === undefined
          ? undefined
          : await lockAgentAndProject(client, guarded.agentLock.agentId);
      const appended = await appendSessionEventTo(client, draft, guarded);
      const result =
        acceptedAgent === undefined
          ? appended
          : { ...appended, acceptedAgent: { status: acceptedAgent } };
      if (!appended.duplicate) {
        await afterInsert?.(client, appended);
        await client.query('COMMIT');
        return result;
      }
      await client.query('ROLLBACK');
      return result;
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
  return appendSessionEventWithEffect(db, draft, undefined, { requireContent: true });
}

/** #355 — the user message event and its prompt command commit in one
 *  transaction (exactly-once delivery starts at the durable write). The
 *  prompt's acceptance number is the event's `seq` (assigned under the
 *  session row lock by the same append, #375; the session's outbox counter
 *  keeps it monotone when a command without an event went first), so
 *  acceptance order is commit order and the outbox write needs no second
 *  lock. #362's title rides the same `afterInsert`, so a duplicate
 *  `hostEventId` (which rolls the transaction back without running it) can
 *  never title a session; the content guard is inherited from
 *  `appendSessionEventWithEffect` (a late host replay is refused). */
export async function appendSessionEventWithOutbox(
  db: TransactionalDb,
  draft: SessionEventDraft,
  outbox: EnqueueOutboxInput,
  effects?: SessionAppendEffects,
  options?: AppendSessionOptions,
): Promise<AppendSessionEventResult> {
  return appendSessionEventWithEffect(
    db,
    draft,
    async (client, appended) => {
      await enqueueOutbox(client, outbox, appended.seq);
      if (effects?.sessionTitle !== undefined) {
        await setSessionTitleIfEmpty(client, draft.sessionId, effects.sessionTitle);
      }
    },
    options,
  );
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

/** #271 — one stored event by `(sessionId, seq)`, for the cross-pod
 *  notification receiver (the notice names the row; the payload is never in
 *  the notice). Undefined when the row is gone (retention) or belongs to
 *  another schema. */
export async function getSessionEvent(
  db: Queryable,
  sessionId: string,
  seq: number,
): Promise<SessionEvent | undefined> {
  const result = await db.query<SessionEventDbRow>(
    `SELECT ${EVENT_COLUMNS} FROM session_events WHERE session_id = $1 AND seq = $2`,
    [sessionId, seq],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toEvent(row);
}

/** #271 — the stream heartbeat's repair check: the highest stored seq for a
 *  session (undefined when it has none). A stream whose cursor is behind it
 *  missed a notice and fills the gap. */
export async function maxSessionEventSeq(
  db: Queryable,
  sessionId: string,
): Promise<number | undefined> {
  const result = await db.query<{ max: string | null }>(
    'SELECT max(seq)::text AS max FROM session_events WHERE session_id = $1',
    [sessionId],
  );
  const value = result.rows[0]?.max;
  return value === null || value === undefined ? undefined : Number(value);
}

export async function countSessionEvents(db: Queryable, sessionId: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM session_events WHERE session_id = $1',
    [sessionId],
  );
  return result.rows[0]?.n ?? 0;
}
