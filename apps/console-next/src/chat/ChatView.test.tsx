import {
  FILE_TOO_LARGE_MESSAGE,
  PERMISSION_DECIDED_MESSAGE,
  WAKE_TIMEOUT_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import {
  fakeStreams,
  lifecycleEvent,
  messageEvent,
  permissionEvent,
  statusEvent,
  toolEvent,
} from '@agents-jukebox/client-logic/testing';
import type { AgentSummary, SessionSummary } from '@agents-jukebox/shared';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentsContext } from '../data/agents';
import { SessionsContext } from '../data/sessions';
import { renderWithUi } from '../test/renderApp';
import { ChatView } from './ChatView';

const AGENT: AgentSummary = {
  id: 'a1',
  name: 'Data analysis',
  description: '',
  ownerSub: 'owner',
  harness: 'ocbox',
  storageMode: 'private',
  volumeName: 'agent-a1',
  sharedVolumeName: null,
  generation: 1,
  sandboxName: 'sb-a1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  status: 'running',
  role: 'owner',
};

const SESSION: SessionSummary = {
  id: 's1',
  agentId: 'a1',
  title: 'Q4 report',
  state: 'active',
  createdBy: 'owner',
  createdAt: '2026-12-07T10:00:00.000Z',
  lastEventAt: '2026-12-07T11:00:00.000Z',
  lastSeq: 3,
};

const SECOND: SessionSummary = { ...SESSION, id: 's2', title: 'CSV cleanup' };

type Reply = { status: number; body?: unknown };
// Query-string agnostic: the stream adds `?limit=` / `?after=` and the tests
// key on the route alone.
function stubChatApi(handlers: Record<string, Reply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const reply = handlers[`${init?.method ?? 'GET'} ${url.pathname}`];
    if (reply === undefined) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
      };
    }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function sessionsValue(sessions: SessionSummary[], refreshAgent = vi.fn(async () => undefined)) {
  return {
    byAgent: { a1: sessions },
    errors: {},
    refreshAgent,
    refreshAll: vi.fn(async () => undefined),
  };
}

function renderChat(
  streamFactory: ReturnType<typeof fakeStreams>['factory'],
  options: {
    sessionId?: string;
    sessions?: SessionSummary[];
    refreshAgent?: ReturnType<typeof vi.fn>;
    onFileActivity?: () => void;
    maxFileBytes?: number;
    maxPerRequest?: number;
    /** #587 — a stopped/starting agent for the wake tests. */
    agent?: AgentSummary;
  } = {},
) {
  const refreshAgent = options.refreshAgent ?? vi.fn(async () => undefined);
  const agent = options.agent ?? AGENT;
  return renderWithUi(
    <AgentsContext.Provider
      value={{
        agents: [agent],
        loading: false,
        truncated: false,
        interfaces: { ocbox: ['chat', 'terminal'] },
        refresh: vi.fn(async () => undefined),
      }}
    >
      <SessionsContext.Provider
        value={sessionsValue(options.sessions ?? [SESSION, SECOND], refreshAgent)}
      >
        <ChatView
          agent={agent}
          agentId="a1"
          sessionId={options.sessionId ?? 's1'}
          session={SESSION}
          streamFactory={streamFactory}
          onFileActivity={options.onFileActivity}
          maxFileBytes={options.maxFileBytes}
          maxPerRequest={options.maxPerRequest}
        />
      </SessionsContext.Provider>
    </AgentsContext.Provider>,
    { entries: ['/next/agents/a1/sessions/s1'] },
  );
}

async function openStream(streams: ReturnType<typeof fakeStreams>) {
  await waitFor(() => {
    expect(streams.current()).toBeDefined();
  });
  act(() => {
    streams.current()?.open();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChatView wake on intent (#587)', () => {
  it('does not start on mount; the first composer focus starts once', async () => {
    const mock = stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/start': { status: 200, body: { ...AGENT, status: 'starting' } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory, { agent: { ...AGENT, status: 'off' } });
    await openStream(streams);
    expect(await screen.findByText('No messages yet.')).toBeInTheDocument();
    const startCalls = (): number =>
      mock.mock.calls.filter(
        ([input, init]) =>
          `${init?.method ?? 'GET'} ${new URL(String(input), 'http://localhost').pathname}` ===
          'POST /api/agents/a1/start',
      ).length;
    expect(startCalls()).toBe(0);

    const composer = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.focus(composer);
    await waitFor(() => expect(startCalls()).toBe(1));

    fireEvent.change(composer, { target: { value: 'hello' } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(startCalls()).toBe(1);
  });

  it('keeps the typed draft through the gesture wake', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/start': { status: 200, body: { ...AGENT, status: 'starting' } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory, { agent: { ...AGENT, status: 'off' } });
    await openStream(streams);
    const composer = screen.getByRole('textbox', { name: 'Message the agent' });
    fireEvent.change(composer, { target: { value: 'keep me' } });
    fireEvent.focus(composer);
    await waitFor(() => expect(composer).toHaveValue('keep me'));
  });

  it('shows the honest starting state while the agent starts', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory, {
      agent: { ...AGENT, status: 'starting', channelState: 'connecting' },
    });
    expect(await screen.findByText('Starting the agent…')).toBeInTheDocument();
  });
});

describe('ChatView transcript', () => {
  it('renders backlog messages, thinking and tool rows with a sanitized Markdown body', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': {
        status: 200,
        body: {
          events: [
            messageEvent({ seq: 1, role: 'user', text: 'Hello there', final: true }),
            messageEvent({
              seq: 2,
              role: 'agent',
              text: '**Bold** result, see [docs](https://example.com)\n\n- one\n- two\n\n<script>alert(1)</script>',
              final: true,
            }),
            messageEvent({
              seq: 3,
              role: 'agent',
              text: 'pondering',
              final: false,
              kind: 'thinking',
            }),
            toolEvent({
              seq: 4,
              callId: 'c1',
              name: 'python',
              state: 'finished',
              summary: 'ran',
              outcome: 'ok',
            }),
          ],
          nextSeq: 4,
        },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);

    expect(await screen.findByText('Hello there')).toBeInTheDocument();
    expect(await screen.findByText('Bold')).toBeInTheDocument();
    expect(screen.getByText('one')).toBeInTheDocument();
    expect(screen.getByText('pondering')).toBeInTheDocument();
    expect(screen.getByText('python')).toBeInTheDocument();
    expect(screen.getByText('ran')).toBeInTheDocument();
    expect(screen.queryByText(/alert\(1\)/)).toBeNull();
    expect(document.querySelector('script')).toBeNull();
    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('drops a malformed raw frame silently and keeps rendering later frames', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    act(() => {
      streams.current()?.emitRaw('{not json');
    });
    act(() => {
      streams
        .current()
        ?.emit(messageEvent({ seq: 1, role: 'agent', text: 'still here', final: true }));
    });
    expect(await screen.findByText('still here')).toBeInTheDocument();
  });

  it('shows the stream states as the connection moves', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    await openStream(streams);
    expect(screen.getByText('Live')).toBeInTheDocument();
  });
});

describe('ChatView session picker', () => {
  it('lists this agent’s sessions and creates a new one through the create route', async () => {
    const fetchMock = stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/sessions': { status: 201, body: { ...SECOND, id: 's3', title: 'New' } },
    });
    const refreshAgent = vi.fn(async () => undefined);
    const streams = fakeStreams();
    renderChat(streams.factory, { refreshAgent });
    await openStream(streams);

    const select = screen.getByRole('combobox', { name: 'Session' });
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'Select a session…',
      'Q4 report',
      'CSV cleanup',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/agents/a1/sessions' &&
            (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true);
    });
    expect(refreshAgent).toHaveBeenCalledWith('a1');
  });
});

describe('ChatView permissions', () => {
  it('renders exactly the offered options and adopts the decided event, never optimistically', async () => {
    const fetchMock = stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': {
        status: 200,
        body: {
          events: [
            permissionEvent({
              seq: 1,
              requestId: 'r1',
              state: 'requested',
              description: 'Allow python to reach api.example.com?',
              options: ['allow_once', 'allow_session'],
            }),
          ],
          nextSeq: 1,
        },
      },
      'POST /api/agents/a1/sessions/s1/permissions/r1': {
        status: 200,
        body: { requestId: 'r1', option: 'allow_session', seq: 2 },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);

    expect(await screen.findByText('Allow python to reach api.example.com?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /permanent/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/permissions/r1'));
      expect(call).toBeDefined();
      expect(JSON.parse(String((call?.[1] as RequestInit | undefined)?.body))).toEqual({
        decision: 'allow_session',
      });
    });
    // Still the prompt: the outcome comes only from the stream.
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    act(() => {
      streams.current()?.emit(
        permissionEvent({
          seq: 2,
          requestId: 'r1',
          state: 'decided',
          decision: 'allow_session',
          decidedByName: 'console-user',
        }),
      );
    });
    expect(await screen.findByText('Allowed for this session')).toBeInTheDocument();
    expect(screen.getByText('by console-user')).toBeInTheDocument();
  });

  it('maps a 409 already-answered and reconnects the stream', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': {
        status: 200,
        body: {
          events: [permissionEvent({ seq: 1, requestId: 'r1', state: 'requested' })],
          nextSeq: 1,
        },
      },
      'POST /api/agents/a1/sessions/s1/permissions/r1': {
        status: 409,
        body: { error: { code: 'permission_already_decided', message: 'already answered' } },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    expect(await screen.findByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await screen.findByText(PERMISSION_DECIDED_MESSAGE)).toBeInTheDocument();
    await waitFor(() => {
      expect(streams.sources.length).toBeGreaterThan(1);
    });
  });
});

describe('ChatView sending', () => {
  it('clears the waking notice when the first agent event arrives', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/sessions/s1/messages': {
        status: 202,
        body: { sessionId: 's1', seq: 5, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    fireEvent.change(screen.getByLabelText('Message the agent'), { target: { value: 'wake up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Starting the agent…')).toBeInTheDocument();
    act(() => {
      streams.current()?.emit(messageEvent({ seq: 6, role: 'agent', text: 'awake', final: true }));
    });
    await waitFor(() => {
      expect(screen.queryByText('Starting the agent…')).toBeNull();
    });
  });

  it('shows the wake timeout copy and a Start action when no agent event arrives', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/sessions/s1/messages': {
        status: 202,
        body: { sessionId: 's1', seq: 5, agentStatus: 'starting', wakeTimeoutMs: 20 },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    fireEvent.change(screen.getByLabelText('Message the agent'), { target: { value: 'wake up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText(WAKE_TIMEOUT_MESSAGE, {}, { timeout: 2000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
  });

  it('clears the draft on a running_limit_reached refusal', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/sessions/s1/messages': {
        status: 409,
        body: {
          error: { code: 'running_limit_reached', message: 'The running-agent limit is reached.' },
        },
      },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    const input = screen.getByLabelText('Message the agent') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'kept text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('The running-agent limit is reached.')).toBeInTheDocument();
    expect(input.value).toBe('');
  });

  it('disables the composer and shows the ended state on a session lifecycle end', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    act(() => {
      streams.current()?.emit(lifecycleEvent({ seq: 1, state: 'ended' }));
    });
    expect(await screen.findByText('Session ended')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('offers Cancel only while a turn runs and posts the cancel route', async () => {
    const fetchMock = stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
      'POST /api/agents/a1/sessions/s1/cancel': { status: 202, body: { sessionId: 's1' } },
    });
    const streams = fakeStreams();
    renderChat(streams.factory);
    await openStream(streams);
    expect(screen.queryByRole('button', { name: 'Cancel the running turn' })).toBeNull();
    act(() => {
      streams.current()?.emit(statusEvent({ seq: 1, state: 'working' }));
    });
    const cancel = await screen.findByRole('button', { name: 'Cancel the running turn' });
    fireEvent.click(cancel);
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(true);
    });
  });
});

class LimitXhr {
  static instances: LimitXhr[] = [];
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  status = 0;
  responseText = '';
  withCredentials = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();

  constructor() {
    LimitXhr.instances.push(this);
  }
}

describe('ChatView attachment limits', () => {
  it('refuses an over-limit attach before streaming when the workspace supplies the limits', async () => {
    stubChatApi({
      'GET /api/agents/a1/sessions/s1/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    LimitXhr.instances = [];
    vi.stubGlobal('XMLHttpRequest', LimitXhr);
    const streams = fakeStreams();
    renderChat(streams.factory, { maxFileBytes: 10 * 1024 * 1024 });
    await openStream(streams);
    const big = new File([new Uint8Array(1)], 'big.bin', { type: 'application/octet-stream' });
    Object.defineProperty(big, 'size', { value: 100 * 1024 * 1024 });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [big] } });
    expect(await screen.findByText(FILE_TOO_LARGE_MESSAGE)).toBeInTheDocument();
    expect(LimitXhr.instances).toHaveLength(0);
  });
});
