/**
 * Terminal bridge client (#27, #74, #81) — xterm host over the `/term/…`
 * websocket. Two targets, discriminated by props: an agent terminal
 * (`agentId`/`label`, ticket minted through `getAgentTermTicket` →
 * `apiJson`, so a 401 also ends the SPA session via `auth:unauthorized`,
 * #82) and the legacy name-based sandbox terminal (`sandboxName`, ticket
 * minted through the unchanged plain `fetch(TERM_TICKET_PATH, …)` —
 * admin-only until 8.7, #83). Frame protocol: `docs/architecture/overview.md`
 * § Terminal frame protocol; constants and path builders from
 * `@agents-jukebox/shared` (`src/term.ts`).
 *
 * Reconnect state machine (#81, D9): a close without an in-band frame is
 * either terminal (not-running, not-found, protocol error, normal close)
 * or retryable (any other code — bridge restart, network death).
 * Retryable closes schedule an automatic reconnect with exponential
 * backoff (`RECONNECT_BASE_MS` doubling up to `RECONNECT_MAX_MS`, capped
 * at `RECONNECT_MAX_ATTEMPTS`); the attempt counter resets on the first
 * `output` frame of a socket — proof the attach actually worked, not just
 * that the handshake completed (a post-handshake 4409 loop would pass
 * `onopen` every time). Every retry mints a fresh ticket.
 *
 * Lifecycle hygiene: every `ws` handler starts with `isCurrent()` (a
 * per-`openSocket()` generation guard, needed because the ticket mint is
 * async — a Reconnect click while a previous mint is still in flight must
 * not let both calls create a socket); before the component closes a
 * socket itself (unmount, Reconnect, a fresh retry attempt superseding an
 * old one) its handlers are detached first, so a late `onclose` for a
 * socket the component itself closed can never overwrite the status set
 * by whatever superseded it.
 */
import {
  agentTermPath,
  TERM_CLOSE_AGENT_NOT_RUNNING,
  TERM_CLOSE_INVALID_FRAME,
  TERM_CLOSE_NOT_FOUND,
  TERM_TICKET_PATH,
  type TermTicketResponse,
} from '@agents-jukebox/shared';
import { Alert, AlertActionLink } from '@patternfly/react-core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { getAgentTermTicket } from '../lib/agentApi';
import { ApiError } from '../lib/api';

// The `sandboxName` arm (and every reference to it below) is deleted in
// 8.7 (#83) once the legacy name-based surface is removed.
export type TerminalProps =
  | { agentId: string; label: string; sandboxName?: never }
  | { sandboxName: string; agentId?: never; label?: never };

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 15_000;
export const RECONNECT_MAX_ATTEMPTS = 5;

type TerminalStatus =
  | { kind: 'reconnecting'; attempt: number }
  | { kind: 'not-running' }
  | { kind: 'exit'; code: number; reason?: string }
  | { kind: 'closed'; reason: string }
  | { kind: 'error'; message: string };

type BridgeFrame =
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number; reason?: string }
  | { type: 'closed'; reason: string }
  | { type: 'error'; code: string; message: string };

function bannerTextFor(status: TerminalStatus): string {
  switch (status.kind) {
    case 'reconnecting':
      return `Connection lost — reconnecting (attempt ${status.attempt} of ${RECONNECT_MAX_ATTEMPTS})…`;
    case 'not-running':
      return 'The agent is not running.';
    case 'exit': {
      const overflow = status.reason === 'stdin-overflow' ? ' (stdin overflow)' : '';
      return `Terminal exited with code ${status.code}${overflow}`;
    }
    case 'closed':
      return `Connection closed (${status.reason}) — session preserved in tmux`;
    case 'error':
      return `Terminal error: ${status.message}`;
  }
}

function alertVariantFor(status: TerminalStatus): 'info' | 'warning' | 'danger' {
  if (status.kind === 'not-running') return 'warning';
  if (status.kind === 'error') return 'danger';
  return 'info';
}

// Every variant except `reconnecting` (still retrying automatically) and
// `not-running` (no action helps until the agent is started elsewhere)
// offers a manual Reconnect.
function showsReconnect(status: TerminalStatus): boolean {
  return status.kind !== 'reconnecting' && status.kind !== 'not-running';
}

export function Terminal(props: TerminalProps) {
  const { agentId, label, sandboxName } = props;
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
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRetryTimer = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    // Detaches a socket's handlers before the component closes it itself
    // (as opposed to the socket closing on its own) — see header comment.
    const detachAndClose = (ws: WebSocket): void => {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.close();
    };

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
          // Proof the attach worked — resets the backoff counter even
          // across a socket that later drops abnormally.
          attempt = 0;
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

    // Generation guard (quality review L7, extended #81 D9): `openSocket`
    // is async (it awaits the ticket fetch before creating a WebSocket).
    // A Reconnect click, a retry timer firing, or any other `openSocket()`
    // call while a previous call's fetch is still in flight would
    // otherwise let more than one call create a socket, overwriting
    // `wsRef.current` and leaking the loser. Each call captures the
    // generation at start; every step after an `await` — including every
    // ws handler, which fires asynchronously on the browser's own
    // schedule — bails if a later call has already superseded it.
    let socketGeneration = 0;

    const scheduleRetry = (isCurrent: () => boolean): void => {
      if (!isCurrent()) {
        return;
      }
      if (attempt < RECONNECT_MAX_ATTEMPTS) {
        attempt += 1;
        setStatus({ kind: 'reconnecting', attempt });
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (isCurrent()) {
            openSocket();
          }
        }, delay);
      } else {
        setStatus({ kind: 'closed', reason: 'connection lost' });
      }
    };

    const openSocket = (): void => {
      clearRetryTimer();
      const myGeneration = ++socketGeneration;
      const isCurrent = (): boolean => !disposed && myGeneration === socketGeneration;

      void (async (): Promise<void> => {
        let ticket: string;
        if (agentId !== undefined) {
          try {
            const body = await getAgentTermTicket(agentId);
            ticket = body.ticket;
          } catch (err) {
            if (!isCurrent()) {
              return;
            }
            if (err instanceof ApiError) {
              if (err.status === 401) {
                setStatus({ kind: 'error', message: 'not signed in — reload to sign in' });
                return;
              }
              if (err.status === 404 && err.code === 'agent_not_found') {
                setStatus({
                  kind: 'error',
                  message: 'This agent does not exist, or it is not shared with you.',
                });
                return;
              }
              if (err.status === 409 && err.code === 'agent_not_running') {
                setStatus({ kind: 'not-running' });
                return;
              }
            }
            scheduleRetry(isCurrent);
            return;
          }
        } else {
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
              scheduleRetry(isCurrent);
              return;
            }
            const resBody = (await res.json()) as TermTicketResponse;
            ticket = resBody.ticket;
          } catch {
            scheduleRetry(isCurrent);
            return;
          }
        }
        if (!isCurrent()) {
          return;
        }

        let sawTerminalFrame = false;
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const path = agentId !== undefined ? agentTermPath(agentId) : `/term/${sandboxName}`;
        const url = new URL(`${protocol}://${window.location.host}${path}`);
        url.searchParams.set('ticket', ticket);
        const ws = new WebSocket(url);
        wsRef.current = ws;

        const onSocketOpen = (): void => {
          if (!isCurrent()) {
            return;
          }
          // The bridge attached at 0x0 (server default); re-deliver the fitted
          // geometry after every (re)attach by resetting the change tracker.
          lastCols = 0;
          lastRows = 0;
          fitAndSendGeometry();
        };
        const onSocketMessage = (event: MessageEvent): void => {
          if (!isCurrent()) {
            return;
          }
          const raw = String(event.data);
          sawTerminalFrame = handleBridgeFrame(raw);
        };
        const onSocketClose = (event: { code: number }): void => {
          if (!isCurrent()) {
            return;
          }
          if (sawTerminalFrame) {
            return;
          }
          const code = event.code;
          if (code === TERM_CLOSE_AGENT_NOT_RUNNING) {
            setStatus({ kind: 'not-running' });
            return;
          }
          if (code === TERM_CLOSE_NOT_FOUND) {
            setStatus({ kind: 'error', message: 'The agent sandbox was not found.' });
            return;
          }
          // 1009 = ws maxPayload (oversized frame) — same fixed message as
          // the in-band protocol-error close the backend sends for 4400.
          if (code === TERM_CLOSE_INVALID_FRAME || code === 1009) {
            setStatus({
              kind: 'error',
              message: 'The terminal connection was rejected (protocol error).',
            });
            return;
          }
          if (code === 1000) {
            setStatus({ kind: 'closed', reason: 'connection closed' });
            return;
          }
          // Abnormal close without an in-band frame (bridge restart, network
          // death) — retry automatically instead of leaving a dead terminal.
          scheduleRetry(isCurrent);
        };

        ws.onopen = onSocketOpen;
        ws.onmessage = onSocketMessage;
        ws.onclose = onSocketClose as (event: CloseEvent) => void;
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
      clearRetryTimer();
      observer.disconnect();
      const ws = wsRef.current;
      if (ws !== null) {
        detachAndClose(ws);
      }
      wsRef.current = null;
      term.dispose();
    };
    // Exactly one of agentId/sandboxName is defined for the lifetime of a
    // mounted instance (the discriminated props never switch kind without
    // a remount — callers key on id/name); either changing is a new target.
  }, [agentId, sandboxName]);

  const handleReconnect = (): void => {
    const previous = wsRef.current;
    if (previous !== null) {
      previous.onopen = null;
      previous.onmessage = null;
      previous.onclose = null;
      previous.close();
    }
    wsRef.current = null;
    setStatus(null);
    openSocketRef.current?.();
  };

  const terminalLabel = agentId !== undefined ? `agent ${label}` : `sandbox ${sandboxName}`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%' }}>
      <div
        ref={containerRef}
        role="application"
        aria-label={`Terminal for ${terminalLabel}`}
        style={{ flex: 1, minHeight: 0 }}
      />
      {status !== null ? (
        <Alert
          isInline
          variant={alertVariantFor(status)}
          title={bannerTextFor(status)}
          actionLinks={
            showsReconnect(status) ? (
              <AlertActionLink onClick={handleReconnect}>Reconnect</AlertActionLink>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}
