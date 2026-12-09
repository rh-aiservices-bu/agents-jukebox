/**
 * The chat view (#359, M24). `Chat` owns only "which session": without one
 * it offers the start control; with one it renders `ConversationView`,
 * keyed by the session id so every conversation-specific piece of state
 * (stream, draft, notices) resets when the session changes (#362 reuses
 * this). `ConversationView` streams a session, folds the events into
 * messages/tool/permission items, sends and cancels turns, and renders the
 * empty, connecting, waking and error states. The selected session's id
 * rides the agent page's query string (`?session=<id>`), so a reload keeps
 * the conversation; ids only — no title or message text ever enters the URL.
 * No message text enters storage, the URL, or a log; agent output is
 * untrusted and rendered as sanitised Markdown (`Message`).
 */

import {
  mapLifecycleError,
  startAgent,
  UNEXPECTED_ERROR_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  cancelTurn,
  createSession,
  deleteSession as deleteSessionApi,
  listEvents,
  listSessions,
  mapSessionError,
  sendMessage,
  WAKE_FAILED_MESSAGE,
  WAKE_TIMEOUT_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import type {
  AgentChannelState,
  AgentStatus,
  SessionAcceptedResponse,
  SessionStatusEvent,
  SessionSummary,
} from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  Drawer,
  DrawerActions,
  DrawerCloseButton,
  DrawerContent,
  DrawerContentBody,
  DrawerHead,
  DrawerPanelBody,
  DrawerPanelContent,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  Label,
  Skeleton,
  Title,
} from '@patternfly/react-core';
import BarsIcon from '@patternfly/react-icons/dist/esm/icons/bars-icon';
import FolderIcon from '@patternfly/react-icons/dist/esm/icons/folder-icon';
import InfoCircleIcon from '@patternfly/react-icons/dist/esm/icons/info-circle-icon';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import './chat.css';
import {
  type SessionStreamFactory,
  type SessionStreamState,
  useSessionStream,
} from '@agents-jukebox/client-logic/useSessionStream';
import { foldSessionEvents, hasAgentEventAfter } from '@agents-jukebox/client-logic/viewModel';
import { Composer } from './Composer';
import { type ChatPhase, chatPhaseOf } from './chatPhase';
import { FilesPanel } from './FilesPanel';
import { MessageList } from './MessageList';
import { SessionList } from './SessionList';
import { useIsNarrow } from './useIsNarrow';

type AgentState = SessionStatusEvent['payload']['state'];

// The status→Label presentation record (the `AgentStatusLabel` shape; no
// icon — a live Spinner inside a label is screen-reader noise).
const AGENT_STATE_PRESENTATION: Record<
  AgentState,
  { color: 'grey' | 'blue' | 'orange' | 'red'; text: string }
> = {
  working: { color: 'blue', text: 'Working' },
  idle: { color: 'grey', text: 'Idle' },
  blocked: { color: 'orange', text: 'Waiting for approval' },
  error: { color: 'red', text: 'Error' },
};

// `live` renders no label.
const STREAM_STATE_PRESENTATION: Record<
  Exclude<SessionStreamState, 'live'>,
  { color: 'grey' | 'blue' | 'orange' | 'red'; text: string }
> = {
  connecting: { color: 'blue', text: 'Connecting' },
  reconnecting: { color: 'orange', text: 'Reconnecting' },
  closed: { color: 'grey', text: 'Disconnected' },
  error: { color: 'red', text: 'Disconnected' },
};

// #375 — the message wake: waiting for the agent's first event.
function WakeNotice(): ReactElement {
  return (
    <Alert variant="info" isInline title="Waking the agent…">
      Your message is saved; it is delivered as soon as the agent is ready.
    </Alert>
  );
}

function WakeError({
  message,
  onRetry,
  retrying,
}: {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}): ReactElement {
  return (
    <Alert
      variant="danger"
      isInline
      title={message}
      actionLinks={
        <Button variant="primary" isDisabled={retrying} onClick={onRetry}>
          Retry
        </Button>
      }
    />
  );
}

/** #361 — the decided note at the chat/terminal switch, rendered as a slim
 *  hint instead of a full-width alert. The copy is the recorded wording. */
function ChatHint(): ReactElement {
  return (
    <div className="aj-chat-hint">
      <InfoCircleIcon aria-hidden="true" />
      <span>
        Chat and Terminal are separate processes of this agent; they share files and settings, not
        the conversation in progress.
      </span>
    </div>
  );
}

function SessionsTrigger({ onClick }: { onClick?: () => void }): ReactElement | null {
  if (onClick === undefined) {
    return null;
  }
  return (
    <Button variant="plain" aria-label="Open sessions" icon={<BarsIcon />} onClick={onClick} />
  );
}

/** #375 — a send that settled with the message committed: the 202 accepted
 *  the wake (or found the agent running), or the cap refused it. The event
 *  and its prompt are stored either way, so the page retries a start, never
 *  the send. */
type MessageSettled =
  | { kind: 'accepted'; sessionId: string; accepted: SessionAcceptedResponse }
  | { kind: 'cap_refused'; sessionId: string; error: ApiError; lastSeq: number };

/** #375 — ONE wake attempt for the page. The mount-time wake (D9) and a
 *  message's wake write the same state, so at most one notice or error is on
 *  screen and one Retry serves both; the first agent-origin event after the
 *  baseline in the attempt's OWN conversation ends the attempt — and clears a
 *  failure too, so an error can never outlive the agent's own answer. The
 *  attempt never outlives its agent: the page clears it on an agent change and
 *  every async wake write checks the current agent id. */
interface WakeState {
  phase: 'waking' | 'error';
  /** The conversation this attempt belongs to (#375). Only that session's
   *  first agent-origin event may end it; the view the user switched to
   *  compares its own backlog/events against an unrelated seq, so a pending
   *  notice or failure must not be keyed to the mounted session. Undefined =
   *  a mount wake made before any conversation was open; the first
   *  conversation that reports a position adopts the attempt. */
  sessionId?: string;
  /** The event seq the attempt starts from: the first agent-origin event
   *  above it clears the state. Undefined = no position is known yet (an
   *  error raised before its conversation loaded); it is then cleared by an
   *  accepted message or a Retry, never by a historical backlog event. */
  baselineSeq?: number;
  /** The agent status when this attempt started: an unchanged `error` is
   *  not a new failure (the reconciler has not observed the start yet). */
  preStatus: AgentStatus;
  /** Epoch ms; absent = no server-supplied bound (no timer). */
  deadline?: number;
  timeoutMs?: number;
  error?: string;
}

/** The one wake surface: the waking notice, the failure with Retry, or the
 *  plain starting alert once the attempt settled with no bound to show. */
function WakeBanner({
  wake,
  agentStatus,
  retrying,
  onRetry,
}: {
  wake: WakeState | null;
  agentStatus: AgentStatus;
  retrying: boolean;
  onRetry: () => void;
}): ReactElement | null {
  if (wake !== null) {
    if (wake.phase === 'waking') {
      return <WakeNotice />;
    }
    return (
      <WakeError
        message={wake.error ?? WAKE_FAILED_MESSAGE}
        onRetry={onRetry}
        retrying={retrying}
      />
    );
  }
  if (agentStatus === 'starting' || retrying) {
    return <Alert variant="info" isInline title="Starting the agent…" />;
  }
  return null;
}

// #508 — the chat tab's readiness placeholder. The empty chat offers its
// start control only once the agent is `ready`; while it is starting or the
// channel is still connecting it renders this `role="status"`/skeleton block
// (the pattern the conversation's own connecting state uses) and no start
// control (#S23: the 20 s grace was otherwise invisible). The visible copy
// stays apart from the WakeBanner's "Starting the agent…": the banner is the
// actionable wake surface (notice, deadline, Retry), this is the chat
// placeholder.
const CHAT_PHASE_PRESENTATION: Record<
  Exclude<ChatPhase, 'ready'>,
  { label: string; text: string }
> = {
  starting: { label: 'Starting the agent', text: 'Waiting for the agent to start…' },
  connecting: { label: 'Connecting to the agent', text: 'Connecting to the agent…' },
};

function ChatPhaseNotice({ phase }: { phase: Exclude<ChatPhase, 'ready'> }): ReactElement {
  const presentation = CHAT_PHASE_PRESENTATION[phase];
  return (
    <div className="aj-chat-state" role="status" aria-label={presentation.label}>
      <Skeleton height="1em" screenreaderText="Loading the chat" />
      <Skeleton height="1em" />
      <Skeleton height="1em" />
      <Content component={ContentVariants.p}>{presentation.text}</Content>
    </div>
  );
}

export interface ChatProps {
  agentId: string;
  /** Absent = no session yet: the empty state with the start control. */
  sessionId?: string;
  /** The page's live projected status (#375). Default `running` = inert
   *  (mount-only tests and pre-#375 call sites); AgentPage always passes the
   *  live status. */
  agentStatus?: AgentStatus;
  /** #508 — the live chat-channel phase (`AgentSummary.channelState`) from
   *  the page's polled summary; with `agentStatus` it decides the
   *  starting / connecting / ready phase (`chatPhaseOf`). Default
   *  `'connected'` = inert (mount-only tests and pre-#508 call sites);
   *  AgentPage always passes the live value. */
  channelState?: AgentChannelState | null;
  /** #375 — wake on open (default true). AgentPage passes false for a
   *  metadata-only administrator, who never reads or writes this chat. */
  wakeOnOpen?: boolean;
  /** Test seam, forwarded to the stream hook. */
  streamFactory?: SessionStreamFactory;
  /** Owner-only session Delete control (#362). Defaults off: the backend is
   *  the gate, the UI never offers an action the caller cannot perform. */
  canDelete?: boolean;
}

/** #362 — the selected session rides the URL as an id only. A reload (or a
 *  tab switch that unmounts this component) restores the conversation; a
 *  link without the parameter falls back to the newest session. */
const SESSION_QUERY_PARAM = 'session';
/** Ids only: the value becomes an API path segment, so anything outside this
 *  shape is ignored instead of being echoed to the session API. */
const SESSION_QUERY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The backend's stored form: a session id is a UUID accepted in any case and
 *  read back lower-case (`canonicalSessionId` in
 *  `apps/backend/src/sessions/service.ts`). A link may carry another spelling,
 *  so the id that drives the selection is this canonical form; anything that
 *  is not a UUID today is used verbatim. */
const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The API's newest-first order, applied to the local create/merge paths so
 *  two creates that resolve before one list snapshot keep it too. `createdAt`
 *  is the creation time; the id is the deterministic tie-break. */
function newestFirst(sessions: readonly SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? 1 : -1;
    }
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}

interface ConversationViewProps {
  agentId: string;
  sessionId: string;
  /** The selected session's title; the header uses it instead of "Conversation". */
  sessionTitle?: string;
  /** Narrow layouts open the session drawer from the header. */
  onOpenSessions?: () => void;
  /** #375 — the page's live projected status (the starting alert). */
  agentStatus: AgentStatus;
  /** #587 — the open conversation's composer was touched: a stopped agent
   *  wakes (once per Chat mount, only when off/error). */
  onWakeIntent: () => void;
  /** #375 — the page's one wake attempt; rendered here while a conversation
   *  is open (Chat renders the same banner when no session is selected). */
  wake: WakeState | null;
  retrying: boolean;
  onRetry: () => void;
  /** The stream saw the first agent event after the attempt's baseline. */
  onWakeCleared: () => void;
  /** The newest seq once the stream holds a definite position: an error
   *  raised before this view loaded has no baseline and is not cleared by a
   *  historical backlog event. The view's id keys the report, so an attempt
   *  made for another conversation never adopts this one's position. */
  onLatestSeq: (sessionId: string, seq: number) => void;
  /** This view is gone: from its unmount on, nobody reads its events, so a
   *  wake deadline must not be judged from here (#375). */
  onUnobserved: (sessionId: string) => void;
  /** A send settled with the message committed (202 or the cap's 409). */
  onMessageSettled: (outcome: MessageSettled) => void;
  streamFactory?: SessionStreamFactory;
  /** The list says this session has ended (its content may have expired). */
  ended?: boolean;
}

function ConversationView({
  agentId,
  sessionId,
  sessionTitle,
  onOpenSessions,
  agentStatus,
  onWakeIntent,
  wake,
  retrying,
  onRetry,
  onWakeCleared,
  onLatestSeq,
  onUnobserved,
  onMessageSettled,
  streamFactory,
  ended,
}: ConversationViewProps): ReactElement {
  const stream = useSessionStream({ agentId, sessionId, factory: streamFactory });
  const view = useMemo(() => foldSessionEvents(stream.events), [stream.events]);
  // #379 — the Files panel refetches when a stored `file` event arrives (an
  // upload or an agent-produced output), so it never polls.
  const fileEventCount = useMemo(
    () => stream.events.filter((event) => event.type === 'file').length,
    [stream.events],
  );
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [endedLocally, setEndedLocally] = useState(false);
  // The view's own newest seq: a settled send's baseline is the position at
  // the refusal, not the array its closure captured when the send started.
  const lastSeqRef = useRef(0);
  lastSeqRef.current = stream.events.at(-1)?.seq ?? lastSeqRef.current;

  const send = async (): Promise<void> => {
    if (draft.trim() === '') {
      return;
    }
    setSending(true);
    setActionError(null);
    try {
      const accepted = await sendMessage(agentId, sessionId, draft);
      setDraft('');
      onMessageSettled({ kind: 'accepted', sessionId, accepted });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'running_limit_reached') {
        // D4 — the event + prompt were committed; the text is in the
        // transcript, so clear the draft and retry the WAKE, never the send.
        setDraft('');
        onMessageSettled({
          kind: 'cap_refused',
          sessionId,
          error: err,
          lastSeq: lastSeqRef.current,
        });
      } else {
        setActionError(mapSessionError(err));
        if (err instanceof ApiError && err.code === 'session_ended') {
          setEndedLocally(true);
        }
      }
    } finally {
      setSending(false);
    }
  };

  const cancel = async (): Promise<void> => {
    setCancelling(true);
    setActionError(null);
    try {
      await cancelTurn(agentId, sessionId);
    } catch (err) {
      setActionError(mapSessionError(err));
      // A 409 `session_ended` on cancel ends the conversation just like send.
      if (err instanceof ApiError && err.code === 'session_ended') {
        setEndedLocally(true);
      }
    } finally {
      setCancelling(false);
    }
  };

  // #375 — the first agent-origin event after the attempt's baseline ends it
  // and clears its failure: a stale wake error must not outlive the answer
  // the agent actually produced (the cap refusal's message can be answered by
  // a start this page did not issue). Only the conversation the attempt
  // belongs to speaks for it: another session's backlog or live events are
  // unrelated to a message sent elsewhere.
  useEffect(() => {
    if (wake === null || wake.sessionId !== sessionId) return;
    if (wake.baselineSeq === undefined) return;
    if (hasAgentEventAfter(stream.events, wake.baselineSeq)) onWakeCleared();
  }, [stream.events, wake, onWakeCleared, sessionId]);

  // #375 — once the stream holds a definite position (backlog loaded, socket
  // live), report it so an error raised outside this view is bounded by it.
  // The view's id keys the report: an attempt made for another conversation
  // never adopts this one's position.
  useEffect(() => {
    if (stream.state !== 'live') return;
    onLatestSeq(sessionId, stream.events.at(-1)?.seq ?? 0);
  }, [stream.state, stream.events, onLatestSeq, sessionId]);

  // #375 — once this view unmounts, its events (and its backlog) are no longer
  // read: the page defers a wake deadline while that is so. Mount-scoped so a
  // reconnect does not masquerade as leaving the conversation.
  useEffect(() => () => onUnobserved(sessionId), [onUnobserved, sessionId]);

  const agentPresentation =
    view.agentState === undefined ? undefined : AGENT_STATE_PRESENTATION[view.agentState];
  const composerDisabled =
    stream.state !== 'live' || view.sessionEnded || ended === true || endedLocally;
  const showConnecting = stream.state === 'connecting' && stream.events.length === 0;
  const showError = stream.state === 'error';
  const showClosed = stream.state === 'closed';

  const title = sessionTitle === undefined || sessionTitle === '' ? 'Conversation' : sessionTitle;

  return (
    <div className="aj-chat">
      <div className="aj-chat-header">
        <Flex
          className="aj-chat-header-main"
          spaceItems={{ default: 'spaceItemsSm' }}
          alignItems={{ default: 'alignItemsCenter' }}
        >
          <SessionsTrigger onClick={onOpenSessions} />
          <Title headingLevel="h2" size="md" className="aj-chat-session-title">
            {title}
          </Title>
          {agentPresentation !== undefined ? (
            <Label color={agentPresentation.color}>{agentPresentation.text}</Label>
          ) : null}
          {stream.state !== 'live' ? (
            <Label color={STREAM_STATE_PRESENTATION[stream.state].color}>
              {STREAM_STATE_PRESENTATION[stream.state].text}
            </Label>
          ) : null}
        </Flex>
        <Button
          variant="secondary"
          size="sm"
          icon={<FolderIcon />}
          aria-expanded={filesOpen}
          onClick={() => setFilesOpen((open) => !open)}
        >
          Files
        </Button>
      </div>
      <ChatHint />
      {/* #375 — the page's wake state stays visible in every stream state: a
          mount-time failure must show before the backlog loads, and the
          message wake must not depend on the transport. */}
      <WakeBanner wake={wake} agentStatus={agentStatus} retrying={retrying} onRetry={onRetry} />
      {showConnecting ? (
        <div className="aj-chat-state" role="status" aria-label="Connecting to the session">
          <Skeleton height="1em" screenreaderText="Loading the conversation" />
          <Skeleton height="1em" />
          <Skeleton height="1em" />
          <Content component={ContentVariants.p}>Connecting to the session…</Content>
        </div>
      ) : showError || showClosed ? (
        <EmptyState
          headingLevel="h3"
          status={showError ? 'danger' : 'warning'}
          titleText={showError ? 'Could not load the conversation' : 'Connection lost'}
        >
          <EmptyStateBody>
            {showError ? stream.error : 'Connection lost after repeated attempts.'}
          </EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" onClick={stream.reconnect}>
                {showError ? 'Retry' : 'Reconnect'}
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      ) : null}
      {showConnecting || showError || showClosed ? null : (
        <Drawer
          className="aj-chat-files-drawer"
          isExpanded={filesOpen}
          position="right"
          onExpand={() => setFilesOpen(true)}
        >
          <DrawerContent
            panelContent={
              <DrawerPanelContent widths={{ default: 'width_50', lg: 'width_33' }}>
                <DrawerHead>
                  <Title headingLevel="h2" size="md">
                    Files
                  </Title>
                  <DrawerActions>
                    <DrawerCloseButton onClick={() => setFilesOpen(false)} />
                  </DrawerActions>
                </DrawerHead>
                <DrawerPanelBody>
                  <FilesPanel
                    agentId={agentId}
                    sessionId={sessionId}
                    isExpanded={filesOpen}
                    disabled={composerDisabled}
                    refreshKey={fileEventCount}
                  />
                </DrawerPanelBody>
              </DrawerPanelContent>
            }
          >
            <DrawerContentBody className="aj-chat-body">
              <MessageList
                items={view.items}
                turnRunning={view.turnRunning && view.agentState !== 'blocked'}
                agentId={agentId}
                sessionId={sessionId}
                onPermissionConflict={stream.reconnect}
              />
              <Flex direction={{ default: 'column' }} className="aj-chat-composer-wrap">
                {actionError !== null ? (
                  <Alert variant="danger" isInline title={actionError} />
                ) : null}
                {view.sessionEnded || ended === true || endedLocally ? (
                  <Alert variant="info" isInline title="This session has ended." />
                ) : null}
                <Composer
                  value={draft}
                  onChange={setDraft}
                  onSend={send}
                  onCancel={() => void cancel()}
                  onIntent={onWakeIntent}
                  disabled={composerDisabled}
                  sending={sending}
                  turnRunning={view.turnRunning}
                  cancelling={cancelling}
                />
              </Flex>
            </DrawerContentBody>
          </DrawerContent>
        </Drawer>
      )}
    </div>
  );
}

// A session minted by this component, tagged with the agent it belongs to:
// the AgentPage Chat tab remounts across agents (and across tab switches),
// so a session created for one agent must never be streamed against another
// (the AgentPage per-agent reset lesson, quality review M2).
interface CreatedSession {
  agentId: string;
  sessionId: string;
}

export function Chat({
  agentId,
  sessionId,
  agentStatus = 'running',
  channelState = 'connected',
  wakeOnOpen = true,
  streamFactory,
  canDelete = false,
}: ChatProps): ReactElement {
  const narrow = useIsNarrow();
  // #508 — the chat tab's readiness phase; `null` = not a readiness
  // transition (off/error/stopping or a non-chat composition) and the
  // existing empty state stands.
  const phase = chatPhaseOf(agentStatus, channelState);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [created, setCreated] = useState<CreatedSession | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // #375 — ONE wake attempt for the page (the mount wake and messages share
  // it): at most one notice or error is visible, and the in-flight flag
  // disables both Retry controls.
  const [wake, setWake] = useState<WakeState | null>(null);
  const [retrying, setRetrying] = useState(false);
  // The wait the server last supplied (a message 202 or the cap's 409): a
  // later attempt reuses it, so a start retry stays bounded even when its own
  // response carries no wait.
  const lastWakeTimeoutRef = useRef<number | undefined>(undefined);
  // The newest seq the open conversation reported; an error raised before the
  // stream loaded has no baseline and is not cleared by a historical backlog.
  const latestSeqRef = useRef<number | undefined>(undefined);
  // The agent whose mount-time wake already fired: the guard that makes D9 a
  // once-per-Chat-mount decision instead of a status watcher.
  const wakeAttemptedRef = useRef<string | undefined>(undefined);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | undefined>(undefined);
  // Bumped by Retry and by the first accepted message; a plain refresh keeps
  // the rendered list (no skeleton flash).
  const [listVersion, setListVersion] = useState(0);
  // #362 — the selected session id in the URL is the persistence layer for
  // "which session": a reload (or a Chat-tab remount) restores it. The refs
  // keep the URL writer and the list effect independent of the location
  // object, so writing a selection never refetches the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const rawSessionParam = searchParams.get(SESSION_QUERY_PARAM);
  // One canonical id for every selection comparison: the URL spelling must
  // never decide whether a sidebar row is "the selected session". The
  // parameter itself is not rewritten on load; a later select/delete writes
  // the canonical form.
  const restoredSessionId =
    rawSessionParam !== null && SESSION_QUERY_PATTERN.test(rawSessionParam)
      ? SESSION_UUID_PATTERN.test(rawSessionParam)
        ? rawSessionParam.toLowerCase()
        : rawSessionParam
      : undefined;
  const restoredSessionIdRef = useRef(restoredSessionId);
  restoredSessionIdRef.current = restoredSessionId;
  // #362 — the user's selection intent, which the rendered URL can lag: React
  // Router wraps location updates in `startTransition`, so `useSearchParams`
  // still reports the previous id while an explicit choice is on its way. A
  // monotonic token bumped synchronously by every choice (select, create) and
  // by the rendered URL id actually changing lets a probe started before the
  // choice detect that its definitive 404 no longer speaks for the page.
  const choiceTokenRef = useRef(0);
  const previousRenderedSessionIdRef = useRef(restoredSessionId);
  if (previousRenderedSessionIdRef.current !== restoredSessionId) {
    previousRenderedSessionIdRef.current = restoredSessionId;
    choiceTokenRef.current += 1;
  }
  // #362 — a navigation to another agent can carry the previous agent's
  // `?session=` (the search string survives a link or a remount): that id is
  // not a deep link for the new agent. A parameter that changed together
  // with the agent id is a real deep link and is restored.
  const previousRenderAgentRef = useRef(agentId);
  const previousRenderParamRef = useRef(restoredSessionId);
  const carriedSessionParamRef = useRef(false);
  carriedSessionParamRef.current =
    previousRenderAgentRef.current !== agentId &&
    restoredSessionId !== undefined &&
    restoredSessionId === previousRenderParamRef.current;
  previousRenderAgentRef.current = agentId;
  previousRenderParamRef.current = restoredSessionId;
  const writeSessionParamRef = useRef<(id: string | undefined) => void>(() => undefined);
  writeSessionParamRef.current = (id) => {
    const current = searchParamsRef.current;
    const raw = current.get(SESSION_QUERY_PARAM);
    if (id === undefined ? raw === null : raw === id) {
      return;
    }
    const next = new URLSearchParams(current);
    if (id === undefined) {
      next.delete(SESSION_QUERY_PARAM);
    } else {
      next.set(SESSION_QUERY_PARAM, id);
    }
    setSearchParamsRef.current(next, { replace: true });
  };
  // The session the user chose from the list, tagged with its agent (the
  // `created` shape and the same cross-agent guard). A URL id is the initial
  // choice; the list confirms it and falls back to the newest when it is
  // gone (see the list effect).
  const [selected, setSelected] = useState<CreatedSession | undefined>(() =>
    restoredSessionId === undefined ? undefined : { agentId, sessionId: restoredSessionId },
  );
  // #362 — the delete path: which row's DELETE is in flight and its mapped
  // failure copy (rendered above the sidebar, never replacing the row).
  const [deletingId, setDeletingId] = useState<string | undefined>(undefined);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // #362 — a created session's local copy and the list request in flight when
  // it was minted. A list response keeps (`>= request`) or drops (`<`) each
  // local entry by that stamp, so a snapshot that started before the create
  // can never hide the row it did not see.
  const localSessionsRef = useRef<Array<{ summary: SessionSummary; listRequest: number }>>([]);
  // #362 — ids this page deleted: a stale snapshot must never resurrect one.
  const deletedIdsRef = useRef(new Set<string>());
  // #362 — the in-flight DELETE claims, counted per session id. The server can
  // commit the deletion before the response reaches this page, so a list
  // refresh may already show the row gone (and its probe would 404) while the
  // DELETE is still pending. The in-flight deletes own their session: no
  // probe, fallback or newest-session auto-open may move the view until every
  // request for that id has settled (a count, not a token: two requests for
  // the same id can be in flight and one failing must not release the other's
  // claim).
  const pendingDeleteCountsRef = useRef(new Map<string, number>());
  // The delete request identity (the create/list guard family): only the
  // newest delete may write the spinner and the error copy.
  const deleteRequestRef = useRef(0);
  // The agent a create call was issued for; a completion that lands after a
  // navigation must not write state for the new agent.
  const agentIdRef = useRef(agentId);
  // The create request identity: A→B→A lets a late A1 land after A2 and the
  // agent-only guard cannot tell them apart, so only the newest request may
  // write the session state.
  const createRequestRef = useRef(0);
  // The list request identity (the same guard family as the create one).
  const listRequestRef = useRef(0);
  // #362 — the live list snapshot (`sessions` mirrored in a ref): a definitive
  // deep-link 404 can land after a newer refresh superseded the request that
  // started its probe, and the fallback must open the newest session of the
  // list on screen, not of that abandoned response.
  const sessionsRef = useRef<SessionSummary[]>([]);
  // The newest session is auto-opened once, and only while the user has not
  // chosen a session themselves.
  const autoSelectedRef = useRef(false);
  const chosenRef = useRef(restoredSessionId !== undefined);
  // #362 — the URL-restored selection awaiting the list's confirmation: an
  // id that is not one of this agent's sessions falls back to the newest.
  const restoredRef = useRef<CreatedSession | undefined>(
    restoredSessionId === undefined ? undefined : { agentId, sessionId: restoredSessionId },
  );
  // #362 — the bounded list (newest 500) may simply not show a restored id;
  // absence is therefore not proof the session is gone. The id-scoped events
  // route can still read it, so one probe per restored id decides: `200`
  // keeps it selected, the family's `session_not_found` falls back, any
  // other failure leaves the selection and the URL alone.
  const probedRestoredIdsRef = useRef(new Set<string>());
  // #362 — the live active session at a delete's completion: the DELETE
  // await must not read a render-snapshot, or a session selected while it
  // was in flight loses the URL parameter.
  const activeSessionIdRef = useRef<string | undefined>(undefined);
  // Sessions already refreshed after a successful send: one list refresh per
  // session per page load is enough to show the backend-written title.
  const titledRef = useRef(new Set<string>());

  // The prop always wins; a create clears the selected entry and vice versa.
  const activeSessionId =
    sessionId ??
    (selected !== undefined && selected.agentId === agentId ? selected.sessionId : undefined) ??
    (created !== undefined && created.agentId === agentId ? created.sessionId : undefined);
  activeSessionIdRef.current = activeSessionId;
  // #375 — a seq means nothing across sessions: an attempt made before the
  // new conversation reported its position must not inherit the old one's.
  const previousWakeSessionRef = useRef(activeSessionId);
  if (previousWakeSessionRef.current !== activeSessionId) {
    previousWakeSessionRef.current = activeSessionId;
    latestSeqRef.current = undefined;
  }
  // #375 — the conversation whose backlog the page is actually reading: set
  // when the mounted view turns live (its backlog loaded) and cleared when
  // that view unmounts. A wake deadline may only be judged while its target
  // is this conversation; otherwise an expiry cannot tell the answer sitting
  // in a backlog nobody reads from a real outage, so the failure waits until
  // the target is observed again — its backlog decides first.
  const [observedSession, setObservedSession] = useState<string | undefined>(undefined);

  // #375/#587 — wake uses the existing start route: the same committed
  // intent, cap check and audit as any other start. Its failure and a
  // message's cap refusal are the same state, so a Retry (whichever surface
  // it came from) starts the agent, never re-sends a message. The attempt is
  // keyed to the agent it was made for and to the conversation open at that
  // moment (if any): a completion that lands after a navigation must not write
  // this instance's state for another agent, and the target view's events are
  // the only ones that may end it.
  const wakeOnMount = async (): Promise<void> => {
    const forAgent = agentId;
    setRetrying(true);
    try {
      await startAgent(forAgent);
      if (agentIdRef.current !== forAgent) return;
      setWake(null);
    } catch (err) {
      if (agentIdRef.current !== forAgent) return;
      const targetSessionId = activeSessionIdRef.current;
      // #461 — the conversation may have been deleted while this wake was in
      // flight: a banner for a row no view can observe would defer forever.
      if (targetSessionId !== undefined && deletedIdsRef.current.has(targetSessionId)) {
        setWake(null);
        return;
      }
      const baselineSeq = latestSeqRef.current;
      setWake({
        phase: 'error',
        error: mapLifecycleError(err),
        preStatus: agentStatus,
        ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
        ...(baselineSeq !== undefined ? { baselineSeq } : {}),
      });
    } finally {
      if (agentIdRef.current === forAgent) setRetrying(false);
    }
  };

  // #587 — the ONE wake a Chat mount may issue, and only from a user
  // gesture: the composer's focus/first keystroke, selecting or creating a
  // session, or the empty state's "Start session". The status is read at the
  // gesture (never watched), so a later transition cannot undo an idle stop
  // (#374), and the once-per-agent guard keeps StrictMode/rerenders silent.
  const wakeOnGesture = (): void => {
    if (!wakeOnOpen) return;
    if (wakeAttemptedRef.current === agentId) return;
    if (agentStatus !== 'off' && agentStatus !== 'error') return;
    wakeAttemptedRef.current = agentId;
    void wakeOnMount();
  };

  // #375 — whether the attempt's target is the conversation the page is
  // reading right now. The projected status describes the agent as a whole,
  // not a promise made in a conversation nobody is watching: while its target
  // is offscreen, a projected `error` (or an expired deadline) may not fail
  // the attempt — only the target's own evidence decides on return, its
  // backlog clearing a stored answer first. An attempt with no target yet (a
  // mount wake made before any conversation opened) is judged by the
  // projection.
  const wakeTargetObserved =
    wake?.sessionId === undefined ||
    (wake.sessionId === activeSessionId && observedSession === activeSessionId);

  // #375 — the projected agent error ends the wake as a retryable failure,
  // unless the status was already `error` when the attempt started (a wake
  // from an errored row keeps that word until the reconcile step lands; the
  // timeout covers a wake that never leaves it) or its target is unobserved
  // (the projection cannot speak for a wake whose conversation is offscreen).
  // The functional update keeps `baselineSeq`/`timeoutMs`, so Retry re-arms
  // the same attempt instead of falling back to the newest seq.
  useEffect(() => {
    if (wake?.phase !== 'waking' || agentStatus !== 'error') return;
    if (wake.preStatus === 'error') return;
    if (!wakeTargetObserved) return;
    setWake((current) =>
      current?.phase === 'waking'
        ? { ...current, phase: 'error', error: WAKE_FAILED_MESSAGE }
        : current,
    );
  }, [agentStatus, wake?.phase, wake?.preStatus, wakeTargetObserved]);

  // #375 — the deploy-time bound; keyed to the attempt, cleared on change.
  // While the attempt's conversation is not the observed one, nobody reads its
  // events, so an expiry here cannot tell the stored answer from an outage:
  // the deadline stays due but is not judged. Selecting the target observes
  // it, the backlog's agent events clear the attempt first, and only a target
  // observed with no answer fails — a return after the deadline included.
  // The absolute deadline is never reset by the pause.
  useEffect(() => {
    if (wake?.phase !== 'waking' || wake.deadline === undefined) return;
    if (!wakeTargetObserved) return;
    const remaining = wake.deadline - Date.now();
    if (remaining <= 0) {
      setWake((current) =>
        current?.phase === 'waking'
          ? { ...current, phase: 'error', error: WAKE_TIMEOUT_MESSAGE }
          : current,
      );
      return;
    }
    const timer = setTimeout(() => {
      setWake((current) =>
        current?.phase === 'waking' && current.deadline === wake.deadline
          ? { ...current, phase: 'error', error: WAKE_TIMEOUT_MESSAGE }
          : current,
      );
    }, remaining);
    return () => clearTimeout(timer);
  }, [wake, wakeTargetObserved]);

  // #375 — Retry is a start. A known wait (the 202's, or the cap 409's now)
  // re-arms the attempt with the same bound and target conversation; with no
  // bound at all the state clears and the projected status is the only signal
  // — never a spinner with no deadline (a gateway outage must still end in
  // the failure state). The attempt's starting position only comes from its
  // own conversation: a view the user switched to must not lend its seq to a
  // wake made for another session (the seqs are unrelated).
  const wakeBaseline = (): number | undefined => {
    if (wake?.baselineSeq !== undefined) return wake.baselineSeq;
    if (wake?.sessionId !== undefined && wake.sessionId !== activeSessionIdRef.current) {
      return undefined;
    }
    return latestSeqRef.current;
  };

  const retryWake = async (): Promise<void> => {
    const forAgent = agentId;
    // #461 — a Retry whose target conversation was deleted owns no view: drop
    // the attempt instead of starting an agent for a ghost, and never let the
    // late completion below restore it.
    const targetSessionId = wake?.sessionId;
    if (targetSessionId !== undefined && deletedIdsRef.current.has(targetSessionId)) {
      setWake(null);
      return;
    }
    setRetrying(true);
    try {
      await startAgent(forAgent);
      if (agentIdRef.current !== forAgent) return;
      if (targetSessionId !== undefined && deletedIdsRef.current.has(targetSessionId)) {
        setWake(null);
        return;
      }
      const timeoutMs = wake?.timeoutMs ?? lastWakeTimeoutRef.current;
      if (timeoutMs === undefined) {
        setWake(null);
      } else {
        // A cap refusal always carries a baseline; an error raised before the
        // conversation loaded gets one from the first reported position (or
        // stays unbounded by events, the timer still bounds it).
        const baselineSeq = wakeBaseline();
        setWake({
          phase: 'waking',
          sessionId: wake?.sessionId,
          ...(baselineSeq !== undefined ? { baselineSeq } : {}),
          preStatus: agentStatus,
          deadline: Date.now() + timeoutMs,
          timeoutMs,
        });
      }
    } catch (err) {
      if (agentIdRef.current !== forAgent) return;
      if (targetSessionId !== undefined && deletedIdsRef.current.has(targetSessionId)) {
        setWake(null);
        return;
      }
      const baselineSeq = wakeBaseline();
      const timeoutMs = wake?.timeoutMs;
      setWake({
        phase: 'error',
        sessionId: wake?.sessionId,
        error: mapLifecycleError(err),
        preStatus: agentStatus,
        ...(baselineSeq !== undefined ? { baselineSeq } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    } finally {
      if (agentIdRef.current === forAgent) setRetrying(false);
    }
  };

  // #375 — a settled send: both outcomes committed the message, so the list's
  // title refresh is the same; only the wake differs. The cap refusal keeps
  // the server's copy and the wait the 409 carries, so its Retry is bounded
  // exactly like a 202's — including when the gateway stays down.
  const settleMessage = (outcome: MessageSettled): void => {
    // #461 — the DELETE may have committed while the send was in flight: the
    // prompt is stored, but no view can ever observe this conversation's
    // answer, so a waking banner (or a ghost Retry) must not be restored.
    if (deletedIdsRef.current.has(outcome.sessionId)) return;
    if (!titledRef.current.has(outcome.sessionId)) {
      titledRef.current.add(outcome.sessionId);
      setListVersion((version) => version + 1);
    }
    if (outcome.kind === 'cap_refused') {
      const timeoutMs = outcome.error.wakeTimeoutMs;
      if (timeoutMs !== undefined) lastWakeTimeoutRef.current = timeoutMs;
      setWake({
        phase: 'error',
        sessionId: outcome.sessionId,
        error: outcome.error.message,
        baselineSeq: outcome.lastSeq,
        preStatus: agentStatus,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return;
    }
    const { accepted } = outcome;
    if (accepted.agentStatus !== 'starting') {
      setWake(null);
      return;
    }
    const timeoutMs = accepted.wakeTimeoutMs;
    if (timeoutMs !== undefined) lastWakeTimeoutRef.current = timeoutMs;
    setWake({
      phase: 'waking',
      sessionId: outcome.sessionId,
      baselineSeq: accepted.seq,
      preStatus: agentStatus,
      ...(timeoutMs !== undefined ? { deadline: Date.now() + timeoutMs, timeoutMs } : {}),
    });
  };

  const clearWake = useCallback(() => setWake(null), []);
  // #375 — the mounted view that is live is the conversation the page reads:
  // only it may judge a wake deadline, and only after its backlog loaded.
  const noteUnobserved = useCallback((forSession: string) => {
    setObservedSession((current) => (current === forSession ? undefined : current));
  }, []);
  // #375 — a state created before its conversation had a position (the mount
  // wake can fail while the backlog loads) adopts the first reported seq, so a
  // later agent event still clears it while the already-loaded history does
  // not. The report also keys the attempt to its conversation (a mount wake
  // made with no session open), so only that view's events may end it: a
  // session the user merely switches to never resolves a wake with its own
  // backlog or live events.
  const noteLatestSeq = useCallback((forSession: string, seq: number) => {
    latestSeqRef.current = seq;
    setObservedSession((current) => (current === forSession ? current : forSession));
    setWake((current) => {
      if (current === null) return current;
      // Another conversation's position is not this attempt's.
      if (current.sessionId !== undefined && current.sessionId !== forSession) return current;
      if (current.sessionId === forSession && current.baselineSeq !== undefined) return current;
      return {
        ...current,
        sessionId: forSession,
        ...(current.baselineSeq === undefined ? { baselineSeq: seq } : {}),
      };
    });
  }, []);

  // Reset the per-agent state when the id changes (the AgentPage reset-block
  // pattern). The tagged values keep a stale pair out of the render that
  // precedes this effect, and bumping the request counters drops every
  // request issued before the navigation.
  useEffect(() => {
    agentIdRef.current = agentId;
    createRequestRef.current += 1;
    listRequestRef.current += 1;
    setCreated(undefined);
    const carried = carriedSessionParamRef.current;
    const restored = carried ? undefined : restoredSessionIdRef.current;
    if (carried) {
      writeSessionParamRef.current(undefined);
    }
    setSelected(restored === undefined ? undefined : { agentId, sessionId: restored });
    restoredRef.current = restored === undefined ? undefined : { agentId, sessionId: restored };
    setCreating(false);
    setCreateError(null);
    setSessions([]);
    sessionsRef.current = [];
    setListError(undefined);
    setListLoading(true);
    setDeletingId(undefined);
    setDeleteError(null);
    // #375 — the wake attempt is per-agent copy; the attempt guard is NOT
    // reset here (its agent-id key is the guard, and resetting it would let
    // StrictMode's double-invoked effects call `/start` twice).
    setWake(null);
    setRetrying(false);
    latestSeqRef.current = undefined;
    setObservedSession(undefined);
    localSessionsRef.current = [];
    deletedIdsRef.current.clear();
    pendingDeleteCountsRef.current.clear();
    deleteRequestRef.current += 1;
    autoSelectedRef.current = false;
    chosenRef.current = restored !== undefined;
    titledRef.current.clear();
    probedRestoredIdsRef.current.clear();
  }, [agentId]);

  // #587 — no wake on mount: opening the page (or switching to the Chat tab)
  // must not start a sandbox. The gesture handler below is the only wake the
  // chat itself issues; a message wake (#375) is the backend's.

  // The session list, newest first (the route's order). The URL's id is the
  // initial selection (a reload keeps that conversation); a page without one
  // opens the newest session once. A create/select that starts before the
  // list answers wins (`chosenRef`), and a URL id that the list does not
  // contain falls back to the newest. A malformed body is a mapped list
  // error, never a crash.
  // biome-ignore lint/correctness/useExhaustiveDependencies: listVersion is the refresh trigger — the body never reads it; Retry and the first accepted message bump it.
  useEffect(() => {
    const forAgent = agentId;
    const request = ++listRequestRef.current;
    const isCurrent = (): boolean =>
      listRequestRef.current === request && agentIdRef.current === forAgent;
    void (async () => {
      try {
        const data = await listSessions(forAgent);
        if (!isCurrent()) return;
        if (!Array.isArray(data.sessions)) {
          setListError(UNEXPECTED_ERROR_MESSAGE);
          setListLoading(false);
          return;
        }
        const keptLocal = localSessionsRef.current.filter((entry) => entry.listRequest >= request);
        localSessionsRef.current = keptLocal;
        const serverIds = new Set(data.sessions.map((session) => session.id));
        const missing = keptLocal
          .map((entry) => entry.summary)
          .filter(
            (summary) =>
              !serverIds.has(summary.id) &&
              !deletedIdsRef.current.has(summary.id) &&
              !((pendingDeleteCountsRef.current.get(summary.id) ?? 0) > 0),
          );
        const merged = newestFirst([
          ...missing,
          ...data.sessions.filter((session) => !deletedIdsRef.current.has(session.id)),
        ]);
        setSessions(merged);
        sessionsRef.current = merged;
        setListLoading(false);
        setListError(undefined);
        const restored = restoredRef.current;
        // #362 — a delete in flight owns its session. The server may commit
        // the deletion before the DELETE response lands, so this snapshot's
        // absence of the row is not a reason to probe or fall back: the
        // DELETE response settles the view (success → empty state, failure →
        // unchanged). No newest-session auto-open under a pending delete
        // either.
        const pendingActiveId = activeSessionIdRef.current;
        if (
          (restored !== undefined &&
            (pendingDeleteCountsRef.current.get(restored.sessionId) ?? 0) > 0) ||
          (pendingActiveId !== undefined &&
            (pendingDeleteCountsRef.current.get(pendingActiveId) ?? 0) > 0)
        ) {
          return;
        }
        if (
          restored !== undefined &&
          restored.agentId === forAgent &&
          !merged.some((session) => session.id === restored.sessionId)
        ) {
          if (probedRestoredIdsRef.current.has(restored.sessionId)) {
            return;
          }
          // The list is bounded (newest 500), so absence is not proof the
          // session is gone: the id-scoped events route can still read an
          // older one. Probe the id once per definitive answer; only the
          // family's `session_not_found` falls back to the newest — a
          // transient error must not overwrite a valid link.
          // The selection intent at the moment the probe starts: a choice
          // made while it runs (even one the rendered URL has not caught up
          // with yet) owns the view, so this 404 must not fall back over it.
          const choiceToken = choiceTokenRef.current;
          try {
            await listEvents(forAgent, restored.sessionId, undefined, 1);
            // 200 is definitive: the session exists outside the list. Keep it
            // selected and leave the URL alone; a user selection made while
            // the probe ran wins.
            probedRestoredIdsRef.current.add(restored.sessionId);
            if (
              restoredRef.current?.agentId === forAgent &&
              restoredRef.current.sessionId === restored.sessionId
            ) {
              restoredRef.current = undefined;
            }
            return;
          } catch (err) {
            if (!(err instanceof ApiError && err.code === 'session_not_found')) {
              // Not a definitive answer: the id stays eligible for the next
              // refresh.
              return;
            }
          }
          probedRestoredIdsRef.current.add(restored.sessionId);
          // The 404 is definitive regardless of the list generation that
          // started the probe, and an overlapping probe's 200 does not
          // suppress it: that 200 clears `restoredRef`, but the URL is the
          // page's statement of which session it is waiting for (a user
          // select/create rewrites it). The URL itself can lag an explicit
          // choice (React Router commits location updates in a transition),
          // so the intent token must still be the one this probe started
          // with. A delete that already owns the id or is in flight settles
          // the row instead. The later definitive answer is the current
          // truth.
          if (
            agentIdRef.current !== forAgent ||
            choiceTokenRef.current !== choiceToken ||
            restoredSessionIdRef.current !== restored.sessionId ||
            deletedIdsRef.current.has(restored.sessionId) ||
            (pendingDeleteCountsRef.current.get(restored.sessionId) ?? 0) > 0
          ) {
            return;
          }
          // The URL id is not one of this agent's sessions (deleted
          // elsewhere, another agent's link, or gone with expired content):
          // fall back to the newest of the live list, as a load without an id
          // does. A wake attempt on that id has no conversation left to
          // observe, so it goes with it.
          restoredRef.current = undefined;
          setWake((current) => (current?.sessionId === restored.sessionId ? null : current));
          const replacement = sessionsRef.current[0];
          chosenRef.current = replacement !== undefined;
          autoSelectedRef.current = true;
          setSelected(
            replacement === undefined
              ? undefined
              : { agentId: forAgent, sessionId: replacement.id },
          );
          writeSessionParamRef.current(replacement?.id);
          return;
        }
        const newest = merged[0];
        if (
          sessionId === undefined &&
          !chosenRef.current &&
          !autoSelectedRef.current &&
          newest !== undefined
        ) {
          autoSelectedRef.current = true;
          setSelected({ agentId: forAgent, sessionId: newest.id });
          writeSessionParamRef.current(newest.id);
        }
      } catch (err) {
        if (!isCurrent()) return;
        setListError(mapSessionError(err));
        setListLoading(false);
      }
    })();
  }, [agentId, listVersion, sessionId]);

  const activeSummary = sessions.find((session) => session.id === activeSessionId);
  const activeEnded = activeSummary?.state === 'ended';

  const select = (id: string): void => {
    // #587 — choosing a conversation is intent: a stopped agent wakes.
    wakeOnGesture();
    // The user's intent changes now, before the router's transition commits
    // the URL: a parked probe must not fall back over this choice.
    choiceTokenRef.current += 1;
    chosenRef.current = true;
    restoredRef.current = undefined;
    setCreated(undefined);
    setSelected({ agentId, sessionId: id });
    writeSessionParamRef.current(id);
  };

  const create = async (): Promise<void> => {
    // #587 — creating a conversation is intent: a stopped agent wakes.
    wakeOnGesture();
    const forAgent = agentId;
    // The confirmed create is a choice too: a probe parked from the restored
    // URL must not fall back over the session about to be minted.
    choiceTokenRef.current += 1;
    const request = ++createRequestRef.current;
    chosenRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const summary = await createSession(forAgent);
      if (createRequestRef.current === request && agentIdRef.current === forAgent) {
        setCreated({ agentId: forAgent, sessionId: summary.id });
        setSelected(undefined);
        restoredRef.current = undefined;
        // Show the new session in the sidebar immediately (the list refresh
        // after the first send replaces this with the server's copy). The
        // stamp is the list request in flight at this moment: a snapshot
        // that started before it is merged with, not allowed to hide, this
        // row (see the list effect). The local list is kept newest-first, so
        // two creates that land before one snapshot never flip the order.
        localSessionsRef.current.unshift({ summary, listRequest: listRequestRef.current });
        const nextSessions = newestFirst([
          summary,
          ...sessionsRef.current.filter((session) => session.id !== summary.id),
        ]);
        sessionsRef.current = nextSessions;
        setSessions(nextSessions);
        writeSessionParamRef.current(summary.id);
      }
    } catch (err) {
      if (createRequestRef.current === request && agentIdRef.current === forAgent) {
        setCreateError(mapSessionError(err));
      }
    } finally {
      if (createRequestRef.current === request && agentIdRef.current === forAgent) {
        setCreating(false);
      }
    }
  };

  // #362 — the owner delete. A `session_not_found` answer is success (the row
  // is already gone); any other failure keeps the row and shows the mapped
  // copy above the sidebar. A confirmed delete drops the id from the list and
  // from the local created-session copies, records it in `deletedIdsRef` (a
  // stale list snapshot must not resurrect it), and clears the view when the
  // deleted session was the active one (the existing empty state; no
  // auto-switch, so no surprise stream).
  const removeSession = async (id: string): Promise<void> => {
    const forAgent = agentId;
    // The confirmed intent claims the id before the await (the server can
    // commit the deletion before this response lands, and a list refresh that
    // reads the committed state must not probe, fall back or auto-open under
    // the in-flight DELETE). The claim is counted, so two requests for the
    // same id can be in flight and each response releases only its own
    // increment — a failure cannot uncover the other request's claim.
    const request = ++deleteRequestRef.current;
    pendingDeleteCountsRef.current.set(id, (pendingDeleteCountsRef.current.get(id) ?? 0) + 1);
    setDeletingId(id);
    setDeleteError(null);
    let gone = true;
    try {
      await deleteSessionApi(forAgent, id);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'session_not_found')) {
        gone = false;
        if (deleteRequestRef.current === request && agentIdRef.current === forAgent) {
          setDeleteError(mapSessionError(err));
        }
      }
    }
    if (agentIdRef.current !== forAgent) return;
    // The response settles only its own claim: success moves the id to the
    // permanent `deletedIdsRef`; a failure releases its increment (with the
    // selection and the URL untouched, so a later refresh can probe again) —
    // a second request for the same id keeps the id claimed until it too
    // settles, whichever order the two responses arrive in.
    const claims = pendingDeleteCountsRef.current.get(id) ?? 0;
    if (claims <= 1) {
      pendingDeleteCountsRef.current.delete(id);
    } else {
      pendingDeleteCountsRef.current.set(id, claims - 1);
    }
    if (gone) {
      deletedIdsRef.current.add(id);
      // #375 — a pending wake belongs to its conversation: the row is gone,
      // so no view can ever observe its answer and the deadline would defer
      // forever. Drop the attempt with the session (no notice, no ghost
      // Retry) wherever it was shown.
      setWake((current) => (current?.sessionId === id ? null : current));
      const remaining = sessionsRef.current.filter((session) => session.id !== id);
      sessionsRef.current = remaining;
      setSessions(remaining);
      localSessionsRef.current = localSessionsRef.current.filter(
        (entry) => entry.summary.id !== id,
      );
      setCreated((current) =>
        current?.agentId === forAgent && current.sessionId === id ? undefined : current,
      );
      setSelected((current) =>
        current?.agentId === forAgent && current.sessionId === id ? undefined : current,
      );
      // The URL must not keep pointing at a row this page just deleted — but
      // only if it still points there: the user may have selected another
      // session while the DELETE was in flight.
      if (activeSessionIdRef.current === id) {
        // Deleting the active session ends in the empty state, even if a
        // stale list refresh (a send's title refresh) lands afterwards: the
        // settled choice blocks the newest-session auto-open, and a pending
        // URL confirmation no longer names a row this page deleted.
        if (restoredRef.current?.agentId === forAgent && restoredRef.current.sessionId === id) {
          restoredRef.current = undefined;
        }
        chosenRef.current = true;
        autoSelectedRef.current = true;
        writeSessionParamRef.current(undefined);
      }
    }
    if (deleteRequestRef.current === request) {
      setDeletingId(undefined);
    }
  };

  const main = (
    <div className="aj-chat-main">
      {activeSessionId === undefined ? (
        <div className="aj-chat aj-chat-empty">
          {narrow ? (
            <div className="aj-chat-header">
              <SessionsTrigger onClick={() => setSessionsOpen(true)} />
              <Title headingLevel="h2" size="md">
                Chat
              </Title>
            </div>
          ) : null}
          <ChatHint />
          {/* #508 — while the agent is starting or its chat channel is not
              connected, the chat placeholder stands in for the empty state's
              start control (S23: the 20 s grace used to offer one). */}
          {phase === 'starting' || phase === 'connecting' ? (
            <ChatPhaseNotice phase={phase} />
          ) : (
            <EmptyState titleText="Start a conversation" headingLevel="h3">
              <EmptyStateBody>Create a session to talk to this agent.</EmptyStateBody>
              <EmptyStateFooter>
                <EmptyStateActions>
                  <Button
                    variant="primary"
                    isDisabled={creating}
                    onClick={() => {
                      // #587 — starting a conversation is intent.
                      wakeOnGesture();
                      void create();
                    }}
                  >
                    Start session
                  </Button>
                </EmptyStateActions>
              </EmptyStateFooter>
            </EmptyState>
          )}
          <WakeBanner
            wake={wake}
            agentStatus={agentStatus}
            retrying={retrying}
            onRetry={() => void retryWake()}
          />
          {createError !== null ? <Alert variant="danger" isInline title={createError} /> : null}
        </div>
      ) : (
        <ConversationView
          key={activeSessionId}
          agentId={agentId}
          sessionId={activeSessionId}
          sessionTitle={activeSummary?.title}
          onOpenSessions={narrow ? () => setSessionsOpen(true) : undefined}
          agentStatus={agentStatus}
          onWakeIntent={wakeOnGesture}
          wake={wake}
          retrying={retrying}
          onRetry={() => void retryWake()}
          onWakeCleared={clearWake}
          onLatestSeq={noteLatestSeq}
          onUnobserved={noteUnobserved}
          onMessageSettled={settleMessage}
          streamFactory={streamFactory}
          ended={activeEnded}
        />
      )}
    </div>
  );

  return (
    <div className={`aj-chat-layout${narrow ? ' aj-chat-layout-narrow' : ''}`}>
      {!narrow && (
        <SessionList
          sessions={sessions}
          selectedId={activeSessionId}
          loading={listLoading}
          error={listError}
          actionError={deleteError ?? undefined}
          creating={creating}
          deletingId={deletingId}
          canDelete={canDelete}
          onSelect={select}
          onCreate={() => void create()}
          onRetry={() => setListVersion((version) => version + 1)}
          onDelete={(id) => void removeSession(id)}
        />
      )}
      {narrow ? (
        <Drawer
          className="aj-session-drawer"
          isExpanded={sessionsOpen}
          position="left"
          onExpand={() => setSessionsOpen(true)}
        >
          <DrawerContent
            panelContent={
              <DrawerPanelContent widths={{ default: 'width_33', lg: 'width_25' }}>
                <DrawerPanelBody>
                  <SessionList
                    variant="drawer"
                    sessions={sessions}
                    selectedId={activeSessionId}
                    loading={listLoading}
                    error={listError}
                    actionError={deleteError ?? undefined}
                    creating={creating}
                    deletingId={deletingId}
                    canDelete={canDelete}
                    onClose={() => setSessionsOpen(false)}
                    onSelect={(id) => {
                      setSessionsOpen(false);
                      select(id);
                    }}
                    onCreate={() => {
                      setSessionsOpen(false);
                      void create();
                    }}
                    onRetry={() => setListVersion((version) => version + 1)}
                    onDelete={(id) => void removeSession(id)}
                  />
                </DrawerPanelBody>
              </DrawerPanelContent>
            }
          >
            <DrawerContentBody className="aj-session-drawer-body">{main}</DrawerContentBody>
          </DrawerContent>
        </Drawer>
      ) : (
        main
      )}
    </div>
  );
}
