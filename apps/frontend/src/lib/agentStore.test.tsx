import {
  detectPresenceTransitions,
  detectStatusTransitions,
} from '@agents-jukebox/client-logic/agentStore';
import type { AgentSummary } from '@agents-jukebox/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAgent, makePresence, toSummary } from '../test/fixtures';

// Reuses `test/fixtures.ts`'s `makeAgent`/`toSummary` (added in this PR) —
// quality review L9.
function makeSummary(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return toSummary(makeAgent({ volumeName: `agent-${over.id}`, ...over }));
}

function json(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

type FetchCall = { url: string; method: string };

function makeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    const idx = calls.length - 1;
    const last = responses[responses.length - 1];
    const r = idx < responses.length ? responses[idx] : last;
    if (r === undefined) throw new Error('no scripted responses');
    return json(r.status, r.body);
  });
  return { mock, calls };
}

type StoreModule = typeof import('@agents-jukebox/client-logic/agentStore');

async function loadStore(): Promise<StoreModule> {
  return import('@agents-jukebox/client-logic/agentStore');
}

function makeProbe(store: StoreModule) {
  function Probe(): ReactElement {
    const { agents, loading, error, truncated } = store.useAgents();
    return (
      <div>
        <span data-testid="count">{agents.length}</span>
        <span data-testid="loading">{String(loading)}</span>
        <span data-testid="error">{error ?? ''}</span>
        <span data-testid="truncated">{String(truncated)}</span>
      </div>
    );
  }
  return Probe;
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('agentStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches once on the first subscribe', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    expect(screen.getByTestId('loading').textContent).toBe('true');
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('loading').textContent).toBe('false');
    expect(screen.getByTestId('count').textContent).toBe('1');
  });

  it('polls on the interval while subscribed, stops after unmount', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const b = makeSummary({ id: '2' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [a, b], total: 2, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    const { unmount } = render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.POLL_INTERVAL_MS);
    });
    expect(screen.getByTestId('count').textContent).toBe('2');
    const afterSecond = calls.length;
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.POLL_INTERVAL_MS * 2);
    });
    expect(calls.length).toBe(afterSecond);
  });

  it('never overlaps requests', async () => {
    const store = await loadStore();
    const mock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.POLL_INTERVAL_MS * 3);
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('refresh waits for an in-flight request then issues exactly one more', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    const before = calls.length;
    await act(async () => {
      await store.refresh();
    });
    expect(calls.length).toBe(before + 1);
  });

  it('a first-load failure sets error and leaves agents empty; a later failure keeps agents', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock } = makeFetch([
      { status: 500, body: { error: { code: 'internal', message: 'db down' } } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 500, body: { error: { code: 'internal', message: 'db down again' } } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('error').textContent).toBe('db down');
    expect(screen.getByTestId('count').textContent).toBe('0');

    await act(async () => {
      await store.refresh();
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(screen.getByTestId('count').textContent).toBe('1');

    await act(async () => {
      await store.refresh();
    });
    expect(screen.getByTestId('error').textContent).toBe('db down again');
    expect(screen.getByTestId('count').textContent).toBe('1');

    await act(async () => {
      await store.refresh();
    });
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(screen.getByTestId('count').textContent).toBe('1');
  });

  it('a network failure gives the fixed message', async () => {
    const store = await loadStore();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom');
      }),
    );
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('error').textContent).toBe('The server could not be reached.');
  });

  it('resets on teardown: a fresh mount starts clean, and a late response is dropped', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const resolvers: Array<(res: Response) => void> = [];
    const mock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    const { unmount } = render(<Probe />);
    unmount();
    render(<Probe />);
    expect(screen.getByTestId('loading').textContent).toBe('true');
    expect(screen.getByTestId('count').textContent).toBe('0');
    // Resolve the FIRST (torn-down) cycle's request; it must not apply.
    await act(async () => {
      resolvers[0]?.(json(200, { agents: [a], total: 1, truncated: false }));
      await flush();
    });
    expect(screen.getByTestId('count').textContent).toBe('0');
  });

  describe('transitions', () => {
    it('emits nothing on the first load, then the transition on the second', async () => {
      const store = await loadStore();
      const off = makeSummary({ id: '1', status: 'off' });
      const running = makeSummary({ id: '1', status: 'running' });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [off], total: 1, truncated: false } },
        { status: 200, body: { agents: [running], total: 1, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      const unsubscribe = store.subscribeTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      expect(received).toHaveLength(0);
      await act(async () => {
        await store.refresh();
      });
      expect(received).toEqual([[{ agent: running, from: 'off', to: 'running' }]]);
      unsubscribe();
      await act(async () => {
        await store.refresh();
      });
      expect(received).toHaveLength(1);
    });

    it('emits nothing for unchanged, added or removed agents', async () => {
      const store = await loadStore();
      const a = makeSummary({ id: '1', status: 'off' });
      const b = makeSummary({ id: '2', status: 'off' });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [a], total: 1, truncated: false } },
        { status: 200, body: { agents: [a, b], total: 2, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      store.subscribeTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await store.refresh();
      });
      expect(received).toHaveLength(0);
    });

    it('presence: emits nothing on the first load, then both state words on the second', async () => {
      const store = await loadStore();
      const idle = makeSummary({
        id: '1',
        presence: makePresence({ state: 'idle', msg: undefined, kind: undefined }),
      });
      const blocked = makeSummary({ id: '1', presence: makePresence() });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [idle], total: 1, truncated: false } },
        { status: 200, body: { agents: [blocked], total: 1, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      const unsubscribe = store.subscribePresenceTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      expect(received).toHaveLength(0);
      await act(async () => {
        await store.refresh();
      });
      expect(received).toEqual([[{ agent: blocked, from: 'idle', to: 'blocked' }]]);
      unsubscribe();
    });

    it('presence: no transition when an agent appears already carrying presence', async () => {
      const store = await loadStore();
      const a = makeSummary({ id: '1' });
      const b = makeSummary({ id: '2', presence: makePresence() });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [a], total: 1, truncated: false } },
        { status: 200, body: { agents: [a, b], total: 2, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      store.subscribePresenceTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await store.refresh();
      });
      expect(received).toHaveLength(0);
    });

    it('presence: explicit null and absent are the same "no live presence"', async () => {
      const store = await loadStore();
      const absent = makeSummary({ id: '1' });
      const nulled = makeSummary({ id: '1', presence: null });
      const live = makeSummary({
        id: '1',
        presence: makePresence({ state: 'done', msg: undefined, kind: undefined }),
      });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [absent], total: 1, truncated: false } },
        { status: 200, body: { agents: [nulled], total: 1, truncated: false } },
        { status: 200, body: { agents: [live], total: 1, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      store.subscribePresenceTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await store.refresh();
      });
      // absent -> null is NOT a transition; null -> done is. Two refreshes
      // consume the middle (null) and last (live) scripts.
      await act(async () => {
        await store.refresh();
      });
      // absent -> null is NOT a transition; null -> done is.
      expect(received).toEqual([[{ agent: live, from: undefined, to: 'done' }]]);
    });

    // #183 — the store unwraps the { agents, total, truncated } envelope.
    it('unwraps the envelope and carries truncated', async () => {
      const store = await loadStore();
      const a = makeSummary({ id: '1' });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [a], total: 5, truncated: true } },
      ]);
      vi.stubGlobal('fetch', mock);
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      expect(screen.getByTestId('count').textContent).toBe('1');
      expect(screen.getByTestId('truncated').textContent).toBe('true');
    });

    it('transition detection still works on the unwrapped list', async () => {
      const store = await loadStore();
      const off = makeSummary({ id: '1', status: 'off' });
      const running = makeSummary({ id: '1', status: 'running' });
      const { mock } = makeFetch([
        { status: 200, body: { agents: [off], total: 1, truncated: false } },
        { status: 200, body: { agents: [running], total: 1, truncated: false } },
      ]);
      vi.stubGlobal('fetch', mock);
      const received: unknown[] = [];
      store.subscribeTransitions((ts) => received.push(ts));
      const Probe = makeProbe(store);
      render(<Probe />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await store.refresh();
      });
      expect(received).toEqual([[{ agent: running, from: 'off', to: 'running' }]]);
    });
  });
});

// #195 — the admin owner filter is module state feeding the single list
// source: rows from the previous filter must never become the state.
describe('agentStore owner filter (#195)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('setOwnerFilter requests ?owner= and clearing requests the unfiltered URL', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [], total: 0, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(calls[0]?.url).toBe('/api/agents');

    await act(async () => {
      store.setOwnerFilter('owner-sub');
      await flush();
    });
    expect(calls[1]?.url).toBe('/api/agents?owner=owner-sub');

    await act(async () => {
      store.setOwnerFilter(null);
      await flush();
    });
    expect(calls[2]?.url).toBe('/api/agents');
  });

  it('discards the pre-change response when it resolves after the change', async () => {
    const store = await loadStore();
    const oldRow = makeSummary({ id: '1' });
    const filteredRow = makeSummary({ id: '2' });
    const resolvers: Array<(res: Response) => void> = [];
    const mock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      store.setOwnerFilter('owner-sub');
    });
    expect(resolvers).toHaveLength(2);
    // The old filter's response lands first — it must not become the state.
    await act(async () => {
      resolvers[0]?.(json(200, { agents: [oldRow], total: 1, truncated: false }));
      await flush();
    });
    expect(screen.getByTestId('count').textContent).toBe('0');
    await act(async () => {
      resolvers[1]?.(json(200, { agents: [filteredRow], total: 1, truncated: false }));
      await flush();
    });
    expect(screen.getByTestId('count').textContent).toBe('1');
  });

  it('setting the same filter twice issues only one filtered request', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      store.setOwnerFilter('owner-sub');
      await flush();
    });
    await act(async () => {
      store.setOwnerFilter('owner-sub');
      await flush();
    });
    expect(calls.map((call) => call.url)).toEqual(['/api/agents', '/api/agents?owner=owner-sub']);
  });

  it('setting a filter with no subscriber issues no request; the first load carries it', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    store.setOwnerFilter('owner-sub');
    expect(mock).not.toHaveBeenCalled();
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(calls[0]?.url).toBe('/api/agents?owner=owner-sub');
  });

  it('teardown resets the filter so a fresh mount starts unfiltered', async () => {
    const store = await loadStore();
    const a = makeSummary({ id: '1' });
    const { mock, calls } = makeFetch([
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
      { status: 200, body: { agents: [a], total: 1, truncated: false } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    const { unmount } = render(<Probe />);
    await act(async () => {
      await flush();
    });
    await act(async () => {
      store.setOwnerFilter('owner-sub');
      await flush();
    });
    unmount();
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(calls[calls.length - 1]?.url).toBe('/api/agents');
  });
});

describe('detectPresenceTransitions', () => {
  it('reports only the changed agent, in next order; drops present->absent', () => {
    const a = makeSummary({ id: '1', presence: makePresence() });
    const b = makeSummary({
      id: '2',
      presence: makePresence({ state: 'done', msg: undefined, kind: undefined }),
    });
    const bChanged = {
      ...b,
      presence: makePresence({ state: 'error', msg: 'boom', kind: undefined }),
    };
    const bCleared = { ...b, presence: null };
    const result = detectPresenceTransitions([a, b], [bChanged, bCleared, a]);
    expect(result).toEqual([{ agent: bChanged, from: 'done', to: 'error' }]);
  });
});

describe('detectStatusTransitions', () => {
  it('reports only the changed agent, in next order', () => {
    const a = makeSummary({ id: '1', status: 'off' });
    const b = makeSummary({ id: '2', status: 'running' });
    const bChanged = { ...b, status: 'error' as const };
    const result = detectStatusTransitions([a, b], [bChanged, a]);
    expect(result).toEqual([{ agent: bChanged, from: 'running', to: 'error' }]);
  });
});
