// Quotas wire shapes (#94, 10.5; #143; ADR-010 amendments 2026-11-04 and
// 2026-11-24): the DB-backed singleton that supersedes the deploy-time
// `AGENT_MAX_PER_USER` env as the enforcement source (the env stays the
// seed/fallback), the caller's usage projection on `GET /api/quotas`, and the
// admin write body on `PUT /api/admin/quotas`. Change
// `apps/backend/src/db/migrations/009-quotas.sql` (and `014-kept-volumes.sql`
// for the kept bound, `028-idle-stop.sql` for the idle periods and the
// keep-running cap), this module and the quota sections of
// `docs/architecture/api.md` together.
//
// `0 = no cap` for all three limits (the `AgentLimits` semantics). The usage
// numbers are LIVE projections (`ownedAgents`/`keptVolumes` count rows,
// `runningAgents` counts the gateway status sweep) — never stored counters
// (ADR-010 #80 amendment). No credential material is involved (invariant 3).

/** #374 — compiled defaults pinned by migration 028's SQL DEFAULTs and the
 *  DB-gated test (the 009/014 rule). 0 disables idle stop for that class;
 *  maxKeepRunningMinutes 0 forbids the owner switch. */
export const DEFAULT_IDLE_STOP_MINUTES = 30;
export const DEFAULT_IDLE_STOP_TERMINAL_MINUTES = 120;
export const DEFAULT_MAX_KEEP_RUNNING_MINUTES = 480;

/** The singleton's limits (`QuotasSettings` is the admin write's reply). */
export interface QuotasSettings {
  maxAgentsPerUser: number; // 0 = no cap
  maxRunningAgentsPerUser: number; // 0 = no cap
  maxKeptVolumesPerUser: number; // 0 = no bound
  idleStopMinutes: number; // #374, 0 = disabled (chat)
  idleStopTerminalMinutes: number; // #374, 0 = disabled (terminal-only)
  maxKeepRunningMinutes: number; // #374, 0 = keep-running forbidden
}

/** `GET /api/quotas`: the limits plus the caller's own usage. */
export interface QuotasUsage extends QuotasSettings {
  ownedAgents: number; // rows owned by the caller (shared agents excluded)
  runningAgents: number; // the caller's owned agents projected running/starting
  keptVolumes: number; // the caller's own agent_kept_volumes rows (a live count)
}

/** `PUT /api/admin/quotas`: at least one field; `key`-less partial patch. */
export interface UpdateQuotasRequest {
  maxAgentsPerUser?: number;
  maxRunningAgentsPerUser?: number;
  maxKeptVolumesPerUser?: number;
  // #374 — minutes; 0 disables (periods) / forbids (cap).
  idleStopMinutes?: number;
  idleStopTerminalMinutes?: number;
  maxKeepRunningMinutes?: number;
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
