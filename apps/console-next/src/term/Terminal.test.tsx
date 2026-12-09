import type { AgentSummary } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const webglState = vi.hoisted(() => ({ fail: false }));

vi.mock('@xterm/xterm', () => {
  class TerminalMock {
    static instances: TerminalMock[] = [];
    cols = 80;
    rows = 24;
    optionsWrites: Array<Record<string, unknown>> = [];
    unicode = { activeVersion: '' };
    open = vi.fn();
    write = vi.fn();
    refresh = vi.fn();
    dispose = vi.fn();
    loadAddon = vi.fn();
    getSelection = vi.fn(() => 'selected text');
    dataHandlers: Array<(data: string) => void> = [];
    disposables: Array<{ dispose: Mock }> = [];
    private readonly optionValues: Record<string, unknown>;

    constructor(options?: Record<string, unknown>) {
      this.optionValues = { ...(options ?? {}) };
      let themeValue = this.optionValues.theme;
      Object.defineProperty(this.optionValues, 'theme', {
        configurable: true,
        enumerable: true,
        get: () => themeValue,
        set: (value: unknown) => {
          themeValue = value;
          this.optionsWrites.push({ theme: value });
        },
      });
      TerminalMock.instances.push(this);
    }

    get options(): Record<string, unknown> {
      return this.optionValues;
    }

    onData(handler: (data: string) => void): { dispose: Mock } {
      this.dataHandlers.push(handler);
      const disposable = { dispose: vi.fn() };
      this.disposables.push(disposable);
      return disposable;
    }
  }
  return { Terminal: TerminalMock };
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

vi.mock('@xterm/addon-webgl', () => {
  class WebglAddon {
    static instances: WebglAddon[] = [];
    onContextLoss = vi.fn();
    dispose = vi.fn();
    clearTextureAtlas = vi.fn();
    constructor() {
      if (webglState.fail) throw new Error('no webgl context');
      WebglAddon.instances.push(this);
    }
  }
  return { WebglAddon };
});

vi.mock('@xterm/addon-search', () => {
  class SearchAddon {
    findNext = vi.fn();
    findPrevious = vi.fn();
  }
  return { SearchAddon };
});
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));

import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import { AgentsContext } from '../data/agents';
import { DEFAULT_SETTINGS } from '../settings/store';
import { UiContext, UiProvider } from '../settings/UiProvider';
import { renderWithUi } from '../test/renderApp';
import { TEST_THEME } from '../test/theme';
import { createEngine } from './engine';
import { TerminalSocket } from './socket';
import { TerminalView } from './TerminalView';
import { xtermTheme } from './theme';

const themeA = xtermTheme(TEST_THEME.terminal.dark);
const themeB = xtermTheme(TEST_THEME.terminal.light);

interface TerminalMockLike {
  open: Mock;
  write: Mock;
  refresh: Mock;
  dispose: Mock;
  loadAddon: Mock;
  getSelection: Mock;
  unicode: { activeVersion: string };
  optionsWrites: Array<Record<string, unknown>>;
  dataHandlers: Array<(data: string) => void>;
}

function terminals(): TerminalMockLike[] {
  return (XtermTerminal as unknown as { instances: TerminalMockLike[] }).instances;
}

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  readonly close = vi.fn();

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  open(): void {
    this.onopen?.();
  }

  emit(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  closeWith(code: number): void {
    this.onclose?.({ code });
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

function fakeFactory(url: string): FakeSocket {
  return new FakeSocket(url);
}

function socketFor(
  options: {
    mint?: (agentId: string) => Promise<{ ticket: string }>;
    onOutput?: (bytes: Uint8Array) => void;
    onStatus?: (status: unknown) => void;
  } = {},
) {
  const mint = vi.fn(options.mint ?? (async () => ({ ticket: 't1' })));
  const statuses: unknown[] = [];
  const socket = new TerminalSocket({
    agentId: 'a1',
    getSize: () => ({ cols: 90, rows: 30 }),
    onOutput: options.onOutput ?? vi.fn(),
    onStatus: (status) => {
      statuses.push(status);
      options.onStatus?.(status);
    },
    mintTicket: mint,
    socketFactory: fakeFactory,
  });
  return { socket, mint, statuses };
}

beforeEach(() => {
  webglState.fail = false;
  terminals().length = 0;
  (WebglAddon as unknown as { instances: unknown[] }).instances.length = 0;
  FakeSocket.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('engine', () => {
  it('loads the addons, writes output and swaps the palette in place', () => {
    const host = document.createElement('div');
    const engine = createEngine(host, { theme: themeA });
    const terminal = terminals()[0];
    expect(terminal).toBeDefined();
    expect(terminal?.open).toHaveBeenCalledWith(host);
    expect(terminal?.loadAddon).toHaveBeenCalledTimes(5);
    expect(terminal?.unicode.activeVersion).toBe('11');
    engine.setTheme(themeB);
    expect(terminals()).toHaveLength(1);
    expect(terminal?.optionsWrites.at(-1)).toEqual({ theme: themeB });
    // A palette write alone leaves the WebGL canvas dark (live finding): the
    // atlas is dropped and the viewport repainted in place.
    expect(terminal?.refresh).toHaveBeenCalledWith(0, 23);
    const webgl = (WebglAddon as unknown as { instances: Array<{ clearTextureAtlas: Mock }> })
      .instances[0];
    expect(webgl?.clearTextureAtlas).toHaveBeenCalledTimes(1);
    const bytes = new Uint8Array([104, 105]);
    engine.write(bytes);
    expect(terminal?.write).toHaveBeenCalledWith(bytes);
    engine.findNext('needle');
    engine.dispose();
    expect(terminal?.dispose).toHaveBeenCalled();
  });

  it('falls back to the default renderer when WebGL cannot load', () => {
    webglState.fail = true;
    const host = document.createElement('div');
    expect(() => createEngine(host, { theme: themeA })).not.toThrow();
    expect(terminals()).toHaveLength(1);
  });
});

describe('terminal socket', () => {
  it('mints one ticket per connect, opens the same-origin path and sends geometry and input', async () => {
    const output: number[][] = [];
    const { socket, mint, statuses } = socketFor({
      onOutput: (bytes) => output.push([...bytes]),
    });
    socket.connect();
    await waitFor(() => {
      expect(FakeSocket.instances).toHaveLength(1);
    });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances[0]?.url).toBe('ws://localhost:3000/term/a1?ticket=t1');
    FakeSocket.instances[0]?.open();
    expect(statuses).toContainEqual({ kind: 'live' });
    expect(JSON.parse(FakeSocket.instances[0]?.sent[0] ?? '{}')).toEqual({
      type: 'resize',
      cols: 90,
      rows: 30,
    });
    FakeSocket.instances[0]?.emit({ type: 'output', data: btoa('hi') });
    expect(output).toEqual([[104, 105]]);
    socket.sendInput('x');
    expect(JSON.parse(FakeSocket.instances[0]?.sent.at(-1) ?? '{}')).toEqual({
      type: 'input',
      data: 'x',
    });
    socket.dispose();
  });

  it('does not retry a revoked (4403) or not-running (4409) close', async () => {
    const revoked = socketFor();
    revoked.socket.connect();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    FakeSocket.instances[0]?.closeWith(4403);
    expect(revoked.statuses).toContainEqual({ kind: 'revoked' });
    revoked.socket.dispose();

    FakeSocket.instances = [];
    const notRunning = socketFor();
    notRunning.socket.connect();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    FakeSocket.instances[0]?.closeWith(4409);
    expect(notRunning.statuses).toContainEqual({ kind: 'not-running' });
    notRunning.socket.dispose();
  });

  it('retries an abnormal close with a fresh ticket and gives up after five attempts', async () => {
    vi.useFakeTimers();
    let ticket = 0;
    const { socket, mint, statuses } = socketFor({
      mint: async () => {
        ticket += 1;
        return { ticket: `t${ticket}` };
      },
    });
    socket.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      FakeSocket.instances.at(-1)?.closeWith(1006);
      await vi.advanceTimersByTimeAsync(15_000);
    }
    // The sixth close exhausts the five-attempt budget: no new socket.
    FakeSocket.instances.at(-1)?.closeWith(1006);
    expect(mint).toHaveBeenCalledTimes(6);
    expect(statuses.at(-1)).toEqual({ kind: 'closed', reason: 'connection lost' });
    socket.dispose();
  });

  it('detaches and closes the socket on dispose', async () => {
    const { socket } = socketFor();
    socket.connect();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    socket.dispose();
    expect(FakeSocket.instances[0]?.close).toHaveBeenCalled();
  });
});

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

function renderTerminal(
  over: Partial<AgentSummary> = {},
  options: { mint?: (agentId: string) => Promise<{ ticket: string }> } = {},
) {
  const agent = { ...AGENT, ...over };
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
      <TerminalView
        agent={agent}
        mintTicket={options.mint ?? (async () => ({ ticket: 't1' }))}
        socketFactory={fakeFactory}
      />
    </AgentsContext.Provider>,
    { settings: DEFAULT_SETTINGS },
  );
}

describe('TerminalView', () => {
  it('mounts the engine, connects and disposes everything on unmount', async () => {
    const mint = vi.fn(async () => ({ ticket: 't1' }));
    const { unmount } = renderTerminal({}, { mint });
    await waitFor(() => {
      expect(FakeSocket.instances).toHaveLength(1);
    });
    expect(mint).toHaveBeenCalledTimes(1);
    unmount();
    expect(FakeSocket.instances[0]?.close).toHaveBeenCalled();
    expect(terminals()[0]?.dispose).toHaveBeenCalled();
  });

  it('never mints a ticket while the agent is stopped', () => {
    const mint = vi.fn(async () => ({ ticket: 't1' }));
    renderTerminal({ status: 'off' }, { mint });
    expect(
      screen.getByText('Terminal is unavailable while the agent is stopped'),
    ).toBeInTheDocument();
    expect(mint).not.toHaveBeenCalled();
  });

  it('re-applies the terminal palette in place when the terminal mode changes', async () => {
    function Probe() {
      const ui = useContext(UiContext);
      return (
        <button type="button" onClick={() => ui?.setTerminalMode('light')}>
          light terminal
        </button>
      );
    }
    const agent = { ...AGENT };
    render(
      <UiProvider
        initialSettings={{ ...DEFAULT_SETTINGS, terminalMode: 'dark' }}
        initialTheme={TEST_THEME}
        baseTheme={TEST_THEME}
        initialThemeIndex={[{ id: 'redhat', name: 'Red Hat', file: 'themes/redhat.json' }]}
      >
        <AgentsContext.Provider
          value={{
            agents: [agent],
            loading: false,
            truncated: false,
            interfaces: { ocbox: ['chat', 'terminal'] },
            refresh: vi.fn(async () => undefined),
          }}
        >
          <TerminalView
            agent={agent}
            mintTicket={async () => ({ ticket: 't1' })}
            socketFactory={fakeFactory}
          />
          <Probe />
        </AgentsContext.Provider>
      </UiProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'light terminal' }));
    const writes = terminals()[0]?.optionsWrites ?? [];
    expect(writes.at(-1)).toEqual({ theme: xtermTheme(TEST_THEME.terminal.light) });
    expect(terminals()).toHaveLength(1);
  });
});
