import type {
  SessionEvent,
  SessionEventsResponse,
  SessionMessageEvent,
} from '@agents-jukebox/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_METADATA_ONLY_MESSAGE } from '../lib/sessionApi';
import { stubApi } from '../test/api';
import { fakeStreams, messageEvent } from '../test/stream';
import {
  SESSION_REVOKED_MESSAGE,
  type SessionStreamFactory,
  STREAM_RECONNECT_BASE_MS,
  useSessionStream,
} from './useSessionStream';

const AGENT_ID = 'a';
const SESSION_ID = 's';
const STREAM_PATH = `/api/agents/${AGENT_ID}/sessions/${SESSION_ID}/stream`;

function eventsPath(after?: number, limit = 500): string {
  const query = after === undefined ? `?limit=${limit}` : `?after=${after}&limit=${limit}`;
  return `/api/agents/${AGENT_ID}/sessions/${SESSION_ID}/events${query}`;
}

function backlog(...events: SessionEvent[]): SessionEventsResponse {
  const last = events[events.length - 1];
  return { events, nextSeq: last?.seq ?? 0 };
}

function chunk(seq: number, text: string, final = false): SessionMessageEvent {
  return messageEvent({ seq, role: 'agent', text, final });
}

function hookOptions(sessionId: string | undefined, factory: SessionStreamFactory) {
  return { agentId: AGENT_ID, sessionId, factory };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useSessionStream', () => {
  it('loads the backlog, then live events, in order', async () => {
    stubApi({
      [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one'), chunk(2, 'two')) },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));

    await waitFor(() => expect(result.current.events).toHaveLength(2));
    expect(result.current.events.map((event) => event.seq)).toEqual([1, 2]);
    await waitFor(() => expect(streams.current()).toBeDefined());
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=2`);
    expect(result.current.state).toBe('connecting');

    act(() => streams.current()?.open());
    expect(result.current.state).toBe('live');

    act(() => streams.current()?.emit(chunk(3, 'three', true)));
    expect(result.current.events.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('continues the backlog across full pages until a short page', async () => {
    const firstPage = Array.from({ length: 500 }, (_unused, index) =>
      chunk(index + 1, `chunk ${index + 1}`),
    );
    // The server answers `nextSeq` with the last returned seq
    // (`sessions/service.ts`) and the next page selects `seq > after`
    // (`session-event-store.ts`), so a full first page ends its cursor at 500
    // and 501 is the first row of the second page.
    const mock = stubApi({
      [`GET ${eventsPath()}`]: { status: 200, body: { events: firstPage, nextSeq: 500 } },
      [`GET ${eventsPath(500)}`]: {
        status: 200,
        body: { events: [chunk(501, 'last', true)], nextSeq: 501 },
      },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));

    await waitFor(() => expect(result.current.events).toHaveLength(501));
    expect(mock.mock.calls.map(([input]) => String(input))).toEqual([
      eventsPath(),
      eventsPath(500),
    ]);
    await waitFor(() => expect(streams.current()).toBeDefined());
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=501`);
  });

  it('ignores a duplicate seq', async () => {
    stubApi({
      [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one'), chunk(2, 'two')) },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));
    await waitFor(() => expect(result.current.events).toHaveLength(2));
    act(() => streams.current()?.open());

    act(() => streams.current()?.emit(chunk(3, 'three', false)));
    act(() => streams.current()?.emit(chunk(3, 'replayed', false)));

    expect(result.current.events).toHaveLength(3);
    expect(result.current.events[2]).toMatchObject({ payload: { text: 'three' } });
  });

  it('drops malformed frames silently', async () => {
    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));
    await waitFor(() => expect(result.current.events).toHaveLength(1));
    act(() => streams.current()?.open());

    expect(() => {
      act(() => {
        streams.current()?.emitRaw('not json');
        streams.current()?.emitRaw(JSON.stringify({ type: 'message', payload: {} }));
      });
    }).not.toThrow();

    expect(result.current.events).toHaveLength(1);
    expect(result.current.state).toBe('live');
    expect(result.current.error).toBeNull();
  });

  it('a drop reconnects from the last seq after the first backoff step', async () => {
    vi.useFakeTimers();
    stubApi({
      [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one'), chunk(2, 'two')) },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));
    await flushMicrotasks();
    expect(result.current.events).toHaveLength(2);
    act(() => streams.current()?.open());

    act(() => streams.current()?.fail());
    expect(result.current.state).toBe('reconnecting');
    expect(streams.sources).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS);
    });
    expect(streams.sources).toHaveLength(2);
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=2`);
    // The dropped source is closed; the retry source is the only open one.
    expect(streams.sources[0]?.closed).toBe(true);

    act(() => streams.current()?.open());
    expect(result.current.state).toBe('live');
  });

  it('gives up after the retry budget and a manual reconnect resets it', async () => {
    vi.useFakeTimers();
    stubApi({
      [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one'), chunk(2, 'two')) },
      [`GET ${eventsPath(2)}`]: { status: 200, body: { events: [], nextSeq: 2 } },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));
    await flushMicrotasks();
    act(() => streams.current()?.open());

    act(() => streams.current()?.fail());
    const delays = [1_000, 2_000, 4_000, 8_000, 15_000];
    for (const delay of delays) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      act(() => streams.current()?.fail());
    }
    expect(result.current.state).toBe('closed');
    expect(streams.sources).toHaveLength(6);

    act(() => result.current.reconnect());
    expect(result.current.state).toBe('connecting');
    await flushMicrotasks();
    expect(streams.current()?.url).toBe(`${STREAM_PATH}?after=2`);

    // The budget was reset: a fresh drop gets the 1 s first step again.
    act(() => streams.current()?.fail());
    expect(result.current.state).toBe('reconnecting');
    const before = streams.sources.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS);
    });
    expect(streams.sources).toHaveLength(before + 1);
  });

  it('resets the budget only after the stream stayed open 15 s', async () => {
    vi.useFakeTimers();
    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));
    await flushMicrotasks();
    act(() => streams.current()?.open());

    // Spend two attempts: 1 s then 2 s.
    act(() => streams.current()?.fail());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    act(() => streams.current()?.open());
    act(() => streams.current()?.fail());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(streams.sources).toHaveLength(3);
    expect(result.current.state).toBe('reconnecting');

    // Stay live past the stable window, then drop: the next retry is 1 s.
    act(() => streams.current()?.open());
    expect(result.current.state).toBe('live');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    act(() => streams.current()?.fail());
    expect(result.current.state).toBe('reconnecting');
    const before = streams.sources.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(streams.sources).toHaveLength(before);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(streams.sources).toHaveLength(before + 1);
  });

  it('unmount closes the source and clears the retry timer', async () => {
    vi.useFakeTimers();
    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    const streams = fakeStreams();
    const { result, unmount } = renderHook(() =>
      useSessionStream(hookOptions(SESSION_ID, streams.factory)),
    );
    await flushMicrotasks();
    act(() => streams.current()?.open());
    act(() => streams.current()?.fail());
    expect(result.current.state).toBe('reconnecting');

    unmount();
    expect(streams.sources[0]?.closed).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(streams.sources).toHaveLength(1);
  });

  it('opens exactly one source under StrictMode', async () => {
    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    const streams = fakeStreams();
    renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)), {
      wrapper: StrictMode,
    });
    await waitFor(() => expect(streams.sources.filter((source) => !source.closed)).toHaveLength(1));
    expect(streams.sources).toHaveLength(1);
  });

  it('a backlog failure maps to the error state with no source; reconnect retries the GET', async () => {
    stubApi({
      [`GET ${eventsPath()}`]: {
        status: 403,
        body: { error: { code: 'admin_metadata_only', message: 'admin metadata only' } },
      },
    });
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(SESSION_ID, streams.factory)));

    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.error).toBe(ADMIN_METADATA_ONLY_MESSAGE);
    expect(streams.sources).toHaveLength(0);

    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    act(() => result.current.reconnect());
    expect(result.current.state).toBe('connecting');
    await waitFor(() => expect(streams.sources).toHaveLength(1));
    expect(result.current.events).toHaveLength(1);
  });

  it('a revoked frame is terminal; a shutdown frame retries', async () => {
    vi.useFakeTimers();
    stubApi({ [`GET ${eventsPath()}`]: { status: 200, body: backlog(chunk(1, 'one')) } });
    const revoked = fakeStreams();
    const first = renderHook(() => useSessionStream(hookOptions(SESSION_ID, revoked.factory)));
    await flushMicrotasks();
    act(() => revoked.current()?.open());

    act(() => revoked.current()?.emitRevoked('revoked'));
    expect(first.result.current.state).toBe('error');
    expect(first.result.current.error).toBe(SESSION_REVOKED_MESSAGE);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(revoked.sources).toHaveLength(1);
    first.unmount();

    const shutdown = fakeStreams();
    const second = renderHook(() => useSessionStream(hookOptions(SESSION_ID, shutdown.factory)));
    await flushMicrotasks();
    act(() => shutdown.current()?.open());
    act(() => shutdown.current()?.emitRevoked('shutdown'));
    expect(second.result.current.state).toBe('reconnecting');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STREAM_RECONNECT_BASE_MS);
    });
    expect(shutdown.sources).toHaveLength(2);
  });

  it('is inert without a session id', () => {
    const mock = stubApi({});
    const streams = fakeStreams();
    const { result } = renderHook(() => useSessionStream(hookOptions(undefined, streams.factory)));

    expect(result.current.state).toBe('closed');
    expect(result.current.events).toEqual([]);
    expect(result.current.error).toBeNull();
    expect(streams.sources).toHaveLength(0);
    expect(mock).not.toHaveBeenCalled();

    act(() => result.current.reconnect());
    expect(result.current.state).toBe('closed');
    expect(mock).not.toHaveBeenCalled();
  });
});
