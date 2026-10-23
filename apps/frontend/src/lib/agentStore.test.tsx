import type { AgentSummary } from '@agents-jukebox/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectStatusTransitions } from './agentStore';

function makeSummary(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return {
    name: 'demo',
    description: '',
    ownerSub: 'user-1',
    harness: 'ompbox',
    storageMode: 'private',
    volumeName: `agent-${over.id}`,
    sharedVolumeName: null,
    generation: 1,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    status: 'off',
    role: 'owner',
    ...over,
  };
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

type StoreModule = typeof import('./agentStore');

async function loadStore(): Promise<StoreModule> {
  return import('./agentStore');
}

function makeProbe(store: StoreModule) {
  function Probe(): ReactElement {
    const { agents, loading, error } = store.useAgents();
    return (
      <div>
        <span data-testid="count">{agents.length}</span>
        <span data-testid="loading">{String(loading)}</span>
        <span data-testid="error">{error ?? ''}</span>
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
    const { mock } = makeFetch([{ status: 200, body: [a] }]);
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
      { status: 200, body: [a] },
      { status: 200, body: [a, b] },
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
      { status: 200, body: [a] },
      { status: 200, body: [a] },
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
      { status: 200, body: [a] },
      { status: 500, body: { error: { code: 'internal', message: 'db down again' } } },
      { status: 200, body: [a] },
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
      resolvers[0]?.(json(200, [a]));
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
        { status: 200, body: [off] },
        { status: 200, body: [running] },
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
        { status: 200, body: [a] },
        { status: 200, body: [a, b] },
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
