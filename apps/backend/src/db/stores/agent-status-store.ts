// `agent_status` SQL store (#201, M12 12.2): one row per agent holding the
// two presence tiers — the OSC 7501 "reported" tier (written by the
// presence collector, agents/presence/collector.ts) and the
// screen-manifest tier (written by #202; `upsertManifest` ships now,
// column-scoped so #202 can never touch the reported_* columns through
// this API). The 12.5 `last_activity_at` stamp is written by BOTH tier
// writers, each CASE-guarded on its own state word (r2). Derived fields
// only — never tap bytes, never raw pane content (invariant 3); `msg`
// is untrusted harness content and lives only in its column (the UI
// sanitizes it, 12.4). Lifetimes (volatile aging, session-end clears)
// are the resolver's/collector's job: the store writes only what a
// tier's writer hands it. Precedence between the tiers is read-time
// (agents/presence/resolve.ts) — no source column. Migration
// `013-agent-status.sql` owns the DDL.
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

/** snake_case mirror of the `agent_status` columns; pg delivers
 * timestamptz as a Date. */
export interface AgentStatusDbRow {
  agent_id: string;
  reported_state: string | null;
  reported_kind: string | null;
  reported_msg: string | null;
  reported_progress: number | null;
  reported_app: string | null;
  reported_at: Date | null;
  manifest_state: string | null;
  manifest_at: Date | null;
  session_state: string | null;
  session_kind: string | null;
  last_activity_at: Date | null;
  seen_at: Date | null;
}

/** The stored row in camelCase; dates ISO-8601 strings (the
 * agent-config-store `toAgentConfig` convention). `reportedAt`/`manifestAt`
 * ISO strings or null; `lastActivityAt`/`seenAt` likewise. */
export interface AgentStatusRow {
  agentId: string;
  reportedState: string | null;
  reportedKind: string | null;
  reportedMsg: string | null;
  reportedProgress: number | null;
  reportedApp: string | null;
  reportedAt: string | null;
  manifestState: string | null;
  manifestAt: string | null;
  sessionState: string | null;
  sessionKind: string | null;
  lastActivityAt: string | null;
  seenAt: string | null;
}

function toRow(row: AgentStatusDbRow): AgentStatusRow {
  return {
    agentId: row.agent_id,
    reportedState: row.reported_state,
    reportedKind: row.reported_kind,
    reportedMsg: row.reported_msg,
    reportedProgress: row.reported_progress,
    reportedApp: row.reported_app,
    reportedAt: row.reported_at === null ? null : row.reported_at.toISOString(),
    manifestState: row.manifest_state,
    manifestAt: row.manifest_at === null ? null : row.manifest_at.toISOString(),
    sessionState: row.session_state,
    sessionKind: row.session_kind,
    lastActivityAt: row.last_activity_at === null ? null : row.last_activity_at.toISOString(),
    seenAt: row.seen_at === null ? null : row.seen_at.toISOString(),
  };
}

function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown };
  return e?.code === '23503';
}

/** The row for one agent, or `undefined` when none is stored (no presence
 *  data — the resolver maps it to a null wire presence). */
export async function getAgentStatus(
  db: Queryable,
  agentId: string,
): Promise<AgentStatusRow | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  const result = await db.query<AgentStatusDbRow>(
    'SELECT * FROM agent_status WHERE agent_id = $1',
    [agentId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

export interface PresenceReportInput {
  state: string;
  kind?: string | null;
  msg?: string | null;
  progress?: number | null;
  app?: string | null;
}

/** The reported tier's writer (the collector): one
 *  `INSERT … ON CONFLICT (agent_id) DO UPDATE` over the reported_*
 *  columns only — manifest_* and last_activity_at's CASE guard keep
 *  their read-time semantics untouched. The 12.5 stamp semantics in one
 *  statement: `last_activity_at` moves only when the state WORD changed
 *  (a first report IS a state change — the insert leg's
 *  `IS DISTINCT FROM` is true against an absent row), never on a
 *  same-word re-report. `seen_at` always moves. A vanished agent row
 *  (deleted mid-tick) returns `undefined` (the FK 23503), never
 *  throws — the collector skips the agent either way. */
export async function upsertReported(
  db: Queryable,
  agentId: string,
  r: PresenceReportInput,
): Promise<AgentStatusRow | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  let result: { rows: AgentStatusDbRow[] };
  try {
    result = await db.query<AgentStatusDbRow>(
      `INSERT INTO agent_status (agent_id, reported_state, reported_kind, reported_msg, reported_progress, reported_app, reported_at, seen_at, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $6, now(), now(), now())
       ON CONFLICT (agent_id) DO UPDATE
         SET reported_state = EXCLUDED.reported_state,
             reported_kind = EXCLUDED.reported_kind,
             reported_msg = EXCLUDED.reported_msg,
             reported_progress = EXCLUDED.reported_progress,
             reported_app = EXCLUDED.reported_app,
             reported_at = now(),
             seen_at = now(),
             last_activity_at = CASE WHEN agent_status.reported_state IS DISTINCT FROM EXCLUDED.reported_state
               THEN now() ELSE agent_status.last_activity_at END
       RETURNING *`,
      [agentId, r.state, r.kind ?? null, r.msg ?? null, r.progress ?? null, r.app ?? null],
    );
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

/** Empties the reported tier only — the `clear` report and the
 *  session-end detection both call this. Keeps manifest_* and
 *  last_activity_at (a `clear` is not an activity change; Decision #10).
 *  A vanished agent row simply matches nothing (the FK CASCADE would
 *  already have removed any row). */
export async function clearReportedTier(db: Queryable, agentId: string): Promise<void> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return;
  }
  await db.query(
    `UPDATE agent_status
     SET reported_state = NULL, reported_kind = NULL, reported_msg = NULL,
         reported_progress = NULL, reported_app = NULL, reported_at = NULL, seen_at = now()
     WHERE agent_id = $1`,
    [agentId],
  );
}

/** Empties the manifest tier only (#202's session-end leg, review r1
 *  MED-2: a `working`/`blocked` derived from a dead tmux server must
 *  not survive it). Keeps reported_* and last_activity_at — the
 *  manifest tier's end-of-life mirrors clearReportedTier's. A vanished
 *  agent row simply matches nothing (the FK CASCADE would already have
 *  removed any row). */
export async function clearManifestTier(db: Queryable, agentId: string): Promise<void> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return;
  }
  await db.query(
    `UPDATE agent_status
     SET manifest_state = NULL, manifest_at = NULL, seen_at = now()
     WHERE agent_id = $1`,
    [agentId],
  );
}

/** The session tier's writer (#361, M24 24.3): the session host's `status`
 *  events while its channel is connected. Column-scoped like the other two
 *  tiers; the 12.5 stamp follows the same CASE guard keyed on
 *  `session_state`. `session_kind` is the one derived kind (`permission` for
 *  a held approval), never a message or a tool detail (invariant 9). A
 *  vanished agent row returns `undefined` (the FK 23503), never throws. */
export async function upsertSession(
  db: Queryable,
  agentId: string,
  s: { state: string; kind: string | null },
): Promise<AgentStatusRow | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  let result: { rows: AgentStatusDbRow[] };
  try {
    result = await db.query<AgentStatusDbRow>(
      `INSERT INTO agent_status (agent_id, session_state, session_kind, seen_at, last_activity_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (agent_id) DO UPDATE
         SET session_state = EXCLUDED.session_state,
             session_kind = EXCLUDED.session_kind,
             seen_at = now(),
             last_activity_at = CASE WHEN agent_status.session_state IS DISTINCT FROM EXCLUDED.session_state
               THEN now() ELSE agent_status.last_activity_at END
       RETURNING *`,
      [agentId, s.state, s.kind],
    );
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

/** Empties the session tier only — the channel's close (its lifetime is the
 *  connection). Keeps the reported and manifest tiers and last_activity_at: the OSC and
 *  manifest tiers must survive as the fallback, and a close is not an
 *  activity change. */
export async function clearSessionTier(db: Queryable, agentId: string): Promise<void> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return;
  }
  await db.query(
    `UPDATE agent_status
     SET session_state = NULL, session_kind = NULL, seen_at = now()
     WHERE agent_id = $1`,
    [agentId],
  );
}

/** The console-start clear (#361): a killed process's tier must not outlive
 *  it. One statement, count returned for the boot log. */
export async function clearAllSessionTiers(db: Queryable): Promise<number> {
  const result = await db.query(
    `UPDATE agent_status
     SET session_state = NULL, session_kind = NULL
     WHERE session_state IS NOT NULL`,
  );
  return result.rowCount ?? 0;
}

/** The manifest tier's writer (#202 consumes; shipped column-scoped so
 *  the store API itself cannot leak a manifest write into the reported_*
 *  columns — 12.3's precedence guard). The 12.5 stamp follows
 *  upsertReported's shape (r2): a manifest write stamps
 *  `last_activity_at` with the same CASE guard keyed on the manifest
 *  state word — a first verdict IS a state entry (the insert leg's
 *  `IS DISTINCT FROM` is true against an absent row), a same-word
 *  re-sweep never moves it. `manifest_at` always moves. */
export async function upsertManifest(
  db: Queryable,
  agentId: string,
  m: { state: string },
): Promise<AgentStatusRow | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  let result: { rows: AgentStatusDbRow[] };
  try {
    result = await db.query<AgentStatusDbRow>(
      `INSERT INTO agent_status (agent_id, manifest_state, manifest_at, seen_at, last_activity_at)
       VALUES ($1, $2, now(), now(), now())
       ON CONFLICT (agent_id) DO UPDATE
         SET manifest_state = EXCLUDED.manifest_state,
             manifest_at = now(),
             seen_at = now(),
             last_activity_at = CASE WHEN agent_status.manifest_state IS DISTINCT FROM EXCLUDED.manifest_state
               THEN now() ELSE agent_status.last_activity_at END
       RETURNING *`,
      [agentId, m.state],
    );
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

/** Explicit per-agent delete — the FK cascade makes it redundant, but the
 *  hook keeps the collector tests honest. */
export async function deleteForAgent(db: Queryable, agentId: string): Promise<void> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return;
  }
  await db.query('DELETE FROM agent_status WHERE agent_id = $1', [agentId]);
}

/** #202's no-op-write stamp: touches `seen_at` (creating a stub row when
 *  absent) without touching any tier. */
export async function touchSeen(db: Queryable, agentId: string): Promise<void> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return;
  }
  try {
    await db.query(
      `INSERT INTO agent_status (agent_id, seen_at) VALUES ($1, now())
       ON CONFLICT (agent_id) DO UPDATE SET seen_at = now()`,
      [agentId],
    );
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      return;
    }
    throw err;
  }
}
