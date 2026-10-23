import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { Terminal } from './Terminal';

vi.mock('@xterm/xterm', () => {
  class XtermMock {
    static instances: XtermMock[] = [];

    open = vi.fn();
    write = vi.fn();
    loadAddon = vi.fn();
    dispose = vi.fn();
    cols = 80;
    rows = 24;
    dataHandlers: Array<(data: string) => void> = [];

    constructor() {
      XtermMock.instances.push(this);
    }

    onData(handler: (data: string) => void): void {
      this.dataHandlers.push(handler);
    }
  }
  return { Terminal: XtermMock };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    fit = vi.fn();
  }
  return { FitAddon };
});

interface XtermMock {
  open: Mock;
  write: Mock;
  loadAddon: Mock;
  dispose: Mock;
  cols: number;
  rows: number;
  dataHandlers: Array<(data: string) => void>;
}

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly instances: FakeWebSocket[] = [];

  readonly url: string;
  sent: string[] = [];
  closed = false;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  send(data: string): void {
    this.sent.push(data);
  }

  receive(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** The component itself closing the socket (unmount, Reconnect). */
  close(code = 1000): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  /** The bridge/server closing the socket — same effect, different name at
   *  the call site so a test reads as "the server did this". */
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

class FakeResizeObserver {
  static readonly instances: FakeResizeObserver[] = [];

  readonly callback: (
    entries: ReadonlyArray<ResizeObserverEntry>,
    observer: ResizeObserver,
  ) => void;

  constructor(
    callback: (entries: ReadonlyArray<ResizeObserverEntry>, observer: ResizeObserver) => void,
  ) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(): void {}

  unobserve(): void {}

  disconnect(): void {}

  fire(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function xtermInstances(): XtermMock[] {
  const holder = XtermTerminal as unknown as { instances: XtermMock[] };
  return holder.instances;
}

function lastSentFrame(ws: FakeWebSocket): Record<string, unknown> {
  const raw = ws.sent.at(-1);
  if (raw === undefined) {
    throw new Error('no frame sent');
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

const WS_URL = 'ws://localhost:3000/term/sb-1';
const TERM_TICKET_PATH = '/api/term/ticket';
const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const AGENT_TICKET_PATH = `/api/agents/${AGENT_ID}/term/ticket`;

interface FetchCall {
  url: string;
  init?: RequestInit;
}

let fetchCalls: FetchCall[] = [];
// Legacy (`/api/term/ticket`) mint config — unchanged shape (#81 D11: the
// legacy path keeps its own plain `fetch`, status/ticket only, no error body).
let fetchStatus = 200;
let fetchTicket = 'ticket-abc';
// Agent (`/api/agents/:id/term/ticket`) mint config — goes through
// `apiJson`/`apiFetch`, so a failure needs a `{error:{code,message}}` body.
let agentFetchStatus = 200;
let agentFetchTicket = 'agent-ticket-abc';
let agentFetchCode = 'agent_runtime_failed';
let agentFetchNetworkError = false;

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  fetchCalls.push({ url, init });
  if (url === AGENT_TICKET_PATH) {
    if (agentFetchNetworkError) {
      return Promise.reject(new TypeError('network error'));
    }
    if (agentFetchStatus !== 200) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: agentFetchCode, message: 'x' } }), {
          status: agentFetchStatus,
        }),
      );
    }
    return Promise.resolve(
      Response.json({ ticket: agentFetchTicket, expiresAt: Date.now() + 30_000 }),
    );
  }
  if (fetchStatus !== 200) {
    return Promise.resolve(new Response(null, { status: fetchStatus }));
  }
  return Promise.resolve(Response.json({ ticket: fetchTicket, expiresAt: Date.now() + 30_000 }));
}

beforeEach(() => {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  fetchCalls = [];
  fetchStatus = 200;
  fetchTicket = 'ticket-abc';
  agentFetchStatus = 200;
  agentFetchTicket = 'agent-ticket-abc';
  agentFetchCode = 'agent_runtime_failed';
  agentFetchNetworkError = false;
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  FakeWebSocket.instances.length = 0;
  FakeResizeObserver.instances.length = 0;
  xtermInstances().length = 0;
});

/** Renders and flushes the ticket fetch microtask so the WebSocket exists
 * by the time the test inspects it (#74: openSocket is now async). */
async function renderAndConnect(sandboxName = 'sb-1') {
  const result = render(<Terminal sandboxName={sandboxName} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return result;
}

describe('Terminal — xterm host over the /term/<name> bridge', () => {
  it('fetches a ticket and opens the websocket with it in the query string', async () => {
    const { unmount } = await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    if (ws === undefined || term === undefined) {
      throw new Error('terminal did not mount');
    }
    expect(fetchCalls[0]?.url).toBe(TERM_TICKET_PATH);
    expect(fetchCalls[0]?.init?.method).toBe('POST');
    expect(fetchCalls[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toEqual({ sandbox: 'sb-1' });
    expect(ws.url.startsWith(WS_URL)).toBe(true);
    expect(new URL(ws.url).searchParams.get('ticket')).toBe('ticket-abc');
    expect(ws.readyState).toBe(0);
    unmount();
    expect(ws.closed).toBe(true);
    expect(term.dispose).toHaveBeenCalled();
  });

  it('relays output frames to xterm as decoded bytes', async () => {
    await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    if (ws === undefined || term === undefined) {
      throw new Error('terminal did not mount');
    }
    ws.open();
    ws.receive({ type: 'output', data: Buffer.from('ok\n', 'utf8').toString('base64') });
    const lastCall = term.write.mock.calls.at(-1);
    expect(lastCall?.length).toBe(1);
    expect(Buffer.from(lastCall?.[0] as Uint8Array).toString('utf8')).toBe('ok\n');
  });

  it('sends keystrokes as input frames only after the socket is open', async () => {
    await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    if (ws === undefined || term === undefined) {
      throw new Error('terminal did not mount');
    }
    const handler = term.dataHandlers[0];
    if (handler === undefined) {
      throw new Error('no data handler registered');
    }

    // Socket still CONNECTING: keystrokes are dropped, not sent.
    handler('ls\n');
    expect(ws.sent.length).toBe(0);

    ws.open();
    handler('ls\n');
    expect(lastSentFrame(ws)).toEqual({ type: 'input', data: 'ls\n' });
  });

  it('sends the fitted geometry on open and again when the container resizes', async () => {
    await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    const observer = FakeResizeObserver.instances[0];
    if (ws === undefined || term === undefined || observer === undefined) {
      throw new Error('terminal did not mount');
    }

    ws.open();
    expect(lastSentFrame(ws)).toEqual({ type: 'resize', cols: 80, rows: 24 });

    term.cols = 100;
    term.rows = 30;
    observer.fire();
    expect(lastSentFrame(ws)).toEqual({ type: 'resize', cols: 100, rows: 30 });
  });

  it('offers a reconnect control after an idle close and re-attaches a new socket (with a fresh ticket)', async () => {
    const { unmount } = await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) {
      throw new Error('terminal did not mount');
    }
    ws.open();
    // setStatus from the bridge frame is a React state update: outside act()
    // it is scheduled, not flushed — getByText would race the re-render.
    await act(async () => {
      ws.receive({ type: 'closed', reason: 'idle' });
    });

    expect(screen.getByText(/idle/)).toBeInTheDocument();
    fetchTicket = 'ticket-def';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ws.closed).toBe(true);
    expect(FakeWebSocket.instances.length).toBe(2);
    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) {
      throw new Error('no second socket');
    }
    expect(new URL(ws2.url).searchParams.get('ticket')).toBe('ticket-def');
    ws2.open();
    // The re-attach re-delivers the geometry (the new attach started at 0x0).
    expect(lastSentFrame(ws2)).toEqual({ type: 'resize', cols: 80, rows: 24 });
    unmount();
  });

  it('shows an exit banner with the code when the exec stream ends', async () => {
    await renderAndConnect();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) {
      throw new Error('terminal did not mount');
    }
    ws.open();
    await act(async () => {
      ws.receive({ type: 'exit', code: 7 });
    });
    expect(screen.getByText(/exited with code 7/)).toBeInTheDocument();
  });

  it('a 401 ticket response shows a not-signed-in message and opens no socket', async () => {
    fetchStatus = 401;
    await renderAndConnect();
    expect(screen.getByText(/not signed in/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('a non-401 ticket failure schedules a reconnect instead of opening a socket', async () => {
    // #81 D9 — the legacy path now shares the agent path's retry policy for
    // any mint failure other than 401: a single non-401 failure is no
    // longer immediately terminal, it is attempt 1 of the backoff.
    fetchStatus = 503;
    await renderAndConnect();
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('unmounting before the ticket fetch resolves never opens a socket', async () => {
    let resolveFetch: (() => void) | undefined;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = () => resolve(Response.json({ ticket: 'late-ticket' }));
      })) as unknown as typeof fetch;

    const { unmount } = render(<Terminal sandboxName="sb-1" />);
    unmount();
    await act(async () => {
      resolveFetch?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(FakeWebSocket.instances.length).toBe(0);
  });
});

describe('Terminal — per-agent', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function renderAgent() {
    const result = render(<Terminal agentId={AGENT_ID} label="demo" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return result;
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('case 1: mints the agent ticket and opens the websocket with it', async () => {
    const { unmount } = await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) {
      throw new Error('terminal did not mount');
    }
    expect(fetchCalls[0]?.url).toBe(AGENT_TICKET_PATH);
    expect(fetchCalls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toEqual({});
    expect(ws.url).toContain(`/term/${AGENT_ID}`);
    expect(new URL(ws.url).searchParams.get('ticket')).toBe('agent-ticket-abc');
    expect(screen.getByRole('application', { name: 'Terminal for agent demo' })).toBeTruthy();
    unmount();
  });

  it('case 2: a close with no frame schedules a reconnect at 1000ms with a fresh ticket', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.serverClose(1006);
    });
    expect(screen.getByText(/reconnecting \(attempt 1 of 5\)/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(1);

    agentFetchTicket = 'agent-ticket-2';
    await advance(999);
    expect(FakeWebSocket.instances.length).toBe(1);
    await advance(1);
    expect(FakeWebSocket.instances.length).toBe(2);
    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) throw new Error('no second socket');
    expect(new URL(ws2.url).searchParams.get('ticket')).toBe('agent-ticket-2');
  });

  it('case 3: backoff doubles up to the cap, then gives up with a Reconnect button', async () => {
    await renderAgent();
    const delays = [1000, 2000, 4000, 8000, 15_000];

    // Each closed socket #i (0-indexed) is attempt i+1; a successful retry
    // spawns socket #i+1. After 5 retries, 6 sockets have existed in total
    // (the initial connect plus 5 reconnects) — the 6th (index 5) is the
    // one born from the 5th and final allowed retry. Per iteration, assert
    // the schedule itself (quality review M2): no new socket exists one
    // tick before the scheduled delay, and exactly one appears on the tick
    // it elapses — a regression collapsing every delay to the base 1000 ms
    // (e.g. the exponent or `Math.min` arguments swapped) would otherwise
    // still have produced a socket by the time the full delay is awaited,
    // and pass unnoticed.
    for (let i = 0; i < 5; i += 1) {
      const ws = FakeWebSocket.instances[i];
      if (ws === undefined) throw new Error(`no socket #${i}`);
      ws.open();
      await act(async () => {
        ws.serverClose(1006);
      });
      expect(screen.getByText(new RegExp(`attempt ${i + 1} of 5`))).toBeInTheDocument();
      const delay = delays[i] as number;
      const countBeforeDelay = FakeWebSocket.instances.length;
      await advance(delay - 1);
      expect(FakeWebSocket.instances.length).toBe(countBeforeDelay);
      await advance(1);
      expect(FakeWebSocket.instances.length).toBe(countBeforeDelay + 1);
    }
    expect(FakeWebSocket.instances.length).toBe(6);
    const last = FakeWebSocket.instances[5];
    if (last === undefined) throw new Error('no 6th socket');
    last.open();
    await act(async () => {
      last.serverClose(1006);
    });
    expect(screen.getByText(/Connection lost/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();

    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(6);
  });

  it('case 3b: manual Reconnect after giving up resets the backoff counter (security review M1)', async () => {
    await renderAgent();
    const delays = [1000, 2000, 4000, 8000, 15_000];
    for (let i = 0; i < 5; i += 1) {
      const ws = FakeWebSocket.instances[i];
      if (ws === undefined) throw new Error(`no socket #${i}`);
      ws.open();
      await act(async () => {
        ws.serverClose(1006);
      });
      await advance(delays[i] as number);
    }
    const last = FakeWebSocket.instances[5];
    if (last === undefined) throw new Error('no 6th socket');
    last.open();
    await act(async () => {
      last.serverClose(1006);
    });
    expect(screen.getByText(/Connection lost/)).toBeInTheDocument();

    // Without the D9 reset, `attempt` is still 5 here, so the very next
    // drop would exhaust the budget in one shot and show "connection lost"
    // again instead of restarting the schedule at attempt 1.
    agentFetchTicket = 'agent-ticket-reconnect-2';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const reconnected = FakeWebSocket.instances[6];
    if (reconnected === undefined) throw new Error('reconnect did not open a new socket');
    reconnected.open();
    await act(async () => {
      reconnected.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
  });

  it('case 4: an output frame resets the backoff counter', async () => {
    await renderAgent();
    const ws1 = FakeWebSocket.instances[0];
    if (ws1 === undefined) throw new Error('no socket');
    ws1.open();
    await act(async () => {
      ws1.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    await advance(1000);

    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) throw new Error('no 2nd socket');
    ws2.open();
    ws2.receive({ type: 'output', data: Buffer.from('ok', 'utf8').toString('base64') });
    await act(async () => {
      ws2.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
  });

  it('case 5: close 4409 shows the not-running banner with a manual Reconnect and no automatic retry', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.serverClose(4409);
    });
    expect(screen.getByText('The agent is not running.')).toBeInTheDocument();
    // Manual Reconnect is offered even on not-running (security review,
    // STREAM/UI low): the page's own poll may keep the tab mounted past a
    // transient status flicker, and a reload is otherwise the only way back.
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it('case 6: close 4404 shows a not-found error with a Reconnect button and no automatic retry', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.serverClose(4404);
    });
    expect(screen.getByText(/not found/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it('case 7: mint 409 agent_not_running shows the not-running banner, no socket, no retry', async () => {
    agentFetchStatus = 409;
    agentFetchCode = 'agent_not_running';
    await renderAgent();
    expect(screen.getByText('The agent is not running.')).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('case 8: mint 404 agent_not_found shows the not-found message, no socket, no retry', async () => {
    agentFetchStatus = 404;
    agentFetchCode = 'agent_not_found';
    await renderAgent();
    expect(
      screen.getByText(/This agent does not exist, or it is not shared with you\./),
    ).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('case 9: mint 503 and a mint network failure both schedule a retry', async () => {
    agentFetchStatus = 503;
    agentFetchCode = 'agent_runtime_failed';
    await renderAgent();
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);

    cleanup();
    FakeWebSocket.instances.length = 0;
    agentFetchStatus = 200;
    agentFetchNetworkError = true;
    await renderAgent();
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('case 10: mint 401 shows a not-signed-in banner, no socket, no retry, and dispatches auth:unauthorized', async () => {
    const onUnauthorized = vi.fn();
    window.addEventListener('auth:unauthorized', onUnauthorized);
    agentFetchStatus = 401;
    agentFetchCode = 'unauthenticated';
    await renderAgent();
    expect(screen.getByText(/not signed in/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(0);
    window.removeEventListener('auth:unauthorized', onUnauthorized);
  });

  it('case 11: an in-band closed frame (idle) shows no automatic retry; Reconnect mints a fresh ticket and re-sends geometry', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.receive({ type: 'closed', reason: 'idle' });
    });
    expect(screen.getByText(/idle/)).toBeInTheDocument();
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);

    agentFetchTicket = 'agent-ticket-reconnect';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) throw new Error('no 2nd socket');
    expect(new URL(ws2.url).searchParams.get('ticket')).toBe('agent-ticket-reconnect');
    ws2.open();
    expect(lastSentFrame(ws2)).toEqual({ type: 'resize', cols: 80, rows: 24 });
  });

  it('case 12: unmounting while a retry is pending never fetches again', async () => {
    const { unmount } = await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    const callsBeforeUnmount = fetchCalls.length;
    unmount();
    await advance(60_000);
    expect(fetchCalls.length).toBe(callsBeforeUnmount);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it('case 13: a late onclose from a socket the component itself closed does not affect the new socket', async () => {
    await renderAgent();
    const ws1 = FakeWebSocket.instances[0];
    if (ws1 === undefined) throw new Error('no socket');
    ws1.open();
    await act(async () => {
      ws1.receive({ type: 'closed', reason: 'idle' });
    });
    agentFetchTicket = 'agent-ticket-2';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) throw new Error('no 2nd socket');
    ws2.open();
    await act(async () => {
      ws2.receive({ type: 'output', data: Buffer.from('ok', 'utf8').toString('base64') });
    });
    // A stray late close on the handlers-detached ws1 must be a no-op: the
    // generation guard on ws1's own (already-nulled) handlers protects
    // against this at the handler level, but calling onclose directly here
    // proves it is truly detached, not merely stale-generation-gated.
    expect(ws1.onclose).toBeNull();
    expect(screen.queryByText(/reconnecting/)).not.toBeInTheDocument();
  });

  it('case 14: resize sends geometry on open and on a ResizeObserver fire', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    const observer = FakeResizeObserver.instances[0];
    if (ws === undefined || term === undefined || observer === undefined) {
      throw new Error('terminal did not mount');
    }
    ws.open();
    expect(lastSentFrame(ws)).toEqual({ type: 'resize', cols: 80, rows: 24 });
    term.cols = 120;
    term.rows = 40;
    observer.fire();
    expect(lastSentFrame(ws)).toEqual({ type: 'resize', cols: 120, rows: 40 });
  });
});
