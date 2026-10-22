import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';

// Mirrors the shared constant (packages/shared/src/auth.ts); no dependency
// added here (#74 ASSUMPTION A11 — the shared package is wired in #75).
const TERM_TICKET_PATH = '/api/term/ticket';

export interface TerminalProps {
  sandboxName: string;
  wsUrl: string;
}

type TerminalStatus =
  | { kind: 'exit'; code: number; reason?: string }
  | { kind: 'closed'; reason: string }
  | { kind: 'error'; message: string };

type BridgeFrame =
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number; reason?: string }
  | { type: 'closed'; reason: string }
  | { type: 'error'; code: string; message: string };

function bannerTextFor(status: TerminalStatus): string {
  if (status.kind === 'exit') {
    const overflow = status.reason === 'stdin-overflow' ? ' (stdin overflow)' : '';
    return `Terminal exited with code ${status.code}${overflow}`;
  }
  if (status.kind === 'closed') {
    return `Connection closed (${status.reason}) — session preserved in tmux`;
  }
  return `Terminal error: ${status.message}`;
}

export function Terminal({ sandboxName, wsUrl }: TerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const openSocketRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<TerminalStatus | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    let disposed = false;
    const term = new XtermTerminal();
    term.open(container);
    const fit = new FitAddon();
    term.loadAddon(fit);
    fit.fit();

    let lastCols = 0;
    let lastRows = 0;

    const fitAndSendGeometry = (): void => {
      fit.fit();
      const cols = term.cols;
      const rows = term.rows;
      if (cols === lastCols && rows === lastRows) {
        return;
      }
      lastCols = cols;
      lastRows = rows;
      const ws = wsRef.current;
      if (ws === null || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    };

    const onData = (data: string): void => {
      const ws = wsRef.current;
      if (ws === null || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(JSON.stringify({ type: 'input', data }));
    };
    term.onData(onData);

    const handleBridgeFrame = (raw: string): boolean => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // The same-origin bridge only ever sends JSON.stringify payloads
        // (term.ts sendJson); a malformed frame is dropped (same-origin
        // trusted — cheap hardening, not a hard error).
        return false;
      }
      if (typeof parsed !== 'object' || parsed === null) {
        return false;
      }
      const frame = parsed as BridgeFrame;
      if (typeof frame.type !== 'string') {
        return false;
      }
      switch (frame.type) {
        case 'output': {
          const binary = atob(frame.data);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
          }
          term.write(bytes);
          return false;
        }
        case 'exit': {
          setStatus({ kind: 'exit', code: frame.code, reason: frame.reason });
          return true;
        }
        case 'closed': {
          setStatus({ kind: 'closed', reason: frame.reason });
          return true;
        }
        case 'error': {
          setStatus({ kind: 'error', message: frame.message });
          return true;
        }
        default:
          return false;
      }
    };

    // Generation guard (quality review L7): `openSocket` is async (it
    // awaits the ticket fetch before creating a WebSocket). A Reconnect
    // click — or any other `openSocket()` call — while a previous call's
    // fetch is still in flight would otherwise let BOTH calls create a
    // socket; the second overwrites `wsRef.current`, leaking the first.
    // Each call captures the generation at start and bails before
    // creating anything if a later call has already superseded it.
    let socketGeneration = 0;

    const openSocket = (): void => {
      const myGeneration = ++socketGeneration;
      const isCurrent = (): boolean => !disposed && myGeneration === socketGeneration;

      void (async (): Promise<void> => {
        let ticket: string;
        try {
          const res = await fetch(TERM_TICKET_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ sandbox: sandboxName }),
          });
          if (res.status === 401) {
            if (isCurrent()) {
              setStatus({ kind: 'error', message: 'not signed in — reload to sign in' });
            }
            return;
          }
          if (!res.ok) {
            if (isCurrent()) {
              setStatus({ kind: 'closed', reason: 'connection lost' });
            }
            return;
          }
          const body = (await res.json()) as { ticket: string };
          ticket = body.ticket;
        } catch {
          if (isCurrent()) {
            setStatus({ kind: 'closed', reason: 'connection lost' });
          }
          return;
        }
        if (!isCurrent()) {
          return;
        }

        let sawTerminalFrame = false;
        const url = new URL(wsUrl, window.location.href);
        url.searchParams.set('ticket', ticket);
        const ws = new WebSocket(url);
        wsRef.current = ws;

        const onSocketOpen = (): void => {
          // The bridge attached at 0x0 (server default); re-deliver the fitted
          // geometry after every (re)attach by resetting the change tracker.
          lastCols = 0;
          lastRows = 0;
          fitAndSendGeometry();
        };
        const onSocketMessage = (event: MessageEvent): void => {
          const raw = String(event.data);
          sawTerminalFrame = handleBridgeFrame(raw);
        };
        const onSocketClose = (): void => {
          if (sawTerminalFrame) {
            return;
          }
          // Abnormal close without an in-band frame (bridge restart, network
          // death) — still surface the reconnect control.
          setStatus({ kind: 'closed', reason: 'connection lost' });
        };

        ws.onopen = onSocketOpen;
        ws.onmessage = onSocketMessage;
        ws.onclose = onSocketClose;
      })();
    };
    openSocketRef.current = openSocket;

    const onResize = (): void => {
      // The container's layout changed (window or panel resize).
      fitAndSendGeometry();
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(container);

    openSocket();

    return () => {
      disposed = true;
      observer.disconnect();
      wsRef.current?.close();
      wsRef.current = null;
      term.dispose();
    };
  }, [wsUrl, sandboxName]);

  const handleReconnect = (): void => {
    const previous = wsRef.current;
    if (previous !== null) {
      previous.close();
    }
    setStatus(null);
    openSocketRef.current?.();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%' }}>
      <div
        ref={containerRef}
        role="application"
        aria-label={`Terminal for sandbox ${sandboxName}`}
        style={{ flex: 1, minHeight: 0 }}
      />
      {status !== null ? (
        <div style={{ alignItems: 'center', display: 'flex', gap: 8, padding: 8 }}>
          <span>{bannerTextFor(status)}</span>
          <button type="button" onClick={handleReconnect}>
            Reconnect
          </button>
        </div>
      ) : null}
    </div>
  );
}
