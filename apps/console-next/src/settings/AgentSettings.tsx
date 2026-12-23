/**
 * The workspace Settings page (#522, extended for #654): lifecycle and
 * keep-running, the agent's setup status, credentials and shared providers,
 * and the pending network requests. Sharing, configuration, save points and
 * deletion stay in the classic console (the link). The credentials section is
 * where M43 adds the GitHub grants list and token removal (#640/#641). The
 * backend remains the authorization gate (invariant 8).
 */
import {
  mapLifecycleError,
  putKeepRunning,
  startAgent,
  stopAgent,
} from '@agents-jukebox/client-logic/agentApi';
import type { AgentSummary } from '@agents-jukebox/shared';
import { type ReactElement, useState } from 'react';
import { SetupPanel } from '../agents/SetupPanel';
import { useAgentsContext } from '../data/agents';
import { minutesUntil, statusLabel } from '../lib/format';
import { AgentCredentialsSection } from './AgentCredentialsSection';
import { AgentSharedProvidersSection } from './AgentSharedProvidersSection';
import { NetworkRequests } from './NetworkRequests';

export interface AgentSettingsProps {
  agent: AgentSummary;
}

export function AgentSettings({ agent }: AgentSettingsProps): ReactElement {
  const { refresh } = useAgentsContext();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const canAct = agent.role !== 'shared';
  const endsIn = minutesUntil(agent.keepRunningUntil);

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(mapLifecycleError(err));
    } finally {
      setBusy(false);
    }
  };

  const keepRunning = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const reply = await putKeepRunning(agent.id, 60);
      setNote(
        reply.keepRunningUntil === null
          ? 'Keep running is off.'
          : 'Keep running extended by an hour.',
      );
      await refresh();
    } catch (err) {
      setError(mapLifecycleError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat">
      <div className="messages">
        <h2 className="workspace-title">Agent settings</h2>
        {error === null ? null : (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}
        {note === null ? null : (
          <p className="warn-line" role="status">
            {note}
          </p>
        )}

        <section className="file-section">
          <h4>Lifecycle</h4>
          <p>
            {agent.name} is {statusLabel(agent.status)}
            {endsIn === null ? '' : ` · stops in ${endsIn} min`}.
          </p>
          {canAct ? (
            <div className="preview-toolbar">
              {agent.status === 'running' || agent.status === 'starting' ? (
                <button
                  type="button"
                  className="btn btn-quiet btn-small"
                  disabled={busy}
                  onClick={() => void run(() => stopAgent(agent.id))}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  disabled={busy}
                  onClick={() => void run(() => startAgent(agent.id))}
                >
                  Start
                </button>
              )}
              <button
                type="button"
                className="btn btn-quiet btn-small"
                disabled={busy}
                onClick={() => void keepRunning()}
              >
                Keep running for an hour
              </button>
            </div>
          ) : (
            <p className="muted">Only the agent owner can start or stop it.</p>
          )}
        </section>

        <section className="file-section">
          <h4>Setup</h4>
          <SetupPanel agentId={agent.id} />
        </section>

        <section className="file-section">
          <h4>Credentials</h4>
          <AgentCredentialsSection
            agentId={agent.id}
            canManage={canAct}
            onChanged={() => void refresh()}
          />
        </section>

        <section className="file-section">
          <h4>Shared providers</h4>
          <AgentSharedProvidersSection
            agentId={agent.id}
            canManage={canAct}
            onChanged={() => void refresh()}
          />
        </section>

        <section className="file-section">
          <h4>Pending network requests</h4>
          <NetworkRequests agentId={agent.id} />
        </section>

        <p>
          Sharing, configuration, save points and deletion stay in the classic console.{' '}
          <a className="btn btn-quiet btn-small" href={`/agents/${encodeURIComponent(agent.id)}`}>
            More settings in the classic console
          </a>
        </p>
      </div>
    </div>
  );
}
