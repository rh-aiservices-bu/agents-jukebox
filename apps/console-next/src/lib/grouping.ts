/**
 * Sidebar grouping (#522). Pure functions over the agent list, the per-agent
 * session lists and the harness catalog:
 *
 * - *By agent*: one section per agent, its chat sessions newest-first nested
 *   under it, and one terminal entry (never more — a terminal is one
 *   persistent tmux session) when the harness declares `terminal`.
 * - *Recent*: sessions bucketed by local date (Today / Yesterday / Earlier),
 *   newest first, each naming its agent; terminal entries follow in one
 *   **Open terminals** group (a terminal has no date to bucket).
 *
 * When the catalog read failed, `terminal` is offered for every agent whose
 * primary interface is not `chat`.
 */
import type {
  AgentPresenceState,
  AgentSummary,
  HarnessInterface,
  SessionSummary,
} from '@agents-jukebox/shared';

export interface SessionNavItem {
  kind: 'session';
  agentId: string;
  sessionId: string;
  title: string;
  at: string;
  ended: boolean;
}

export interface TerminalNavItem {
  kind: 'terminal';
  agentId: string;
  presence?: AgentPresenceState;
}

export type NavItem = SessionNavItem | TerminalNavItem;

export interface NavSection {
  key: string;
  label: string;
  items: NavItem[];
}

export type InterfaceCatalog = Record<string, HarnessInterface[]> | undefined;

/** #581 — an administrator may operate an agent, never read its content: the
 *  backend refuses the terminal, the proxied app and session content for a
 *  non-owner admin, so no view, nav entry or deep link offers them. */
export function contentDenied(agent: Pick<AgentSummary, 'role'>): boolean {
  return agent.role === 'admin';
}

/** The views a workspace offers. `undefined` catalog = both (the workspace's
 *  default tab then follows `primaryInterface`). */
export function viewsFor(agent: AgentSummary, catalog: InterfaceCatalog): HarnessInterface[] {
  if (contentDenied(agent)) {
    return [];
  }
  const declared = catalog?.[agent.harness];
  if (declared === undefined) {
    return ['chat', 'terminal'];
  }
  return declared;
}

export function hasTerminalView(agent: AgentSummary, catalog: InterfaceCatalog): boolean {
  if (contentDenied(agent)) {
    return false;
  }
  const declared = catalog?.[agent.harness];
  if (declared !== undefined) {
    return declared.includes('terminal');
  }
  return agent.primaryInterface !== 'chat';
}

export function sessionAt(session: SessionSummary): string {
  return session.lastEventAt ?? session.createdAt;
}

export function sessionTitle(session: SessionSummary): string {
  return session.title.trim() === '' ? 'Untitled session' : session.title;
}

function sessionItem(agentId: string, session: SessionSummary): SessionNavItem {
  return {
    kind: 'session',
    agentId,
    sessionId: session.id,
    title: sessionTitle(session),
    at: sessionAt(session),
    ended: session.state === 'ended',
  };
}

function newestFirst(sessions: readonly SessionSummary[] | undefined): SessionSummary[] {
  return [...(sessions ?? [])].sort((a, b) => sessionAt(b).localeCompare(sessionAt(a)));
}

export function byAgentSections(
  agents: readonly AgentSummary[],
  sessionsByAgent: Record<string, SessionSummary[] | undefined>,
  catalog: InterfaceCatalog,
): NavSection[] {
  return agents.map((agent) => {
    const items: NavItem[] = contentDenied(agent)
      ? []
      : newestFirst(sessionsByAgent[agent.id]).map((session) => sessionItem(agent.id, session));
    if (hasTerminalView(agent, catalog)) {
      const terminal: TerminalNavItem = { kind: 'terminal', agentId: agent.id };
      if (agent.presence?.state !== undefined) {
        terminal.presence = agent.presence.state;
      }
      items.push(terminal);
    }
    return { key: `agent:${agent.id}`, label: agent.name, items };
  });
}

export type DayBucket = 'today' | 'yesterday' | 'earlier';

/** Local-calendar bucket of an ISO timestamp. */
export function dayBucket(iso: string, now: Date): DayBucket {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) {
    return 'earlier';
  }
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const days = Math.round((startOfToday - startOfThen) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return 'earlier';
}

const BUCKET_LABELS: Record<DayBucket, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  earlier: 'Earlier',
};

export function recentSections(
  agents: readonly AgentSummary[],
  sessionsByAgent: Record<string, SessionSummary[] | undefined>,
  catalog: InterfaceCatalog,
  now: Date = new Date(),
): NavSection[] {
  const scoped = agents.filter((agent) => !contentDenied(agent));
  const byAgent = new Map(scoped.map((agent) => [agent.id, agent]));
  const all: SessionNavItem[] = [];
  for (const agent of scoped) {
    for (const session of newestFirst(sessionsByAgent[agent.id])) {
      all.push(sessionItem(agent.id, session));
    }
  }
  all.sort((a, b) => b.at.localeCompare(a.at));

  const sections: NavSection[] = [];
  for (const bucket of ['today', 'yesterday', 'earlier'] as const) {
    const items = all.filter((item) => dayBucket(item.at, now) === bucket);
    if (items.length > 0) {
      sections.push({ key: bucket, label: BUCKET_LABELS[bucket], items });
    }
  }

  const terminals: NavItem[] = [];
  for (const agent of agents) {
    if (!byAgent.has(agent.id) || !hasTerminalView(agent, catalog)) continue;
    const terminal: TerminalNavItem = { kind: 'terminal', agentId: agent.id };
    if (agent.presence?.state !== undefined) {
      terminal.presence = agent.presence.state;
    }
    terminals.push(terminal);
  }
  if (terminals.length > 0) {
    sections.push({ key: 'terminals', label: 'Open terminals', items: terminals });
  }
  return sections;
}
