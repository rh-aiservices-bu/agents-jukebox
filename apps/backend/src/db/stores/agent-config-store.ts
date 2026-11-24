// Agent configuration store (#85, ADR-012): one `agent_config` row per
// agent, created lazily by the upserts; a missing row reads as "empty
// config, version 0". `agent_credentials` is the reference side of the
// relay (#87 writes it). `restartRequired` is derived on every read
// (config_version > applied_config_version), never stored.
import {
  AGENT_ID_PATTERN,
  type AgentConfig,
  type UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface AgentConfigRow {
  agent_id: string;
  allowed_hosts: string[];
  env: Record<string, unknown>; // pg delivers jsonb as a parsed object
  config_version: number;
  applied_config_version: number;
  applied_generation: number;
  updated_at: Date;
}

// Module-level const — SQL text, NOT a bound value (the store convention
// bans value interpolation, not constant SQL fragments). Bumps version and
// updated_at ONLY when `env` changed: host policy changes apply live
// (S11 Q2 verdict, 2026-11-02, docs/project/spikes/S11-network-policy.md),
// so a hosts-only write must NOT mark the agent restart-required. The
// always-bump path is `bumpAgentConfigVersion` below — the #87 credential
// routes call it (a credential reference is a launch-composition input:
// providers attach at create/recreate, not live) and so do the PUT-config
// failure paths (the honest pending signal, agents/routes.ts:500-504). The
// #111 approve route deliberately does not call it: an approval is live
// (S11 Q4) and not an agent_config write — see agents/store.ts:60-63.
// A fresh row's first write always lands at version 1.
const CONFIG_CHANGED = '(agent_config.env IS DISTINCT FROM EXCLUDED.env)';

function isConstraintViolation(err: unknown, code: string, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === code && e?.constraint === constraint;
}

const EMPTY_CONFIG: AgentConfig = {
  allowedHosts: [],
  env: {},
  configVersion: 0,
  appliedGeneration: 0,
  restartRequired: false,
  updatedAt: null,
};

function toAgentConfig(row: AgentConfigRow): AgentConfig {
  return {
    allowedHosts: row.allowed_hosts,
    env: row.env as Record<string, string>,
    configVersion: row.config_version,
    appliedGeneration: row.applied_generation,
    restartRequired: row.config_version > row.applied_config_version,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getAgentConfig(db: Queryable, agentId: string): Promise<AgentConfig> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return { ...EMPTY_CONFIG, allowedHosts: [], env: {} };
  }
  const result = await db.query<AgentConfigRow>('SELECT * FROM agent_config WHERE agent_id = $1', [
    agentId,
  ]);
  const row = result.rows[0];
  return row === undefined ? { ...EMPTY_CONFIG, allowedHosts: [], env: {} } : toAgentConfig(row);
}

export async function replaceAgentConfig(
  db: Queryable,
  agentId: string,
  input: UpdateAgentConfigRequest,
): Promise<AgentConfig | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  // Hosts are still canonicalized (sorted/deduped) on every write — they
  // just no longer participate in the CONFIG_CHANGED bump test (S11 Q2:
  // host changes apply live). The PUT route (agents/routes.ts:598) is the
  // only caller; it stores the same canonical array.
  const allowedHosts = [...new Set(input.allowedHosts)].sort();
  let result: { rows: AgentConfigRow[] };
  try {
    result = await db.query<AgentConfigRow>(
      `INSERT INTO agent_config (agent_id, allowed_hosts, env, config_version)
       VALUES ($1, $2::text[], $3::jsonb, 1)
       ON CONFLICT (agent_id) DO UPDATE
         SET allowed_hosts = EXCLUDED.allowed_hosts,
             env = EXCLUDED.env,
             config_version = CASE WHEN ${CONFIG_CHANGED}
               THEN agent_config.config_version + 1 ELSE agent_config.config_version END,
             updated_at = CASE WHEN ${CONFIG_CHANGED}
               THEN now() ELSE agent_config.updated_at END
       RETURNING *`,
      [agentId, allowedHosts, input.env],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23503', 'agent_config_agent_fk')) {
      // The agent was deleted mid-request; the route answers 404, mirroring
      // updateAgent's undefined contract.
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toAgentConfig(row);
}

// Always bumps: a fresh row's first write is version 1, every later call
// adds one. Called by the #87 credential routes and the PUT-config failure
// paths; the #111 approve route deliberately does not (an approval is live
// and not an agent_config write).
export async function bumpAgentConfigVersion(
  db: Queryable,
  agentId: string,
): Promise<AgentConfig | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  let result: { rows: AgentConfigRow[] };
  try {
    result = await db.query<AgentConfigRow>(
      `INSERT INTO agent_config (agent_id, config_version) VALUES ($1, 1)
       ON CONFLICT (agent_id) DO UPDATE
         SET config_version = agent_config.config_version + 1, updated_at = now()
       RETURNING *`,
      [agentId],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23503', 'agent_config_agent_fk')) {
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toAgentConfig(row);
}

// #169 — the compare-and-set outcome: `applied: true` carries the stamped
// row; `applied: false` means the stored config_version had moved, so
// NOTHING was written (the whole marker is left untouched). `undefined`
// keeps its pre-#169 meaning (malformed id / FK miss).
export type MarkConfigAppliedResult = { applied: true; config: AgentConfig } | { applied: false };

// #86/#88's composer calls this after a successful gateway create; #85
// ships it tested but unwired (the plan's groundwork split). Does NOT touch
// updated_at (not a config change). #169: compare-and-set — stamps only the
// configVersion the caller composed from; a stored version that moved writes
// nothing and reports {applied:false}; a skip never bumps config_version.
export async function markAgentConfigApplied(
  db: Queryable,
  agentId: string,
  generation: number,
  composedVersion: number, // the config_version the caller composed from
): Promise<MarkConfigAppliedResult | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return undefined;
  }
  let result: { rows: AgentConfigRow[] };
  try {
    result = await db.query<AgentConfigRow>(
      `INSERT INTO agent_config (agent_id, applied_config_version, applied_generation)
       VALUES ($1, 0, $2)
       ON CONFLICT (agent_id) DO UPDATE
         SET applied_config_version = $3, applied_generation = $2
         WHERE agent_config.config_version = $3
       RETURNING *`,
      [agentId, generation, composedVersion],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23503', 'agent_config_agent_fk')) {
      return undefined;
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    return { applied: false };
  }
  if (row.applied_config_version !== composedVersion) {
    return { applied: false };
  }
  return { applied: true, config: toAgentConfig(row) };
}
