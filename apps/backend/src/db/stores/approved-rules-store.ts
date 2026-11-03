// `agent_approved_rules` SQL store (#111, ADR-012 § Amendment 2026-10-22):
// the console's copy of what the gateway approved for one agent — one row
// per (agent, chunk, endpoint) — recomposed on recreate/live-apply by 9.3
// (the curated setPolicy REPLACES the whole policy, so a composition
// without the stored rows would wipe every approved rule off a running
// sandbox). Migration `007-agent-approved-rules.sql` owns the DDL —
// `(agent_id, chunk_id, host, port)` PK, the agent FK CASCADE, and the
// port CHECK. This module adds no migration and never stores a credential
// value (invariant 3). Query shape follows `agent-credential-store.ts`:
// `Queryable` first arg, a `<Row>` interface, `$n` parameters only, no
// ORM, no pool singleton.

import {
  AGENT_ID_PATTERN,
  type ApprovedNetworkRule,
  normalizeAgentHost,
} from '@agents-jukebox/shared';

import type { Queryable } from '../connection.js';

interface ApprovedRuleRow {
  host: string;
  port: number;
  binaries: string[];
}

export interface ApprovedRuleRowInput {
  agentId: string;
  chunkId: string;
  ruleName: string;
  endpoints: ReadonlyArray<{ host: string; port: number }>;
  binaries: readonly string[];
  approvedBy: string;
}

// Merge duplicate (host, port) rows — the PK is chunk-scoped, so two chunk
// ids may approve the same host:port — by unioning `binaries`. Output is
// shaped exactly #86's `ApprovedNetworkRule` (shared network-policy.ts).
function mergeRows(rows: ApprovedRuleRow[]): ApprovedNetworkRule[] {
  const byHostPort = new Map<string, ApprovedNetworkRule>();
  for (const row of rows) {
    const key = `${row.host}\u0000${row.port}`;
    const existing = byHostPort.get(key);
    if (existing === undefined) {
      byHostPort.set(key, { host: row.host, port: row.port, binaries: [...row.binaries] });
    } else {
      const merged = new Set([...existing.binaries, ...row.binaries]);
      existing.binaries = [...merged];
    }
  }
  return [...byHostPort.values()];
}

export async function listApprovedNetworkRules(
  db: Queryable,
  agentId: string,
): Promise<ApprovedNetworkRule[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return [];
  }
  const result = await db.query<ApprovedRuleRow>(
    'SELECT host, port, binaries FROM agent_approved_rules WHERE agent_id = $1 ORDER BY host, port',
    [agentId],
  );
  return mergeRows(result.rows);
}

// One parameterized multi-row INSERT … ON CONFLICT DO NOTHING — the flat
// ($1,$2,$3,$4,$5,$6,$7), ($1,$8,…) list keeps every value a bound
// parameter (the store convention bans value interpolation, not
// parameterized VALUES). No transaction: the insert is idempotent
// (ON CONFLICT DO NOTHING), and a 23503 FK violation (the agent deleted in
// a race) THROWS — the route catches/logs/absorbs; never a silent swallow
// (the row is the recreate copy).
export async function recordApprovedNetworkRule(
  db: Queryable,
  input: ApprovedRuleRowInput,
): Promise<void> {
  if (!AGENT_ID_PATTERN.test(input.agentId)) {
    return;
  }
  // Defence in depth (round-1 M6/L2): only endpoints the composer and the
  // CHECK can read survive the insert — a normalized, non-wildcard host
  // and an integer port 1..65535. One refused endpoint would abort the
  // ATOMIC multi-row INSERT and lose every valid endpoint of the chunk
  // with it, so they are filtered here; if none survive, no query runs.
  // The NORMALIZED host is what gets bound (round-2 L4): the PK and the
  // composer's exact compare are case-sensitive, so a future caller
  // passing `API.Example.com` must not create a second row for
  // `api.example.com`.
  const endpoints = input.endpoints.flatMap(({ host, port }) => {
    const normalized = normalizeAgentHost(host);
    if (
      normalized === undefined ||
      normalized.startsWith('*.') ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return [];
    }
    return [{ host: normalized, port }];
  });
  if (endpoints.length === 0) {
    return;
  }
  const values: unknown[] = [input.agentId, input.ruleName, input.binaries, input.approvedBy];
  const rows: string[] = [];
  // $1 = agentId, $2 = ruleName, $3 = binaries (one array reused),
  // $4 = approvedBy; each endpoint row binds its own chunkId/host/port.
  for (const endpoint of endpoints) {
    const chunkIdParam = `$${values.length + 1}`;
    values.push(input.chunkId);
    const hostParam = `$${values.length + 1}`;
    values.push(endpoint.host);
    const portParam = `$${values.length + 1}`;
    values.push(endpoint.port);
    rows.push(`($1, ${chunkIdParam}, ${hostParam}, ${portParam}, $3, $2, $4)`);
  }
  await db.query(
    `INSERT INTO agent_approved_rules (agent_id, chunk_id, host, port, binaries, rule_name, approved_by)
     VALUES ${rows.join(', ')}
     ON CONFLICT DO NOTHING`,
    values,
  );
}
