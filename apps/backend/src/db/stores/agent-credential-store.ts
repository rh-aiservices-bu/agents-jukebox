// `agent_credentials` SQL store (#87, ADR-012 § Design 5): the reference
// side of the credential relay over #85's table (migration
// `006-agent-config.sql` owns the DDL — `id`, `agent_id`, `name`,
// `provider_name`, `hosts`, `env_var`, `created_at`, the `(agent_id, name)`
// and `provider_name` uniques, and the agent FK CASCADE). This module adds
// no migration and never reads or writes a credential value (invariant 3).
// Query shape follows `agent-store.ts`: `Queryable` first arg, a `<Row>`
// interface, `$n` parameters only, no ORM, no pool singleton.

import { AGENT_ID_PATTERN, type AgentCredential } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface AgentCredentialRow {
  id: string;
  agent_id: string;
  name: string;
  provider_name: string;
  hosts: string[];
  env_var: string;
  created_at: Date;
}

export interface AgentCredentialRowInput {
  id: string;
  agentId: string;
  name: string;
  providerName: string;
  hosts: string[];
  envVar: string;
}

// Thrown by insertAgentCredential for the `(agent_id, name)` unique
// (23505) — the caller can resolve it by choosing another label (409
// `credential_name_taken`). The `provider_name` unique is a generator
// bug (a uuid-derived `aj-<uuid>` cannot collide in practice); it
// surfaces as a 500 with an error log naming the provider name.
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
      `INSERT INTO agent_credentials (id, agent_id, name, provider_name, hosts, env_var)
       VALUES ($1, $2, $3, $4, $5::text[], $6)
       RETURNING *`,
      [input.id, input.agentId, input.name, input.providerName, input.hosts, input.envVar],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23505', 'agent_credentials_agent_name_unique')) {
      throw new AgentCredentialNameTakenError(input.name);
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('agent credential insert returned no row');
  }
  return toAgentCredential(row);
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
