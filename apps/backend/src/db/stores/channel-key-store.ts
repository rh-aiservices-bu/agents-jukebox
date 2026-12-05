// Per-agent session-channel keys (#353, M23; ADR-016 § 3, migration
// `021-agent-channel-keys.sql`). Only the SHA-256 is stored — the credential
// value lives in the OpenShell provider and the sandbox holds the
// `openshell:resolve:env:` placeholder (invariant 3). The generation ties the
// row to the sandbox generation so a start reuses and a recreate rotates.
//
// Shape follows `term-ticket-store.ts`: a `Queryable` first argument and
// bound wrappers (the app passes the bound store, the orphan CLI the raw
// function).

import type { Queryable } from '../connection.js';

/** The `aj-channel-` provider prefix; `channelProviderName` in
 *  `sessions/channel-credential.ts` is its only producer. Kept as a literal
 *  here so this store does not import the sessions module (the channel
 *  credential store already imports this one). */
const CHANNEL_PROVIDER_PREFIX = 'aj-channel-';

export interface ChannelKeyRow {
  agentId: string;
  keySha256: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
}

interface ChannelKeyDbRow {
  agent_id: string;
  key_sha256: string;
  generation: number;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'agent_id, key_sha256, generation, created_at, updated_at';

function toRow(row: ChannelKeyDbRow): ChannelKeyRow {
  return {
    agentId: row.agent_id,
    keySha256: row.key_sha256,
    generation: Number(row.generation),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getChannelKey(
  db: Queryable,
  agentId: string,
): Promise<ChannelKeyRow | undefined> {
  const result = await db.query<ChannelKeyDbRow>(
    `SELECT ${COLUMNS} FROM agent_channel_keys WHERE agent_id = $1`,
    [agentId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

export async function upsertChannelKey(
  db: Queryable,
  input: { agentId: string; keySha256: string; generation: number },
): Promise<ChannelKeyRow> {
  const result = await db.query<ChannelKeyDbRow>(
    `INSERT INTO agent_channel_keys (agent_id, key_sha256, generation)
     VALUES ($1, $2, $3)
     ON CONFLICT (agent_id) DO UPDATE
       SET key_sha256 = EXCLUDED.key_sha256,
           generation = EXCLUDED.generation,
           updated_at = now()
     RETURNING ${COLUMNS}`,
    [input.agentId, input.keySha256, input.generation],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('upsertChannelKey: no row returned');
  }
  return toRow(row);
}

/** The agent DELETE and the orphan sweep's exclusion set: one deterministic
 *  provider name per key row. Never returns a secret. */
export async function listChannelProviderNames(db: Queryable): Promise<string[]> {
  const result = await db.query<{ agent_id: string }>('SELECT agent_id FROM agent_channel_keys');
  return result.rows.map((row) => `${CHANNEL_PROVIDER_PREFIX}${row.agent_id}`);
}
