/**
 * The conversation view (#522) on the live session API: the shared stream
 * hook and event fold, the session picker, the wake path, permissions and
 * the composer. Chat and terminal are optional per agent (the workspace
 * decides); this component assumes it is rendered for a chat-capable agent.
 *
 * Privacy: message text renders in the DOM only — never storage, a URL or a
 * log. A malformed stream frame is dropped silently by the shared hook.
 */

import { mapLifecycleError, startAgent } from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  cancelTurn,
  createSession,
  mapSessionError,
  sendMessage,
  WAKE_TIMEOUT_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import {
  type SessionStreamFactory,
  type SessionStreamState,
  useSessionStream,
} from '@agents-jukebox/client-logic/useSessionStream';
import {
  type ChatItem,
  foldSessionEvents,
  hasAgentEventAfter,
} from '@agents-jukebox/client-logic/viewModel';
import type { AgentSummary, SessionSummary } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { useNavigate } from 'react-router';
import remarkGfm from 'remark-gfm';
import { useAgentsContext } from '../data/agents';
import { useSessionsContext } from '../data/sessions';
import { GithubAccessCard } from '../github/GithubAccessCard';
import { formatClock, initials } from '../lib/format';
import { sessionTitle } from '../lib/grouping';
import { Composer } from './Composer';
import { PermissionCard } from './PermissionCard';
import { MARKDOWN_COMPONENTS, MARKDOWN_REHYPE_PLUGINS } from './sanitize';

const WAKE_FALLBACK_MS = 120_000;
const REMARK_PLUGINS = [remarkGfm];

const STREAM_STATE_LABEL: Record<SessionStreamState, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  closed: 'Disconnected',
  error: 'Stream error',
};

type WakeState =
  | { phase: 'waking'; baselineSeq: number; deadline: number }
  | { phase: 'timeout'; baselineSeq: number };

export interface ChatViewProps {
  agent: AgentSummary;
  agentId: string;
  sessionId: string | undefined;
  session: SessionSummary | undefined;
  streamFactory?: SessionStreamFactory;
  onFileActivity?: () => void;
  onOpenFile?: (path: string) => void;
  /** The deployment file limits from the last files list, when known. */
  maxFileBytes?: number;
  maxPerRequest?: number;
}

function sortedSessions(sessions: readonly SessionSummary[] | undefined): SessionSummary[] {
  return [...(sessions ?? [])].sort((a, b) =>
    (b.lastEventAt ?? b.createdAt).localeCompare(a.lastEventAt ?? a.createdAt),
  );
}

function ChatItemRow({
  item,
  agent,
  agentId,
  sessionId,
  onConflict,
}: {
  item: ChatItem;
  agent: AgentSummary;
  agentId: string;
  sessionId: string;
  onConflict: () => void;
}): ReactElement {
  if (item.kind === 'boundary') {
    return <hr className="boundary" aria-label="The session was restarted" />;
  }
  if (item.kind === 'tool') {
    return (
      <div className="row-folded" title={item.summary ?? item.name}>
        <span className={item.outcome === 'failed' ? 'failed' : 'ok'} aria-hidden="true">
          {item.outcome === 'failed' ? '×' : '✓'}
        </span>
        <span>{item.name}</span>
        {item.summary === undefined ? null : <span className="muted">{item.summary}</span>}
      </div>
    );
  }
  if (item.kind === 'permission') {
    return (
      <PermissionCard item={item} agentId={agentId} sessionId={sessionId} onConflict={onConflict} />
    );
  }
  if (item.role === 'user') {
    return (
      <div className="msg msg-user">
        <span className="msg-role">You</span>
        <p>{item.text}</p>
      </div>
    );
  }
  if (item.variant === 'thinking') {
    return (
      <details className="thinking msg msg-agent">
        <summary>Thinking</summary>
        <p>{item.text}</p>
      </details>
    );
  }
  return (
    <div className="msg msg-agent">
      <span className="msg-role">
        <span className="avatar" aria-hidden="true">
          {initials(item.authorName ?? agent.name)}
        </span>{' '}
        {item.authorName ?? agent.name}
        {item.at === undefined ? null : ` · ${formatClock(item.at)}`}
      </span>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
        skipHtml
        components={MARKDOWN_COMPONENTS}
      >
        {item.text}
      </Markdown>
    </div>
  );
}

export function ChatView(props: ChatViewProps): ReactElement {
  const {
    agent,
    agentId,
    sessionId,
    session,
    streamFactory,
    onFileActivity,
    onOpenFile,
    maxFileBytes,
    maxPerRequest,
  } = props;
  const navigate = useNavigate();
  const { byAgent, refreshAgent } = useSessionsContext();
  const { refresh: refreshAgents } = useAgentsContext();

  const stream = useSessionStream({
    agentId,
    sessionId,
    ...(streamFactory === undefined ? {} : { factory: streamFactory }),
  });
  const view = useMemo(() => foldSessionEvents(stream.events), [stream.events]);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [endedLocally, setEndedLocally] = useState(false);
  const [wake, setWake] = useState<WakeState | null>(null);
  const [starting, setStarting] = useState(false);
  const lastSeqRef = useRef(0);
  lastSeqRef.current = stream.events.at(-1)?.seq ?? lastSeqRef.current;
  // #587 — one wake per agent per ChatView mount, only from a gesture.
  const wakeAttemptedRef = useRef<string | undefined>(undefined);

  const sessions = sortedSessions(byAgent[agentId]);
  const sessionEnded = view.sessionEnded || session?.state === 'ended' || endedLocally;
  const turnRunning = view.turnRunning && view.agentState !== 'blocked';
  const live = stream.state === 'live';

  // A conversation change resets the draft, notices and wake state (#362's
  // rule, carried over): another session's text must never leak into this one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId is the reset trigger.
  useEffect(() => {
    setDraft('');
    setActionError(null);
    setEndedLocally(false);
    setWake(null);
  }, [sessionId]);

  // A wake ends on the first agent-origin event after its baseline.
  useEffect(() => {
    if (wake === null) return;
    if (hasAgentEventAfter(stream.events, wake.baselineSeq)) {
      setWake(null);
    }
  }, [stream.events, wake]);

  // The waking state lasts at most the server's deploy-time wait.
  useEffect(() => {
    if (wake === null || wake.phase !== 'waking') return;
    const remaining = Math.max(0, wake.deadline - Date.now());
    const timer = setTimeout(() => {
      setWake({ phase: 'timeout', baselineSeq: wake.baselineSeq });
    }, remaining);
    return () => clearTimeout(timer);
  }, [wake]);

  // File activity bumps the dock's refresh key; the chip opens the preview.
  const fileCount = stream.events.filter((event) => event.type === 'file').length;
  const seenFiles = useRef(fileCount);
  useEffect(() => {
    if (fileCount > seenFiles.current) {
      seenFiles.current = fileCount;
      onFileActivity?.();
    }
  }, [fileCount, onFileActivity]);
  const lastFile = [...stream.events].reverse().find((event) => event.type === 'file');
  const githubEvents = useMemo(
    () => stream.events.filter((event) => event.type === 'github'),
    [stream.events],
  );

  const send = async (): Promise<void> => {
    if (sessionId === undefined || draft.trim() === '') return;
    setSending(true);
    setActionError(null);
    try {
      const accepted = await sendMessage(agentId, sessionId, draft);
      setDraft('');
      if (accepted.agentStatus === 'starting') {
        setWake({
          phase: 'waking',
          baselineSeq: accepted.seq,
          deadline: Date.now() + (accepted.wakeTimeoutMs ?? WAKE_FALLBACK_MS),
        });
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'running_limit_reached') {
        // The event and prompt were committed; clear the draft and keep the
        // wake surface (retry Start, never re-send the text).
        setDraft('');
        setWake({
          phase: 'waking',
          baselineSeq: lastSeqRef.current,
          deadline: Date.now() + (err.wakeTimeoutMs ?? WAKE_FALLBACK_MS),
        });
      }
      setActionError(mapSessionError(err));
      if (err instanceof ApiError && err.code === 'session_ended') {
        setEndedLocally(true);
      }
    } finally {
      setSending(false);
    }
  };

  const cancel = async (): Promise<void> => {
    if (sessionId === undefined) return;
    setCancelling(true);
    setActionError(null);
    try {
      await cancelTurn(agentId, sessionId);
    } catch (err) {
      setActionError(mapSessionError(err));
      if (err instanceof ApiError && err.code === 'session_ended') {
        setEndedLocally(true);
      }
    } finally {
      setCancelling(false);
    }
  };

  const retryStart = async (): Promise<void> => {
    setStarting(true);
    setActionError(null);
    try {
      await startAgent(agentId);
      await refreshAgents();
      setWake(null);
    } catch (err) {
      setActionError(mapLifecycleError(err));
    } finally {
      setStarting(false);
    }
  };

  // #587 — no start on mount: the status is read at the gesture, never
  // watched (a later transition must not undo an idle stop, #374). The
  // existing retryStart is the start action; the visible "Starting the
  // agent…" comes from the projected status.
  const wakeOnGesture = (): void => {
    if (wakeAttemptedRef.current === agentId) return;
    if (agent.status !== 'off' && agent.status !== 'error') return;
    wakeAttemptedRef.current = agentId;
    void retryStart();
  };

  const newSession = async (): Promise<void> => {
    // #587 — creating a conversation is intent: a stopped agent wakes.
    wakeOnGesture();
    setActionError(null);
    try {
      const created = await createSession(agentId);
      await refreshAgent(agentId);
      navigate(`/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(created.id)}`);
    } catch (err) {
      setActionError(mapSessionError(err));
    }
  };

  const pickSession = (nextId: string): void => {
    if (nextId === '') return;
    // #587 — choosing a conversation is intent.
    wakeOnGesture();
    navigate(`/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(nextId)}`);
  };

  return (
    <div className="chat">
      <div className="chat-head">
        <span className="workspace-title">
          {session === undefined ? 'Conversation' : sessionTitle(session)}
        </span>
        <select
          aria-label="Session"
          value={sessionId ?? ''}
          onChange={(event) => pickSession(event.target.value)}
        >
          <option value="">Select a session…</option>
          {sessions.map((row) => (
            <option key={row.id} value={row.id}>
              {sessionTitle(row)}
            </option>
          ))}
        </select>
        <button type="button" className="btn btn-quiet btn-small" onClick={() => void newSession()}>
          New session
        </button>
        <span className="head-gap" />
        {sessionEnded ? <span className="session-state">Session ended</span> : null}
        <span className="stream-state">{STREAM_STATE_LABEL[stream.state]}</span>
        {stream.state === 'error' && stream.error !== null ? (
          <button type="button" className="btn btn-quiet btn-small" onClick={stream.reconnect}>
            Retry
          </button>
        ) : null}
      </div>

      {stream.state === 'error' && stream.error !== null ? (
        <div className="error-banner" role="alert">
          {stream.error}
        </div>
      ) : null}
      {actionError !== null ? (
        <div className="error-banner" role="alert">
          {actionError}
        </div>
      ) : null}
      {wake?.phase === 'waking' || agent.status === 'starting' ? (
        <p className="warn-line" role="status">
          Starting the agent…
        </p>
      ) : null}
      {wake?.phase === 'timeout' ? (
        <div className="error-banner" role="alert">
          {WAKE_TIMEOUT_MESSAGE}{' '}
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={starting}
            onClick={() => void retryStart()}
          >
            Start
          </button>
        </div>
      ) : null}

      <div className="messages">
        {sessionId === undefined ? (
          <p className="muted">Pick a session above, or start a new one.</p>
        ) : view.items.length === 0 ? (
          <p className="muted">
            {stream.state === 'connecting' ? 'Loading the conversation…' : 'No messages yet.'}
          </p>
        ) : (
          view.items.map((item) => (
            <ChatItemRow
              key={item.key}
              item={item}
              agent={agent}
              agentId={agentId}
              sessionId={sessionId}
              onConflict={stream.reconnect}
            />
          ))
        )}
      </div>

      {lastFile?.type === 'file' ? (
        <div>
          <button
            type="button"
            className="file-chip"
            onClick={() => onOpenFile?.(lastFile.payload.path)}
          >
            {lastFile.payload.path}
          </button>
        </div>
      ) : null}

      <GithubAccessCard
        agentId={agentId}
        agentName={agent.name}
        githubEvents={githubEvents}
        surface="chat"
      />

      <Composer
        agentId={agentId}
        sessionId={sessionId}
        value={draft}
        onChange={setDraft}
        onSend={send}
        onCancel={() => void cancel()}
        onIntent={wakeOnGesture}
        disabled={!live || sessionEnded}
        sending={sending}
        turnRunning={turnRunning}
        cancelling={cancelling}
        running={agent.status === 'running'}
        channelState={agent.channelState}
        maxFileBytes={maxFileBytes}
        maxPerRequest={maxPerRequest}
        onUploaded={() => {
          onFileActivity?.();
        }}
      />
    </div>
  );
}
