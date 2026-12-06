/**
 * Session event stream client (#359, M24). One `EventSource` per mounted
 * conversation, seq-cursored: the stored backlog is read page by page first,
 * then the live stream opens with `?after=<lastSeq>`; every deliberate
 * reconnect carries the cursor (the server replays from there), frames are
 * de-duplicated by `seq` only, and a bounded exponential backoff runs behind
 * an injectable factory because happy-dom has no `EventSource`.
 *
 * Reconnect values are code constants, not config (the Terminal #152 rule):
 * 1 s base, doubling, 15 s cap, five attempts, and the attempt budget resets
 * only after a source stayed open 15 s — a socket must stay open to prove
 * stability. The browser's own retry is never relied on for the budget; a
 * browser auto-reconnect that wins a race carries `Last-Event-ID` and is
 * de-duplicated by `seq`.
 *
 * Privacy: frames are conversation content. A malformed frame is dropped
 * silently (never logged); ids and seq only, never text, never storage.
 */
import {
  isSessionEvent,
  type SessionEvent,
  type SessionEventsResponse,
} from '@agents-jukebox/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  listEvents,
  mapSessionError,
  SESSION_BACKLOG_PAGE_SIZE,
  sessionStreamUrl,
} from '../lib/sessionApi';

export type SessionStreamState = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'error';

export const STREAM_RECONNECT_BASE_MS = 1_000;
export const STREAM_RECONNECT_MAX_MS = 15_000;
export const STREAM_RECONNECT_MAX_ATTEMPTS = 5;
export const STREAM_STABLE_MS = STREAM_RECONNECT_MAX_MS;
export const SESSION_REVOKED_MESSAGE = 'Access to this conversation was removed.';

/** Structural seam: the browser `EventSource` in production, a fake in Vitest. */
export interface SessionStreamSource {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: 'revoked', listener: (event: MessageEvent<string>) => void): void;
  removeEventListener(type: 'revoked', listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}
export type SessionStreamFactory = (url: string) => SessionStreamSource;

/** The only `new EventSource` in the app. One cast at the browser boundary:
 *  the DOM's callback `this`-types do not line up with the structural seam. */
export const browserSessionStreamFactory: SessionStreamFactory = (url) =>
  new EventSource(url) as unknown as SessionStreamSource;

type StartOptions = { loadBacklog: boolean; resetAttempts: boolean };

export interface SessionStreamOptions {
  agentId: string;
  /** `undefined` = no session yet; the hook is inert. */
  sessionId: string | undefined;
  factory?: SessionStreamFactory;
}

export interface SessionStreamResult {
  /** Ordered, de-duplicated by `seq`. */
  events: SessionEvent[];
  state: SessionStreamState;
  /** Mapped copy when `state === 'error'`; `null` in every other state. */
  error: string | null;
  /** Stable; manual retry, resets the attempt budget. */
  reconnect: () => void;
}

function parseSessionFrame(raw: string): SessionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isSessionEvent(parsed) ? parsed : null;
}

function parseRevokedReason(raw: string): 'revoked' | 'shutdown' {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && 'reason' in parsed) {
      if (parsed.reason === 'shutdown') {
        return 'shutdown';
      }
    }
  } catch {
    // A malformed final frame is treated as a revocation, not a retry loop.
  }
  return 'revoked';
}

export function useSessionStream(options: SessionStreamOptions): SessionStreamResult {
  const { agentId, sessionId, factory = browserSessionStreamFactory } = options;
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [state, setState] = useState<SessionStreamState>(
    sessionId === undefined ? 'closed' : 'connecting',
  );
  const [error, setError] = useState<string | null>(null);
  const lastSeqRef = useRef(0);
  const reconnectRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (sessionId === undefined) {
      reconnectRef.current = null;
      lastSeqRef.current = 0;
      setEvents([]);
      setError(null);
      setState('closed');
      return;
    }

    let disposed = false;
    let generation = 0;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let stableTimer: ReturnType<typeof setTimeout> | null = null;
    let source: SessionStreamSource | null = null;
    let revokedListener: ((event: MessageEvent<string>) => void) | null = null;

    lastSeqRef.current = 0;
    setEvents([]);
    setError(null);
    setState('connecting');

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

    // Terminal's `detachAndClose`: null the handlers before we close the
    // source ourselves, so no owned callback can fire on it again.
    const closeSource = (): void => {
      const current = source;
      if (current === null) {
        return;
      }
      source = null;
      current.onopen = null;
      current.onmessage = null;
      current.onerror = null;
      if (revokedListener !== null) {
        current.removeEventListener('revoked', revokedListener);
        revokedListener = null;
      }
      current.close();
      clearStableTimer();
    };

    const appendEvents = (incoming: readonly SessionEvent[]): void => {
      let last = lastSeqRef.current;
      const fresh: SessionEvent[] = [];
      for (const event of [...incoming].sort((a, b) => a.seq - b.seq)) {
        if (event.seq > last) {
          fresh.push(event);
          last = event.seq;
        }
      }
      if (fresh.length === 0) {
        return;
      }
      lastSeqRef.current = last;
      setEvents((previous) => [...previous, ...fresh]);
    };

    const scheduleRetry = (isCurrent: () => boolean): void => {
      if (!isCurrent()) {
        return;
      }
      if (attempt < STREAM_RECONNECT_MAX_ATTEMPTS) {
        attempt += 1;
        setState('reconnecting');
        const delay = Math.min(
          STREAM_RECONNECT_BASE_MS * 2 ** (attempt - 1),
          STREAM_RECONNECT_MAX_MS,
        );
        clearRetryTimer();
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (isCurrent()) {
            start({ loadBacklog: false, resetAttempts: false });
          }
        }, delay);
      } else {
        setState('closed');
      }
    };

    const openSource = (isCurrent: () => boolean): void => {
      closeSource();
      const next = factory(
        sessionStreamUrl(
          agentId,
          sessionId,
          lastSeqRef.current > 0 ? lastSeqRef.current : undefined,
        ),
      );
      source = next;

      next.onopen = () => {
        if (!isCurrent()) {
          return;
        }
        setState('live');
        clearStableTimer();
        stableTimer = setTimeout(() => {
          stableTimer = null;
          // The #152 rule: a socket must stay open to prove stability, so a
          // drop after this window starts the schedule over.
          if (isCurrent() && source === next) {
            attempt = 0;
          }
        }, STREAM_STABLE_MS);
      };

      next.onmessage = (event) => {
        if (!isCurrent()) {
          return;
        }
        const parsed = parseSessionFrame(event.data);
        // A malformed frame is dropped silently — payloads are content.
        if (parsed !== null) {
          appendEvents([parsed]);
        }
      };

      next.onerror = () => {
        if (!isCurrent()) {
          return;
        }
        closeSource();
        scheduleRetry(isCurrent);
      };

      const onRevoked = (event: MessageEvent<string>): void => {
        if (!isCurrent()) {
          return;
        }
        const reason = parseRevokedReason(event.data);
        closeSource();
        if (reason === 'revoked') {
          setState('error');
          setError(SESSION_REVOKED_MESSAGE);
          return;
        }
        scheduleRetry(isCurrent);
      };
      revokedListener = onRevoked;
      next.addEventListener('revoked', onRevoked);
    };

    const start = (opts: StartOptions): void => {
      if (opts.resetAttempts) {
        attempt = 0;
      }
      clearRetryTimer();
      const myGeneration = ++generation;
      const isCurrent = (): boolean => !disposed && myGeneration === generation;

      void (async (): Promise<void> => {
        if (opts.loadBacklog) {
          let cursor: number | undefined = lastSeqRef.current > 0 ? lastSeqRef.current : undefined;
          for (;;) {
            let page: SessionEventsResponse;
            try {
              page = await listEvents(agentId, sessionId, cursor, SESSION_BACKLOG_PAGE_SIZE);
            } catch (err) {
              if (!isCurrent()) {
                return;
              }
              setError(mapSessionError(err));
              setState('error');
              return;
            }
            if (!isCurrent()) {
              return;
            }
            appendEvents(page.events);
            if (page.events.length < SESSION_BACKLOG_PAGE_SIZE) {
              break;
            }
            cursor = page.nextSeq;
          }
        }
        if (!isCurrent()) {
          return;
        }
        openSource(isCurrent);
      })();
    };

    const manualReconnect = (): void => {
      closeSource();
      clearRetryTimer();
      clearStableTimer();
      attempt = 0;
      setError(null);
      setState('connecting');
      start({ loadBacklog: true, resetAttempts: true });
    };
    reconnectRef.current = manualReconnect;

    start({ loadBacklog: true, resetAttempts: true });

    return () => {
      disposed = true;
      generation += 1;
      clearRetryTimer();
      clearStableTimer();
      closeSource();
      if (reconnectRef.current === manualReconnect) {
        reconnectRef.current = null;
      }
    };
  }, [agentId, sessionId, factory]);

  const reconnect = useCallback(() => {
    reconnectRef.current?.();
  }, []);

  return { events, state, error, reconnect };
}
