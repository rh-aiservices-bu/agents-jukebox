// `provision_requests` SQL store (#367, M25 item 25.4): the idempotency
// ledger for `POST /api/agents/from-offering`. One row per (owner,
// idempotency key); the composite primary key is the cross-request gate.
// The row never carries the request body — only its SHA-256, the agent id
// and timestamps (invariant 3: a document may carry inputs and a first
// task). Query shape follows the other stores: `Queryable` first arg, `$n`
// parameters, no ORM.
import type { Queryable } from '../connection.js';

export type ProvisionRequestState = 'pending' | 'created' | 'failed';

export interface ProvisionRequestRow {
  ownerSub: string;
  idempotencyKey: string;
  requestHash: string;
  state: ProvisionRequestState;
  agentId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProvisionRequestDbRow {
  owner_sub: string;
  idempotency_key: string;
  request_hash: string;
  state: ProvisionRequestState;
  agent_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function toRow(row: ProvisionRequestDbRow): ProvisionRequestRow {
  return {
    ownerSub: row.owner_sub,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    state: row.state,
    agentId: row.agent_id,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
): Promise<ProvisionRequestRow | undefined> {
  const result = await db.query<ProvisionRequestDbRow>(
    'SELECT * FROM provision_requests WHERE owner_sub = $1 AND idempotency_key = $2',
    [ownerSub, idempotencyKey],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

/** Insert the request unless (owner, key) already exists. `inserted` is the
 *  race arbiter: false means a concurrent request won; the caller re-reads
 *  the row and compares hashes. */
export async function insertProvisionRequestIfAbsent(
  db: Queryable,
  input: { ownerSub: string; idempotencyKey: string; requestHash: string },
): Promise<{ row: ProvisionRequestRow; inserted: boolean }> {
  const inserted = await db.query<ProvisionRequestDbRow>(
    `INSERT INTO provision_requests (owner_sub, idempotency_key, request_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (owner_sub, idempotency_key) DO NOTHING
     RETURNING *`,
    [input.ownerSub, input.idempotencyKey, input.requestHash],
  );
  const insertedRow = inserted.rows[0];
  if (insertedRow !== undefined) {
    return { row: toRow(insertedRow), inserted: true };
  }
  const existing = await getProvisionRequest(db, input.ownerSub, input.idempotencyKey);
  if (existing === undefined) {
    throw new Error('insertProvisionRequestIfAbsent: conflicting row vanished');
  }
  return { row: existing, inserted: false };
}

/** Record the agent the request created (or resumed) and move the row to
 *  `created`. The deleted-agent case keeps this state with a NULL agent_id
 *  (the FK's SET NULL), so a retry answers "use a new key". */
export async function recordProvisionAgent(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  agentId: string,
): Promise<void> {
  await db.query(
    `UPDATE provision_requests
        SET agent_id = $3, state = 'created', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2`,
    [ownerSub, idempotencyKey, agentId],
  );
}

/** Mark work that stopped before an agent existed. The same key may take the
 *  row over and retry (validation refusals and volume failures are safe to
 *  replay: nothing was created). */
export async function markProvisionRequestFailed(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
): Promise<void> {
  await db.query(
    `UPDATE provision_requests
        SET state = 'failed', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2
        AND state IN ('pending', 'created') AND agent_id IS NULL`,
    [ownerSub, idempotencyKey],
  );
}

/** Atomically flip a failed row back to pending: exactly one retry wins the
 *  right to run; concurrent retries lose and wait for its agent id. */
export async function takeOverFailedProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET state = 'pending', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND state = 'failed'`,
    [ownerSub, idempotencyKey],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Every request row for one agent — the setup route does not need it
 *  (the agent row carries the connection declarations), but a failed
 *  create whose row must be resumed is found by (owner, key) only. */
export async function deleteProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
): Promise<void> {
  await db.query('DELETE FROM provision_requests WHERE owner_sub = $1 AND idempotency_key = $2', [
    ownerSub,
    idempotencyKey,
  ]);
}
