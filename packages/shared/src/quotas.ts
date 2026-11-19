// Quotas wire shapes (#94, 10.5; ADR-010 amendment 2026-11-04): the
// DB-backed singleton that supersedes the deploy-time `AGENT_MAX_PER_USER`
// env as the enforcement source (the env stays the seed/fallback), the
// caller's usage projection on `GET /api/quotas`, and the admin write body on
// `PUT /api/admin/quotas`. Change `apps/backend/src/db/migrations/009-quotas.sql`,
// this module and the quota sections of `docs/architecture/api.md` together.
//
// `0 = no cap` for both limits (the `AgentLimits.maxAgentsPerUser` semantics).
// The usage numbers are LIVE projections (`ownedAgents` counts rows,
// `runningAgents` counts the gateway status sweep) — never stored counters
// (ADR-010 #80 amendment). No credential material is involved (invariant 3).

/** The singleton's two limits (`QuotasSettings` is the admin write's reply). */
export interface QuotasSettings {
  maxAgentsPerUser: number; // 0 = no cap
  maxRunningAgentsPerUser: number; // 0 = no cap
}

/** `GET /api/quotas`: the limits plus the caller's own usage. */
export interface QuotasUsage extends QuotasSettings {
  ownedAgents: number; // rows owned by the caller (shared agents excluded)
  runningAgents: number; // the caller's owned agents projected running/starting
}

/** `PUT /api/admin/quotas`: at least one field; `key`-less partial patch. */
export interface UpdateQuotasRequest {
  maxAgentsPerUser?: number;
  maxRunningAgentsPerUser?: number;
}

/** The bound the admin write enforces — the `limits.ts` env ceiling. */
export const QUOTAS_MAX_VALUE = 10_000;

/** Integer within `0..QUOTAS_MAX_VALUE` (the `AGENT_MAX_PER_USER` rule). */
export function isValidQuotaValue(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= QUOTAS_MAX_VALUE
  );
}

/** `GET` — the caller's usage plus the singleton's limits (any session). */
export function quotasPath(): string {
  return '/api/quotas';
}

/** `PUT` — the admin write (`preHandler: requireAdmin`). */
export function adminQuotasPath(): string {
  return '/api/admin/quotas';
}
