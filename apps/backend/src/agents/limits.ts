// Per-user agent bounds (#139, #143; ADR-010 amendments). Both values are
// seeded from the deployment (chart `agentLimits.maxPerUser` /
// `maxKeptVolumesPerUser`, dev-install `AGENT_MAX_PER_USER` /
// `AGENT_MAX_KEPT_VOLUMES_PER_USER`) — since #94/#143 they are the
// SEED/fallback of the DB `quotas` singleton (`db/stores/quotas-store.ts`),
// which is the enforcement source once an administrator edits it; they still
// back a DB-free app and the boot seed (`seedQuotasFromEnv`). Per-user
// overrides remain #141.
//
// `maxAgentsPerUser` bounds owned agent ROWS (the create cap).
// `maxKeptVolumesPerUser` bounds one owner's ledger rows — the PVCs kept by
// `DELETE /api/agents/:id?deleteData=false`; it is counted on that delete
// only, so it can never lock a create.

export interface AgentLimits {
  maxAgentsPerUser: number; // 0 = no cap
  maxKeptVolumesPerUser: number; // 0 = no bound
}

export const DEFAULT_MAX_AGENTS_PER_USER = 5;
export const DEFAULT_MAX_KEPT_VOLUMES_PER_USER = 5;

const AGENT_MAX_PER_USER_PATTERN = /^(0|[1-9][0-9]{0,4})$/;
const AGENT_MAX_PER_USER_CEILING = 10_000;

function loadBound(raw: string | undefined, envName: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!AGENT_MAX_PER_USER_PATTERN.test(raw) || Number(raw) > AGENT_MAX_PER_USER_CEILING) {
    throw new Error(
      `${envName} value ${raw} is not an integer between 0 and ${AGENT_MAX_PER_USER_CEILING}`,
    );
  }
  return Number(raw);
}

export function loadAgentLimits(env: Record<string, string | undefined>): AgentLimits {
  return {
    maxAgentsPerUser: loadBound(
      env.AGENT_MAX_PER_USER,
      'AGENT_MAX_PER_USER',
      DEFAULT_MAX_AGENTS_PER_USER,
    ),
    maxKeptVolumesPerUser: loadBound(
      env.AGENT_MAX_KEPT_VOLUMES_PER_USER,
      'AGENT_MAX_KEPT_VOLUMES_PER_USER',
      DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
    ),
  };
}
