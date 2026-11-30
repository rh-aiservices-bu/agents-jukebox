// Kept-volume ledger (#143, M15; ADR-010 amendment 2026-11-24): one row per
// PVC kept by `DELETE /api/agents/:id?deleteData=false`. `pvc_name` is the
// primary key (globally unique `agent-<uuid>`), so the record is idempotent
// per volume and a retried delete converges. NO foreign keys: the row is a
// historical record that outlives the agent row written in the same request
// and must not cascade with a departed user's account. Query shape follows
// `agent-store.ts`: `Queryable` first arg, a snake_case row interface, `$n`
// parameters only, no ORM, no pool singleton. Invariant 3: names, ids, subs
// and timestamps only.
import type { KeptVolume } from '@agents-jukebox/shared';
import type { Queryable } from '../connection.js';

export interface RecordKeptVolumeInput {
  pvcName: string;
  ownerSub: string;
  agentId: string;
  agentName: string;
}

interface KeptVolumeRow {
  pvc_name: string;
  owner_sub: string;
  agent_id: string;
  agent_name: string;
  kept_at: Date;
}

function toKeptVolume(row: KeptVolumeRow): KeptVolume {
  return {
    pvcName: row.pvc_name,
    ownerSub: row.owner_sub,
    agentId: row.agent_id,
    agentName: row.agent_name,
    keptAt: row.kept_at.toISOString(),
  };
}

/** The owner's ledger size (the DELETE preflight's bound check). Sibling
 *  shape of `countAgentsByOwner`: a plain parameterized predicate — an
 *  empty/unknown sub counts zero, never everyone. `excludePvcName` drops one
 *  row from the count: the DELETE preflight passes the agent's own PVC so a
 *  retry after `store.deleteAgent` failed (or the process died) is not
 *  refused by the row its own failed attempt wrote — that retry's insert is
 *  a no-op and the delete raises the owner's count by nothing. A first
 *  attempt has no such row, so its count is unchanged. */
export async function countKeptVolumes(
  db: Queryable,
  ownerSub: string,
  excludePvcName?: string,
): Promise<number> {
  const r = await db.query<{ n: number }>(
    excludePvcName === undefined
      ? 'SELECT count(*)::int AS n FROM agent_kept_volumes WHERE owner_sub = $1'
      : 'SELECT count(*)::int AS n FROM agent_kept_volumes WHERE owner_sub = $1 AND pvc_name <> $2',
    excludePvcName === undefined ? [ownerSub] : [ownerSub, excludePvcName],
  );
  return r.rows[0]?.n ?? 0;
}

/** Written AFTER `volumes.orphan` and BEFORE `store.deleteAgent` (the
 *  K8s-first order): ON CONFLICT (pvc_name) DO NOTHING makes a retry after a
 *  later failure converge without a duplicate row. */
export async function recordKeptVolume(db: Queryable, input: RecordKeptVolumeInput): Promise<void> {
  await db.query(
    `INSERT INTO agent_kept_volumes (pvc_name, owner_sub, agent_id, agent_name)
     VALUES ($1, $2, $3, $4) ON CONFLICT (pvc_name) DO NOTHING`,
    [input.pvcName, input.ownerSub, input.agentId, input.agentName],
  );
}

export async function listKeptVolumes(
  db: Queryable,
  ownerSub: string,
  limit: number,
): Promise<KeptVolume[]> {
  const r = await db.query<KeptVolumeRow>(
    'SELECT * FROM agent_kept_volumes WHERE owner_sub = $1 ORDER BY kept_at DESC, pvc_name LIMIT $2',
    [ownerSub, limit],
  );
  return r.rows.map(toKeptVolume);
}

export async function listAllKeptVolumes(db: Queryable, limit: number): Promise<KeptVolume[]> {
  const r = await db.query<KeptVolumeRow>(
    'SELECT * FROM agent_kept_volumes ORDER BY kept_at DESC, pvc_name LIMIT $1',
    [limit],
  );
  return r.rows.map(toKeptVolume);
}

export async function getKeptVolume(
  db: Queryable,
  pvcName: string,
): Promise<KeptVolume | undefined> {
  const r = await db.query<KeptVolumeRow>('SELECT * FROM agent_kept_volumes WHERE pvc_name = $1', [
    pvcName,
  ]);
  const row = r.rows[0];
  return row === undefined ? undefined : toKeptVolume(row);
}

export async function deleteKeptVolume(db: Queryable, pvcName: string): Promise<boolean> {
  const r = await db.query('DELETE FROM agent_kept_volumes WHERE pvc_name = $1', [pvcName]);
  return (r.rowCount ?? 0) > 0;
}
