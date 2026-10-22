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
  onclose: (() => void) | null = null;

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

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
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

interface FetchCall {
  url: string;
  init?: RequestInit;
}

let fetchCalls: FetchCall[] = [];
let fetchStatus = 200;
let fetchTicket = 'ticket-abc';

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  fetchCalls.push({ url, init });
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
async function renderAndConnect(sandboxName = 'sb-1', wsUrl = WS_URL) {
  const result = render(<Terminal sandboxName={sandboxName} wsUrl={wsUrl} />);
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

  it('a non-401 ticket failure shows the connection-lost banner', async () => {
    fetchStatus = 503;
    await renderAndConnect();
    expect(screen.getByText(/connection lost/)).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('unmounting before the ticket fetch resolves never opens a socket', async () => {
    let resolveFetch: (() => void) | undefined;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = () => resolve(Response.json({ ticket: 'late-ticket' }));
      })) as unknown as typeof fetch;

    const { unmount } = render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
    unmount();
    await act(async () => {
      resolveFetch?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(FakeWebSocket.instances.length).toBe(0);
  });
});
