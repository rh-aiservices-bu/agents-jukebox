// Admin advanced policy panel wire types (#93, 10.4): the shapes
// `GET /api/admin/agents/:id/policy` and
// `PUT /api/admin/agents/:id/policy-override` return, plus the frontend
// path builders. Change both protocol homes together — see the two route
// sections in docs/architecture/api.md.
//
// The report carries hosts, paths and Keycloak subs — non-secret
// policy/principal data (ADR-012); the panel renders only to admins and
// the backend re-decides that on every call (invariant 8). No token and
// no credential value ever appears here: the review token stays
// backend-only (invariant 3, the network-requests.ts rule) and the
// prover's `validationResult` is rendered verbatim, bounded at 4096
// characters by the route (never collapsed beyond that).

import type { GlobalNetworkPolicySource } from './global-network-policy.js';
import type { EffectiveNetworkHost } from './network-policy.js';

/** One approval-audit row: the gateway's draft history (when/what — the
 *  `DraftHistoryEntry` fields; there is no approver field on the proto,
 *  plan correction 9) joined on `chunkId` with the console's
 *  `agent_approved_rules` rows (who — `approved_by`, migration 007/011).
 *  `approvedBy: null` = RPC-only corroboration, no console row (an
 *  approval predating the console table, or a rejection/clear event,
 *  which record no rule). */
export interface PolicyAuditEntry {
  eventTime: string | null; // the gateway DraftHistoryEntry.eventTime, ISO
  eventType: string; // 'approved' | 'rejected' | 'denial_detected' | …
  description: string; // the gateway's free text
  chunkId: string; // the join key
  approvedBy: string | null; // the console table (authoritative); raw sub
}

/** One approved draft chunk's prover output, verbatim (OQ3: the
 *  candidate-level prover verdict does not exist on 0.1.5 — this is the
 *  per-chunk `PolicyChunk.validationResult`, displayed never swallowed). */
export interface AgentPolicyChunkVerdict {
  chunkId: string;
  ruleName: string;
  validationResult: string;
}

/** The stored per-agent policy override as `GET` reports it. The raw
 *  YAML is proto camelCase (OQ2), fs/landlock/process only (OQ1: the PUT
 *  refuses a `network_policies` section, so the ceiling-governed network
 *  surface stays single-source). */
export interface AgentPolicyOverride {
  rawYaml: string;
  createdBy: string; // the last admin's Keycloak sub (raw, OQ5)
  updatedAt: string; // ISO
}

/** The ceiling-provenance block (OQ4): the #91 admin origin label — the
 *  ceiling is a filter, not a rule source, so "admin policy" labels this
 *  block rather than any individual rule. Shape = the #91 report's own
 *  fields; `updatedBy`/`updatedAt` null while the deployment default is
 *  in effect. */
export interface AgentPolicyCeiling {
  mode: 'allowlist' | 'open';
  allowedHosts: string[];
  blockedHosts: string[];
  updatedBy: string | null;
  updatedAt: string | null;
  source: GlobalNetworkPolicySource;
}

/** `GET /api/admin/agents/:id/policy` — the composed OpenShell policy
 *  (fs + landlock + composed network_policies, one camelCase dialect,
 *  OQ2), each rule's origin in `hosts[].sources`, the ceiling-provenance
 *  block, the stored override (or null), the approval audit trail and the
 *  approved chunks' prover verdicts. `hosts` is the composer's per-host
 *  provenance (`EffectiveNetworkHost`); `audit`/`chunks` degrade to `[]`
 *  on a gateway failure (one warn, still 200). */
export interface AgentPolicyReport {
  composedYaml: string;
  hosts: readonly EffectiveNetworkHost[];
  ceiling: AgentPolicyCeiling;
  override: AgentPolicyOverride | null;
  audit: PolicyAuditEntry[];
  chunks: AgentPolicyChunkVerdict[];
}

/** The `PUT /api/admin/agents/:id/policy-override` body: the whole raw
 *  YAML document (proto camelCase, fs/landlock/process only). Applied at
 *  the agent's next recreate — never live (filesystem policy is
 *  startup-only, S2 §6; the PUT makes no gateway call). */
export interface PutPolicyOverrideRequest {
  yaml: string;
}

/** The `PUT` success body. */
export interface PutPolicyOverrideResponse {
  saved: true;
}

/** `GET` route returning one agent's composed policy report. */
export function agentPolicyPath(agentId: string): string {
  return `/api/admin/agents/${encodeURIComponent(agentId)}/policy`;
}

/** `PUT` route storing one agent's policy override. */
export function agentPolicyOverridePath(agentId: string): string {
  return `/api/admin/agents/${encodeURIComponent(agentId)}/policy-override`;
}
