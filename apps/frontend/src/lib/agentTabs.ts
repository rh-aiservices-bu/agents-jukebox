/**
 * Agent page tab deep links (#380) — `?tab=` names the tab a card menu item
 * (Share, Configure) or a link opens. The parser accepts only the literals
 * the page renders; `agentTabPath` encodes the id and preserves the tab.
 */
export const AGENT_TAB_QUERY_PARAM = 'tab';

export type AgentTab = 'terminal' | 'chat' | 'sharing' | 'configuration' | 'policy';

const AGENT_TABS: readonly AgentTab[] = ['terminal', 'chat', 'sharing', 'configuration', 'policy'];

export function parseAgentTab(value: string | null | undefined): AgentTab | undefined {
  return value !== null && value !== undefined && (AGENT_TABS as readonly string[]).includes(value)
    ? (value as AgentTab)
    : undefined;
}

export function agentTabPath(agentId: string, tab: AgentTab): string {
  return `/agents/${encodeURIComponent(agentId)}?${AGENT_TAB_QUERY_PARAM}=${tab}`;
}
