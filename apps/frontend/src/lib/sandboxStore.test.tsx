import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POLL_INTERVAL_MS, phaseBadge, type SandboxSummary } from './sandboxStore';

function makeSummary(over: Partial<SandboxSummary> & { name: string }): SandboxSummary {
  return {
    ...over,
    id: over.id ?? over.name,
    name: over.name,
    workspace: 'ws',
    phase: 'ready',
    labels: {},
    serviceUrls: {},
    restartCount: 0,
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

// Call #n consumes `responses[n]`; once exhausted the last entry repeats
// (the store keeps polling after the scripted responses run out).
function makeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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

type StoreModule = typeof import('./sandboxStore');

// The store keeps module-level state (rows, the `stopUnavailable` latch, the
// poll timer), so each test loads a FRESH module instance and binds both the
// probe and the action functions to it — order-independent.
async function loadStore(): Promise<StoreModule> {
  return import('./sandboxStore');
}

function makeProbe(store: StoreModule) {
  function Probe(): ReactElement {
    const { sandboxes, loading, stopUnavailable, error } = store.useSandboxes();
    return (
      <div>
        <span data-testid="count">{sandboxes.length}</span>
        <span data-testid="loading">{String(loading)}</span>
        <span data-testid="stop-unavailable">{String(stopUnavailable)}</span>
        <span data-testid="error">{error ?? ''}</span>
      </div>
    );
  }
  return Probe;
}

// Flush the microtask queue (fake timers do not drain Promises on their own).
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('sandboxStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('polls the list on subscribe and on the interval', async () => {
    const store = await loadStore();
    const a = makeSummary({ name: 'sb-a' });
    const b = makeSummary({ name: 'sb-b' });
    const { mock } = makeFetch([
      { status: 200, body: [a] },
      { status: 200, body: [a, b] },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('count').textContent).toBe('1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(screen.getByTestId('count').textContent).toBe('2');
  });

  it('stops polling when all subscribers unmount', async () => {
    const store = await loadStore();
    const a = makeSummary({ name: 'sb-a' });
    const { mock, calls } = makeFetch([{ status: 200, body: [a] }]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    const { unmount } = render(<Probe />);
    await act(async () => {
      await flush();
    });
    const afterFirst = calls.length;
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(calls.length).toBe(afterFirst);
  });

  it('stop posts then refreshes the list', async () => {
    const store = await loadStore();
    const { mock, calls } = makeFetch([
      { status: 202, body: null },
      { status: 200, body: [] },
    ]);
    vi.stubGlobal('fetch', mock);
    await store.stop('sb-1');
    const urls = calls.map((c) => `${c.method} ${c.url}`);
    expect(urls).toContain('POST /api/sandboxes/sb-1/stop');
    expect(urls[urls.length - 1]).toBe('GET /api/sandboxes');
  });

  it('remove deletes then refreshes the list', async () => {
    const store = await loadStore();
    const { mock, calls } = makeFetch([
      { status: 204, body: null },
      { status: 200, body: [] },
    ]);
    vi.stubGlobal('fetch', mock);
    await store.remove('sb-1');
    const urls = calls.map((c) => `${c.method} ${c.url}`);
    expect(urls).toContain('DELETE /api/sandboxes/sb-1');
    expect(urls[urls.length - 1]).toBe('GET /api/sandboxes');
  });

  it('stop 404 without sandbox_not_found latches stopUnavailable and skips refresh', async () => {
    const store = await loadStore();
    const { mock, calls } = makeFetch([
      { status: 200, body: [] },
      { status: 404, body: { statusCode: 404, error: 'Not Found', message: 'Not Found' } },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByTestId('stop-unavailable').textContent).toBe('false');
    const before = calls.length;
    await act(async () => {
      await store.stop('sb-1');
    });
    // exactly one new call (the POST) and no follow-up list refresh
    expect(calls.length).toBe(before + 1);
    expect(`${calls[before]?.method} ${calls[before]?.url}`).toBe('POST /api/sandboxes/sb-1/stop');
    expect(screen.getByTestId('stop-unavailable').textContent).toBe('true');
  });

  it('stop 404 with sandbox_not_found refreshes (drops the stale row)', async () => {
    const store = await loadStore();
    const { mock, calls } = makeFetch([
      { status: 200, body: [] },
      {
        status: 404,
        body: { error: { code: 'sandbox_not_found', message: 'sandbox sb-1 not found' } },
      },
      { status: 200, body: [] },
    ]);
    vi.stubGlobal('fetch', mock);
    const Probe = makeProbe(store);
    render(<Probe />);
    await act(async () => {
      await flush();
    });
    const before = calls.length;
    await act(async () => {
      await store.stop('sb-1');
    });
    // the POST plus a follow-up list refresh (route present, target gone)
    expect(calls.length).toBe(before + 2);
    expect(`${calls[before]?.method} ${calls[before]?.url}`).toBe('POST /api/sandboxes/sb-1/stop');
    expect(calls[before + 1]?.url).toBe('/api/sandboxes');
    expect(screen.getByTestId('stop-unavailable').textContent).toBe('false');
  });
});

describe('phaseBadge', () => {
  it('maps phase families to Label colors', () => {
    expect(phaseBadge('ready').color).toBe('green');
    expect(phaseBadge('provisioning').color).toBe('blue');
    expect(phaseBadge('starting').color).toBe('blue');
    expect(phaseBadge('stopping').color).toBe('blue');
    expect(phaseBadge('deleting').color).toBe('blue');
    expect(phaseBadge('completed').color).toBe('red');
    expect(phaseBadge('stopped').color).toBe('red');
    expect(phaseBadge('error').color).toBe('red');
    expect(phaseBadge('unspecified').color).toBe('grey');
    expect(phaseBadge('unknown').color).toBe('grey');
  });
});
