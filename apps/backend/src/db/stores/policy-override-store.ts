// `agent_policy_overrides` SQL store (#93, 10.4): the admin's per-agent
// policy override (one row per agent, the raw proto-camelCase YAML) applied
// at the agent's NEXT recreate by `agents/runtime.ts`. Migration
// `011-agent-policy-overrides.sql` owns the DDL — the agent FK CASCADE and
// the `created_by`/`updated_at` pair. This module adds no migration and
// never stores a credential value (invariant 3): only admin-authored
// policy YAML. Query shape follows `approved-rules-store.ts`: `Queryable`
// first arg, a `<Row>` interface mirroring the snake_case columns, `$n`
// parameters only, no ORM, no pool singleton.

import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface PolicyOverrideDbRow {
  raw_yaml: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** The stored row in camelCase; dates ISO-8601. */
export interface PolicyOverrideRow {
  rawYaml: string;
  createdBy: string; // the last saving admin's Keycloak sub (raw, OQ5)
  createdAt: string;
  updatedAt: string;
}

function toRow(row: PolicyOverrideDbRow): PolicyOverrideRow {
  return {
    rawYaml: row.raw_yaml,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** The override for one agent, or `undefined` when none is stored (the
 *  create path then composes byte-identically to pre-#93). */
export async function getPolicyOverride(
  db: Queryable,
  agentId: string,
): Promise<PolicyOverrideRow | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  const result = await db.query<PolicyOverrideDbRow>(
    'SELECT raw_yaml, created_by, created_at, updated_at FROM agent_policy_overrides WHERE agent_id = $1',
    [agentId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

export interface PutPolicyOverrideInput {
  agentId: string;
  rawYaml: string;
  createdBy: string;
}

/** Atomic last-write-wins on the per-agent row: one
 *  `INSERT … ON CONFLICT (agent_id) DO UPDATE`, no read-then-write window
 *  between replicas. `created_by` records the LATEST saver (the upsert
 *  semantics; the sub is non-secret principal data, OQ5) and `updated_at`
 *  always moves; `created_at` keeps the first-write time. */
export async function putPolicyOverride(
  db: Queryable,
  input: PutPolicyOverrideInput,
): Promise<PolicyOverrideRow> {
  if (!AGENT_ID_PATTERN.test(input.agentId)) {
    throw new Error('putPolicyOverride: invalid agent id');
  }
  const result = await db.query<PolicyOverrideDbRow>(
    `INSERT INTO agent_policy_overrides (agent_id, raw_yaml, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, now(), now())
     ON CONFLICT (agent_id) DO UPDATE
       SET raw_yaml = EXCLUDED.raw_yaml,
           created_by = EXCLUDED.created_by,
           updated_at = now()
     RETURNING raw_yaml, created_by, created_at, updated_at`,
    [input.agentId, input.rawYaml, input.createdBy],
  );
  const row = result.rows[0];
  if (row === undefined) {
    // RETURNING always yields the written row; an absent one is a driver
    // bug, never a state to paper over.
    throw new Error('putPolicyOverride returned no row');
  }
  return toRow(row);
}
