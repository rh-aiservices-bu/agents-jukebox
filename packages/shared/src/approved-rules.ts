// Approved network-rule wire types and path builders (#193, M14 — the
// show/revoke surface over `agent_approved_rules`). Both protocol homes
// change together — see the two route sections in
// docs/architecture/api.md.
//
// The wire carries hosts, ports, binary names, rule names and Keycloak
// subs only: no token and no credential value ever appears here
// (invariant 3, the network-requests.ts rule). The revoke response
// deliberately carries NO per-host provenance — the effective-policy
// report (`EffectiveNetworkHost.sources`) stays the single provenance
// source, refreshed after the revoke; a second, partial copy here would
// disagree for `credential` sources, which the live-apply composition
// omits on purpose (#177).

/** One chunk-scoped approval row: the table's PK is
 *  `(agent_id, chunk_id, host, port)`, so the same host:port may appear
 *  under several chunk ids (the UI groups them; the revoke removes them
 *  all). */
export interface AgentApprovedRule {
  chunkId: string;
  ruleName: string;
  host: string;
  port: number;
  binaries: string[];
  // #93/#112 (c) — the chunk's gateway origin at decide time.
  origin: 'denial' | 'advisor';
  // The raw Keycloak sub (the `PolicyAuditEntry.approvedBy` precedent,
  // policy-admin.ts) — non-secret principal data.
  approvedBy: string;
  approvedAt: string; // ISO
}

export interface AgentApprovedRulesResponse {
  rules: AgentApprovedRule[];
}

/** The revoke answer: `removed: false` = no stored row (an idempotent
 *  retry that still recomposes, healing a previous failed apply);
 *  `applied: 'pending'` = the sandbox was not running, so the change
 *  applies on the next start/recreate (`restartRequired` is set). */
export interface RevokeApprovedRuleResponse {
  removed: boolean;
  applied: 'live' | 'pending';
}

/** `GET` route returning one agent's approved rules (chunk-scoped). */
export function agentApprovedRulesPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/approved-rules`;
}

/** `DELETE` route revoking every stored row for one exact `host:port`. */
export function agentApprovedRuleRevokePath(agentId: string, host: string, port: number): string {
  return `/api/agents/${encodeURIComponent(agentId)}/approved-rules/${encodeURIComponent(
    host,
  )}/${port}`;
}
