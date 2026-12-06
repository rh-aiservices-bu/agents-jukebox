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
  holder: string | null;
  intendedAgentId: string | null;
  agentId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProvisionRequestDbRow {
  owner_sub: string;
  idempotency_key: string;
  request_hash: string;
  state: ProvisionRequestState;
  holder: string | null;
  intended_agent_id: string | null;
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
    holder: row.holder,
    intendedAgentId: row.intended_agent_id,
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
  input: { ownerSub: string; idempotencyKey: string; requestHash: string; holder: string },
): Promise<{ row: ProvisionRequestRow; inserted: boolean }> {
  const inserted = await db.query<ProvisionRequestDbRow>(
    `INSERT INTO provision_requests (owner_sub, idempotency_key, request_hash, holder)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (owner_sub, idempotency_key) DO NOTHING
     RETURNING *`,
    [input.ownerSub, input.idempotencyKey, input.requestHash, input.holder],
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
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET agent_id = $3, state = 'created', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $4 AND state = 'pending'`,
    [ownerSub, idempotencyKey, agentId, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Mark work that stopped before an agent existed. The same key may take the
 *  row over and retry (validation refusals and volume failures are safe to
 *  replay: nothing was created). */
export async function markProvisionRequestFailed(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET state = 'failed', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $3 AND state = 'pending'`,
    [ownerSub, idempotencyKey, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Atomically flip a failed row back to pending: exactly one retry wins the
 *  right to run; concurrent retries lose and wait for its agent id. */
export async function takeOverFailedProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET state = 'pending', holder = $3, updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND state = 'failed'`,
    [ownerSub, idempotencyKey, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Heartbeat: a live winner stamps `updated_at` between durable steps so a
 *  retry cannot mistake a long-running provision for a crashed one. */
export async function touchProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<void> {
  await db.query(
    `UPDATE provision_requests
        SET updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $3 AND state = 'pending'`,
    [ownerSub, idempotencyKey, holder],
  );
}

/** Take over a `pending` row whose lease expired (a crashed winner). One
 *  atomic compare-and-set: exactly one retry wins, and the heartbeat reset
 *  makes the winner's own subsequent steps legitimate. */
export async function takeOverStaleProvisionRequest(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  staleBefore: Date,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET state = 'pending', holder = $4, updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2
        AND state = 'pending' AND updated_at < $3`,
    [ownerSub, idempotencyKey, staleBefore, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Claim the rollback of an owned pending row (#367 r7): CAS it to `failed`
 *  WITHOUT deleting it, so the owner/key/hash stay durable for the whole
 *  cleanup (a different body on the same key still answers
 *  `idempotency_conflict`). ONLY a true result may be followed by deleting
 *  the agent/PVC, and only while `holdsProvisionAttempt` still sees this
 *  holder — a takeover changes it. */
export async function rollbackProvisionClaim(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests SET state = 'failed', updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $3 AND state = 'pending'`,
    [ownerSub, idempotencyKey, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** True while this attempt still owns the row (pending or its own rollback
 *  failed state). Checked before every mutating step (#367 r7). */
export async function holdsProvisionAttempt(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM provision_requests
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $3
        AND state IN ('pending', 'failed')`,
    [ownerSub, idempotencyKey, holder],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Record the agent id this attempt created BEFORE publication (#367 r6), so
 *  a takeover can adopt exactly THAT row's agent and nothing found by name. */
export async function recordIntendedProvisionAgent(
  db: Queryable,
  ownerSub: string,
  idempotencyKey: string,
  agentId: string,
  holder: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE provision_requests
        SET intended_agent_id = $3, updated_at = now()
      WHERE owner_sub = $1 AND idempotency_key = $2 AND holder = $4 AND state = 'pending'`,
    [ownerSub, idempotencyKey, agentId, holder],
  );
  return (result.rowCount ?? 0) > 0;
}
