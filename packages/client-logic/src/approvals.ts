// Pending approvals per agent (#659). Counts ride `AgentSummary.pendingNetworkRequests`
// (the backend's 15 s TTL count cache); entries come from per-agent
// `useNetworkRequests` polls. Nothing here decides authorization — the
// backend refuses every call (invariant 8).
import type { AgentSummary } from '@agents-jukebox/shared';

export function totalPendingApprovals(agents: readonly AgentSummary[]): number {
  return agents.reduce((sum, agent) => sum + (agent.pendingNetworkRequests ?? 0), 0);
}

/** Agents that actually have rows waiting — the list behind the count. An
 *  agent with a stale count of 0 is omitted; the hook is the source of truth
 *  once mounted. */
export function agentsWithPending(agents: readonly AgentSummary[]): AgentSummary[] {
  return agents.filter((agent) => (agent.pendingNetworkRequests ?? 0) > 0);
}
