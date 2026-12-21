/**
 * The agent workspace (#522): header with the session title (or agent name),
 * lifecycle, keep-running, the Chat/Terminal switch and Settings; the main
 * pane and (later) the Files/Preview dock. The workspace never starts an
 * agent on render — Start, a message and an explicit file action are the only
 * wake paths.
 */
import {
  mapLifecycleError,
  putKeepRunning,
  startAgent,
  stopAgent,
} from '@agents-jukebox/client-logic/agentApi';
import {
  isTransitionPhase,
  useTransitionRefresh,
} from '@agents-jukebox/client-logic/useTransitionRefresh';
import type { AgentStatus, FileLimitsInfo, SessionFileDir } from '@agents-jukebox/shared';
import { type ReactElement, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ChatView } from '../chat/ChatView';
import { Dock } from '../components/Dock';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusDot } from '../components/StatusDot';
import { useAgentsContext } from '../data/agents';
import { useSessionsContext } from '../data/sessions';
import { FilesPane } from '../files/FilesPane';
import { minutesUntil, statusLabel } from '../lib/format';
import { contentDenied, sessionTitle, viewsFor } from '../lib/grouping';
import { type PreviewFile, PreviewPane } from '../preview/PreviewPane';
import { AgentSettings } from '../settings/AgentSettings';
import { useUi } from '../settings/UiProvider';
import { TerminalView } from '../term/TerminalView';

export interface WorkspaceProps {
  settingsOpen?: boolean;
}

export function Workspace({ settingsOpen = false }: WorkspaceProps): ReactElement {
  const { agentId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { agents, loading, interfaces, refresh } = useAgentsContext();
  const { byAgent, refreshAgent } = useSessionsContext();
  const { settings, setDock } = useUi();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const [file, setFile] = useState<PreviewFile | null>(null);
  const [filesRefreshKey, setFilesRefreshKey] = useState(0);
  const [filesUnsupported, setFilesUnsupported] = useState(false);
  const [fileLimits, setFileLimits] = useState<FileLimitsInfo | undefined>(undefined);

  const agent = agents.find((candidate) => candidate.id === agentId);
  // #586 — while this agent starts or its channel is not connected yet,
  // follow the shared store at 250 ms; a running/connected (or off) agent
  // keeps only the 500 ms list poll. Above every early return (hook rules).
  useTransitionRefresh(agent !== undefined && isTransitionPhase(agent.status, agent.channelState));
  const sessionMatch = /^\/agents\/[^/]+\/sessions\/([^/]+)/.exec(location.pathname);
  const sessionId = sessionMatch?.[1];
  const session =
    sessionId === undefined ? undefined : byAgent[agentId]?.find((row) => row.id === sessionId);

  if (loading && agent === undefined) {
    return (
      <div className="workspace">
        <div className="skeleton" role="status" aria-label="Loading the agent" />
      </div>
    );
  }
  if (agent === undefined) {
    return (
      <div className="workspace">
        <h1 className="workspace-title">Agent not found</h1>
        <p className="muted">
          This agent does not exist, or it is not shared with you. <Link to="/">Go home</Link>.
        </p>
      </div>
    );
  }

  // #581 — an administrator may operate an agent, never read its content.
  const denied = contentDenied(agent);
  const views = viewsFor(agent, interfaces);
  const terminalPathActive = /^\/agents\/[^/]+\/terminal$/.test(location.pathname);
  const chatPathActive = /^\/agents\/[^/]+\/chat$/.test(location.pathname);
  const defaultView =
    agent.primaryInterface === 'terminal' && views.includes('terminal') ? 'terminal' : 'chat';
  // A session deep link is a conversation link, and the explicit /chat path
  // wins over a terminal primary interface: any agent that declares chat can
  // open it (#522 acceptance), whatever its primary interface.
  let view: 'chat' | 'terminal' | 'settings' = terminalPathActive
    ? 'terminal'
    : settingsOpen
      ? 'settings'
      : sessionId !== undefined || chatPathActive
        ? 'chat'
        : defaultView;
  if (view === 'chat' && !views.includes('chat') && views.includes('terminal')) view = 'terminal';
  if (view === 'terminal' && !views.includes('terminal') && views.includes('chat')) view = 'chat';
  const endsIn = minutesUntil(agent.keepRunningUntil);
  const canAct = agent.role !== 'shared';

  const setView = (next: 'chat' | 'terminal'): void => {
    if (next === 'chat') {
      navigate(
        sessionId === undefined
          ? `/agents/${encodeURIComponent(agentId)}/chat`
          : `/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`,
      );
      return;
    }
    navigate(`/agents/${encodeURIComponent(agentId)}/terminal`);
  };

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await startAgent(agentId);
      await refresh();
    } catch (err) {
      setError(mapLifecycleError(err));
    } finally {
      setBusy(false);
    }
  };

  const stop = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await stopAgent(agentId);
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
    try {
      const reply = await putKeepRunning(agentId, 60);
      setKept(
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

  const openSettings = (): void => {
    navigate(`/agents/${encodeURIComponent(agentId)}/settings`);
  };

  const openFile = (dir: SessionFileDir, name: string): void => {
    setFile({ dir, name });
    setDock('preview');
  };

  // A chat file chip carries the home-relative path (`uploads/x`, `outputs/y`).
  const openPath = (path: string): void => {
    const slash = path.indexOf('/');
    if (slash <= 0) return;
    const dir = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (name === '' || (dir !== 'uploads' && dir !== 'outputs')) return;
    setFile({ dir, name });
    setDock('preview');
  };

  const status: AgentStatus = agent.status;

  return (
    <div className="workspace">
      <header className="workspace-head">
        <h1 className="workspace-title">
          {session === undefined ? agent.name : sessionTitle(session)}
        </h1>
        <span className={`state session-state`}>
          <StatusDot status={status} label={`${agent.name} ${statusLabel(status)}`} />{' '}
          {statusLabel(status)}
          {agent.role !== 'owner' ? <span className="role-tag">{agent.role}</span> : null}
        </span>
        {endsIn !== null ? <span className="state">stops in {endsIn} min</span> : null}
        {endsIn !== null && canAct ? (
          <button
            type="button"
            className="btn btn-quiet btn-small"
            disabled={busy}
            onClick={() => void keepRunning()}
          >
            Keep running
          </button>
        ) : null}
        <span className="head-gap" />
        {views.includes('chat') && views.includes('terminal') ? (
          <fieldset className="tabs">
            <legend className="sr-only">View</legend>
            <button type="button" aria-pressed={view === 'chat'} onClick={() => setView('chat')}>
              Chat
            </button>
            <button
              type="button"
              aria-pressed={view === 'terminal'}
              onClick={() => setView('terminal')}
            >
              Terminal
            </button>
          </fieldset>
        ) : denied ? null : (
          <span className="tag">{views[0] ?? agent.primaryInterface ?? 'agent'}</span>
        )}
        {filesUnsupported || denied ? null : (
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-pressed={settings.dock === 'files'}
            onClick={() => setDock(settings.dock === 'files' ? null : 'files')}
          >
            Files
          </button>
        )}
        {denied ? null : (
          <button
            type="button"
            className="btn btn-quiet btn-small"
            aria-pressed={settings.dock === 'preview'}
            onClick={() => setDock(settings.dock === 'preview' ? null : 'preview')}
          >
            Preview
          </button>
        )}
        {!denied &&
        agent.primaryInterface === 'web' &&
        agent.appPath !== null &&
        agent.appPath !== undefined ? (
          <a
            className="btn btn-quiet btn-small"
            href={agent.appPath}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open app
          </a>
        ) : null}
        <button type="button" className="btn btn-quiet btn-small" onClick={openSettings}>
          Settings
        </button>
        {canAct ? (
          status === 'running' || status === 'starting' ? (
            <button
              type="button"
              className="btn btn-quiet btn-small"
              disabled={busy}
              onClick={() => void stop()}
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={busy}
              onClick={() => void start()}
            >
              Start
            </button>
          )
        ) : null}
      </header>
      <ErrorBanner message={error} />
      {kept === null ? null : (
        <p className="warn-line" role="status">
          {kept}
        </p>
      )}
      <div className="workspace-body">
        <section
          className="main-pane"
          aria-label={view === 'terminal' ? 'Terminal' : 'Conversation'}
        >
          {view === 'settings' ? (
            <AgentSettings agent={agent} />
          ) : denied ? (
            <div className="chat">
              <div className="messages">
                <p className="muted">
                  Administrators can see and operate this agent, but not read its conversation.
                </p>
              </div>
            </div>
          ) : view === 'terminal' && views.includes('terminal') ? (
            <TerminalView agent={agent} />
          ) : views.includes('chat') ? (
            <ChatView
              agent={agent}
              agentId={agentId}
              sessionId={sessionId}
              session={session}
              onFileActivity={() => setFilesRefreshKey((value) => value + 1)}
              onOpenFile={openPath}
              maxFileBytes={fileLimits?.maxFileBytes}
              maxPerRequest={fileLimits?.maxPerRequest}
            />
          ) : (
            <div className="chat">
              <div className="messages">
                <p className="muted">
                  This agent declares no chat or terminal interface.{' '}
                  {agent.appPath !== null && agent.appPath !== undefined ? (
                    <a href={agent.appPath} target="_blank" rel="noopener noreferrer">
                      Open its app
                    </a>
                  ) : null}
                </p>
              </div>
            </div>
          )}
        </section>
        {settings.dock === null ? null : (
          <Dock panel={settings.dock} onPanel={setDock} onClose={() => setDock(null)}>
            {settings.dock === 'files' ? (
              <FilesPane
                agent={agent}
                sessionId={sessionId}
                refreshKey={filesRefreshKey}
                onOpenFile={openFile}
                onUploaded={() => {
                  setFilesRefreshKey((value) => value + 1);
                  if (sessionId !== undefined) {
                    void refreshAgent(agentId);
                  }
                }}
                onFilesUnsupported={() => setFilesUnsupported(true)}
                onLimits={setFileLimits}
              />
            ) : (
              <PreviewPane agent={agent} file={file} refreshKey={filesRefreshKey} onStart={start} />
            )}
          </Dock>
        )}
      </div>
    </div>
  );
}
