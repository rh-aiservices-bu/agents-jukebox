import {
  ADMIN_METADATA_ONLY_MESSAGE,
  OWNER_REQUIRED_MESSAGE,
  SESSION_ENDED_MESSAGE,
  WAKE_FAILED_MESSAGE,
  WAKE_TIMEOUT_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import {
  type FakeStreams,
  fakeStreams,
  messageEvent,
  permissionEvent,
  type StubReply,
  statusEvent,
  stubApi,
  toolEvent,
} from '@agents-jukebox/client-logic/testing';
import type { NetworkRequestsResponse, SessionEvent, SessionSummary } from '@agents-jukebox/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, StrictMode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chat } from './Chat';

const AGENT_ID = 'a';
const SESSION_ID = 's';
const SESSIONS_PATH = `/api/agents/${AGENT_ID}/sessions`;
const EVENTS_PATH = `${SESSIONS_PATH}/${SESSION_ID}/events?limit=500`;
const EVENTS_AFTER_ONE = `${SESSIONS_PATH}/${SESSION_ID}/events?after=1&limit=500`;
const MESSAGES_PATH = `${SESSIONS_PATH}/${SESSION_ID}/messages`;
const CANCEL_PATH = `${SESSIONS_PATH}/${SESSION_ID}/cancel`;
const PERMISSION_PATH = `${SESSIONS_PATH}/${SESSION_ID}/permissions/req-1`;
const NETWORK_REQUESTS_PATH = `/api/agents/${AGENT_ID}/network-requests`;
const START_PATH = `/api/agents/${AGENT_ID}/start`;
const STREAM_PATH = `${SESSIONS_PATH}/${SESSION_ID}/stream`;

// The chat mounts the shared network-request poll; keep it quiet.
const EMPTY_REQUESTS: NetworkRequestsResponse = {
  requests: [],
  pendingCount: 0,
  sandboxPresent: true,
  applyNote: 'live',
};

function sessionNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Sessions' });
}

function deleteSession(title: string): void {
  fireEvent.click(screen.getByRole('button', { name: `Session actions for ${title}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
}

const SESSION: SessionSummary = {
  id: SESSION_ID,
  agentId: AGENT_ID,
  title: 'Conversation',
  state: 'active',
  createdBy: 'user-1',
  createdAt: '2026-12-05T00:00:00.000Z',
  lastEventAt: null,
  lastSeq: 0,
};

function handlers(over: Record<string, StubReply> = {}): Record<string, StubReply> {
  return {
    [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [] } },
    [`GET ${EVENTS_PATH}`]: { status: 200, body: { events: [], nextSeq: 0 } },
    [`POST ${MESSAGES_PATH}`]: { status: 202, body: { sessionId: SESSION_ID, seq: 2 } },
    [`POST ${CANCEL_PATH}`]: { status: 202, body: { sessionId: SESSION_ID } },
    [`POST ${START_PATH}`]: { status: 200, body: {} },
    [`GET ${NETWORK_REQUESTS_PATH}`]: { status: 200, body: EMPTY_REQUESTS },
    [`POST ${SESSIONS_PATH}`]: { status: 201, body: SESSION },
    ...over,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

// `Promise.withResolvers` needs the ES2024 lib; the frontend tsconfig is
// ES2022, so defer the resolver by hand.
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: (value: T) => resolveFn?.(value) };
}

function renderSession(streams: FakeStreams) {
  return renderChat(
    <Chat agentId={AGENT_ID} sessionId={SESSION_ID} streamFactory={streams.factory} />,
  );
}

function ChatLocationProbe(): ReactElement {
  const location = useLocation();
  return (
    <output data-testid="chat-location">
      {location.pathname}
      {location.search}
    </output>
  );
}

/** `Chat` keeps the selected session in the URL, so every render needs a
 *  router; `route` seeds a reload/deep link. */
function chatTree(ui: ReactElement, route = `/agents/${AGENT_ID}`): ReactElement {
  return (
    <MemoryRouter initialEntries={[route]}>
      {ui}
      <ChatLocationProbe />
    </MemoryRouter>
  );
}

function renderChat(ui: ReactElement, route?: string) {
  return render(chatTree(ui, route));
}

function chatLocation(): string {
  return screen.getByTestId('chat-location').textContent ?? '';
}

async function openStream(streams: FakeStreams): Promise<void> {
  await waitFor(() => expect(streams.current()).toBeDefined());
  act(() => streams.current()?.open());
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

/** Flushes promises on the real clock (the cases that do not mock timers). */
async function drainPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Chat', () => {
  it('creates a session from the empty state and then streams it', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    expect(screen.getByText('Create a session to talk to this agent.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    expect(screen.getByRole('button', { name: 'Start session' })).toBeDisabled();

    await openStream(streams);
    expect(screen.getByRole('heading', { name: 'Conversation' })).toBeInTheDocument();
    expect(mock).toHaveBeenCalledWith(SESSIONS_PATH, expect.objectContaining({ method: 'POST' }));
    // #362 — the created session is the URL's selection (a reload keeps it).
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=${SESSION_ID}`));
  });

  // #508 (M37) — the chat tab's readiness phase. The start control is only
  // offered once the agent's chat channel is connected (S23: the 20 s grace
  // used to show it the whole time).
  it('starting: a starting agent shows the placeholder, never the start control', () => {
    stubApi(handlers());
    renderChat(<Chat agentId={AGENT_ID} agentStatus="starting" />);

    expect(screen.getByRole('status', { name: 'Starting the agent' })).toBeInTheDocument();
    expect(screen.getByText('Waiting for the agent to start…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull();
    expect(screen.queryByText('Start a conversation')).toBeNull();
  });

  it('connecting: a running agent whose channel is not connected shows connecting', () => {
    stubApi(handlers());
    renderChat(<Chat agentId={AGENT_ID} agentStatus="running" channelState="connecting" />);

    expect(screen.getByRole('status', { name: 'Connecting to the agent' })).toBeInTheDocument();
    expect(screen.getByText('Connecting to the agent…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull();
  });

  it('connecting: an unrecorded phase (null, the grace just began) is connecting too', () => {
    stubApi(handlers());
    renderChat(<Chat agentId={AGENT_ID} agentStatus="running" channelState={null} />);

    expect(screen.getByRole('status', { name: 'Connecting to the agent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull();
  });

  it('ready: a connected channel offers the start control again', () => {
    stubApi(handlers());
    renderChat(<Chat agentId={AGENT_ID} agentStatus="running" channelState="connected" />);

    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start session' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Connecting to the agent' })).toBeNull();
  });

  it('a non-chat composition or the supervision bound keeps the start control', () => {
    stubApi(handlers());
    const { unmount } = renderChat(
      <Chat agentId={AGENT_ID} agentStatus="running" channelState="none" />,
    );
    expect(screen.getByRole('button', { name: 'Start session' })).toBeInTheDocument();
    unmount();
    renderChat(<Chat agentId={AGENT_ID} agentStatus="running" channelState="unavailable" />);
    expect(screen.getByRole('button', { name: 'Start session' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Connecting to the agent' })).toBeNull();
  });

  it('renders the Files toggle in a live conversation and issues no file request while collapsed', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    expect(await screen.findByRole('button', { name: 'Files' })).toBeInTheDocument();
    expect(mock.mock.calls.some(([url]) => String(url).includes('/files/list'))).toBe(false);
  });

  it('shows the connecting skeleton until the backlog answers', async () => {
    const backlog = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === EVENTS_PATH) {
          return backlog.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);

    expect(screen.getByRole('status', { name: 'Connecting to the session' })).toBeInTheDocument();
    expect(screen.getByText('Connecting to the session…')).toBeInTheDocument();

    await act(async () => {
      backlog.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
    });
    await openStream(streams);
    expect(screen.queryByRole('status', { name: 'Connecting to the session' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeEnabled();
  });

  it('merges streamed agent chunks into one message', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);

    act(() => {
      streams.current()?.emit(messageEvent({ seq: 1, role: 'agent', text: 'Hel', final: false }));
      streams.current()?.emit(messageEvent({ seq: 2, role: 'agent', text: 'lo ', final: false }));
      streams.current()?.emit(messageEvent({ seq: 3, role: 'agent', text: 'world', final: true }));
    });

    const list = screen.getByRole('list', { name: 'Conversation' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(list).toHaveTextContent('Hello world');
    expect(screen.getAllByText('Agent')).toHaveLength(1);
  });

  it('sends a message and shows it once the stream delivers it', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });

    fireEvent.change(textarea, { target: { value: 'Hello agent' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() =>
      expect(mock.mock.calls.some(([input]) => String(input) === MESSAGES_PATH)).toBe(true),
    );
    expect(mock).toHaveBeenCalledWith(
      MESSAGES_PATH,
      expect.objectContaining({ body: JSON.stringify({ text: 'Hello agent' }) }),
    );
    await waitFor(() => expect(textarea).toHaveValue(''));
    await waitFor(() => expect(textarea).toHaveFocus());
    expect(screen.queryByText('Hello agent')).toBeNull();

    act(() => {
      streams.current()?.emit(
        messageEvent({
          seq: 2,
          role: 'user',
          text: 'Hello agent',
          final: true,
          author: { sub: 'user-1', name: 'Ada' },
        }),
      );
    });
    expect(screen.getAllByText('Hello agent')).toHaveLength(1);
    expect(screen.getByText('Ada')).toBeInTheDocument();
  });

  it('folds tool activity collapsed by default and expands on activation', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);

    act(() => {
      streams
        .current()
        ?.emit(toolEvent({ seq: 1, callId: 'call-1', name: 'bash', state: 'started' }));
      streams.current()?.emit(
        toolEvent({
          seq: 2,
          callId: 'call-1',
          name: 'bash',
          state: 'finished',
          summary: 'exit code 0',
          outcome: 'ok',
        }),
      );
    });

    expect(screen.getByRole('button', { name: 'Tool call: bash' })).toHaveTextContent(
      'exit code 0',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Tool call: bash' }));
    expect(screen.getByText('exit code 0')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('cancels a running turn and disables Cancel while the call is in flight', async () => {
    const cancelDeferred = deferred<Response>();
    const mock = vi.fn((input: unknown, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === EVENTS_PATH) {
        return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
      }
      if (method === 'POST' && path === CANCEL_PATH) {
        return cancelDeferred.promise;
      }
      return Promise.resolve(
        jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
      );
    });
    vi.stubGlobal('fetch', mock);
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);

    act(() => {
      streams.current()?.emit(messageEvent({ seq: 1, role: 'user', text: 'Hello', final: true }));
    });
    const cancel = screen.getByRole('button', { name: 'Cancel the running turn' });
    fireEvent.click(cancel);
    expect(mock.mock.calls.some(([input]) => String(input) === CANCEL_PATH)).toBe(true);
    expect(cancel).toBeDisabled();

    await act(async () => {
      cancelDeferred.resolve(jsonResponse(202, { sessionId: SESSION_ID }));
    });
    expect(screen.getByRole('button', { name: 'Cancel the running turn' })).toBeEnabled();
  });

  // #375 — the message wake state machine. Every case disables wake-on-open
  // so the message path is isolated from the mount-time start.
  it('a 202 starting shows the waking notice until the first agent event', async () => {
    const mock = stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();
    // Consumed: the text is committed, never re-sent.
    expect(textarea).toHaveValue('');
    expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(0);

    act(() => streams.current()?.emit(statusEvent({ seq: 3, state: 'working' })));
    await waitFor(() => expect(screen.queryByText('Waking the agent…')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a 202 running shows no waking notice', async () => {
    stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'running' },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="running"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(screen.queryByText('Waking the agent…')).toBeNull();
  });

  it('the wake timeout becomes a retryable error whose Retry starts, never re-sends', async () => {
    vi.useFakeTimers();
    const mock = stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    const { unmount } = renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await flushMicrotasks();
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await flushMicrotasks();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText(WAKE_TIMEOUT_MESSAGE)).toBeInTheDocument();
    const messagesPosts = (): number =>
      mock.mock.calls.filter(([input]) => String(input) === MESSAGES_PATH).length;
    expect(messagesPosts()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flushMicrotasks();
    expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(1);
    expect(messagesPosts()).toBe(1);
    // The retry re-arms the same wait.
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('a new projected error ends the wake; an unchanged pre-existing error does not', async () => {
    stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    const sending = (
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="starting"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />
    );
    const { rerender } = renderChat(sending);
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();

    rerender(
      chatTree(
        <Chat
          agentId={AGENT_ID}
          sessionId={SESSION_ID}
          agentStatus="error"
          wakeOnOpen={false}
          streamFactory={streams.factory}
        />,
      ),
    );
    expect(await screen.findByText(WAKE_FAILED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('a wake from an errored projection keeps waking on the unchanged word', async () => {
    stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="error"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();

    rerender(
      chatTree(
        <Chat
          agentId={AGENT_ID}
          sessionId={SESSION_ID}
          agentStatus="error"
          wakeOnOpen={false}
          streamFactory={streams.factory}
        />,
      ),
    );
    expect(screen.queryByText(WAKE_FAILED_MESSAGE)).toBeNull();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();
  });

  it('a cap 409 keeps the committed message, clears the draft and retries a start', async () => {
    const limitCopy = 'The maximum number of running agents has been reached (1).';
    const mock = stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: limitCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText(limitCopy)).toBeInTheDocument();
    // The text is committed: the draft is cleared and the transcript keeps it.
    expect(textarea).toHaveValue('');
    act(() =>
      streams
        .current()
        ?.emit(messageEvent({ seq: 2, role: 'user', text: 'Capped message', final: true })),
    );
    expect(await screen.findByText('Capped message')).toBeInTheDocument();
    // Never re-sent: Retry starts the agent.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(1),
    );
    expect(mock.mock.calls.filter(([input]) => String(input) === MESSAGES_PATH)).toHaveLength(1);
    // The 409's wait bounds the retried wake exactly like a 202's.
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();
  });

  it('a cap refusal bounds its Retry by the wait on the 409 and fails at the deadline', async () => {
    vi.useFakeTimers();
    const limitCopy = 'The maximum number of running agents has been reached (1).';
    const mock = stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: limitCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await flushMicrotasks();
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await flushMicrotasks();

    // The refusal is already a bounded failure with Retry, never a spinner.
    expect(screen.getByText(limitCopy)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('Waking the agent…')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flushMicrotasks();
    expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(1);
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    // The gateway is out: the start is accepted, no agent event ever arrives.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_999);
    });
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();
    expect(screen.queryByText(WAKE_TIMEOUT_MESSAGE)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText(WAKE_TIMEOUT_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    // Retry started the agent; the message was never re-sent.
    expect(mock.mock.calls.filter(([input]) => String(input) === MESSAGES_PATH)).toHaveLength(1);
  });

  it('an answer after a cap refusal clears the wake error', async () => {
    const limitCopy = 'The maximum number of running agents has been reached (1).';
    stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: limitCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText(limitCopy)).toBeInTheDocument();

    // The committed user event is not an answer: the error stays.
    act(() =>
      streams
        .current()
        ?.emit(messageEvent({ seq: 2, role: 'user', text: 'Capped message', final: true })),
    );
    expect(screen.getByText(limitCopy)).toBeInTheDocument();
    // The agent's own first event means the queued message was answered.
    act(() => streams.current()?.emit(statusEvent({ seq: 3, state: 'working' })));
    await waitFor(() => expect(screen.queryByText(limitCopy)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a pending wake survives a conversation switch and ignores the other session’s events', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        // A stored answer far above the wake's baseline: unrelated history.
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: {
            events: [messageEvent({ seq: 8, role: 'agent', text: 'Older answer', final: true })],
            nextSeq: 8,
          },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 202,
          body: { sessionId: 's2', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();

    // The other conversation's stored answer and live event are not answers
    // to the message queued in s2: the wake stays.
    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream?after=8`));
    act(() => streams.current()?.open());
    expect(await screen.findByText('Older answer')).toBeInTheDocument();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();
    act(() => streams.current()?.emit(statusEvent({ seq: 9, state: 'working' })));
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    // Back in the target conversation the pending notice is intact and that
    // conversation's own first agent event ends it.
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();
    act(() => streams.current()?.emit(statusEvent({ seq: 3, state: 'working' })));
    await waitFor(() => expect(screen.queryByText('Waking the agent…')).toBeNull());
  });

  it('a cap refusal keeps its Retry across a conversation switch and clears on the target’s answer', async () => {
    const limitCopy = 'The maximum number of running agents has been reached (1).';
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: {
            events: [messageEvent({ seq: 8, role: 'agent', text: 'Older answer', final: true })],
            nextSeq: 8,
          },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: limitCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText(limitCopy)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    // The failure is about the message queued in s2: switching conversations
    // must not resolve it with an unrelated answer.
    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream?after=8`));
    act(() => streams.current()?.open());
    expect(await screen.findByText('Older answer')).toBeInTheDocument();
    expect(screen.getByText(limitCopy)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    // Back in s2 the pending failure and its Retry are intact; the answer to
    // the queued message clears both.
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    expect(screen.getByText(limitCopy)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    act(() => streams.current()?.emit(statusEvent({ seq: 3, state: 'working' })));
    await waitFor(() => expect(screen.queryByText(limitCopy)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('an answer recorded while another conversation is open clears the wake on return', async () => {
    const limitCopy = 'The maximum number of running agents has been reached (1).';
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    // The stored s2 conversation gains the agent's answer while s1 is open:
    // returning to s2 reloads the backlog, and the pending failure must end
    // exactly as it would have with s2 on screen the whole time.
    const s2Backlog: { events: SessionEvent[]; nextSeq: number } = { events: [], nextSeq: 0 };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: { status: 200, body: s2Backlog },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: limitCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText(limitCopy)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());
    // The agent answered the queued message while s1 was on screen.
    s2Backlog.events = [messageEvent({ seq: 3, role: 'agent', text: 'The answer', final: true })];
    s2Backlog.nextSeq = 3;
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream?after=3`));
    expect(await screen.findByText('The answer')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(limitCopy)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // #375 — the deadline is only judged while its target conversation is the
  // one the page reads. An answer stored offscreen must never surface as a
  // wake failure; a real outage still fails once the backlog proves no answer.
  it('an answer stored while the target is offscreen never becomes a wake failure', async () => {
    vi.useFakeTimers();
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const s2Backlog: { events: SessionEvent[]; nextSeq: number } = { events: [], nextSeq: 0 };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: { status: 200, body: s2Backlog },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 202,
          body: { sessionId: 's2', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`);
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await flushMicrotasks();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    // The target's stream closes with the switch: while s1 is on screen
    // nobody reads s2, so its deadline cannot be judged from here.
    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    act(() => streams.current()?.open());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    // The answer arrived meanwhile, but only s2's backlog can show it: no
    // failure and no Retry while the target is offscreen.
    expect(screen.queryByText(WAKE_TIMEOUT_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    s2Backlog.events = [messageEvent({ seq: 3, role: 'agent', text: 'The answer', final: true })];
    s2Backlog.nextSeq = 3;
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream?after=3`);
    act(() => streams.current()?.open());
    // The backlog read on return proves the answer (it is shown); the failed
    // deadline was never real.
    await flushMicrotasks();
    expect(screen.getByText('The answer')).toBeInTheDocument();
    expect(screen.queryByText(WAKE_TIMEOUT_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText('Waking the agent…')).toBeNull();
  });

  it('a real outage while the target is offscreen fails once its backlog proves no answer', async () => {
    vi.useFakeTimers();
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 202,
          body: { sessionId: 's2', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await flushMicrotasks();
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await flushMicrotasks();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await flushMicrotasks();
    act(() => streams.current()?.open());
    // The gateway stayed out: the deadline passes while s1 is on screen, but
    // the failure is deferred until the target is observed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText(WAKE_TIMEOUT_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`);
    act(() => streams.current()?.open());
    // No answer in the backlog: the past-due deadline is a real failure now.
    await flushMicrotasks();
    expect(screen.getByText(WAKE_TIMEOUT_MESSAGE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flushMicrotasks();
    expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(1);
    expect(
      mock.mock.calls.filter(([input]) => String(input) === `${SESSIONS_PATH}/s2/messages`),
    ).toHaveLength(1);
  });

  // #375 — the projected status describes the agent now, not the wake a
  // particular conversation made: an error seen while that conversation is
  // offscreen must not override its own evidence. The backlog decides on
  // return — the answer clears the wake, no answer lets the failure show.
  it('a projected error while the target is offscreen never fails its unobserved wake', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const s2Backlog: { events: SessionEvent[]; nextSeq: number } = { events: [], nextSeq: 0 };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: { status: 200, body: s2Backlog },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 202,
          body: { sessionId: 's2', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="starting"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();

    // The target's view closes with the switch, then the projection turns to
    // error: the wake's own conversation alone may decide, and it is not on
    // screen.
    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());
    rerender(
      chatTree(
        <Chat
          agentId={AGENT_ID}
          agentStatus="error"
          wakeOnOpen={false}
          streamFactory={streams.factory}
        />,
      ),
    );
    await waitFor(() => expect(screen.getByText('Waking the agent…')).toBeInTheDocument());
    expect(screen.queryByText(WAKE_FAILED_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

    // The answer arrived meanwhile: on return the backlog clears the wake
    // instead of the projection failing it.
    s2Backlog.events = [messageEvent({ seq: 3, role: 'agent', text: 'The answer', final: true })];
    s2Backlog.nextSeq = 3;
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream?after=3`));
    act(() => streams.current()?.open());
    expect(await screen.findByText('The answer')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Waking the agent…')).toBeNull());
    expect(screen.queryByText(WAKE_FAILED_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a projected error fails the wake once its target returns with no answer', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s2/messages`]: {
          status: 202,
          body: { sessionId: 's2', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="starting"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());
    rerender(
      chatTree(
        <Chat
          agentId={AGENT_ID}
          agentStatus="error"
          wakeOnOpen={false}
          streamFactory={streams.factory}
        />,
      ),
    );
    await waitFor(() => expect(screen.getByText('Waking the agent…')).toBeInTheDocument());
    expect(screen.queryByText(WAKE_FAILED_MESSAGE)).toBeNull();

    // Back in the target with no answer in its backlog: the genuine error is
    // judged now, and only now.
    fireEvent.click(screen.getAllByRole('button', { name: /Newest topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    act(() => streams.current()?.open());
    expect(await screen.findByText(WAKE_FAILED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('deleting the waking target clears the pending wake instead of stranding it', async () => {
    vi.useFakeTimers();
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s1/messages`]: {
          status: 202,
          body: { sessionId: 's1', seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
        [`DELETE ${SESSIONS_PATH}/s1`]: { status: 204 },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        canDelete
        streamFactory={streams.factory}
      />,
    );
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'Wake up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await flushMicrotasks();
    expect(screen.getByText('Waking the agent…')).toBeInTheDocument();

    deleteSession('Existing topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await flushMicrotasks();
    // The target is gone: no view can ever observe its answer, so the notice
    // leaves with the session and never ripens into a Retry for a ghost.
    expect(screen.queryByText('Waking the agent…')).toBeNull();
    expect(screen.queryByText(WAKE_TIMEOUT_MESSAGE)).toBeNull();
    expect(screen.queryByText(WAKE_FAILED_MESSAGE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText('Waking the agent…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a gesture wake failure is replaced by a cap refusal, not shown twice', async () => {
    const openCopy = 'The maximum number of running agents has been reached (1).';
    const messageCopy =
      'the agent owner has the maximum of 1 agents running; stop one to start another';
    stubApi(
      handlers({
        [`POST ${START_PATH}`]: {
          status: 409,
          body: { error: { code: 'running_limit_reached', message: openCopy } },
        },
        [`POST ${MESSAGES_PATH}`]: {
          status: 409,
          body: {
            error: { code: 'running_limit_reached', message: messageCopy },
            wakeTimeoutMs: 60_000,
          },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.focus(textarea);
    expect(await screen.findByText(openCopy)).toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: 'Capped message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText(messageCopy)).toBeInTheDocument();
    expect(screen.queryByText(openCopy)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
  });

  it('an accepted send clears a gesture wake failure and enters the waking state', async () => {
    const openCopy = 'The maximum number of running agents has been reached (1).';
    stubApi(
      handlers({
        [`POST ${START_PATH}`]: {
          status: 409,
          body: { error: { code: 'running_limit_reached', message: openCopy } },
        },
        [`POST ${MESSAGES_PATH}`]: {
          status: 202,
          body: { sessionId: SESSION_ID, seq: 2, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.focus(textarea);
    expect(await screen.findByText(openCopy)).toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: 'Answer me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText('Waking the agent…')).toBeInTheDocument();
    expect(screen.queryByText(openCopy)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a gesture wake failure raised before load ignores history and clears on a new event', async () => {
    const openCopy = 'The maximum number of running agents has been reached (1).';
    const backlog = deferred<Response>();
    const startReply = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [SESSION] } },
        [`POST ${START_PATH}`]: {
          status: 409,
          body: { error: { code: 'running_limit_reached', message: openCopy } },
        },
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && String(input) === EVENTS_PATH) {
          return backlog.promise;
        }
        return startReply(input, init);
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} agentStatus="off" streamFactory={streams.factory} />);
    // #587 — choosing a session is intent: the wake fires while that
    // conversation's backlog is still loading (no position yet).
    fireEvent.click(await within(sessionNav()).findByText('Conversation'));
    expect(await screen.findByText(openCopy)).toBeInTheDocument();
    await act(async () => {
      backlog.resolve(
        jsonResponse(200, {
          events: [messageEvent({ seq: 5, role: 'agent', text: 'Earlier answer', final: true })],
          nextSeq: 5,
        }),
      );
    });
    await openStream(streams);
    expect(await screen.findByText('Earlier answer')).toBeInTheDocument();
    // Stored history is not an answer to this attempt.
    expect(screen.getByText(openCopy)).toBeInTheDocument();
    // The first agent event after the loaded position is.
    act(() => streams.current()?.emit(statusEvent({ seq: 6, state: 'working' })));
    await waitFor(() => expect(screen.queryByText(openCopy)).toBeNull());
  });

  // #375/#587 — no wake on mount: one start per Chat mount, and only from a
  // user gesture (composer focus/keystroke, a session choice); never on a
  // later transition, never for a metadata-only admin.
  it('does not start on mount; the first composer focus wakes once and a keystroke does not', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    const startCalls = (): number =>
      mock.mock.calls.filter(([input]) => String(input) === START_PATH).length;
    const { rerender } = renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        streamFactory={streams.factory}
      />,
    );
    await drainPromises();
    expect(startCalls()).toBe(0);

    await openStream(streams);
    const composer = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.focus(composer);
    await waitFor(() => expect(startCalls()).toBe(1));

    fireEvent.change(composer, { target: { value: 'hello' } });
    await drainPromises();
    expect(startCalls()).toBe(1);

    for (const status of ['starting', 'running'] as const) {
      rerender(
        chatTree(
          <Chat
            agentId={AGENT_ID}
            sessionId={SESSION_ID}
            agentStatus={status}
            streamFactory={streams.factory}
          />,
        ),
      );
    }
    await drainPromises();
    expect(startCalls()).toBe(1);
  });

  it('the typed draft survives a gesture wake', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    const composer = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(composer, { target: { value: 'draft survives' } });
    fireEvent.focus(composer);
    await waitFor(() => expect(composer).toHaveValue('draft survives'));
  });

  it('selecting a session wakes a stopped agent', async () => {
    const mock = stubApi(
      handlers({ [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [SESSION] } } }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} agentStatus="off" streamFactory={streams.factory} />);
    fireEvent.click(await within(sessionNav()).findByText('Conversation'));
    await waitFor(() =>
      expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(1),
    );
  });

  it('a composer gesture never wakes for stopping, running or a metadata-only admin', async () => {
    for (const props of [
      { agentStatus: 'stopping' as const, wakeOnOpen: true },
      { agentStatus: 'running' as const, wakeOnOpen: true },
      { agentStatus: 'off' as const, wakeOnOpen: false },
    ]) {
      const mock = stubApi(handlers());
      const streams = fakeStreams();
      const { unmount } = renderChat(
        <Chat
          agentId={AGENT_ID}
          sessionId={SESSION_ID}
          agentStatus={props.agentStatus}
          wakeOnOpen={props.wakeOnOpen}
          streamFactory={streams.factory}
        />,
      );
      await openStream(streams);
      fireEvent.focus(screen.getByRole('textbox', { name: 'Message the agent' }));
      await drainPromises();
      expect(
        mock.mock.calls.filter(([input]) => String(input) === START_PATH),
        `${props.agentStatus} wakeOnOpen=${String(props.wakeOnOpen)}`,
      ).toHaveLength(0);
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it('a refused gesture wake shows the mapped copy and Retry starts again', async () => {
    const capCopy = 'The maximum number of running agents has been reached (1).';
    const mock = stubApi(
      handlers({
        [`POST ${START_PATH}`]: {
          status: 409,
          body: { error: { code: 'running_limit_reached', message: capCopy } },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="off"
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    fireEvent.focus(screen.getByRole('textbox', { name: 'Message the agent' }));
    expect(await screen.findByText(capCopy)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(mock.mock.calls.filter(([input]) => String(input) === START_PATH)).toHaveLength(2),
    );
  });

  it('the retired agent_not_running copy is gone', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
        agentStatus="running"
        wakeOnOpen={false}
        streamFactory={streams.factory}
      />,
    );
    await openStream(streams);
    expect(screen.queryByText('Start the agent, then send your message again.')).toBeNull();
  });

  it('shows the mapped error and retries the backlog GET', async () => {
    const mock = stubApi(
      handlers({
        [`GET ${EVENTS_PATH}`]: {
          status: 403,
          body: { error: { code: 'admin_metadata_only', message: 'admin metadata only' } },
        },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);

    expect(await screen.findByText('Could not load the conversation')).toBeInTheDocument();
    expect(screen.getByText(ADMIN_METADATA_ONLY_MESSAGE)).toBeInTheDocument();
    const backlogGets = () =>
      mock.mock.calls.filter(([input]) => String(input) === EVENTS_PATH).length;
    expect(backlogGets()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(backlogGets()).toBe(2));
  });

  it('gives up after the retry budget and reconnects from the last seq', async () => {
    vi.useFakeTimers();
    stubApi(
      handlers({
        [`GET ${EVENTS_PATH}`]: {
          status: 200,
          body: {
            events: [messageEvent({ seq: 1, role: 'agent', text: 'First', final: true })],
            nextSeq: 1,
          },
        },
        [`GET ${EVENTS_AFTER_ONE}`]: { status: 200, body: { events: [], nextSeq: 1 } },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);
    await flushMicrotasks();
    expect(streams.sources).toHaveLength(1);
    act(() => streams.current()?.open());

    act(() => streams.current()?.fail());
    for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      act(() => streams.current()?.fail());
    }
    expect(screen.getByText('Connection lost')).toBeInTheDocument();
    expect(screen.getByText('Connection lost after repeated attempts.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=1`);
  });

  it('a 409 already-answered decision reconnects the stream and shows the winner’s outcome', async () => {
    stubApi(
      handlers({
        [`GET ${EVENTS_AFTER_ONE}`]: {
          status: 200,
          body: {
            events: [
              permissionEvent({
                seq: 2,
                requestId: 'req-1',
                state: 'decided',
                decision: 'allow_once',
                decidedBy: 'shared-sub',
                decidedByName: 'shared',
              }),
            ],
            nextSeq: 2,
          },
        },
        [`POST ${PERMISSION_PATH}`]: {
          status: 409,
          body: { error: { code: 'permission_already_decided', message: 'already decided' } },
        },
        [`GET ${NETWORK_REQUESTS_PATH}`]: { status: 200, body: EMPTY_REQUESTS },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    act(() => {
      streams.current()?.emit(
        permissionEvent({
          seq: 1,
          requestId: 'req-1',
          state: 'requested',
          description: 'Run a command?',
          options: ['allow_once', 'deny'],
        }),
      );
    });
    await screen.findByText('The agent is waiting for approval');

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(streams.sources).toHaveLength(2));
    expect(streams.sources[0]?.closed).toBe(true);
    // The reconnect replays the backlog from the last seq (the GET is
    // `?after=1`), so the winner's `decided` event arrives without waiting
    // for a live delivery; the replay advances the cursor to seq 2 and the
    // new source opens from there.
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=2`);
    expect(await screen.findByText('Allowed once')).toBeInTheDocument();
    expect(screen.getByText('Decided by shared')).toBeInTheDocument();
    expect(screen.queryByText('The agent is waiting for approval')).not.toBeInTheDocument();
  });

  it('a 409 loser does not reconnect when the winner’s event already arrived', async () => {
    const post = deferred<Response>();
    const mock = stubApi(
      handlers({ [`GET ${NETWORK_REQUESTS_PATH}`]: { status: 200, body: EMPTY_REQUESTS } }),
    );
    const stub = mock.getMockImplementation();
    if (stub === undefined) {
      throw new Error('stubApi returned no stub implementation');
    }
    mock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) === PERMISSION_PATH && (init?.method ?? 'GET') === 'POST') {
        return post.promise;
      }
      return stub(input, init);
    });
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    act(() => {
      streams.current()?.emit(
        permissionEvent({
          seq: 1,
          requestId: 'req-1',
          state: 'requested',
          description: 'Run a command?',
          options: ['allow_once', 'deny'],
        }),
      );
    });
    await screen.findByText('The agent is waiting for approval');

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    // The winner's `decided` event lands on the live stream while this
    // prompt's POST is still in flight: the fold replaces the pending
    // prompt with its history row.
    act(() => {
      streams.current()?.emit(
        permissionEvent({
          seq: 2,
          requestId: 'req-1',
          state: 'decided',
          decision: 'allow_once',
          decidedBy: 'shared-sub',
          decidedByName: 'shared',
        }),
      );
    });
    expect(await screen.findByText('Allowed once')).toBeInTheDocument();

    await act(async () => {
      post.resolve(
        jsonResponse(409, {
          error: { code: 'permission_already_decided', message: 'already decided' },
        }),
      );
    });
    // The outcome is already rendered from the fold: nothing is left to
    // replay, so the source stays open and no second one opens.
    expect(streams.sources).toHaveLength(1);
    expect(streams.sources[0]?.closed).toBe(false);
  });

  it('ends the conversation when cancel answers 409 session_ended', async () => {
    stubApi(
      handlers({
        [`POST ${CANCEL_PATH}`]: {
          status: 409,
          body: { error: { code: 'session_ended', message: 'session ended' } },
        },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);

    act(() => {
      streams.current()?.emit(messageEvent({ seq: 1, role: 'user', text: 'Hello', final: true }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the running turn' }));

    await screen.findByText(SESSION_ENDED_MESSAGE);
    // `ended` disables the composer (the stream lifecycle event is not needed).
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('resets a session created on one agent when the agent id changes', async () => {
    const summaryB: SessionSummary = { ...SESSION, id: 's-b', agentId: 'b' };
    const mock = stubApi(
      handlers({ 'POST /api/agents/b/sessions': { status: 201, body: summaryB } }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await openStream(streams);
    expect(screen.getByRole('heading', { name: 'Conversation' })).toBeInTheDocument();

    rerender(chatTree(<Chat agentId="b" streamFactory={streams.factory} />));
    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    // The old conversation unmounted (its stream closed) and B never paired
    // its agent id with A's session id.
    expect(streams.sources.every((source) => source.closed)).toBe(true);
    expect(
      mock.mock.calls.some(([input]) => String(input).startsWith('/api/agents/b/sessions/s')),
    ).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await waitFor(() =>
      expect(
        mock.mock.calls.some(
          ([input, init]) => String(input) === '/api/agents/b/sessions' && init?.method === 'POST',
        ),
      ).toBe(true),
    );
    // The new session is streamed with B's own ids.
    expect(await screen.findByText('Could not load the conversation')).toBeInTheDocument();
  });

  it('keeps the newest create when an A→B→A request answers late', async () => {
    // A1 (agent a), then A→B→A and A2 (agent a again), both still in flight.
    // Each request mints its own session; A2 answers first and A1 lands late.
    // Only the newest request for the current agent may own the view.
    const first = deferred<Response>();
    const second = deferred<Response>();
    const pendingCreates = [first, second];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        if ((init?.method ?? 'GET') === 'POST' && path === SESSIONS_PATH) {
          const reply = pendingCreates.shift();
          if (reply !== undefined) {
            return reply.promise;
          }
        }
        return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    rerender(chatTree(<Chat agentId="b" streamFactory={streams.factory} />));
    rerender(chatTree(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />));
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

    await act(async () => {
      second.resolve(jsonResponse(201, { ...SESSION, id: 's-a2' }));
    });
    await openStream(streams);
    expect(streams.current()?.url).toBe('/api/agents/a/sessions/s-a2/stream');
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'draft on A2' } });

    // The stale A1 completion must not replace A2 or remount the view.
    await act(async () => {
      first.resolve(jsonResponse(201, { ...SESSION, id: 's-a1' }));
    });
    expect(streams.sources).toHaveLength(1);
    expect(streams.current()?.url).toBe('/api/agents/a/sessions/s-a2/stream');
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toHaveValue('draft on A2');
  });

  it('never writes message text to localStorage or sessionStorage', async () => {
    localStorage.clear();
    sessionStorage.clear();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });

    fireEvent.change(textarea, { target: { value: 'Secret plan' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea).toHaveValue(''));
    act(() => {
      streams.current()?.emit(messageEvent({ seq: 2, role: 'agent', text: 'Noted.', final: true }));
    });
    expect(
      within(screen.getByRole('list', { name: 'Conversation' })).getByText('Noted.'),
    ).toBeInTheDocument();

    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('keeps every control native and keyboard operable', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);

    for (const button of screen.getAllByRole('button')) {
      expect(button.tagName).toBe('BUTTON');
      expect(button).not.toHaveAttribute('tabindex', '-1');
    }
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    textarea.focus();
    expect(textarea).toHaveFocus();
    fireEvent.change(textarea, { target: { value: 'Kbd' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(textarea).toHaveValue(''));
  });

  it('opens exactly one stream under StrictMode', async () => {
    stubApi(handlers());
    const streams = fakeStreams();
    renderChat(
      <StrictMode>
        <Chat agentId={AGENT_ID} sessionId={SESSION_ID} streamFactory={streams.factory} />
      </StrictMode>,
    );
    await waitFor(() => expect(streams.sources.filter((source) => !source.closed)).toHaveLength(1));
    expect(streams.sources).toHaveLength(1);
  });

  it('lists sessions and opens the newest when no session id is given', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    expect(await within(sessionNav()).findByText('Newest topic')).toBeInTheDocument();
    expect(within(sessionNav()).getByText('Older topic')).toBeInTheDocument();
    await waitFor(() => expect(streams.current()).toBeDefined());
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`);
    // #362 — the auto-opened selection is the URL's, so the next reload
    // returns to this conversation.
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`));
    expect(
      mock.mock.calls.some(([input]) => String(input) === `${SESSIONS_PATH}/s2/events?limit=500`),
    ).toBe(true);
    // The older session never opened a stream or a backlog.
    expect(mock.mock.calls.some(([input]) => String(input).includes('/sessions/s1/'))).toBe(false);
    expect(streams.sources).toHaveLength(1);
  });

  it('selecting an earlier session switches the stream and reloads its backlog', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));

    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.sources).toHaveLength(2));
    expect(streams.sources[0]?.closed).toBe(true);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    expect(
      mock.mock.calls.some(([input]) => String(input) === `${SESSIONS_PATH}/s1/events?limit=500`),
    ).toBe(true);
    // #362 — the chosen session id (and only the id) is now in the URL.
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`));
  });

  it('a reload restores the selected session from the URL instead of the newest (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );

    // The URL selection is used before (and instead of) the newest row; a
    // reload therefore keeps the conversation the user was reading.
    await waitFor(() => expect(streams.current()).toBeDefined());
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    expect(
      mock.mock.calls.some(([input]) => String(input) === `${SESSIONS_PATH}/s1/events?limit=500`),
    ).toBe(true);
    expect(streams.sources).toHaveLength(1);
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
  });

  it('a URL session id that this agent does not have falls back to the newest (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest, older] } },
        // The id-scoped probe confirms the id is gone (the family's one
        // 404), so the bounded-list fallback runs exactly as before.
        [`GET ${SESSIONS_PATH}/ghost/events?limit=1`]: {
          status: 404,
          body: { error: { code: 'session_not_found', message: 'session not found' } },
        },
        [`GET ${SESSIONS_PATH}/s2/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=ghost`,
    );

    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    // The dead id is replaced (ids only), so the next reload is not broken.
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`));
  });

  it('a valid deep link outside the bounded newest list keeps its session and URL (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    let listCalls = 0;
    let probeCalls = 0;
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [newest] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=1`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}/s1/messages`]: {
          status: 202,
          body: { sessionId: 's1', seq: 1 },
        },
      }),
    );
    const base = mock.getMockImplementation();
    if (base === undefined) {
      throw new Error('stubApi returned no stub implementation');
    }
    mock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === SESSIONS_PATH) {
        listCalls += 1;
      }
      if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
        probeCalls += 1;
      }
      return base(input, init);
    });
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );

    // The list is bounded: absence from it is not absence from the agent, so
    // the id-scoped probe keeps the link instead of rewriting it.
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    await waitFor(() => expect(probeCalls).toBe(1));
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);

    // A later list refresh (the first accepted message bumps it) never
    // re-probes and never moves the selection.
    act(() => streams.current()?.open());
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'still here' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));
    expect(probeCalls).toBe(1);
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
  });

  it('a definitive probe 404 applies after a newer list refresh (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const fresh: SessionSummary = {
      ...SESSION,
      id: 's3',
      title: 'Fresh topic',
      createdAt: '2026-11-01T00:00:00.000Z',
    };
    let listCalls = 0;
    const probe = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          return probe.promise;
        }
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          return Promise.resolve(
            jsonResponse(200, {
              sessions: listCalls === 1 ? [newest] : [newest, fresh],
            }),
          );
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // The first accepted message starts a newer list request while the probe
    // for the restored id is still pending. Its snapshot supersedes the probe
    // (it is a different request generation) and lacks the restored id too.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'still here' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('Fresh topic')).toBeInTheDocument();
    expect(listCalls).toBe(2);

    // The 404 is definitive whatever list generation started the probe: the
    // newest session is opened and the URL rewritten.
    await act(async () => {
      probe.resolve(
        jsonResponse(404, { error: { code: 'session_not_found', message: 'session not found' } }),
      );
    });

    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`));
  });

  it('a late definitive probe 404 beats an overlapping probe 200 (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const firstProbe = deferred<Response>();
    let listCalls = 0;
    let probeCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          probeCalls += 1;
          if (probeCalls === 1) {
            // Per-call replies: the first probe parks, the overlapping one
            // answers 200 (that request can still read the session).
            return firstProbe.promise;
          }
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          return Promise.resolve(jsonResponse(200, { sessions: [newest] }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());
    await waitFor(() => expect(probeCalls).toBe(1));

    // A newer refresh starts while the first probe is parked; its own probe
    // answers 200 first and so clears the restored confirmation.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'still here' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(probeCalls).toBe(2));
    expect(listCalls).toBe(2);
    // Let the 200's ref-only continuation apply before the parked answer.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The 200 keeps the link: URL and selection are unchanged.
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);

    // The parked probe's definitive 404 is the later answer: the session is
    // gone, so the live newest opens and the URL is rewritten.
    await act(async () => {
      firstProbe.resolve(
        jsonResponse(404, { error: { code: 'session_not_found', message: 'session not found' } }),
      );
    });

    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`));
  });

  it('a selection made before the URL commits beats a late probe 404 (#362 acceptance fix)', async () => {
    const newest: SessionSummary = {
      ...SESSION,
      id: 's3',
      title: 'Newest topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const older: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Older topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    const probe = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          return probe.promise;
        }
        if (method === 'GET' && path === SESSIONS_PATH) {
          return Promise.resolve(jsonResponse(200, { sessions: [newest, older] }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s3/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      // The `sessionId` prop holds the selection at B: the user's click is the
      // only thing that writes the URL, and the render under test must not
      // let the probe's 404 rewrite it.
      <Chat agentId={AGENT_ID} sessionId="s2" streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));

    // The restored id is outside the list, so its id-scoped probe is parked.
    // The sidebar row B is the user's explicit choice; dispatching the click
    // outside `act` leaves React Router's startTransition location update
    // pending, exactly as it can be in the browser, so the rendered URL still
    // names the old session when the probe answers.
    const row = screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement;
    row.click();
    probe.resolve(
      jsonResponse(404, { error: { code: 'session_not_found', message: 'session not found' } }),
    );
    // Microtasks run before the transition's render task; no act() wrapper
    // here, because entering act() flushes the transition first.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    await act(async () => {});

    // The choice owns the view: B keeps the conversation and its URL, and the
    // parked 404 never falls back to the newest session.
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`);
    const current = screen
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page');
    expect(current?.textContent).toContain('Older topic');
  });

  it('an upper-case URL session id selects its canonical row and DELETE clears it (#362 acceptance fix)', async () => {
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const existing: SessionSummary = { ...SESSION, id: sessionId, title: 'Restored topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/${sessionId}/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`DELETE ${SESSIONS_PATH}/${sessionId}`]: { status: 204 },
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=${sessionId.toUpperCase()}`,
    );

    // The URL spelling never decides: the selection, its backlog and its
    // stream use the canonical lower-case id the sidebar rows carry.
    await waitFor(() =>
      expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/${sessionId}/stream`),
    );
    // The link is not rewritten merely for being loaded with another spelling.
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=${sessionId.toUpperCase()}`);

    deleteSession('Restored topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    // Deleting that row ends the selection and the URL: the raw spelling must
    // not hide the deleted session behind an equality miss.
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));
    expect(streams.sources.every((source) => source.closed)).toBe(true);
  });

  it('new session is created, selected and its title refreshes after the first send', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    const created: SessionSummary = { ...SESSION, id: 'sNew', title: '' };
    const titled: SessionSummary = { ...created, title: 'Hello agent' };
    let listCalls = 0;
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`GET ${SESSIONS_PATH}/sNew/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`POST ${SESSIONS_PATH}`]: { status: 201, body: created },
        [`POST ${SESSIONS_PATH}/sNew/messages`]: {
          status: 202,
          body: { sessionId: 'sNew', seq: 1 },
        },
      }),
    );
    const base = mock.getMockImplementation();
    if (base === undefined) {
      throw new Error('stubApi returned no stub implementation');
    }
    mock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET' && String(input) === SESSIONS_PATH) {
        listCalls += 1;
        return jsonResponse(200, { sessions: listCalls === 1 ? [existing] : [titled, existing] });
      }
      return base(input, init);
    });
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));

    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sNew/stream`));
    expect(within(sessionNav()).getByText('Untitled session')).toBeInTheDocument();
    await openStream(streams);

    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    const messagePosts = (): number =>
      mock.mock.calls.filter(
        ([input, init]) =>
          String(input) === `${SESSIONS_PATH}/sNew/messages` && init?.method === 'POST',
      ).length;
    fireEvent.change(textarea, { target: { value: 'Hello agent' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(messagePosts()).toBe(1));
    await waitFor(() => expect(listCalls).toBe(2));
    expect(within(sessionNav()).getByText('Hello agent')).toBeInTheDocument();
    expect(screen.queryByText('Untitled session')).toBeNull();

    // A second send never refetches the list again.
    fireEvent.change(textarea, { target: { value: 'Second' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(messagePosts()).toBe(2));
    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(listCalls).toBe(2);
  });

  it('an ended session opens with the ended notice and a disabled composer', async () => {
    const endedSession: SessionSummary = {
      ...SESSION,
      id: 'sEnded',
      title: 'Finished',
      state: 'ended',
    };
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [endedSession] } },
        [`GET ${SESSIONS_PATH}/sEnded/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);
    await openStream(streams);

    expect(await screen.findByText('This session has ended.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(
      mock.mock.calls.some(
        ([input, init]) =>
          String(input).includes('/messages') && (init?.method ?? 'GET') === 'POST',
      ),
    ).toBe(false);
  });

  it('a reload renders the stored backlog and live events with no duplicate', async () => {
    const backlog = [
      messageEvent({ seq: 1, role: 'user', text: 'Hello there', final: true }),
      messageEvent({ seq: 2, role: 'agent', text: 'Stored answer', final: true }),
    ];
    stubApi(
      handlers({
        [`GET ${EVENTS_PATH}`]: { status: 200, body: { events: backlog, nextSeq: 2 } },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=2`);

    act(() => {
      streams
        .current()
        ?.emit(messageEvent({ seq: 3, role: 'agent', text: 'Live answer', final: true }));
      // The server may replay the stored page from the resume cursor.
      streams
        .current()
        ?.emit(messageEvent({ seq: 2, role: 'agent', text: 'Stored answer', final: true }));
    });

    const list = screen.getByRole('list', { name: 'Conversation' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getAllByText('Stored answer')).toHaveLength(1);
    expect(within(list).getByText('Live answer')).toBeInTheDocument();
  });

  it('a stale list response never hides the session created while it was in flight (#362 acceptance fix)', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    const created: SessionSummary = { ...SESSION, id: 'sNew', title: '' };
    const list = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          return list.promise;
        }
        if (method === 'POST' && path === SESSIONS_PATH) {
          return Promise.resolve(jsonResponse(201, created));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/sNew/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    // New is available during the initial load; the create commits while the
    // first list GET is still parked on its pre-create snapshot.
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sNew/stream`));

    await act(async () => {
      list.resolve(jsonResponse(200, { sessions: [existing] }));
    });

    // The merge keeps the locally created row in front of the stale snapshot
    // instead of replacing the sidebar with it; the created session stays
    // selected and streamed.
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(within(sessionNav()).getByText('Untitled session')).toBeInTheDocument();
    expect(within(sessionNav()).getByText('Existing topic')).toBeInTheDocument();
    const current = screen
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page');
    expect(current?.textContent).toContain('Untitled session');
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sNew/stream`);
  });

  it('two creates that land before one list snapshot stay newest-first (#362 acceptance fix)', async () => {
    const existing: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Existing topic',
      createdAt: '2026-12-05T00:00:00.000Z',
    };
    const first: SessionSummary = {
      ...SESSION,
      id: 'sFirst',
      title: 'First topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    const second: SessionSummary = {
      ...SESSION,
      id: 'sSecond',
      title: 'Second topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const list = deferred<Response>();
    let posts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          return list.promise;
        }
        if (method === 'POST' && path === SESSIONS_PATH) {
          posts += 1;
          return Promise.resolve(jsonResponse(201, posts === 1 ? first : second));
        }
        if (method === 'GET' && path.endsWith('/events?limit=500')) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sFirst/stream`));
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sSecond/stream`));

    await act(async () => {
      list.resolve(jsonResponse(200, { sessions: [existing] }));
    });

    // Both created rows survive the stale snapshot in creation order: the
    // second create is newest and stays selected.
    expect(
      within(sessionNav())
        .getAllByText(/topic$/)
        .map((element) => element.textContent),
    ).toEqual(['Second topic', 'First topic', 'Existing topic']);
    const current = screen
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page');
    expect(current?.textContent).toContain('Second topic');
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/sSecond/stream`);
  });

  it('renders the Delete action only for the agent owner (#362)', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    // Shared users and non-owner admins get no control the backend refuses.
    expect(screen.queryByRole('button', { name: 'Session actions for Existing topic' })).toBeNull();

    rerender(chatTree(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />));
    expect(
      screen.getByRole('button', { name: 'Session actions for Existing topic' }),
    ).toBeInTheDocument();
  });

  it('deleting a session removes its row; deleting the active one clears the conversation', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`DELETE ${SESSIONS_PATH}/s1`]: { status: 204 },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    deleteSession('Existing topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('Existing topic')).toBeNull());
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    expect(streams.sources.every((source) => source.closed)).toBe(true);
  });

  it('a DELETE completing after another session is selected keeps that selection and the URL (#362 acceptance fix)', async () => {
    const newest: SessionSummary = { ...SESSION, id: 's2', title: 'Newest topic' };
    const older: SessionSummary = { ...SESSION, id: 's1', title: 'Older topic' };
    const removing = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          return Promise.resolve(jsonResponse(200, { sessions: [newest, older] }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s2`) {
          return removing.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));

    deleteSession('Newest topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    // While the DELETE is in flight the user selects the older session.
    fireEvent.click(screen.getAllByRole('button', { name: /Older topic/ })[0] as HTMLElement);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`));

    await act(async () => {
      removing.resolve(jsonResponse(204, undefined));
    });

    // A's row goes, but the completion must not clear the URL of the newly
    // selected B.
    await waitFor(() => expect(screen.queryByText('Newest topic')).toBeNull());
    expect(within(sessionNav()).getByText('Older topic')).toBeInTheDocument();
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    const current = screen
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page');
    expect(current?.textContent).toContain('Older topic');
  });

  it('a stale list refresh never resurrects a deleted row', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    const staleList = deferred<Response>();
    let listCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [existing] }));
          }
          return staleList.promise;
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          return Promise.resolve(jsonResponse(204, undefined));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // The first accepted message starts a list refresh; hold that snapshot.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    deleteSession('Existing topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Existing topic')).toBeNull());

    // The held snapshot still names the deleted session: the deleted-id set
    // filters it out, so it stays absent.
    await act(async () => {
      staleList.resolve(jsonResponse(200, { sessions: [existing] }));
    });
    expect(screen.queryByText('Existing topic')).toBeNull();
  });

  it('deleting the restored active session beats a stale list refresh (#362 acceptance fix)', async () => {
    const restored: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Restored topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const other: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Other topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    const elsewhere: SessionSummary = {
      ...SESSION,
      id: 's3',
      title: 'Elsewhere topic',
      createdAt: '2026-12-05T00:00:00.000Z',
    };
    let listCalls = 0;
    const staleList = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [restored, other] }));
          }
          return staleList.promise;
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          // The stale refresh used to probe after the delete; the family's
          // 404 then re-opened the newest session against the empty state.
          return Promise.resolve(
            jsonResponse(404, {
              error: { code: 'session_not_found', message: 'session not found' },
            }),
          );
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          return Promise.resolve(jsonResponse(204, undefined));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // The first accepted message starts a list refresh; hold that snapshot.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    deleteSession('Restored topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Restored topic')).toBeNull());
    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));

    // The held snapshot lands after the delete (it also carries a session
    // created elsewhere): the rows update, but the deleted active session
    // stays ended — no session auto-opens and the URL is not rewritten.
    await act(async () => {
      staleList.resolve(jsonResponse(200, { sessions: [restored, other, elsewhere] }));
    });
    expect(await screen.findByText('Elsewhere topic')).toBeInTheDocument();
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}`);
    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    expect(streams.sources.map((source) => source.url)).toEqual([`${SESSIONS_PATH}/s1/stream`]);
  });

  it('a DELETE in flight owns the session when a refresh sees the commit first (#362 acceptance fix)', async () => {
    const restored: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Restored topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const other: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Other topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    let listCalls = 0;
    let probeCalls = 0;
    const refresh = deferred<Response>();
    const removing = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [restored, other] }));
          }
          return refresh.promise;
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          // The server's answer once it committed the delete: had the refresh
          // probed, the fallback would have opened the other session.
          probeCalls += 1;
          return Promise.resolve(
            jsonResponse(404, {
              error: { code: 'session_not_found', message: 'session not found' },
            }),
          );
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          return removing.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // Start a list refresh and hold its snapshot.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    // Delete the restored session while that refresh is still in flight.
    deleteSession('Restored topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    // The server committed before the refresh read, so the snapshot omits the
    // restored row. The in-flight DELETE owns it: no probe, no fallback, no
    // other stream, URL unchanged.
    await act(async () => {
      refresh.resolve(jsonResponse(200, { sessions: [other] }));
    });
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    expect(probeCalls).toBe(0);

    // The 204 settles the view: empty state, cleared URL, row gone.
    await act(async () => {
      removing.resolve(jsonResponse(204, undefined));
    });
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));
    expect(screen.queryByText('Restored topic')).toBeNull();
    expect(streams.sources.map((source) => source.url)).toEqual([`${SESSIONS_PATH}/s1/stream`]);
  });

  it('a failed DELETE releases its claim and keeps the restored selection (#362 acceptance fix)', async () => {
    const restored: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Restored topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const other: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Other topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    let listCalls = 0;
    let probeCalls = 0;
    const refresh = deferred<Response>();
    const removing = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [restored, other] }));
          }
          if (listCalls === 2) {
            return refresh.promise;
          }
          return Promise.resolve(jsonResponse(200, { sessions: [other] }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          probeCalls += 1;
          return Promise.resolve(
            jsonResponse(404, {
              error: { code: 'session_not_found', message: 'session not found' },
            }),
          );
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          return removing.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    const { rerender } = renderChat(
      <Chat agentId={AGENT_ID} sessionId="s1" canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    deleteSession('Restored topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    // While the DELETE is pending a refresh that sees the commit cannot move
    // the view.
    await act(async () => {
      refresh.resolve(jsonResponse(200, { sessions: [other] }));
    });
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);
    expect(probeCalls).toBe(0);

    // The failure releases the claim and changes nothing: the mapped copy
    // shows, the restored session stays selected and its URL survives.
    await act(async () => {
      removing.resolve(
        jsonResponse(500, { error: { code: 'internal', message: 'delete failed' } }),
      );
    });
    expect(await screen.findByText('delete failed')).toBeInTheDocument();
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);

    // The claim was released, so a later refresh probes the id again: this
    // time the definitive 404 applies and the live newest opens. (The prop
    // change reruns the list effect — no other refresh trigger exists here.)
    rerender(chatTree(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />));
    await waitFor(() => expect(probeCalls).toBe(1));
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s2/stream`));
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s2`));
  });

  it('a failed DELETE never releases a newer claim for the same session (#362 acceptance fix)', async () => {
    const active: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Active topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const other: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Other topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    let listCalls = 0;
    let probeCalls = 0;
    let activeDeleteCalls = 0;
    const refresh = deferred<Response>();
    const firstDelete = deferred<Response>();
    const backgroundDelete = deferred<Response>();
    const secondDelete = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [active, other] }));
          }
          return refresh.promise;
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          // Had the failed first request dropped the second's claim, this
          // refresh would probe, and the family's 404 would auto-open the
          // other session and rewrite the URL.
          probeCalls += 1;
          return Promise.resolve(
            jsonResponse(404, {
              error: { code: 'session_not_found', message: 'session not found' },
            }),
          );
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          activeDeleteCalls += 1;
          return activeDeleteCalls === 1 ? firstDelete.promise : secondDelete.promise;
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s2`) {
          return backgroundDelete.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // Start a list refresh and hold its snapshot (the first accepted message
    // bumps the list version).
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    // First confirmation of the active session: its DELETE stays pending.
    deleteSession('Active topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    // A background delete takes the spinner, which re-enables the active
    // row's button while its first DELETE is still pending.
    deleteSession('Other topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    // A second confirmation of the active session takes over the claim.
    deleteSession('Active topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(activeDeleteCalls).toBe(2);

    // The first request fails: it must release only its own claim, never the
    // second request's.
    await act(async () => {
      firstDelete.resolve(
        jsonResponse(500, { error: { code: 'internal', message: 'delete failed' } }),
      );
    });
    // The held refresh no longer shows the active row (the server can commit
    // before the response lands). The second claim holds: no probe, no
    // fallback, no URL rewrite.
    await act(async () => {
      refresh.resolve(jsonResponse(200, { sessions: [other] }));
    });
    expect(probeCalls).toBe(0);
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);

    // The second DELETE settles the view: empty state, cleared URL, row gone.
    await act(async () => {
      secondDelete.resolve(jsonResponse(204, undefined));
    });
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));
    expect(screen.queryByText('Active topic')).toBeNull();
  });

  it('a failed newer DELETE keeps the older claim for the same session (#362 acceptance fix)', async () => {
    const active: SessionSummary = {
      ...SESSION,
      id: 's1',
      title: 'Active topic',
      createdAt: '2026-12-05T00:00:02.000Z',
    };
    const other: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Other topic',
      createdAt: '2026-12-05T00:00:01.000Z',
    };
    let listCalls = 0;
    let probeCalls = 0;
    let activeDeleteCalls = 0;
    const refresh = deferred<Response>();
    const firstDelete = deferred<Response>();
    const backgroundDelete = deferred<Response>();
    const secondDelete = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          listCalls += 1;
          if (listCalls === 1) {
            return Promise.resolve(jsonResponse(200, { sessions: [active, other] }));
          }
          return refresh.promise;
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s1/events?limit=1`) {
          probeCalls += 1;
          return Promise.resolve(
            jsonResponse(404, {
              error: { code: 'session_not_found', message: 'session not found' },
            }),
          );
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'POST' && path === `${SESSIONS_PATH}/s1/messages`) {
          return Promise.resolve(jsonResponse(202, { sessionId: 's1', seq: 2 }));
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s1`) {
          activeDeleteCalls += 1;
          return activeDeleteCalls === 1 ? firstDelete.promise : secondDelete.promise;
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/s2`) {
          return backgroundDelete.promise;
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=s1`,
    );
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));
    act(() => streams.current()?.open());

    // A held list refresh, as in the sibling test.
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'title me' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(listCalls).toBe(2));

    // Two confirmations of the active session plus a background delete that
    // re-enables its button while the first request is still pending.
    deleteSession('Active topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    deleteSession('Other topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    deleteSession('Active topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(activeDeleteCalls).toBe(2);

    // The NEWER request fails first. The older claim is still in flight, so
    // the id stays claimed: the held refresh cannot probe, fall back or
    // auto-open.
    await act(async () => {
      secondDelete.resolve(
        jsonResponse(500, { error: { code: 'internal', message: 'delete failed' } }),
      );
    });
    await act(async () => {
      refresh.resolve(jsonResponse(200, { sessions: [other] }));
    });
    expect(probeCalls).toBe(0);
    expect(chatLocation()).toBe(`/agents/${AGENT_ID}?session=s1`);
    expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`);

    // The older request's 204 settles the view: empty state, cleared URL.
    await act(async () => {
      firstDelete.resolve(jsonResponse(204, undefined));
    });
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));
    expect(screen.queryByText('Active topic')).toBeNull();
  });

  it('a DELETE 404 session_not_found removes the row (it is already gone)', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`DELETE ${SESSIONS_PATH}/s1`]: {
          status: 404,
          body: { error: { code: 'session_not_found', message: 'session not found' } },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));

    deleteSession('Existing topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('Existing topic')).toBeNull());
    expect(screen.queryByText('Only the agent owner can do this.')).toBeNull();
    // The deleted session must not stay the URL's selection.
    await waitFor(() => expect(chatLocation()).toBe(`/agents/${AGENT_ID}`));
  });

  it('a refused DELETE keeps the row and shows the mapped copy', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}`]: { status: 200, body: { sessions: [existing] } },
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
        [`DELETE ${SESSIONS_PATH}/s1`]: {
          status: 403,
          body: { error: { code: 'agent_owner_required', message: 'owner required' } },
        },
      }),
    );
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />);
    await waitFor(() => expect(streams.current()?.url).toBe(`${SESSIONS_PATH}/s1/stream`));

    deleteSession('Existing topic');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText(OWNER_REQUIRED_MESSAGE)).toBeInTheDocument();
    expect(within(sessionNav()).getByText('Existing topic')).toBeInTheDocument();
  });

  it('a failed list shows its mapped copy and Retry refetches', async () => {
    const existing: SessionSummary = { ...SESSION, id: 's1', title: 'Existing topic' };
    let listCalls = 0;
    const mock = stubApi(
      handlers({
        [`GET ${SESSIONS_PATH}/s1/events?limit=500`]: {
          status: 200,
          body: { events: [], nextSeq: 0 },
        },
      }),
    );
    const base = mock.getMockImplementation();
    if (base === undefined) {
      throw new Error('stubApi returned no stub implementation');
    }
    mock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET' && String(input) === SESSIONS_PATH) {
        listCalls += 1;
        if (listCalls === 1) {
          return jsonResponse(500, { error: { code: 'internal', message: 'list failed' } });
        }
        return jsonResponse(200, { sessions: [existing] });
      }
      return base(input, init);
    });
    const streams = fakeStreams();
    renderChat(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    expect(await screen.findByText('list failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await within(sessionNav()).findByText('Existing topic')).toBeInTheDocument();
    expect(listCalls).toBe(2);
  });

  // #461 — a late response for a session deleted while it was in flight must
  // never restore the wake banner in whichever conversation the user opens
  // next: no view can ever observe the deleted target's answer.
  it('a 202 that lands after its session was deleted shows no wake banner (#461)', async () => {
    const survivor: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Survivor topic',
      createdAt: '2026-12-04T00:00:00.000Z',
    };
    const accepted = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          return Promise.resolve(jsonResponse(200, { sessions: [SESSION, survivor] }));
        }
        if (method === 'GET' && path === EVENTS_PATH) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === NETWORK_REQUESTS_PATH) {
          return Promise.resolve(jsonResponse(200, EMPTY_REQUESTS));
        }
        if (method === 'POST' && path === MESSAGES_PATH) {
          return accepted.promise;
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/${SESSION_ID}`) {
          return Promise.resolve(jsonResponse(204, undefined));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat agentId={AGENT_ID} canDelete streamFactory={streams.factory} />,
      `/agents/${AGENT_ID}?session=${SESSION_ID}`,
    );
    await openStream(streams);

    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'racing message' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    fireEvent.click(screen.getByRole('button', { name: 'Session actions for Conversation' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Conversation')).toBeNull());
    // The user opens another conversation while the send is still in flight.
    fireEvent.click(screen.getByTitle('Survivor topic'));
    await waitFor(() => expect(streams.sources.at(-1)?.url).toBe(`${SESSIONS_PATH}/s2/stream`));

    await act(async () => {
      accepted.resolve(
        jsonResponse(202, {
          sessionId: SESSION_ID,
          seq: 2,
          agentStatus: 'starting',
          wakeTimeoutMs: 60_000,
        }),
      );
    });
    expect(screen.queryByText('Waking the agent…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a Retry that settles after its session was deleted shows no wake banner (#461)', async () => {
    const survivor: SessionSummary = {
      ...SESSION,
      id: 's2',
      title: 'Survivor topic',
      createdAt: '2026-12-04T00:00:00.000Z',
    };
    const started = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path === SESSIONS_PATH) {
          return Promise.resolve(jsonResponse(200, { sessions: [SESSION, survivor] }));
        }
        if (method === 'GET' && path === EVENTS_PATH) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === `${SESSIONS_PATH}/s2/events?limit=500`) {
          return Promise.resolve(jsonResponse(200, { events: [], nextSeq: 0 }));
        }
        if (method === 'GET' && path === NETWORK_REQUESTS_PATH) {
          return Promise.resolve(jsonResponse(200, EMPTY_REQUESTS));
        }
        if (method === 'POST' && path === MESSAGES_PATH) {
          return Promise.resolve(
            jsonResponse(409, {
              error: { code: 'running_limit_reached', message: 'Agent limit reached.' },
              wakeTimeoutMs: 30_000,
            }),
          );
        }
        if (method === 'POST' && path === START_PATH) {
          return started.promise;
        }
        if (method === 'DELETE' && path === `${SESSIONS_PATH}/${SESSION_ID}`) {
          return Promise.resolve(jsonResponse(204, undefined));
        }
        return Promise.resolve(
          jsonResponse(404, { error: { code: 'route_not_found', message: 'not stubbed' } }),
        );
      }),
    );
    const streams = fakeStreams();
    renderChat(
      <Chat
        agentId={AGENT_ID}
        agentStatus="off"
        wakeOnOpen={false}
        canDelete
        streamFactory={streams.factory}
      />,
      `/agents/${AGENT_ID}?session=${SESSION_ID}`,
    );
    await openStream(streams);

    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(textarea, { target: { value: 'cap refused' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    fireEvent.click(screen.getByRole('button', { name: 'Session actions for Conversation' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Conversation')).toBeNull());
    fireEvent.click(screen.getByTitle('Survivor topic'));
    await waitFor(() => expect(streams.sources.at(-1)?.url).toBe(`${SESSIONS_PATH}/s2/stream`));

    await act(async () => started.resolve(jsonResponse(200, {})));
    expect(screen.queryByText('Waking the agent…')).toBeNull();
  });
});
