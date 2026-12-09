// `agent_credentials` SQL store (#87, ADR-012 § Design 5): the reference
// side of the credential relay over #85's table (migration
// `006-agent-config.sql` owns the DDL — `id`, `agent_id`, `name`,
// `provider_name`, `hosts`, `env_var`, `created_at`, the `(agent_id, name)`
// and `provider_name` uniques, and the agent FK CASCADE). This module adds
// no migration and never reads or writes a credential value (invariant 3).
// Query shape follows `agent-store.ts`: `Queryable` first arg, a `<Row>`
// interface, `$n` parameters only, no ORM, no pool singleton.

import { AGENT_ID_PATTERN, type AgentCredential, type Harness } from '@agents-jukebox/shared';

import type { Pool } from 'pg';
import type { Queryable } from '../connection.js';

interface AgentCredentialRow {
  id: string;
  agent_id: string;
  name: string;
  provider_name: string;
  hosts: string[];
  env_var: string;
  /** #455 — the offering connection this credential satisfies; NULL for a
   *  pre-040 row or an unlinked credential. */
  connection_id: string | null;
  created_at: Date;
}

export interface AgentCredentialRowInput {
  id: string;
  agentId: string;
  name: string;
  providerName: string;
  hosts: string[];
  envVar: string;
  /** #455 — optional explicit link to the offering connection. */
  connectionId?: string | null;
}

// Thrown by insertAgentCredential for the `(agent_id, name)` unique
// (23505) — the caller can resolve it by choosing another label (409
// `credential_name_taken`). The `provider_name` unique is a generator
// bug (a uuid-derived `aj-<uuid>` cannot collide in practice); it
// surfaces as a 500 with an error log naming the provider name.
// #455 — the `(agent_id, connection_id)` partial unique: one credential per
// connection. The caller resolves it by unlinking/deleting the current one
// (409 `credential_connection_taken`).
export class AgentCredentialConnectionTakenError extends Error {
  readonly connectionId: string;

  constructor(connectionId: string) {
    super(`a credential is already linked to the connection ${connectionId}`);
    this.name = 'AgentCredentialConnectionTakenError';
    this.connectionId = connectionId;
  }
}

export class AgentCredentialNameTakenError extends Error {
  readonly credentialName: string;

  constructor(credentialName: string) {
    super(`an agent credential named ${credentialName} already exists`);
    this.name = 'AgentCredentialNameTakenError';
    this.credentialName = credentialName;
  }
}

function isConstraintViolation(err: unknown, code: string, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === code && e?.constraint === constraint;
}

function toAgentCredential(row: AgentCredentialRow): AgentCredential {
  return {
    id: row.id,
    name: row.name,
    envVar: row.env_var,
    hosts: row.hosts,
    createdAt: row.created_at.toISOString(),
    // Present only when linked, so a pre-040 row's wire shape is unchanged.
    ...(row.connection_id !== null ? { connectionId: row.connection_id } : {}),
  };
}

export async function insertAgentCredential(
  db: Queryable,
  input: AgentCredentialRowInput,
): Promise<AgentCredential> {
  if (!AGENT_ID_PATTERN.test(input.agentId)) {
    throw new AgentCredentialNameTakenError(input.name);
  }
  let result: { rows: AgentCredentialRow[] };
  try {
    result = await db.query<AgentCredentialRow>(
      `INSERT INTO agent_credentials (id, agent_id, name, provider_name, hosts, env_var, connection_id)
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7)
       RETURNING *`,
      [
        input.id,
        input.agentId,
        input.name,
        input.providerName,
        input.hosts,
        input.envVar,
        input.connectionId ?? null,
      ],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23505', 'agent_credentials_agent_name_unique')) {
      throw new AgentCredentialNameTakenError(input.name);
    }
    if (
      isConstraintViolation(err, '23505', 'agent_credentials_agent_connection_unique') &&
      input.connectionId !== undefined &&
      input.connectionId !== null
    ) {
      throw new AgentCredentialConnectionTakenError(input.connectionId);
    }
    // #444 — the cross-replica env-var backstop (migration 043). The route's
    // lock-based guard is per pod; the database refuses the second writer.
    if (isConstraintViolation(err, '23505', 'agent_credentials_agent_env_var_unique')) {
      throw new AgentCredentialEnvVarTakenError(input.envVar);
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('agent credential insert returned no row');
  }
  return toAgentCredential(row);
}

/** #444 — the env var is already taken on this agent (the unique index,
 *  the cross-pod backstop for the route's pre-insert guard). Carries the
 *  variable NAME only (non-secret). */
export class AgentCredentialEnvVarTakenError extends Error {
  constructor(envVar: string) {
    super(`an agent credential already uses ${envVar}`);
    this.name = 'AgentCredentialEnvVarTakenError';
  }
}

// Thrown by insertAgentCredentialWithinLimit when the agent already has
// `maxPerAgent` rows — the caller can resolve it by deleting a credential
// (409 `credential_limit_reached`; the same resolution class as
// AgentCredentialNameTakenError, name-discriminated like it).
export class AgentCredentialLimitError extends Error {
  constructor(maxPerAgent: number) {
    super(`an agent may have at most ${maxPerAgent} credentials`);
    this.name = 'AgentCredentialLimitError';
  }
}

/** #184 — the per-agent credential cap as a counted insert (the
 *  `createAgentWithinLimit` exemplar, agent-store.ts): count-then-insert
 *  under READ COMMITTED is otherwise racy, so the AGENT row is locked
 *  first. `db` needs `connect()` (a real pool) for the dedicated
 *  transaction client; the plain insert runs on it unchanged. */
export async function insertAgentCredentialWithinLimit(
  db: Pick<Pool, 'connect'>,
  input: AgentCredentialRowInput,
  maxPerAgent: number,
): Promise<AgentCredential> {
  if (maxPerAgent < 1) {
    throw new Error('insertAgentCredentialWithinLimit: maxPerAgent must be >= 1');
  }
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      // Row lock on the AGENT row serializes same-agent counted inserts
      // (count-then-insert under READ COMMITTED is otherwise racy). FOR NO
      // KEY UPDATE (not FOR UPDATE): two NO KEY UPDATE locks conflict (the
      // serialization we need) without blocking other transactions' FK KEY
      // SHARE checks (a concurrent credential read in another tx). A
      // concurrent agent DELETE conflicts with this lock — the insert then
      // fails (its FK would be dead anyway): the safe direction. No users
      // lock here: the count is per-agent, not per-user.
      const agentLock = await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [
        input.agentId,
      ]);
      if (agentLock.rowCount === 0) {
        // The agent vanished between the route's authorization read and
        // this insert (a concurrent DELETE): a plain Error — the route's
        // fallback 500, correct for a row that died mid-flight — instead
        // of inventing a new error class.
        throw new Error('insertAgentCredentialWithinLimit: agent row missing');
      }
      const countResult = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agent_credentials WHERE agent_id = $1',
        [input.agentId],
      );
      const n = countResult.rows[0]?.n ?? 0;
      if (n >= maxPerAgent) {
        throw new AgentCredentialLimitError(maxPerAgent);
      }
      const row = await insertAgentCredential(client, input); // Queryable: client satisfies it
      await client.query('COMMIT');
      return row;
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

export async function listAgentCredentials(
  db: Queryable,
  agentId: string,
): Promise<AgentCredential[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return [];
  }
  const result = await db.query<AgentCredentialRow>(
    'SELECT * FROM agent_credentials WHERE agent_id = $1 ORDER BY created_at, name',
    [agentId],
  );
  return result.rows.map(toAgentCredential);
}

/** #191 — the DB projection (snake_case, private): the credential reference
 *  columns plus the harness, which lives on the AGENT row
 *  (`004-agents.sql:11`), never on the credential (`006-agent-config.sql:23-33`).
 *  `provider_name` is selected because it IS the platform profile id; no value
 *  exists to select (invariant 3). */
interface AgentCredentialRefreshDbRow {
  id: string;
  agent_id: string;
  name: string;
  provider_name: string;
  hosts: string[];
  env_var: string;
  harness: Harness;
}

/** #191 — the regeneration input row: one credential with its owning agent's
 *  harness. `harness` unset = every harness (the ops converge command). */
export interface AgentCredentialRefreshRow {
  id: string;
  agentId: string;
  name: string;
  providerName: string;
  hosts: string[];
  envVar: string;
  harness: Harness;
}

function toAgentCredentialRefreshRow(row: AgentCredentialRefreshDbRow): AgentCredentialRefreshRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    name: row.name,
    providerName: row.provider_name,
    hosts: row.hosts,
    envVar: row.env_var,
    harness: row.harness, // typed `Harness` by the query generic (agent-store.ts:41 names the same cast once)
  };
}

export async function listAgentCredentialsWithHarness(
  db: Queryable,
  harness?: Harness,
): Promise<AgentCredentialRefreshRow[]> {
  const result = await db.query<AgentCredentialRefreshDbRow>(
    `SELECT c.id, c.agent_id, c.name, c.provider_name, c.hosts, c.env_var, a.harness
       FROM agent_credentials c
       JOIN agents a ON a.id = c.agent_id
      WHERE ($1::text IS NULL OR a.harness = $1)
      ORDER BY a.harness, c.created_at, c.name`,
    [harness ?? null],
  );
  return result.rows.map(toAgentCredentialRefreshRow);
}

export async function getAgentCredential(
  db: Queryable,
  agentId: string,
  credentialId: string,
): Promise<AgentCredential | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  const result = await db.query<AgentCredentialRow>(
    'SELECT * FROM agent_credentials WHERE agent_id = $1 AND id = $2',
    [agentId, credentialId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toAgentCredential(row);
}

export async function deleteAgentCredential(
  db: Queryable,
  agentId: string,
  credentialId: string,
): Promise<boolean> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return false;
  }
  const result = await db.query<{ id: string }>(
    'DELETE FROM agent_credentials WHERE agent_id = $1 AND id = $2 RETURNING id',
    [agentId, credentialId],
  );
  return result.rows.length > 0;
}

// TEST-ONLY since #177: production enumerates provider names from
// `listAgentCredentials` rows + `credentialProviderName` (agents/runtime.ts);
// no production caller remains (the route/integration tests use it).
// Deletion is #185-adjacent cleanup.
export async function listAgentCredentialProviderNames(
  db: Queryable,
  agentId: string,
): Promise<string[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return [];
  }
  const result = await db.query<{ provider_name: string }>(
    'SELECT provider_name FROM agent_credentials WHERE agent_id = $1 ORDER BY created_at, name',
    [agentId],
  );
  return result.rows.map((r) => r.provider_name);
}

/** #176 — every credential row's gateway provider name, across agents, for the
 *  one-off orphan sweep (`ops/cli.js orphans`). The per-agent query above
 *  without the `agent_id` filter; `(agent_id, name)` ordering keeps the
 *  output deterministic (name is unique per agent). Names only — the sweep
 *  compares them against the gateway's metadata-only provider/profile lists
 *  (invariant 3). */
export async function listAllAgentCredentialProviderNames(db: Queryable): Promise<string[]> {
  const result = await db.query<{ provider_name: string }>(
    'SELECT provider_name FROM agent_credentials ORDER BY agent_id, name',
  );
  return result.rows.map((r) => r.provider_name);
}
