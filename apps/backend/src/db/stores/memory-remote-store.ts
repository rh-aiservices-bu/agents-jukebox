// The optional per-agent memory remote (#381, M27 item 27.4; migration 039).
// One row per agent; `credential_name` is a NAME the owner saved through the
// credential route, never a value (invariant 3). The push outcome is recorded
// here so `GET memory-remote` can report a setup failure without a host round
// trip. Query shape follows `kept-volume-store.ts`: `Queryable` first arg, a
// snake_case row interface, `$n` parameters only.
import type { MemoryRemote } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface MemoryRemoteRow {
  url: string;
  credential_name: string | null;
  last_push_at: Date | null;
  last_error_code: string | null;
}

function toMemoryRemote(row: MemoryRemoteRow): MemoryRemote {
  return {
    url: row.url,
    credentialName: row.credential_name,
    lastPushAt: row.last_push_at === null ? null : row.last_push_at.toISOString(),
    lastErrorCode: row.last_error_code,
  };
}

export async function getMemoryRemote(
  db: Queryable,
  agentId: string,
): Promise<MemoryRemote | undefined> {
  const result = await db.query<MemoryRemoteRow>(
    'SELECT url, credential_name, last_push_at, last_error_code FROM agent_memory_remote WHERE agent_id = $1',
    [agentId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toMemoryRemote(row);
}

/** Upsert; a null credential clears the name. A new URL resets the recorded
 *  outcome so the UI never shows a stale failure from another remote. */
export async function setMemoryRemote(
  db: Queryable,
  agentId: string,
  input: { url: string; credentialName: string | null },
): Promise<MemoryRemote> {
  const result = await db.query<MemoryRemoteRow>(
    `INSERT INTO agent_memory_remote (agent_id, url, credential_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (agent_id) DO UPDATE
       SET url = EXCLUDED.url,
           credential_name = EXCLUDED.credential_name,
           last_error_code = NULL,
           updated_at = now()
     RETURNING url, credential_name, last_push_at, last_error_code`,
    [agentId, input.url, input.credentialName],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('setMemoryRemote: no row returned');
  }
  return toMemoryRemote(row);
}

export async function clearMemoryRemote(db: Queryable, agentId: string): Promise<void> {
  await db.query('DELETE FROM agent_memory_remote WHERE agent_id = $1', [agentId]);
}

/** The push route records the outcome after the host answered; `errorCode`
 *  null = success (which also stamps `last_push_at`). */
export async function recordPushOutcome(
  db: Queryable,
  agentId: string,
  outcome: { at: Date; errorCode: string | null },
): Promise<void> {
  await db.query(
    `UPDATE agent_memory_remote
        SET last_push_at = CASE WHEN $2::text IS NULL THEN $3 ELSE last_push_at END,
            last_error_code = $2,
            updated_at = now()
      WHERE agent_id = $1`,
    [agentId, outcome.errorCode, outcome.at],
  );
}
