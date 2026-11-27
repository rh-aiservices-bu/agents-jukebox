import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { DARK_THEME_CLASS, ThemeContext } from '../lib/theme';
import { ACCESS_REMOVED_MESSAGE, HERDR_FONT_FAMILY, Terminal } from './Terminal';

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
    // #205 — constructor options, OSC 0/2 listeners and post-construction
    // `options` writes, recorded for the Herdr-presentation assertions: the
    // real setter drops same-value writes, so the recorded sequence pins the
    // value-changing fontFamily toggle.
    _options: Record<string, unknown> = {};
    optionsWrites: Array<Record<string, unknown>> = [];
    titleHandlers: Array<(title: string) => void> = [];
    disposables: Array<{ dispose: Mock }> = [];

    get options(): Record<string, unknown> {
      return this._options;
    }

    set options(v: Record<string, unknown>) {
      this.optionsWrites.push(v);
      this._options = v;
    }

    constructor(options?: Record<string, unknown>) {
      if (options !== undefined) {
        this._options = options; // constructor options are not runtime writes
      }
      XtermMock.instances.push(this);
    }

    onData(handler: (data: string) => void): void {
      this.dataHandlers.push(handler);
    }

    onTitleChange(handler: (title: string) => void): { dispose: Mock } {
      this.titleHandlers.push(handler);
      const disposable = { dispose: vi.fn() };
      this.disposables.push(disposable);
      return disposable;
    }
  }
  return { Terminal: XtermMock };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    static instances: FitAddon[] = [];

    fit = vi.fn();

    constructor() {
      FitAddon.instances.push(this);
    }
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
  options: Record<string, unknown>;
  optionsWrites: Array<Record<string, unknown>>;
  titleHandlers: Array<(title: string) => void>;
  disposables: Array<{ dispose: Mock }>;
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

function fitInstances(): Array<{ fit: Mock }> {
  const holder = FitAddon as unknown as { instances: Array<{ fit: Mock }> };
  return holder.instances;
}

function lastSentFrame(ws: FakeWebSocket): Record<string, unknown> {
  const raw = ws.sent.at(-1);
  if (raw === undefined) {
    throw new Error('no frame sent');
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

// #260 — the 22 slots `readTerminalTheme` maps. The fake answers every
// `--pf-t--*` name with the current mode marker, so the expected palette is
// the marker on every slot; the real token map and the fallback/absent rules
// live in `lib/theme.test.ts`.
const TERMINAL_THEME_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionForeground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

const LIGHT_PALETTE: Record<string, string> = Object.fromEntries(
  TERMINAL_THEME_KEYS.map((key) => [key, 'light']),
);
const DARK_PALETTE: Record<string, string> = Object.fromEntries(
  TERMINAL_THEME_KEYS.map((key) => [key, 'dark']),
);

function stubThemeTokens(): void {
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => {
      if (!name.startsWith('--pf-t--')) {
        return '';
      }
      return document.documentElement.classList.contains(DARK_THEME_CLASS) ? 'dark' : 'light';
    },
  }));
}

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const AGENT_TICKET_PATH = `/api/agents/${AGENT_ID}/term/ticket`;

interface FetchCall {
  url: string;
  init?: RequestInit;
}

let fetchCalls: FetchCall[] = [];
// Mint config for `/api/agents/:id/term/ticket` — goes through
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
  return Promise.resolve(new Response(null, { status: 404 }));
}

beforeEach(() => {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  fetchCalls = [];
  agentFetchStatus = 200;
  agentFetchTicket = 'agent-ticket-abc';
  agentFetchCode = 'agent_runtime_failed';
  agentFetchNetworkError = false;
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.classList.remove(DARK_THEME_CLASS);
  FakeWebSocket.instances.length = 0;
  FakeResizeObserver.instances.length = 0;
  xtermInstances().length = 0;
  fitInstances().length = 0;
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
    const term = xtermInstances()[0];
    if (ws === undefined || term === undefined) {
      throw new Error('terminal did not mount');
    }
    expect(fetchCalls[0]?.url).toBe(AGENT_TICKET_PATH);
    expect(fetchCalls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(fetchCalls[0]?.init?.body))).toEqual({});
    expect(ws.url).toContain(`/term/${AGENT_ID}`);
    expect(new URL(ws.url).searchParams.get('ticket')).toBe('agent-ticket-abc');
    expect(screen.getByRole('application', { name: 'Terminal for agent demo' })).toBeTruthy();
    unmount();
    expect(ws.closed).toBe(true);
    expect(term.dispose).toHaveBeenCalled();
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

  it('case 4: a redraw-then-drop loop exhausts the retry budget — output and keystrokes do not count as stability', async () => {
    await renderAgent();
    const term = xtermInstances()[0];
    const keystroke = term?.dataHandlers[0];
    if (term === undefined || keystroke === undefined) throw new Error('terminal did not mount');
    const delays = [1000, 2000, 4000, 8000, 15_000];
    const redraw = Buffer.from('redraw', 'utf8').toString('base64');

    // #152: every socket in the reported loop opens, replays the tmux screen
    // once, carries a keystroke, then drops ~1 s later — well short of a
    // stable connection. None of that may refill the retry budget. The 8 s
    // and 15 s waits before sockets #4 and #5 also show that time spent
    // between sockets never counts as stability.
    const redrawThenDrop = async (ws: FakeWebSocket): Promise<void> => {
      ws.open();
      ws.receive({ type: 'output', data: redraw });
      keystroke('x');
      expect(lastSentFrame(ws)).toEqual({ type: 'input', data: 'x' });
      await advance(1_000);
      await act(async () => {
        ws.serverClose(1006);
      });
    };

    for (let i = 0; i < 5; i += 1) {
      const ws = FakeWebSocket.instances[i];
      if (ws === undefined) throw new Error(`no socket #${i}`);
      await redrawThenDrop(ws);
      expect(screen.getByText(new RegExp(`attempt ${i + 1} of 5`))).toBeInTheDocument();
      const delay = delays[i] as number;
      const countBeforeDelay = FakeWebSocket.instances.length;
      await advance(delay - 1);
      expect(FakeWebSocket.instances.length).toBe(countBeforeDelay);
      await advance(1);
      expect(FakeWebSocket.instances.length).toBe(countBeforeDelay + 1);
    }
    const last = FakeWebSocket.instances[5];
    if (last === undefined) throw new Error('no 6th socket');
    await redrawThenDrop(last);
    expect(
      screen.getByText(/Connection lost after repeated reconnect attempts\./),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(FakeWebSocket.instances.length).toBe(6);

    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(6);
    expect(fetchCalls.length).toBe(6);

    // Output still reaches xterm on every socket.
    expect(term.write).toHaveBeenCalledTimes(6);
    const lastWrite = term.write.mock.calls.at(-1);
    expect(Buffer.from(lastWrite?.[0] as Uint8Array).toString('utf8')).toBe('redraw');
  });

  it('case 4b: a socket held open 15 s replenishes the budget for a later outage; 14 999 ms does not', async () => {
    await renderAgent();
    const ws0 = FakeWebSocket.instances[0];
    if (ws0 === undefined) throw new Error('no socket');
    ws0.open();
    await act(async () => {
      ws0.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    await advance(1000);

    // One tick short of the stability window: the schedule continues.
    const ws1 = FakeWebSocket.instances[1];
    if (ws1 === undefined) throw new Error('no 2nd socket');
    ws1.open();
    await advance(14_999);
    await act(async () => {
      ws1.serverClose(1006);
    });
    expect(screen.getByText(/attempt 2 of 5/)).toBeInTheDocument();
    await advance(2000);

    // Open for the full window: the next outage starts over at attempt 1,
    // retried at 1 s with a freshly minted ticket.
    const ws2 = FakeWebSocket.instances[2];
    if (ws2 === undefined) throw new Error('no 3rd socket');
    ws2.open();
    await advance(15_000);
    agentFetchTicket = 'agent-ticket-after-stable';
    await act(async () => {
      ws2.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    await advance(999);
    expect(FakeWebSocket.instances.length).toBe(3);
    await advance(1);
    const ws3 = FakeWebSocket.instances[3];
    if (ws3 === undefined) throw new Error('no 4th socket');
    expect(new URL(ws3.url).searchParams.get('ticket')).toBe('agent-ticket-after-stable');
  });

  it("case 4c: a dropped socket's stability window does not carry over to its replacement", async () => {
    await renderAgent();
    // t = 0: socket #0 opens, then drops at t = 5 000 (short of 15 s).
    const ws0 = FakeWebSocket.instances[0];
    if (ws0 === undefined) throw new Error('no socket');
    ws0.open();
    await advance(5_000);
    await act(async () => {
      ws0.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();

    await advance(1000);
    const ws1 = FakeWebSocket.instances[1];
    if (ws1 === undefined) throw new Error('no 2nd socket');
    ws1.open();
    await act(async () => {
      ws1.serverClose(1006);
    });
    expect(screen.getByText(/attempt 2 of 5/)).toBeInTheDocument();

    // t = 8 000: socket #2 opens. At t = 16 000 socket #0's window would
    // have elapsed, socket #2's own (t = 23 000) has not.
    await advance(2000);
    const ws2 = FakeWebSocket.instances[2];
    if (ws2 === undefined) throw new Error('no 3rd socket');
    ws2.open();
    await advance(8_000);
    await act(async () => {
      ws2.serverClose(1006);
    });
    expect(screen.getByText(/attempt 3 of 5/)).toBeInTheDocument();
  });

  it("case 4d: manual Reconnect retires the previous socket's stability window", async () => {
    await renderAgent();
    // t = 0: socket #0 opens; an in-band `closed` frame offers Reconnect
    // while the socket itself stays open (as in case 13).
    const ws0 = FakeWebSocket.instances[0];
    if (ws0 === undefined) throw new Error('no socket');
    ws0.open();
    await act(async () => {
      ws0.receive({ type: 'closed', reason: 'idle' });
    });
    await advance(1_000);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // t = 1 000 … 8 000: three short-lived sockets spend attempts 1–3.
    const delays = [1000, 2000, 4000];
    for (let i = 0; i < 3; i += 1) {
      const ws = FakeWebSocket.instances[i + 1];
      if (ws === undefined) throw new Error(`no socket #${i + 1}`);
      ws.open();
      await act(async () => {
        ws.serverClose(1006);
      });
      expect(screen.getByText(new RegExp(`attempt ${i + 1} of 5`))).toBeInTheDocument();
      await advance(delays[i] as number);
    }

    // t = 8 000: socket #4 opens; it drops at t = 15 500, past socket #0's
    // would-be window (t = 15 000) and short of its own (t = 23 000).
    const ws4 = FakeWebSocket.instances[4];
    if (ws4 === undefined) throw new Error('no 5th socket');
    ws4.open();
    await advance(7_500);
    await act(async () => {
      ws4.serverClose(1006);
    });
    expect(screen.getByText(/attempt 4 of 5/)).toBeInTheDocument();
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

  it('case 6b: close 4403 after an output frame shows the access-removed notice, not the not-shared copy, no Reconnect, no retry, no fresh mint (#225)', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    // A live socket normally has output on screen already; output does not
    // set `sawTerminalFrame` (only exit/closed/error frames do), so this
    // case pins the notice + no-retry behaviour on a mid-session socket.
    ws.receive({ type: 'output', data: Buffer.from('ok', 'utf8').toString('base64') });
    await act(async () => {
      ws.serverClose(4403);
    });
    // #225: the code decides — the caller had access a moment ago, so the
    // pane reports the removal instead of the mint-time 404 copy.
    expect(screen.getByText(ACCESS_REMOVED_MESSAGE)).toBeInTheDocument();
    expect(
      screen.queryByText(/This agent does not exist, or it is not shared with you\./),
    ).not.toBeInTheDocument();
    // A fresh mint would answer the raw 404 and swap the notice for the
    // generic copy, so no Reconnect is offered.
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(fetchCalls.length).toBe(1);
  });

  it('case 6c: close 4403 with no prior frame shows the same access-removed notice (#225)', async () => {
    await renderAgent();
    const ws = FakeWebSocket.instances[0];
    if (ws === undefined) throw new Error('no socket');
    ws.open();
    await act(async () => {
      ws.serverClose(4403);
    });
    expect(screen.getByText(/Your access to this agent was removed/)).toBeInTheDocument();
    expect(
      screen.queryByText(/This agent does not exist, or it is not shared with you\./),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    await advance(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(fetchCalls.length).toBe(1);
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

  it('case 15: relays output frames to xterm as decoded bytes', async () => {
    await renderAgent();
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

  it('case 16: sends keystrokes as input frames only after the socket is open', async () => {
    await renderAgent();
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

  it('case 17: shows an exit banner with the code when the exec stream ends', async () => {
    await renderAgent();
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

  it('case 18: unmounting before the ticket mint resolves never opens a socket', async () => {
    let resolveFetch: (() => void) | undefined;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = () =>
          resolve(Response.json({ ticket: 'late-ticket', expiresAt: Date.now() + 30_000 }));
      })) as unknown as typeof fetch;

    const { unmount } = render(<Terminal agentId={AGENT_ID} label="demo" />);
    unmount();
    await act(async () => {
      resolveFetch?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it('case 19: the first output frame of a recovered socket clears the reconnecting banner', async () => {
    await renderAgent();
    const term = xtermInstances()[0];
    const ws0 = FakeWebSocket.instances[0];
    if (term === undefined || ws0 === undefined) throw new Error('terminal did not mount');
    ws0.open();
    await act(async () => {
      ws0.serverClose(1006);
    });
    expect(screen.getByText(/reconnecting/)).toBeInTheDocument();

    await advance(1000);
    const ws1 = FakeWebSocket.instances[1];
    if (ws1 === undefined) throw new Error('no 2nd socket');
    ws1.open();
    // A completed handshake alone is not recovery display: the banner stays
    // until the attach proves usable.
    expect(screen.getByText(/reconnecting/)).toBeInTheDocument();

    await act(async () => {
      ws1.receive({ type: 'output', data: Buffer.from('ok', 'utf8').toString('base64') });
    });
    expect(screen.queryByText(/reconnecting/)).not.toBeInTheDocument();

    // Usable-socket proof: output reached xterm and the socket still carries
    // keystrokes and later output.
    const firstWrite = term.write.mock.calls.at(-1);
    expect(Buffer.from(firstWrite?.[0] as Uint8Array).toString('utf8')).toBe('ok');
    const keystroke = term.dataHandlers[0];
    if (keystroke === undefined) throw new Error('no data handler registered');
    keystroke('x');
    expect(lastSentFrame(ws1)).toEqual({ type: 'input', data: 'x' });
    await act(async () => {
      ws1.receive({ type: 'output', data: Buffer.from('again', 'utf8').toString('base64') });
    });
    expect(term.write).toHaveBeenCalledTimes(2);
  });

  it("case 20: a superseded socket's output frame does not clear a newer closed or error state", async () => {
    await renderAgent();
    const term = xtermInstances()[0];
    const ws0 = FakeWebSocket.instances[0];
    if (term === undefined || ws0 === undefined) throw new Error('terminal did not mount');
    ws0.open();
    await act(async () => {
      ws0.serverClose(1006);
    });
    await advance(1000);
    const ws1 = FakeWebSocket.instances[1];
    if (ws1 === undefined) throw new Error('no 2nd socket');
    ws1.open();

    await act(async () => {
      ws1.receive({ type: 'closed', reason: 'idle' });
    });
    expect(screen.getByText(/idle/)).toBeInTheDocument();
    const writesAfterClose = term.write.mock.calls.length;
    // ws0's abnormal close left its handler assigned; only the generation
    // guard stands between its frames and the newer state.
    ws0.receive({ type: 'output', data: Buffer.from('stale', 'utf8').toString('base64') });
    expect(screen.getByText(/idle/)).toBeInTheDocument();
    expect(screen.queryByText(/reconnecting/)).not.toBeInTheDocument();
    expect(term.write).toHaveBeenCalledTimes(writesAfterClose);

    await act(async () => {
      ws1.receive({ type: 'error', message: 'boom' });
    });
    expect(screen.getByText(/Terminal error: boom/)).toBeInTheDocument();
    const writesAfterError = term.write.mock.calls.length;
    ws0.receive({ type: 'output', data: Buffer.from('stale', 'utf8').toString('base64') });
    expect(screen.getByText(/Terminal error: boom/)).toBeInTheDocument();
    expect(term.write).toHaveBeenCalledTimes(writesAfterError);
  });

  it('case 21: clearing the banner does not replenish the retry budget; the 15 s window still does', async () => {
    await renderAgent();
    const ws0 = FakeWebSocket.instances[0];
    if (ws0 === undefined) throw new Error('no socket');
    ws0.open();
    await act(async () => {
      ws0.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
    await advance(1000);

    const ws1 = FakeWebSocket.instances[1];
    if (ws1 === undefined) throw new Error('no 2nd socket');
    ws1.open();
    await act(async () => {
      ws1.receive({ type: 'output', data: Buffer.from('ok', 'utf8').toString('base64') });
    });
    expect(screen.queryByText(/reconnecting/)).not.toBeInTheDocument();

    // Open for 10 s — past the 1 s backoff, short of the 15 s window: the
    // output clear did not reset the attempt counter.
    await advance(10_000);
    await act(async () => {
      ws1.serverClose(1006);
    });
    expect(screen.getByText(/attempt 2 of 5/)).toBeInTheDocument();

    await advance(2000);
    const ws2 = FakeWebSocket.instances[2];
    if (ws2 === undefined) throw new Error('no 3rd socket');
    ws2.open();
    await advance(15_000);
    await act(async () => {
      ws2.serverClose(1006);
    });
    expect(screen.getByText(/attempt 1 of 5/)).toBeInTheDocument();
  });
});

describe('Terminal — Herdr presentation (#205)', () => {
  async function renderTerminal(onTitleChange?: (title: string) => void) {
    const result = render(
      <Terminal agentId={AGENT_ID} label="demo" onTitleChange={onTitleChange} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return result;
  }

  it('constructs xterm with the Herdr stack — JetBrains Mono primary, Geist Mono fallback, nerd symbols, generic monospace last', async () => {
    await renderTerminal();
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    const fontFamily = term.options.fontFamily;
    expect(typeof fontFamily).toBe('string');
    const stack = String(fontFamily)
      .split(',')
      .map((face) => face.trim());
    // DECIDED 2026-11-06: JetBrains Mono primary, Geist Mono fallback.
    expect(stack[0]).toBe("'JetBrains Mono'");
    expect(stack[1]).toBe("'Geist Mono'");
    expect(stack[2]).toBe("'Symbols Nerd Font'");
    expect(stack.at(-1)).toBe('monospace');
  });

  it('never sets allowProposedApi in the constructor options', async () => {
    await renderTerminal();
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    expect(term.options.allowProposedApi).toBeUndefined();
    expect(Object.hasOwn(term.options, 'allowProposedApi')).toBe(false);
  });

  it('forwards the OSC 0/2 title to the onTitleChange prop and disposes the listener on unmount', async () => {
    const onTitleChange = vi.fn();
    const { unmount } = await renderTerminal(onTitleChange);
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    expect(term.titleHandlers.length).toBe(1);
    const handler = term.titleHandlers[0];
    if (handler === undefined) throw new Error('no title handler registered');
    handler('demo: ~/project');
    expect(onTitleChange).toHaveBeenCalledTimes(1);
    expect(onTitleChange).toHaveBeenCalledWith('demo: ~/project');
    unmount();
    expect(term.disposables[0]?.dispose).toHaveBeenCalled();
  });

  it('re-measures cell metrics once the webfonts load (font load → fontFamily toggle → re-fit)', async () => {
    // happy-dom has no FontFaceSet; stub one whose per-face `load`
    // promises resolve on demand, so the test proves the wiring (not the
    // browser's font loading, which is the verifier's screenshot leg).
    // xterm 6.0.0 re-measures only on a *value-changing* fontFamily write
    // (`refresh()` repaints with cached dimensions), so the pinned
    // contract is: no writes before the faces land, then 'monospace' →
    // the Herdr stack, then a re-fit so the bridge gets corrected
    // geometry.
    let resolveLoad!: (faces: string[]) => void;
    const loaded = new Promise<string[]>((resolve) => {
      resolveLoad = resolve;
    });
    const load = vi.fn(() => loaded);
    const fontsStub = { load };
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      get: () => fontsStub,
    });
    try {
      await renderTerminal();
      const term = xtermInstances()[0];
      if (term === undefined) throw new Error('terminal did not mount');
      const fit = fitInstances()[0];
      if (fit === undefined) throw new Error('fit addon did not mount');
      expect(term.options).toMatchObject({ fontFamily: HERDR_FONT_FAMILY });
      // #260 — no PF CSS in happy-dom: every slot is omitted.
      expect(term.options.theme).toEqual({});
      expect(term.optionsWrites).toEqual([]); // no writes before the faces land
      expect(fit.fit).toHaveBeenCalledTimes(1); // initial fit only

      await act(async () => {
        resolveLoad([]);
        await loaded;
      });
      // Two writes: to the generic fallback and back to the Herdr stack —
      // the pair the real setter guard (value must differ) turns into a
      // re-measure; then the re-fit re-sends corrected geometry. A single
      // same-value write (the r1 defect shape, dropped as a no-op by
      // xterm's setter guard) fails this sequence.
      expect(term.optionsWrites).toEqual([
        { fontFamily: 'monospace' },
        { fontFamily: HERDR_FONT_FAMILY },
      ]);
      expect(term.options).toMatchObject({ fontFamily: HERDR_FONT_FAMILY });
      // No post-write `options.theme` assertion here: the test double replaces
      // `_options` wholesale on every write (an artifact — real xterm merges
      // keys), so the font toggle would appear to drop the theme.
      expect(fit.fit).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
      cleanup();
    }
  });

  it('skips the re-measure when the document has no FontFaceSet (non-browser environments)', async () => {
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      get: () => undefined,
    });
    try {
      await renderTerminal();
      const term = xtermInstances()[0];
      if (term === undefined) throw new Error('terminal did not mount');
      const fit = fitInstances()[0];
      if (fit === undefined) throw new Error('fit addon did not mount');
      expect(fit.fit).toHaveBeenCalledTimes(1); // initial fit only
      await act(async () => {
        await Promise.resolve();
      });
      expect(fit.fit).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
      cleanup();
    }
  });
});

describe('Terminal — theme (#260)', () => {
  async function renderTerminal(ui = <Terminal agentId={AGENT_ID} label="demo" />) {
    const result = render(ui);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return result;
  }

  it('constructs xterm with the theme resolved from the applied class', async () => {
    document.documentElement.classList.add(DARK_THEME_CLASS);
    stubThemeTokens();
    await renderTerminal();
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    expect(term.options.theme).toEqual(DARK_PALETTE);
  });

  it('a theme flip rewrites options.theme in place and never recreates the emulator', async () => {
    stubThemeTokens();
    const { rerender } = await renderTerminal(
      <ThemeContext.Provider value="light">
        <Terminal agentId={AGENT_ID} label="demo" />
      </ThemeContext.Provider>,
    );
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    expect(term.options.theme).toEqual(LIGHT_PALETTE);
    expect(term.optionsWrites).toEqual([]);

    await act(async () => {
      document.documentElement.classList.add(DARK_THEME_CLASS);
      rerender(
        <ThemeContext.Provider value="dark">
          <Terminal agentId={AGENT_ID} label="demo" />
        </ThemeContext.Provider>,
      );
    });

    // Same emulator, one write, and only the theme key — the #205 font
    // toggle must not be rewritten by a flip.
    expect(xtermInstances().length).toBe(1);
    expect(term.optionsWrites.length).toBe(1);
    const write = term.optionsWrites[0];
    if (write === undefined) throw new Error('no theme write recorded');
    expect(Object.keys(write)).toEqual(['theme']);
    expect(write.theme).toEqual(DARK_PALETTE);
    expect(term.options.theme).toEqual(DARK_PALETTE);
    expect(term.dispose).not.toHaveBeenCalled();
  });

  it('a bare Terminal render uses the light default and does not throw', async () => {
    // No provider (the context default) and no getComputedStyle stub: happy-dom
    // loads no PF CSS, so the absent-token rule omits every slot.
    await renderTerminal();
    const term = xtermInstances()[0];
    if (term === undefined) throw new Error('terminal did not mount');
    expect(term.options.theme).toEqual({});
  });
});
