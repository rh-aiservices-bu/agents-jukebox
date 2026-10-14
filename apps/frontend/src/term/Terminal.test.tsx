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

  constructor(url: string) {
    this.url = url;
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

beforeEach(() => {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  FakeWebSocket.instances.length = 0;
  FakeResizeObserver.instances.length = 0;
  xtermInstances().length = 0;
});

describe('Terminal — xterm host over the /term/<name> bridge', () => {
  it('opens the websocket to the exact wsUrl and closes it on unmount', () => {
    const { unmount } = render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
    const ws = FakeWebSocket.instances[0];
    const term = xtermInstances()[0];
    if (ws === undefined || term === undefined) {
      throw new Error('terminal did not mount');
    }
    expect(ws.url).toBe(WS_URL);
    expect(ws.readyState).toBe(0);
    unmount();
    expect(ws.closed).toBe(true);
    expect(term.dispose).toHaveBeenCalled();
  });

  it('relays output frames to xterm as decoded bytes', () => {
    render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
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

  it('sends keystrokes as input frames only after the socket is open', () => {
    render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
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

  it('sends the fitted geometry on open and again when the container resizes', () => {
    render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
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

  it('offers a reconnect control after an idle close and re-attaches a new socket', async () => {
    const { unmount } = render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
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
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

    expect(ws.closed).toBe(true);
    expect(FakeWebSocket.instances.length).toBe(2);
    const ws2 = FakeWebSocket.instances[1];
    if (ws2 === undefined) {
      throw new Error('no second socket');
    }
    ws2.open();
    // The re-attach re-delivers the geometry (the new attach started at 0x0).
    expect(lastSentFrame(ws2)).toEqual({ type: 'resize', cols: 80, rows: 24 });
    unmount();
  });

  it('shows an exit banner with the code when the exec stream ends', async () => {
    render(<Terminal sandboxName="sb-1" wsUrl={WS_URL} />);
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
});
