// `global_network_policy` SQL store (#91, 10.2; ADR-012 amendment
// 2026-11-04): the admin-saved singleton ceiling that supersedes the
// deployment default (`AGENT_NETWORK_GLOBAL_ALLOW`) once an admin saves.
// Migration `010-global-network-policy.sql` owns the DDL — the `id = 1`
// singleton CHECK, the `mode` CHECK and the two `text[]` columns; there is
// deliberately NO seed row (an auto-seeded `open` row would silently open a
// restricted deployment on upgrade). Query shape follows
// `approved-rules-store.ts`: `Queryable` first arg, a `<Row>` interface
// mirroring the snake_case columns, `$n` parameters only, no ORM, no pool
// singleton. Hosts are non-secret policy; never a credential value here
// (invariant 3).
import type { GlobalNetworkMode } from '@agents-jukebox/shared';
import { normalizeAgentHost } from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface GlobalNetworkPolicyDbRow {
  id: number;
  mode: string;
  allowed_hosts: string[];
  blocked_hosts: string[];
  updated_by: string;
  updated_at: Date;
}

/** The stored row in camelCase. `mode` is narrowed after the column CHECK
 *  and the read-time host normalization below; `updatedAt` is ISO-8601. */
export interface GlobalNetworkPolicyRow {
  mode: GlobalNetworkMode;
  allowedHosts: string[];
  blockedHosts: string[];
  updatedBy: string; // the admin's Keycloak sub
  updatedAt: string;
}

/** The write path (the route parses and validates the wire body; the store
 *  writes parameterized values only). `updatedAt` always moves. */
export interface UpsertGlobalNetworkPolicyInput {
  mode: GlobalNetworkMode;
  allowedHosts: string[];
  blockedHosts: string[];
  updatedBy: string;
}

/** Read-time normalization — the env loader's guarantee (`config.ts`'s
 *  `loadNetworkGlobalAllow`): the composer compares already-lowercased
 *  composed hosts exactly, so a mixed-case stored entry would silently deny
 *  its host instead of admitting it. An entry `normalizeAgentHost` refuses —
 *  an IP literal, a bare `*`, a malformed wildcard — THROWS: a manual INSERT
 *  that bypassed the API must fail loud (the caller maps it to a sanitized
 *  502), never widen or narrow the ceiling silently. The value is included
 *  in the message: policy data is non-secret. */
function normalizeStoredHosts(column: string, entries: string[]): string[] {
  return entries.map((entry) => {
    const host = normalizeAgentHost(entry);
    if (host === undefined) {
      throw new Error(
        `global_network_policy.${column} entry ${JSON.stringify(entry)} is not a hostname or *.domain pattern`,
      );
    }
    return host;
  });
}

function toRow(row: GlobalNetworkPolicyDbRow): GlobalNetworkPolicyRow {
  // The column CHECK constrains these two values; anything else means the
  // migration did not run or was edited (fail loud, never a guess).
  if (row.mode !== 'open' && row.mode !== 'allowlist') {
    throw new Error(
      `global_network_policy.mode holds an unknown value: ${JSON.stringify(row.mode)}`,
    );
  }
  return {
    mode: row.mode,
    allowedHosts: normalizeStoredHosts('allowed_hosts', row.allowed_hosts),
    blockedHosts: normalizeStoredHosts('blocked_hosts', row.blocked_hosts),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getGlobalNetworkPolicy(
  db: Queryable,
): Promise<GlobalNetworkPolicyRow | undefined> {
  const result = await db.query<GlobalNetworkPolicyDbRow>(
    'SELECT * FROM global_network_policy WHERE id = 1',
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRow(row);
}

/** Atomic last-write-wins on the singleton: one `INSERT … ON CONFLICT (id)
 *  DO UPDATE`, no read-then-write window between replicas. */
export async function upsertGlobalNetworkPolicy(
  db: Queryable,
  input: UpsertGlobalNetworkPolicyInput,
): Promise<GlobalNetworkPolicyRow> {
  const result = await db.query<GlobalNetworkPolicyDbRow>(
    `INSERT INTO global_network_policy (id, mode, allowed_hosts, blocked_hosts, updated_by, updated_at)
     VALUES (1, $1, $2, $3, $4, now())
     ON CONFLICT (id) DO UPDATE
       SET mode = EXCLUDED.mode,
           allowed_hosts = EXCLUDED.allowed_hosts,
           blocked_hosts = EXCLUDED.blocked_hosts,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [input.mode, input.allowedHosts, input.blockedHosts, input.updatedBy],
  );
  const row = result.rows[0];
  if (row === undefined) {
    // RETURNING always yields the written row; an absent one is a driver bug,
    // never a state to paper over.
    throw new Error('upsertGlobalNetworkPolicy returned no row');
  }
  return toRow(row);
}
