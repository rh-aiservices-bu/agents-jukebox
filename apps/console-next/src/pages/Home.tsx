/**
 * Home (#522): agent cards (*Mine*, *Shared with me*), the quota line, the
 * pending-approval count and the recent sessions. Everything links into the
 * workspace or a session.
 */
import { getQuotas } from '@agents-jukebox/client-logic/agentApi';
import { totalPendingApprovals } from '@agents-jukebox/client-logic/approvals';
import type { AgentSummary, QuotasUsage } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusDot } from '../components/StatusDot';
import { useAgentsContext } from '../data/agents';
import { useSessionsContext } from '../data/sessions';
import { avatarIndex, formatWhen, initials } from '../lib/format';
import { contentDenied, sessionTitle } from '../lib/grouping';
import { useUi } from '../settings/UiProvider';

export interface HomeProps {
  onNewAgent: () => void;
}

function lastActivity(
  agent: AgentSummary,
  sessions: ReturnType<typeof useSessionsContext>['byAgent'],
): string | null {
  const list = sessions[agent.id] ?? [];
  let newest: string | null = null;
  for (const session of list) {
    const at = session.lastEventAt ?? session.createdAt;
    if (newest === null || at.localeCompare(newest) > 0) newest = at;
  }
  return newest;
}

function AgentCard({ agent }: { agent: AgentSummary }): ReactElement {
  const { byAgent } = useSessionsContext();
  const { theme } = useUi();
  const sessions = byAgent[agent.id];
  const at = lastActivity(agent, byAgent);
  const roleTag = agent.role === 'shared' ? 'Shared' : agent.role === 'admin' ? 'Admin view' : null;
  return (
    <Link className="card" to={`/agents/${encodeURIComponent(agent.id)}`}>
      <h3>
        <span
          className="avatar"
          style={{ background: `var(--aj-avatar-${avatarIndex(agent.id, theme.avatar.length)})` }}
          aria-hidden="true"
        >
          {initials(agent.name)}
        </span>{' '}
        {agent.name}
      </h3>
      <p>
        {agent.harness} · {sessions === undefined ? 'sessions' : `${sessions.length} sessions`}
        {roleTag !== null ? ` · ${roleTag}` : ''}
      </p>
      <span className="state">
        <StatusDot status={agent.status} label={`${agent.name} status`} /> last activity{' '}
        {at === null ? '—' : formatWhen(at)}
      </span>
    </Link>
  );
}

export function Home({ onNewAgent }: HomeProps): ReactElement {
  const { agents, loading, error } = useAgentsContext();
  const { byAgent } = useSessionsContext();
  const [quota, setQuota] = useState<QuotasUsage | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getQuotas()
      .then((value) => {
        if (!cancelled) setQuota(value);
      })
      .catch(() => {
        // The quota line is informational; its absence is not an error state.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const mine = agents.filter((agent) => agent.role === 'owner');
  const shared = agents.filter((agent) => agent.role !== 'owner');
  const approvals = totalPendingApprovals(agents);

  const recent = agents
    .filter((agent) => !contentDenied(agent))
    .flatMap((agent) => (byAgent[agent.id] ?? []).map((session) => ({ agent, session })))
    .sort((a, b) =>
      (b.session.lastEventAt ?? b.session.createdAt).localeCompare(
        a.session.lastEventAt ?? a.session.createdAt,
      ),
    )
    .slice(0, 20);

  return (
    <div className="home">
      <h2>Mine</h2>
      {loading && agents.length === 0 ? <p className="muted">Loading agents…</p> : null}
      {!loading && agents.length === 0 ? (
        <p className="muted">
          No agents yet.{' '}
          <button type="button" className="btn btn-primary btn-small" onClick={onNewAgent}>
            Create one from an example
          </button>{' '}
          or in the classic console.
        </p>
      ) : null}
      <ErrorBanner message={error ?? null} />
      <div className="cards">
        {mine.map((agent) => (
          <AgentCard key={agent.id} agent={agent} />
        ))}
      </div>

      {shared.length > 0 ? (
        <>
          <h2 style={{ marginTop: 20 }}>Shared with me</h2>
          <div className="cards">
            {shared.map((agent) => (
              <AgentCard key={agent.id} agent={agent} />
            ))}
          </div>
        </>
      ) : null}

      <div className="quota">
        Quota:{' '}
        {quota === null
          ? 'loading…'
          : `${quota.ownedAgents} of ${quota.maxAgentsPerUser === 0 ? 'unlimited' : quota.maxAgentsPerUser} agents · ${quota.runningAgents} running of ${quota.maxRunningAgentsPerUser === 0 ? 'unlimited' : quota.maxRunningAgentsPerUser}`}
      </div>

      <h2 style={{ marginTop: 20 }}>Pending approvals</h2>
      <p className="muted">
        {approvals === 0 ? (
          'No pending network requests.'
        ) : (
          <Link to="/approvals" className="quota-link">
            {approvals} network request{approvals === 1 ? '' : 's'} waiting for an answer — review
            them
          </Link>
        )}
      </p>

      <h2 style={{ marginTop: 20 }}>Recent sessions</h2>
      <div className="cards">
        {recent.map(({ agent, session }) => (
          <Link
            className="card"
            key={`${agent.id}:${session.id}`}
            to={`/agents/${encodeURIComponent(agent.id)}/sessions/${encodeURIComponent(session.id)}`}
          >
            <h3>{sessionTitle(session)}</h3>
            <p>
              {agent.name} · {formatWhen(session.lastEventAt ?? session.createdAt)}
            </p>
          </Link>
        ))}
        {recent.length === 0 ? <p className="muted">No sessions yet.</p> : null}
      </div>
    </div>
  );
}
