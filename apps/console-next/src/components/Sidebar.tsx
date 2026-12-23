/**
 * The persistent sidebar (#522): brand, *New agent*, the grouping switch, the
 * tree (*By agent* or *Recent*), then approvals, settings and the user row.
 * One source of navigation for the whole app; every entry is a real link, so
 * keyboard and middle-click work.
 */

import { totalPendingApprovals } from '@agents-jukebox/client-logic/approvals';
import type { AgentSummary } from '@agents-jukebox/shared';
import type { ReactElement } from 'react';
import { Link, useLocation } from 'react-router';
import { useSession } from '../auth/AuthGate';
import { useAgentsContext } from '../data/agents';
import { useSessionsContext } from '../data/sessions';
import { avatarIndex, initials } from '../lib/format';
import { byAgentSections, type NavItem, type NavSection, recentSections } from '../lib/grouping';
import { useUi } from '../settings/UiProvider';
import { StatusDot } from './StatusDot';

export interface SidebarProps {
  onNewAgent: () => void;
}

function sessionPath(agentId: string, sessionId: string): string {
  return `/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`;
}

function terminalPath(agentId: string): string {
  return `/agents/${encodeURIComponent(agentId)}/terminal`;
}

function agentPath(agentId: string): string {
  return `/agents/${encodeURIComponent(agentId)}`;
}

function NavEntry({
  item,
  agent,
  current,
}: {
  item: NavItem;
  agent: AgentSummary | undefined;
  current: boolean;
}): ReactElement {
  if (item.kind === 'session') {
    return (
      <Link
        className="nav-item"
        to={sessionPath(item.agentId, item.sessionId)}
        aria-current={current ? 'page' : undefined}
        title={item.title}
      >
        <span className="grow">{item.title}</span>
        {item.ended ? <span className="tag">Ended</span> : null}
      </Link>
    );
  }
  return (
    <Link
      className="nav-item"
      to={terminalPath(item.agentId)}
      aria-current={current ? 'page' : undefined}
      title={`${agent?.name ?? item.agentId} terminal`}
    >
      <span className="grow">Terminal</span>
      <StatusDot presence={item.presence} status={agent?.status} label="terminal presence" />
    </Link>
  );
}

function RecentEntry({
  item,
  agent,
  current,
}: {
  item: NavItem;
  agent: AgentSummary | undefined;
  current: boolean;
}): ReactElement {
  if (item.kind === 'session') {
    return (
      <Link
        className="nav-item"
        to={sessionPath(item.agentId, item.sessionId)}
        aria-current={current ? 'page' : undefined}
        title={`${item.title} — ${agent?.name ?? item.agentId}`}
      >
        <span className="grow">{item.title}</span>
        <span className="muted">{agent?.name ?? ''}</span>
      </Link>
    );
  }
  return (
    <Link
      className="nav-item"
      to={terminalPath(item.agentId)}
      aria-current={current ? 'page' : undefined}
    >
      <span className="grow">{agent?.name ?? item.agentId} terminal</span>
      <StatusDot presence={item.presence} status={agent?.status} label="terminal presence" />
    </Link>
  );
}

export function Sidebar({ onNewAgent }: SidebarProps): ReactElement {
  const { settings, themeIndex, theme, setTheme, setGrouping } = useUi();
  const { agents, interfaces, loading } = useAgentsContext();
  const { byAgent } = useSessionsContext();
  const session = useSession();
  const location = useLocation();

  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const sections: NavSection[] =
    settings.sidebarGrouping === 'agent'
      ? byAgentSections(agents, byAgent, interfaces)
      : recentSections(agents, byAgent, interfaces);

  const currentAgentId = /^\/agents\/([^/]+)/.exec(location.pathname)?.[1];
  const approvals = totalPendingApprovals(agents);
  const avatar = `var(--aj-avatar-${avatarIndex(session.user.sub, theme.avatar.length)})`;

  const isCurrent = (item: NavItem): boolean => {
    if (item.kind === 'session') {
      return location.pathname === sessionPath(item.agentId, item.sessionId);
    }
    return location.pathname === terminalPath(item.agentId);
  };

  return (
    <aside className="sidebar" aria-label="Main navigation">
      <Link className="brand" to="/" aria-label="Jukebox Next home">
        <span className="brand-mark" aria-hidden="true">
          J
        </span>
        <span>
          <span className="brand-name">Jukebox</span>
          <span className="brand-sub">agents, sessions, terminal</span>
        </span>
      </Link>

      <button type="button" className="btn btn-primary btn-new" onClick={onNewAgent}>
        New agent
      </button>

      <fieldset className="switch">
        <legend className="sr-only">Group sessions</legend>
        <button
          type="button"
          aria-pressed={settings.sidebarGrouping === 'agent'}
          onClick={() => setGrouping('agent')}
        >
          By agent
        </button>
        <button
          type="button"
          aria-pressed={settings.sidebarGrouping === 'recent'}
          onClick={() => setGrouping('recent')}
        >
          Recent
        </button>
      </fieldset>

      <nav className="nav" aria-label="Agents and sessions">
        {loading && agents.length === 0 ? <p className="muted">Loading agents…</p> : null}
        {!loading && agents.length === 0 ? (
          <p className="muted">No agents yet. Create one in the classic console.</p>
        ) : null}
        {sections.map((section) => {
          const agent = byId.get(section.key.replace(/^agent:/, ''));
          return (
            <div className="nav-group" key={section.key}>
              <h3>{section.label}</h3>
              {settings.sidebarGrouping === 'agent' && agent !== undefined ? (
                <Link
                  className="nav-item"
                  to={agentPath(agent.id)}
                  aria-current={location.pathname === agentPath(agent.id) ? 'page' : undefined}
                >
                  <span
                    className="avatar"
                    style={{
                      background: `var(--aj-avatar-${avatarIndex(agent.id, theme.avatar.length)})`,
                    }}
                    aria-hidden="true"
                  >
                    {initials(agent.name)}
                  </span>
                  <span className="grow">{agent.name}</span>
                  <StatusDot status={agent.status} label={`${agent.name} status`} />
                </Link>
              ) : null}
              <div className={settings.sidebarGrouping === 'agent' ? 'nav-sub' : ''}>
                {section.items.map((item) =>
                  settings.sidebarGrouping === 'agent' ? (
                    <NavEntry
                      key={item.kind === 'session' ? item.sessionId : `terminal:${item.agentId}`}
                      item={item}
                      agent={agent}
                      current={isCurrent(item)}
                    />
                  ) : (
                    <RecentEntry
                      key={
                        item.kind === 'session'
                          ? `${item.agentId}:${item.sessionId}`
                          : `terminal:${item.agentId}`
                      }
                      item={item}
                      agent={byId.get(item.agentId)}
                      current={isCurrent(item)}
                    />
                  ),
                )}
              </div>
            </div>
          );
        })}
      </nav>

      <div className="sidebar-foot">
        <Link
          className="nav-item"
          to="/approvals"
          aria-current={location.pathname === '/approvals' ? 'page' : undefined}
        >
          <span className="grow">Approvals</span>
          <span className="count">{approvals}</span>
        </Link>
        {currentAgentId !== undefined ? (
          <Link
            className="nav-item"
            to={`/agents/${currentAgentId}/settings`}
            aria-current={location.pathname.endsWith('/settings') ? 'page' : undefined}
          >
            <span className="grow">Settings</span>
          </Link>
        ) : (
          <span className="user-row">Settings open inside an agent workspace</span>
        )}
        <label className="user-row">
          <span className="avatar" style={{ background: avatar }} aria-hidden="true">
            {initials(session.user.username)}
          </span>
          <span className="grow">{session.user.username}</span>
          <select
            aria-label="Theme"
            value={settings.theme}
            onChange={(event) => setTheme(event.target.value)}
          >
            {themeIndex.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
        <a className="nav-item" href="/">
          <span className="grow">Classic console</span>
        </a>
        <button type="button" className="nav-item" onClick={() => void session.signOut()}>
          <span className="grow">Sign out</span>
        </button>
      </div>
    </aside>
  );
}
