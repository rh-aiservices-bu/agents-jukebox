import type { NetworkRequestsResponse, SessionSummary } from '@agents-jukebox/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_METADATA_ONLY_MESSAGE, SESSION_ENDED_MESSAGE } from '../lib/sessionApi';
import { type StubReply, stubApi } from '../test/api';
import {
  type FakeStreams,
  fakeStreams,
  messageEvent,
  permissionEvent,
  toolEvent,
} from '../test/stream';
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
    [`GET ${EVENTS_PATH}`]: { status: 200, body: { events: [], nextSeq: 0 } },
    [`POST ${MESSAGES_PATH}`]: { status: 202, body: { sessionId: SESSION_ID, seq: 2 } },
    [`POST ${CANCEL_PATH}`]: { status: 202, body: { sessionId: SESSION_ID } },
    [`POST ${START_PATH}`]: { status: 202, body: {} },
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
  return render(<Chat agentId={AGENT_ID} sessionId={SESSION_ID} streamFactory={streams.factory} />);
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Chat', () => {
  it('creates a session from the empty state and then streams it', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    render(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    expect(screen.getByText('Create a session to talk to this agent.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    expect(screen.getByRole('button', { name: 'Start session' })).toBeDisabled();

    await openStream(streams);
    expect(screen.getByText('Conversation')).toBeInTheDocument();
    expect(mock).toHaveBeenCalledWith(SESSIONS_PATH, expect.objectContaining({ method: 'POST' }));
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

    expect(screen.queryByText('exit code 0')).toBeNull();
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

  it('shows the waking notice on agent_not_running and keeps the draft', async () => {
    const mock = stubApi(
      handlers({
        [`POST ${MESSAGES_PATH}`]: {
          status: 409,
          body: { error: { code: 'agent_not_running', message: 'agent is not running' } },
        },
      }),
    );
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    const textarea = screen.getByRole('textbox', { name: 'Message the agent' });

    fireEvent.change(textarea, { target: { value: 'Still there?' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await screen.findByRole('button', { name: 'Start the agent' });
    expect(screen.getByText('Start the agent, then send your message again.')).toBeInTheDocument();
    expect(textarea).toHaveValue('Still there?');

    fireEvent.click(screen.getByRole('button', { name: 'Start the agent' }));
    await screen.findByText('The agent is starting. Send your message again when it is running.');
    expect(mock.mock.calls.some(([input]) => String(input) === START_PATH)).toBe(true);
    expect(screen.queryByRole('button', { name: 'Start the agent' })).toBeNull();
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
    const { rerender } = render(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await openStream(streams);
    expect(screen.getByText('Conversation')).toBeInTheDocument();

    rerender(<Chat agentId="b" streamFactory={streams.factory} />);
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
    const { rerender } = render(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);

    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    rerender(<Chat agentId="b" streamFactory={streams.factory} />);
    rerender(<Chat agentId={AGENT_ID} streamFactory={streams.factory} />);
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
    render(
      <StrictMode>
        <Chat agentId={AGENT_ID} sessionId={SESSION_ID} streamFactory={streams.factory} />
      </StrictMode>,
    );
    await waitFor(() => expect(streams.sources.filter((source) => !source.closed)).toHaveLength(1));
    expect(streams.sources).toHaveLength(1);
  });

  it('never lists sessions', async () => {
    const mock = stubApi(handlers());
    const streams = fakeStreams();
    renderSession(streams);
    await openStream(streams);
    expect(mock.mock.calls.some(([input]) => String(input) === SESSIONS_PATH)).toBe(false);
  });
});
