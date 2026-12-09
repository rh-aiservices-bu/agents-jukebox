/**
 * Terminal bridge client (#27, #74, #81) — xterm host over the
 * `/term/:agentId` websocket for one agent (`agentId`/`label`). The ticket
 * is minted through `getAgentTermTicket` → `apiJson`, so a 401 also ends
 * the SPA session via `auth:unauthorized` (#82). Frame protocol:
 * `docs/architecture/overview.md` § Terminal frame protocol; constants and
 * path builders from `@agents-jukebox/shared` (`src/term.ts`).
 *
 * Reconnect state machine (#81, D9): a close without an in-band frame is
 * either terminal (not-running, not-found, revoked (#150), protocol error,
 * normal close) or retryable (any other code — bridge restart, network
 * death).
 * Retryable closes schedule an automatic reconnect with exponential
 * backoff (`RECONNECT_BASE_MS` doubling up to `RECONNECT_MAX_MS`, capped
 * at `RECONNECT_MAX_ATTEMPTS`); the attempt counter resets only once a
 * socket has stayed open `RECONNECT_STABLE_MS` (15 s) without
 * interruption, measured from its own `open` — neither a completed
 * handshake nor a redraw proves the bridge is healthy (#152: an attach
 * that redraws and then drops would otherwise retry forever) — and on a
 * manual Reconnect click, so a fresh abnormal drop right after one does
 * not inherit the exhausted budget of the automatic retries that preceded
 * it. Every retry mints a fresh ticket.
 * The displayed banner is a separate concern from that budget: the first
 * output frame of the current generation clears a `reconnecting` banner
 * (#159), because output proves the attach is usable, while the attempt
 * counter still resets only on the 15 s `RECONNECT_STABLE_MS` window — a
 * redraw never proves the bridge is *stable* (#152).
 *
 * Lifecycle hygiene: every `ws` handler starts with `isCurrent()` (a
 * per-`openSocket()` generation guard, needed because the ticket mint is
 * async — a Reconnect click while a previous mint is still in flight must
 * not let both calls create a socket); before the component closes a
 * socket itself (unmount, Reconnect, a fresh retry attempt superseding an
 * old one) its handlers are detached first, so a late `onclose` for a
 * socket the component itself closed can never overwrite the status set
 * by whatever superseded it. The stability timer (`stableTimer`) belongs
 * to the current generation and is cleared on that socket's close, on a
 * new `openSocket()` and on unmount.
 * Presentation (#205): the Herdr font stack (`HERDR_FONT_FAMILY`, JetBrains
 * Mono primary — see `src/assets/fonts/fonts.css`) drives xterm's cell
 * metrics. xterm measures at `open()` and re-measures only when the
 * `fontFamily`/`fontSize` options actually change (or on resize/DPR
 * change) — `refresh()` repaints with cached dimensions — so once the two
 * metric faces are loaded (`document.fonts.load`) the option is toggled
 * and restored to re-reach the measurement, followed by a re-fit so the
 * bridge receives corrected geometry. The OSC 0/2 pane title is forwarded
 * through the optional `onTitleChange` prop (the Agent page's Terminal tab
 * header consumes it; the parent sanitizes).
 * Presentation (#260): the palette is an xterm `ITheme` resolved from
 * PatternFly tokens for the applied theme class (ADR-013 — no colour
 * literals); a theme flip writes `term.options.theme` in place, so the
 * emulator and its scrollback are never recreated.
 */
import {
  agentTermPath,
  TERM_CLOSE_AGENT_NOT_RUNNING,
  TERM_CLOSE_INVALID_FRAME,
  TERM_CLOSE_NOT_FOUND,
  TERM_CLOSE_REVOKED,
} from '@agents-jukebox/shared';
import { Alert, AlertActionLink } from '@patternfly/react-core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  AGENT_NOT_RUNNING_MESSAGE,
  getAgentTermTicket,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import { useEffect, useRef, useState } from 'react';
import { readTerminalTheme, useAppTheme } from '../lib/theme';

export type TerminalProps = {
  agentId: string;
  label: string;
  /** OSC 0/2 pane title (#205) — fired with the raw title; the parent
   *  sanitizes and renders it in the Agent page's Terminal tab header. */
  onTitleChange?: (title: string) => void;
};

// DECIDED (issue #205, 2026-11-06): JetBrains Mono primary, Geist Mono
// fallback — the `@font-face` order in `src/assets/fonts/fonts.css` must
// match; `monospace` is the generic resilience fallback. Exported for the
// re-measure toggle in the mount effect below (`'monospace'` ←→ this) and
// asserted literally in `Terminal.test.tsx`.
export const HERDR_FONT_FAMILY = "'JetBrains Mono', 'Geist Mono', 'Symbols Nerd Font', monospace";

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 15_000;
export const RECONNECT_MAX_ATTEMPTS = 5;
// #152 — a socket must stay open this long (uninterrupted, from its own
// `open`) before a later abnormal drop starts the schedule over; output,
// redraws, resizes and keystrokes never count. Equal to the longest
// backoff step: a bridge that cannot hold a connection that long is unstable.
const RECONNECT_STABLE_MS = RECONNECT_MAX_MS;

// #150 — the mint-time 404 keeps the generic copy: a stranger, an unknown id
// and an agent unshared since the mint all answer the same raw
// `404 agent_not_found`, so that path cannot tell them apart.
const NOT_SHARED_MESSAGE = 'This agent does not exist, or it is not shared with you.';

// #225 — the live 4403 close does tell them apart: it is sent only to a
// principal that had access a moment ago. The frame carries no reason (a
// share replacement and an agent deletion look identical from here), so one
// sentence covers both. Exported for the tests, like `HERDR_FONT_FAMILY`.
export const ACCESS_REMOVED_MESSAGE =
  'Your access to this agent was removed — it was unshared from you or deleted.';

type TerminalStatus =
  | { kind: 'reconnecting'; attempt: number }
  | { kind: 'not-running' }
  | { kind: 'exit'; code: number; reason?: string }
  | { kind: 'closed'; reason: string }
  | { kind: 'revoked' }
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
      return AGENT_NOT_RUNNING_MESSAGE;
    case 'exit': {
      const overflow = status.reason === 'stdin-overflow' ? ' (stdin overflow)' : '';
      return `Terminal exited with code ${status.code}${overflow}`;
    }
    case 'closed':
      // The give-up case ("connection lost" after the retry budget runs
      // out) gets its own text: after five failed attempts the session's
      // survival in tmux is unverifiable (the pod may be gone), unlike a
      // deliberate idle/detach close, where it is.
      return status.reason === 'connection lost'
        ? 'Connection lost after repeated reconnect attempts.'
        : `Connection closed (${status.reason}) — session preserved in tmux`;
    case 'revoked':
      return ACCESS_REMOVED_MESSAGE;
    case 'error':
      return `Terminal error: ${status.message}`;
  }
}

function alertVariantFor(status: TerminalStatus): 'info' | 'warning' | 'danger' {
  if (status.kind === 'not-running' || status.kind === 'revoked') return 'warning';
  if (status.kind === 'error') return 'danger';
  return 'info';
}

// Every variant except the automatic-retry state (`reconnecting`) and
// `revoked` (the access is gone — a fresh mint answers the raw 404 and would
// swap the notice for the generic copy) offers a manual Reconnect — including
// `not-running`: the bridge's own `statusOf` can see a transient non-`running`
// projection while the page's 5 s poll still reports `running` and keeps the
// tab mounted, so a manual retry is the only recovery short of a page reload
// (security review, STREAM/UI low).
function showsReconnect(status: TerminalStatus): boolean {
  return status.kind !== 'reconnecting' && status.kind !== 'revoked';
}

export function Terminal(props: TerminalProps) {
  const { agentId, label } = props;
  // The effect below runs once per agentId; a ref forwards the latest
  // `onTitleChange` prop into its handler so a parent re-render never
  // rewires the xterm listener.
  const propsRef = useRef(props);
  propsRef.current = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XtermTerminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const openSocketRef = useRef<((opts?: { resetAttempts?: boolean }) => void) | null>(null);
  const detachAndCloseRef = useRef<((ws: WebSocket) => void) | null>(null);
  const [status, setStatus] = useState<TerminalStatus | null>(null);
  const theme = useAppTheme();

  // #260 — a flip re-reads the PF tokens and rewrites `options.theme` in
  // place (the emulator, scrollback and socket are never recreated).
  // Declared before the mount effect so the mount pass is a no-op
  // (`termRef.current` is still `null`) and the constructor theme is the
  // only initial write.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `theme` is the re-read trigger, not read in the body — the tokens come from the class `useTheme` already applied (ADR-013); exemplar AgentConfigTab.tsx:120.
  useEffect(() => {
    const term = termRef.current;
    if (term === null) {
      return;
    }
    term.options = { theme: readTerminalTheme() };
  }, [theme]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    let disposed = false;
    // #205 — Herdr font stack (DECIDED: JetBrains Mono primary). No
    // `allowProposedApi`, no renderer/ligature addon (12.6 constraints).
    // #260 — the palette is resolved here, after the layout-effect class
    // application, and re-applied in place on a flip.
    const term = new XtermTerminal({
      fontFamily: HERDR_FONT_FAMILY,
      theme: readTerminalTheme(),
    });
    termRef.current = term;
    term.open(container);
    const fit = new FitAddon();
    term.loadAddon(fit);
    fit.fit();

    // #205 — OSC 0/2 pane title: forward to the parent (raw; the parent
    // sanitizes before rendering) and dispose with the effect's cleanup.
    const titleSubscription = term.onTitleChange((title) => {
      propsRef.current.onTitleChange?.(title);
    });

    let lastCols = 0;
    let lastRows = 0;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let stableTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRetryTimer = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const clearStableTimer = (): void => {
      if (stableTimer !== null) {
        clearTimeout(stableTimer);
        stableTimer = null;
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
    detachAndCloseRef.current = detachAndClose;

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
    // Font-load hazard: xterm measures cell metrics at `open()` and only
    // re-measures when a size-affecting option actually changes —
    // verified in the pinned @xterm/xterm 6.0.0 bundle: `refresh()`
    // repaints with cached dimensions, `document.fonts` has zero
    // references, and the only reachable re-measure paths are a
    // `resize()` that changes cols/rows (`_afterResize`), a device-pixel
    // -ratio change, and the `fontFamily`/`fontSize` option listeners
    // (`onMultipleOptionChange` → `CharSizeService.measure()`, whose
    // setter fires only when the value differs). So load the two metric
    // faces explicitly (fonts.css uses `font-display: block`, so each
    // `load` resolves as soon as the woff2 bytes land) and, once both
    // are in, toggle the option to the generic fallback and back — each
    // value-changing write re-reaches the measurement — then re-fit so
    // the bridge receives corrected geometry. `document.fonts` is always
    // present in browsers; the optional chain keeps non-browser test
    // environments (happy-dom) from throwing.
    const metricFaces = ['16px JetBrains Mono', '16px Geist Mono'].map((face) =>
      document.fonts?.load(face),
    );
    void Promise.all(metricFaces)
      .then((loaded) => {
        if (disposed || loaded.some((faces) => faces === undefined)) {
          return;
        }
        term.options = { fontFamily: 'monospace' };
        term.options = { fontFamily: HERDR_FONT_FAMILY };
        fitAndSendGeometry();
      })
      .catch((err: unknown) => {
        // A rejected load (aborted load, or a syntactically invalid
        // shorthand after a future edit) is an accepted degradation: the
        // pane keeps the fallback metrics measured at `open()` until the
        // next resize. Never silent — log it.
        console.warn('#205 webfont load failed; keeping fallback cell metrics', err);
      });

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
          // #159 — the first output frame of the current generation proves a
          // usable attach, so a stale automatic-retry banner must not outlive
          // it. Functional update: it clears only `reconnecting` and can never
          // overwrite a newer exit/closed/error state; the generation guard in
          // `onSocketMessage` already drops a superseded socket's frames.
          // Display only — the retry budget still resets only on the 15 s
          // window (#152).
          setStatus((prev) => (prev?.kind === 'reconnecting' ? null : prev));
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

    const openSocket = (opts?: { resetAttempts?: boolean }): void => {
      if (opts?.resetAttempts) {
        // Manual Reconnect (D9): start the backoff schedule over, so a
        // fresh abnormal drop right after the click gets a 1 s retry
        // instead of immediately exhausting the attempt budget the five
        // earlier automatic retries already spent (security review M1).
        attempt = 0;
      }
      clearRetryTimer();
      clearStableTimer();
      const myGeneration = ++socketGeneration;
      const isCurrent = (): boolean => !disposed && myGeneration === socketGeneration;

      void (async (): Promise<void> => {
        let ticket: string;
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
                message: NOT_SHARED_MESSAGE,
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
        if (!isCurrent()) {
          return;
        }

        let sawTerminalFrame = false;
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const path = agentTermPath(agentId);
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
          clearStableTimer();
          stableTimer = setTimeout(() => {
            stableTimer = null;
            if (isCurrent() && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
              attempt = 0;
            }
          }, RECONNECT_STABLE_MS);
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
          clearStableTimer();
          const code = event.code;
          // #150/#225 — the close code is the whole frame here: contract
          // violation, not a protocol error, so it must not fall through to
          // the automatic-retry fallback below. Checked before the
          // `sawTerminalFrame` early return (which only exit/closed/error
          // frames set — output never does) so the status is decided by the
          // code on any socket. 4403 means the caller's access was removed
          // while it was attached — a share replacement or an agent deletion;
          // the frame carries no reason, so one sentence covers both. No
          // automatic retry and no manual Reconnect: a fresh mint answers the
          // raw 404 above and would replace this notice with the generic
          // copy. The mint-time 404 itself keeps that generic copy — it
          // cannot tell an unknown id from an unshared one.
          if (code === TERM_CLOSE_REVOKED) {
            setStatus({ kind: 'revoked' });
            return;
          }
          if (sawTerminalFrame) {
            return;
          }
          if (code === TERM_CLOSE_AGENT_NOT_RUNNING) {
            setStatus({ kind: 'not-running' });
            return;
          }
          if (code === TERM_CLOSE_NOT_FOUND) {
            // The backend closes 4404 only when the gateway reports the
            // sandbox missing after the handshake (e.g. stop/remove
            // racing the attach); an agent that no longer exists or is no
            // longer shared is instead a raw 404 at upgrade, surfaced
            // through the mint retry path above.
            setStatus({ kind: 'error', message: 'The sandbox was not found.' });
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
      clearStableTimer();
      observer.disconnect();
      const ws = wsRef.current;
      if (ws !== null) {
        detachAndClose(ws);
      }
      wsRef.current = null;
      // #205 — stop the OSC 0/2 listener before the terminal itself.
      titleSubscription.dispose();
      term.dispose();
      termRef.current = null;
    };
    // A different agent id is a new target.
  }, [agentId]);

  const handleReconnect = (): void => {
    const previous = wsRef.current;
    if (previous !== null) {
      detachAndCloseRef.current?.(previous);
    }
    wsRef.current = null;
    setStatus(null);
    openSocketRef.current?.({ resetAttempts: true });
  };

  const terminalLabel = `agent ${label}`;

  return (
    // #189 — the pane's geometry as PF utilities, not inline styles
    // (ADR-013): a full-size column whose xterm host takes the free space
    // (`pf-v6-u-min-height` is PF's `min-height: 0`, so the host never grows
    // past the pane).
    <div className="pf-v6-u-display-flex pf-v6-u-flex-direction-column pf-v6-u-h-100 pf-v6-u-w-100">
      <div
        ref={containerRef}
        role="application"
        aria-label={`Terminal for ${terminalLabel}`}
        className="pf-v6-u-flex-1 pf-v6-u-min-height"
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
