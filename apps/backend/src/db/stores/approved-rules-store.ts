// `agent_approved_rules` SQL store (#111, ADR-012 § Amendment 2026-10-22;
// #93 adds the `origin` column and the audit read): the console's copy of
// what the gateway approved for one agent — one row per (agent, chunk,
// endpoint) — recomposed on recreate/live-apply by 9.3 (the curated
// setPolicy REPLACES the whole policy, so a composition without the stored
// rows would wipe every approved rule off a running sandbox). Migration
// `007-agent-approved-rules.sql` owns the base DDL (011 adds `origin`
// additively — never edit 007) — `(agent_id, chunk_id, host, port)` PK,
// the agent FK CASCADE, and the port CHECK. This module adds no migration
// and never stores a credential value (invariant 3). Query shape follows
// `agent-credential-store.ts`: `Queryable` first arg, a `<Row>` interface,
// `$n` parameters only, no ORM, no pool singleton.
//
// #193 adds exactly ONE delete path — the Configuration tab's revoke
// (`deleteApprovedNetworkRules`: every chunk row for one host:port) — and
// the chunk-scoped read the tab renders (`listApprovedRuleRows`). The
// composer's merged view (`listApprovedNetworkRules`) and the write path
// are unchanged: a bad row must still never land, so the approve refusals
// remain the first line and the revoke is incident response, the remedy of
// last resort.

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
  origin: string;
}

export interface ApprovedRuleRowInput {
  agentId: string;
  chunkId: string;
  ruleName: string;
  endpoints: ReadonlyArray<{ host: string; port: number }>;
  binaries: readonly string[];
  approvedBy: string;
  // #93/#112 (c): the chunk's gateway origin at decide time (`'denial'`
  // for an egress-denied chunk — every pre-#93 row's DEFAULT — `'advisor'`
  // for a policy-advisor proposal).
  origin: 'denial' | 'advisor';
}

// #193 — the chunk-scoped row the show route returns and the audit read
// projects from: the table's own columns, camelCased, one entry per
// stored (chunk, host, port) row.
export interface ApprovedRuleRowDetail {
  chunkId: string;
  ruleName: string;
  host: string;
  port: number;
  binaries: string[];
  origin: 'denial' | 'advisor';
  approvedBy: string;
  approvedAt: string; // ISO
}

interface ApprovedRuleDetailRow {
  chunk_id: string;
  rule_name: string;
  host: string;
  port: number;
  binaries: string[];
  origin: string;
  approved_by: string;
  approved_at: Date;
}

// Merge duplicate (host, port) rows — the PK is chunk-scoped, so two chunk
// ids may approve the same host:port — by unioning `binaries`. Output is
// shaped exactly #86's `ApprovedNetworkRule` (shared network-policy.ts);
// the group's origin is the first-seen row's (a host:port approved by both
// a denial and an advisor chunk keeps the first read's origin — the merge
// is ORDER BY host, port, so this is deterministic).
function mergeRows(rows: ApprovedRuleRow[]): ApprovedNetworkRule[] {
  const byHostPort = new Map<string, ApprovedNetworkRule>();
  for (const row of rows) {
    const key = `${row.host}\u0000${row.port}`;
    const existing = byHostPort.get(key);
    if (existing === undefined) {
      byHostPort.set(key, {
        host: row.host,
        port: row.port,
        binaries: [...row.binaries],
        origin: row.origin === 'advisor' ? 'advisor' : 'denial',
      });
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
    'SELECT host, port, binaries, origin FROM agent_approved_rules WHERE agent_id = $1 ORDER BY host, port',
    [agentId],
  );
  return mergeRows(result.rows);
}

// #193 — the ONE chunk-scoped row read (the Configuration tab's show route
// and the audit projection below): every stored approval, approver and
// timestamp included, ordered by host, port, then approval time so the
// UI's grouping is stable. Read-only, non-secret principal/policy data
// (invariant 3).
export async function listApprovedRuleRows(
  db: Queryable,
  agentId: string,
): Promise<ApprovedRuleRowDetail[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return [];
  }
  const result = await db.query<ApprovedRuleDetailRow>(
    `SELECT chunk_id, rule_name, host, port, binaries, origin, approved_by, approved_at
     FROM agent_approved_rules
     WHERE agent_id = $1
     ORDER BY host, port, approved_at`,
    [agentId],
  );
  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    ruleName: row.rule_name,
    host: row.host,
    port: row.port,
    binaries: [...row.binaries],
    origin: row.origin === 'advisor' ? 'advisor' : 'denial',
    approvedBy: row.approved_by,
    approvedAt: row.approved_at.toISOString(),
  }));
}

// #193 — the revoke's delete: every chunk row for ONE endpoint (the PK is
// chunk-scoped, so a host:port can have several — the merged chip must
// fully disappear). Returns the rows removed; the filters are the PK's
// leading `agent_id` plus the host/port pair, so the scan is bounded by
// that agent's rows (MAX_RULES is 512). No `revoked_at` marker: the hard
// delete is the durable revocation, and a marker would need a migration
// and break `recordApprovedNetworkRule`'s ON CONFLICT DO NOTHING
// re-approval.
export async function deleteApprovedNetworkRules(
  db: Queryable,
  agentId: string,
  host: string,
  port: number,
): Promise<number> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return 0;
  }
  const result = await db.query(
    'DELETE FROM agent_approved_rules WHERE agent_id = $1 AND host = $2 AND port = $3',
    [agentId, host, port],
  );
  return result.rowCount ?? 0;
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
  const values: unknown[] = [
    input.agentId,
    input.ruleName,
    input.binaries,
    input.approvedBy,
    input.origin,
  ];
  const rows: string[] = [];
  // $1 = agentId, $2 = ruleName, $3 = binaries (one array reused),
  // $4 = approvedBy, $5 = origin (#93); each endpoint row binds its own
  // chunkId/host/port.
  for (const endpoint of endpoints) {
    const chunkIdParam = `$${values.length + 1}`;
    values.push(input.chunkId);
    const hostParam = `$${values.length + 1}`;
    values.push(endpoint.host);
    const portParam = `$${values.length + 1}`;
    values.push(endpoint.port);
    rows.push(`($1, ${chunkIdParam}, ${hostParam}, ${portParam}, $3, $2, $4, $5)`);
  }
  await db.query(
    `INSERT INTO agent_approved_rules (agent_id, chunk_id, host, port, binaries, rule_name, approved_by, origin)
     VALUES ${rows.join(', ')}
     ON CONFLICT DO NOTHING`,
    values,
  );
}

// #93 — the audit join's console half (WHO approved; the gateway history
// RPC corroborates when/what and carries no approver field). One row per
// chunk (the earliest approval — a chunk's endpoint rows share one insert
// timestamp; ties break by chunk id), oldest first — the panel joins it on
// `chunkId`. #193 projects it from `listApprovedRuleRows` so the panel's
// WHO half and the show route cannot drift (one SQL statement, one
// ordering). Every stored row IS an approval record (denial-origin and
// advisor-origin alike); read-only, non-secret principal/policy data
// (invariant 3).
export async function listApprovedRuleAudit(
  db: Queryable,
  agentId: string,
): Promise<Array<{ chunkId: string; ruleName: string; approvedBy: string; approvedAt: string }>> {
  const rows = await listApprovedRuleRows(db, agentId);
  const byChunk = new Map<
    string,
    { chunkId: string; ruleName: string; approvedBy: string; approvedAt: string }
  >();
  for (const row of rows) {
    const existing = byChunk.get(row.chunkId);
    if (existing === undefined || row.approvedAt < existing.approvedAt) {
      byChunk.set(row.chunkId, {
        chunkId: row.chunkId,
        ruleName: row.ruleName,
        approvedBy: row.approvedBy,
        approvedAt: row.approvedAt,
      });
    }
  }
  return [...byChunk.values()].sort((a, b) => {
    if (a.approvedAt !== b.approvedAt) {
      return a.approvedAt < b.approvedAt ? -1 : 1;
    }
    return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
  });
}
