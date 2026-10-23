// Per-user agent cap (#139, ADR-010 amendment). `AGENT_MAX_PER_USER` is a
// deploy-time value (chart `agentLimits.maxPerUser` / dev-install
// `AGENT_MAX_PER_USER`); runtime admin adjustment is #141.

export interface AgentLimits {
  maxAgentsPerUser: number; // 0 = no cap
}

export const DEFAULT_MAX_AGENTS_PER_USER = 5;

const AGENT_MAX_PER_USER_PATTERN = /^(0|[1-9][0-9]{0,4})$/;
const AGENT_MAX_PER_USER_CEILING = 10_000;

export function loadAgentLimits(env: Record<string, string | undefined>): AgentLimits {
  const raw = env.AGENT_MAX_PER_USER;
  if (raw === undefined || raw === '') {
    return { maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER };
  }
  if (!AGENT_MAX_PER_USER_PATTERN.test(raw) || Number(raw) > AGENT_MAX_PER_USER_CEILING) {
    throw new Error(
      `AGENT_MAX_PER_USER value ${raw} is not an integer between 0 and ${AGENT_MAX_PER_USER_CEILING}`,
    );
  }
  return { maxAgentsPerUser: Number(raw) };
}
