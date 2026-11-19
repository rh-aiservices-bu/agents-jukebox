// Admin global network policy wire shapes (#91, 10.2; ADR-012 amendment
// 2026-11-04): the singleton `global_network_policy` row as the API emits it,
// the PUT body, the list bound and the frontend path builder. Change
// `apps/backend/src/db/migrations/010-global-network-policy.sql`, this module
// and the two admin route sections of `docs/architecture/api.md` together.
//
// The ceiling is non-secret policy (host names only, ADR-012): no credential
// value ever passes through here (invariant 3). `updatedBy` is the caller's
// Keycloak sub (the `agent_shares.granted_by` precedent), never a display
// name. A bare `*` is never an entry in either list — `mode: 'open'` is its
// representation, so the mode and the lists can never disagree.

/** The ceiling's two shapes: an allowlist of hosts, or open (every host
 *  admitted). `open` is how a bare `*` is represented on the wire and in the
 *  database. */
export type GlobalNetworkMode = 'allowlist' | 'open';

/** Where the effective ceiling came from: the admin-saved database row, or
 *  the deployment default (`AGENT_NETWORK_GLOBAL_ALLOW`) before the first
 *  save. */
export type GlobalNetworkPolicySource = 'database' | 'env';

/** Per-list entry bound. The ceiling is a curation list, not a rule set: the
 *  composer's 512-rule budget bounds what the agent side contributes, and a
 *  ceiling longer than that budget is a misconfiguration, so the write path
 *  refuses it at the same number. */
export const GLOBAL_NETWORK_HOSTS_MAX = 512;

/** The effective ceiling as `GET /api/admin/network-policy` reports it and
 *  as a successful `PUT` answers. `updatedBy`/`updatedAt` are null while the
 *  deployment default is in effect; dates are ISO-8601 strings. */
export interface GlobalNetworkPolicy {
  mode: GlobalNetworkMode;
  allowedHosts: string[]; // empty in `open` mode
  blockedHosts: string[]; // denied in both modes (deny precedence)
  updatedBy: string | null; // the admin's Keycloak sub
  updatedAt: string | null;
  source: GlobalNetworkPolicySource;
}

/** The `PUT` body: the whole document, mode and both lists (last write
 *  wins). Entries are trimmed, lowercased and deduped server-side; exact
 *  hostnames and `*.domain` patterns are legal (a wildcard admits the
 *  subdomains, never the apex). */
export interface UpdateGlobalNetworkPolicyRequest {
  mode: GlobalNetworkMode;
  allowedHosts: string[];
  blockedHosts: string[];
}

/** `GET` (read) and `PUT` (replace) admin route. */
export function adminNetworkPolicyPath(): string {
  return '/api/admin/network-policy';
}
