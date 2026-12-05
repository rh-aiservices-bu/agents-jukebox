/**
 * The chat view (#359, M24). `Chat` owns only "which session": without one
 * it offers the start control; with one it renders `ConversationView`,
 * keyed by the session id so every conversation-specific piece of state
 * (stream, draft, notices) resets when the session changes (#362 reuses
 * this). `ConversationView` streams a session, folds the events into
 * messages/tool/permission items, sends and cancels turns, and renders the
 * empty, connecting, waking and error states. No message text enters storage,
 * the URL, or a log; agent output is untrusted and rendered as sanitised
 * Markdown (`Message`).
 */
import type { SessionStatusEvent } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  FlexItem,
  Label,
  Skeleton,
  Title,
} from '@patternfly/react-core';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { mapLifecycleError, startAgent } from '../lib/agentApi';
import { ApiError } from '../lib/api';
import { cancelTurn, createSession, mapSessionError, sendMessage } from '../lib/sessionApi';
import './chat.css';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import {
  type SessionStreamFactory,
  type SessionStreamState,
  useSessionStream,
} from './useSessionStream';
import { foldSessionEvents } from './viewModel';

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

// The waking state (#375 brings the real behaviour): a message refused with
// `agent_not_running` offers Start, then asks for the message again.
function WakingNotice({
  starting,
  onStart,
}: {
  starting: boolean;
  onStart: () => void;
}): ReactElement {
  return (
    <Alert
      variant="warning"
      isInline
      title="The agent is not running"
      actionLinks={
        <Button variant="primary" isDisabled={starting} onClick={onStart}>
          Start the agent
        </Button>
      }
    >
      Start the agent, then send your message again.
    </Alert>
  );
}

export interface ChatProps {
  agentId: string;
  /** Absent = no session yet: the empty state with the start control. */
  sessionId?: string;
  /** Test seam, forwarded to the stream hook. */
  streamFactory?: SessionStreamFactory;
}

interface ConversationViewProps {
  agentId: string;
  sessionId: string;
  streamFactory?: SessionStreamFactory;
}

function ConversationView({
  agentId,
  sessionId,
  streamFactory,
}: ConversationViewProps): ReactElement {
  const stream = useSessionStream({ agentId, sessionId, factory: streamFactory });
  const view = useMemo(() => foldSessionEvents(stream.events), [stream.events]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [waking, setWaking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState(false);
  const [ended, setEnded] = useState(false);

  const send = async (): Promise<void> => {
    if (draft.trim() === '') {
      return;
    }
    setSending(true);
    setActionError(null);
    setStarted(false);
    try {
      await sendMessage(agentId, sessionId, draft);
      setDraft('');
      setWaking(false);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'agent_not_running') {
        // Keep the draft: the user sends it again once the agent runs.
        setWaking(true);
      } else {
        setActionError(mapSessionError(err));
        if (err instanceof ApiError && err.code === 'session_ended') {
          setEnded(true);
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
        setEnded(true);
      }
    } finally {
      setCancelling(false);
    }
  };

  const startAgentNow = async (): Promise<void> => {
    setStarting(true);
    try {
      await startAgent(agentId);
      setWaking(false);
      setStarted(true);
    } catch (err) {
      setActionError(mapLifecycleError(err));
    } finally {
      setStarting(false);
    }
  };

  const agentPresentation =
    view.agentState === undefined ? undefined : AGENT_STATE_PRESENTATION[view.agentState];
  const composerDisabled = stream.state !== 'live' || view.sessionEnded || ended;
  const showConnecting = stream.state === 'connecting' && stream.events.length === 0;
  const showError = stream.state === 'error';
  const showClosed = stream.state === 'closed';

  return (
    <div className="aj-chat">
      <Flex
        spaceItems={{ default: 'spaceItemsSm' }}
        alignItems={{ default: 'alignItemsCenter' }}
        className="pf-v6-u-mb-md"
      >
        <FlexItem>
          <Title headingLevel="h2" size="lg">
            Conversation
          </Title>
        </FlexItem>
        {agentPresentation !== undefined ? (
          <FlexItem>
            <Label color={agentPresentation.color}>{agentPresentation.text}</Label>
          </FlexItem>
        ) : null}
        {stream.state !== 'live' ? (
          <FlexItem>
            <Label color={STREAM_STATE_PRESENTATION[stream.state].color}>
              {STREAM_STATE_PRESENTATION[stream.state].text}
            </Label>
          </FlexItem>
        ) : null}
      </Flex>
      {showConnecting ? (
        <div role="status" aria-label="Connecting to the session">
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
      ) : (
        <>
          <MessageList
            items={view.items}
            turnRunning={view.turnRunning}
            agentId={agentId}
            sessionId={sessionId}
            onPermissionConflict={stream.reconnect}
          />
          <Flex direction={{ default: 'column' }} className="pf-v6-u-mt-md">
            {actionError !== null ? <Alert variant="danger" isInline title={actionError} /> : null}
            {waking ? (
              <WakingNotice starting={starting} onStart={() => void startAgentNow()} />
            ) : null}
            {started ? (
              <Alert
                variant="info"
                isInline
                title="The agent is starting. Send your message again when it is running."
              />
            ) : null}
            {view.sessionEnded ? (
              <Alert variant="info" isInline title="This session has ended." />
            ) : null}
            <Composer
              value={draft}
              onChange={setDraft}
              onSend={send}
              onCancel={() => void cancel()}
              disabled={composerDisabled}
              sending={sending}
              turnRunning={view.turnRunning}
              cancelling={cancelling}
            />
          </Flex>
        </>
      )}
    </div>
  );
}

// A session minted by this component, tagged with the agent it belongs to:
// `/agents/:id/chat` renders the same `Chat` instance across ids (only the
// param changes), so a session created for one agent must never be streamed
// against another (the AgentPage per-agent reset lesson, quality review M2).
interface CreatedSession {
  agentId: string;
  sessionId: string;
}

export function Chat({ agentId, sessionId, streamFactory }: ChatProps): ReactElement {
  const [created, setCreated] = useState<CreatedSession | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // The agent a create call was issued for; a completion that lands after a
  // navigation must not write state for the new agent.
  const agentIdRef = useRef(agentId);
  // The create request identity: A→B→A lets a late A1 land after A2 and the
  // agent-only guard cannot tell them apart, so only the newest request may
  // write the session state.
  const createRequestRef = useRef(0);

  // Reset the per-agent create state when the id changes (the AgentPage
  // reset-block pattern). The tagged `created` value also keeps the stale
  // pair out of the render that precedes this effect, and bumping the request
  // counter drops every request issued before the navigation.
  useEffect(() => {
    agentIdRef.current = agentId;
    createRequestRef.current += 1;
    setCreated(undefined);
    setCreating(false);
    setCreateError(null);
  }, [agentId]);

  const activeSessionId =
    sessionId ??
    (created !== undefined && created.agentId === agentId ? created.sessionId : undefined);

  const create = async (): Promise<void> => {
    const forAgent = agentId;
    const request = ++createRequestRef.current;
    setCreating(true);
    setCreateError(null);
    try {
      const summary = await createSession(forAgent);
      if (createRequestRef.current === request && agentIdRef.current === forAgent) {
        setCreated({ agentId: forAgent, sessionId: summary.id });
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

  if (activeSessionId === undefined) {
    return (
      <div className="aj-chat">
        <Title headingLevel="h2">Chat</Title>
        <EmptyState titleText="Start a conversation" headingLevel="h3">
          <EmptyStateBody>Create a session to talk to this agent.</EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" isDisabled={creating} onClick={() => void create()}>
                Start session
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
        {createError !== null ? <Alert variant="danger" isInline title={createError} /> : null}
      </div>
    );
  }

  return (
    <ConversationView
      key={activeSessionId}
      agentId={agentId}
      sessionId={activeSessionId}
      streamFactory={streamFactory}
    />
  );
}
