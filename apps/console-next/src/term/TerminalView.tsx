/**
 * The terminal panel (#522): xterm 6 with the engine seam, a palette of its
 * own (Follow theme / Dark / Light, independent of the app theme, default
 * dark), search, and the reconnect line. The agent is started only by the
 * explicit Start button — rendering the panel never starts it.
 */

import { mapLifecycleError, startAgent } from '@agents-jukebox/client-logic/agentApi';
import type { AgentSummary } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { useAgentsContext } from '../data/agents';
import { GithubAccessCard } from '../github/GithubAccessCard';
import { useUi } from '../settings/UiProvider';
import { createEngine, type TerminalEngine } from './engine';
import {
  type MintTicket,
  type SocketFactory,
  TerminalSocket,
  type TerminalSocketStatus,
} from './socket';
import { paletteFor, xtermTheme } from './theme';

const FIT_DEBOUNCE_MS = 150;

export interface TerminalViewProps {
  agent: AgentSummary;
  /** Test seams; production uses the shared ticket route and `WebSocket`. */
  mintTicket?: MintTicket;
  socketFactory?: SocketFactory;
}

function statusText(status: TerminalSocketStatus | null): string | null {
  if (status === null) return null;
  switch (status.kind) {
    case 'connecting':
      return 'Connecting…';
    case 'live':
      return null;
    case 'reconnecting':
      return `Connection lost — reconnecting (attempt ${status.attempt} of 5)…`;
    case 'not-running':
      return 'The agent is not running.';
    case 'not-found':
      return 'This agent does not exist, or it is not shared with you.';
    case 'revoked':
      return 'Your access to this agent was removed — it was unshared from you or deleted.';
    case 'closed':
      return status.reason === 'connection lost'
        ? 'Connection lost after repeated reconnect attempts.'
        : `Terminal closed (${status.reason}) — session preserved in tmux`;
    case 'error':
      return `Terminal error: ${status.message}`;
  }
}

function isRetryable(status: TerminalSocketStatus | null): boolean {
  if (status === null) return false;
  return status.kind !== 'reconnecting' && status.kind !== 'revoked';
}

export function TerminalView({
  agent,
  mintTicket,
  socketFactory,
}: TerminalViewProps): ReactElement {
  const { theme, settings, setTerminalMode } = useUi();
  const { refresh } = useAgentsContext();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<TerminalEngine | null>(null);
  const socketRef = useRef<TerminalSocket | null>(null);
  const paletteRef = useRef(xtermTheme(paletteFor(theme, settings.terminalMode)));
  paletteRef.current = xtermTheme(paletteFor(theme, settings.terminalMode));
  const [status, setStatus] = useState<TerminalSocketStatus | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const running = agent.status === 'running';

  useEffect(() => {
    if (!running) return;
    const host = hostRef.current;
    if (host === null) return;
    let disposed = false;
    const engine = createEngine(host, { theme: paletteRef.current });
    engineRef.current = engine;
    const socket = new TerminalSocket({
      agentId: agent.id,
      getSize: () => engine.size(),
      onOutput: (bytes) => engine.write(bytes),
      onStatus: setStatus,
      ...(mintTicket === undefined ? {} : { mintTicket }),
      ...(socketFactory === undefined ? {} : { socketFactory }),
    });
    socketRef.current = socket;
    const dataSubscription = engine.onData((data) => socket.sendInput(data));

    const sendGeometry = (): void => {
      const size = engine.fit();
      socket.sendResize(size.cols, size.rows);
    };

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
              if (!disposed) sendGeometry();
            }, FIT_DEBOUNCE_MS);
          });
    observer?.observe(host);

    // The mono face must be loaded before the first fit: xterm measures cell
    // metrics at `open()` and only re-measures on a size-affecting option
    // change, so the first geometry is taken once the bytes have landed.
    void (async () => {
      try {
        await document.fonts?.load('13px "JetBrains Mono"');
      } catch {
        // The fallback metrics measured at open() are an accepted degradation.
      }
      if (disposed) return;
      const size = engine.fit();
      socket.sendResize(size.cols, size.rows);
      socket.connect();
    })();

    return () => {
      disposed = true;
      clearTimeout(resizeTimer);
      observer?.disconnect();
      dataSubscription.dispose();
      socket.dispose();
      socketRef.current = null;
      engine.dispose();
      engineRef.current = null;
    };
  }, [agent.id, running, mintTicket, socketFactory]);

  // Palette changes write the theme in place; the emulator is never recreated.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the two values are the re-apply trigger.
  useEffect(() => {
    engineRef.current?.setTheme(paletteRef.current);
  }, [theme, settings.terminalMode]);

  const start = async (): Promise<void> => {
    setStarting(true);
    setStartError(null);
    try {
      await startAgent(agent.id);
      await refresh();
    } catch (err) {
      setStartError(mapLifecycleError(err));
    } finally {
      setStarting(false);
    }
  };

  const copySelection = (): void => {
    const selection = engineRef.current?.getSelection() ?? '';
    if (selection === '' || navigator.clipboard === undefined) return;
    void navigator.clipboard.writeText(selection).catch(() => undefined);
  };

  const text = statusText(status);
  return (
    <div className="term-wrap">
      <div className="term-bar">
        <span>Terminal</span>
        <label>
          <span className="sr-only">Terminal colours</span>
          <select
            aria-label="Terminal colours"
            value={settings.terminalMode}
            onChange={(event) => {
              const mode = event.target.value;
              if (mode === 'dark' || mode === 'light' || mode === 'follow') {
                setTerminalMode(mode);
              }
            }}
          >
            <option value="follow">Follow theme</option>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>
        <button
          type="button"
          className="btn btn-quiet btn-small"
          aria-label="Search terminal"
          aria-pressed={searchOpen}
          onClick={() => setSearchOpen((open) => !open)}
        >
          Search
        </button>
        <span className="head-gap" />
        {text === null ? null : <span className="stream-state">{text}</span>}
      </div>

      <GithubAccessCard agentId={agent.id} agentName={agent.name} surface="terminal" />

      {searchOpen ? (
        <form
          className="search-bar"
          onKeyDown={(event) => {
            if (event.key === 'Escape') setSearchOpen(false);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (query !== '') engineRef.current?.findNext(query);
          }}
        >
          <input
            aria-label="Search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="btn btn-quiet btn-small">
            Find next
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-small"
            onClick={() => engineRef.current?.findPrevious(query)}
          >
            Find previous
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-small"
            onClick={() => setSearchOpen(false)}
          >
            Close search
          </button>
        </form>
      ) : null}

      {running ? (
        <div
          ref={hostRef}
          className="term-host"
          role="application"
          aria-label={`Terminal for ${agent.name}`}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
              event.preventDefault();
              setSearchOpen(true);
            } else if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'c') {
              copySelection();
            }
          }}
        />
      ) : (
        <div className="stopped">
          <h4>Terminal is unavailable while the agent is stopped</h4>
          <p>The tmux session ends with the pod. Start the agent to open a fresh terminal.</p>
          {agent.status === 'off' || agent.status === 'error' ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={starting}
              onClick={() => void start()}
            >
              Start
            </button>
          ) : (
            <p className="muted">The agent is {agent.status}.</p>
          )}
        </div>
      )}
      {startError === null ? null : (
        <div className="error-banner" role="alert">
          {startError}
        </div>
      )}
      {status !== null && isRetryable(status) ? (
        <button
          type="button"
          className="btn btn-quiet btn-small"
          onClick={() => socketRef.current?.reconnect()}
        >
          Reconnect
        </button>
      ) : null}
    </div>
  );
}
