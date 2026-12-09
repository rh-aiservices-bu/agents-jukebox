// Session event bus (#355, M23; ADR-016 § Decision D7). Two instances behind
// one interface:
//
// - `createSessionBus()` — the in-process Map used by every DB-free test and
//   by a single replica. `publish` is synchronous and fire-and-forget: a
//   listener failure must never throw into #353's frame handler (each
//   listener runs inside its own try/catch).
// - `createPostgresSessionBus()` — #271 (28.2): the console may run more than
//   one replica, so an event stored on pod A must reach a stream attached to
//   pod B. `publish` delivers locally (no round trip for the publishing pod's
//   own streams) and notifies `jukebox_session_events` with the session id and
//   seq; every other pod LISTENs, loads that one row and delivers it. Nothing
//   but ids and numbers rides the notification; a lost one is repaired by the
//   stream's backlog read (stream.ts subscribes before reading the backlog and
//   de-duplicates by seq).
//
// Invariant 9: events travel through here unlogged. Nothing in this module
// may log an event, its payload or its text — ids, seqs and channels only.

import type { SessionEvent } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import { createNotifier, createPgListeners, NOTIFY_CHANNELS } from '../db/notify.js';

export interface SessionBus {
  publish(sessionId: string, event: SessionEvent): void;
  subscribe(sessionId: string, listener: (event: SessionEvent) => void): () => void;
}

export interface SessionEventReader {
  /** The stored event at `(sessionId, seq)`, or undefined when it is gone
   *  (retention) or never landed in this schema. */
  getEvent(sessionId: string, seq: number): Promise<SessionEvent | undefined>;
}

export interface PostgresSessionBus extends SessionBus {
  /** Resolves once the pod is subscribed to `jukebox_session_events` (or
   *  immediately when another owner LISTENs for it, `ownListener: false`). */
  ready: Promise<void>;
  /** The `jukebox_session_events` payload handler. Exposed for the shared
   *  listener set (#271): the pod runs ONE LISTEN connection for all three
   *  channels, so app.ts dispatches this channel here. */
  handleNotice(payload: string): void;
  /** Deliver an event the receiver already loaded (the notification path).
   *  Exposed for tests; the listener uses it internally. */
  deliver(sessionId: string, event: SessionEvent): void;
  /** Stop listening and destroy the dedicated connection. Idempotent. */
  close(): Promise<void>;
}

type Listener = (event: SessionEvent) => void;

/** The map-and-notify core both instances share. */
function createDelivery(): {
  deliver(sessionId: string, event: SessionEvent): void;
  subscribe(sessionId: string, listener: Listener): () => void;
} {
  const listeners = new Map<string, Set<Listener>>();
  return {
    deliver(sessionId, event) {
      const set = listeners.get(sessionId);
      if (set === undefined) return;
      // Snapshot: a listener may unsubscribe itself while this loop runs.
      for (const listener of [...set]) {
        try {
          listener(event);
        } catch {
          // A stream listener owns its own teardown; a bug there must not
          // become the channel's (or the message route's) failure.
        }
      }
    },
    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = listeners.get(sessionId);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(sessionId);
      };
    },
  };
}

export function createSessionBus(): SessionBus {
  const delivery = createDelivery();
  return {
    publish(sessionId, event) {
      delivery.deliver(sessionId, event);
    },
    subscribe: delivery.subscribe,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POD_ID = /^[0-9a-f]{16}$/;
const MAX_SEQ = 2_147_483_647;

/** `<sessionId>:<seq>:<podId>` — ids and a number, nothing else. */
export function encodeSessionEventNotice(sessionId: string, seq: number, podId: string): string {
  return `${sessionId}:${seq}:${podId}`;
}

export function parseSessionEventNotice(
  payload: string,
): { sessionId: string; seq: number; podId: string } | undefined {
  const parts = payload.split(':');
  if (parts.length !== 3) return undefined;
  const [sessionId, rawSeq, podId] = parts as [string, string, string];
  if (!UUID.test(sessionId) || !POD_ID.test(podId)) return undefined;
  const seq = Number(rawSeq);
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_SEQ) return undefined;
  return { sessionId, seq, podId };
}

export interface PostgresSessionBusDeps {
  pool: Pool;
  reader: SessionEventReader;
  log: Pick<FastifyBaseLogger, 'warn' | 'info'>;
  /** Test seam: first reconnect delay. */
  retryMs?: number;
  /** #271 — false when the caller owns the pod's single LISTEN connection
   *  (app.ts dispatches `handleNotice` from it). Default true: a standalone
   *  bus subscribes itself. */
  ownListener?: boolean;
}

/**
 * #271 — the cross-pod bus. One dedicated LISTEN connection for the pod; the
 * publishing pod's own streams see an event synchronously (no round trip),
 * and the pod id in the notice stops this pod from re-reading its own write.
 * Reads for a session are serialized so an older seq is never delivered
 * after a newer one.
 */
export function createPostgresSessionBus(deps: PostgresSessionBusDeps): PostgresSessionBus {
  const delivery = createDelivery();
  const notifier = createNotifier(deps.pool, deps.log);
  const podId = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join(
    '',
  );
  // Per-session serialization of the notification reads (#271): two notices
  // may be processed concurrently, and the store read has no order guarantee.
  const chains = new Map<string, Promise<void>>();

  function deliverFromStore(sessionId: string, seq: number): void {
    const previous = chains.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const event = await deps.reader.getEvent(sessionId, seq);
        if (event !== undefined) delivery.deliver(sessionId, event);
      })
      .catch(() => {
        // A read failure or a vanished row: the stream's backlog read owns
        // the repair, so this must not poison the chain.
        deps.log.warn({ sessionId, seq }, 'cross-pod session event read failed');
      })
      .finally(() => {
        if (chains.get(sessionId) === next) chains.delete(sessionId);
      });
    chains.set(sessionId, next);
  }

  const handleNotice = (payload: string): void => {
    const notice = parseSessionEventNotice(payload);
    if (notice === undefined || notice.podId === podId) return;
    deliverFromStore(notice.sessionId, notice.seq);
  };
  const ownListener = deps.ownListener !== false;
  let listeners: ReturnType<typeof createPgListeners> | undefined;
  if (ownListener) {
    const handlers: Parameters<typeof createPgListeners>[0]['handlers'] = {};
    handlers[NOTIFY_CHANNELS.sessionEvents] = handleNotice;
    listeners = createPgListeners({
      pool: deps.pool,
      log: deps.log,
      retryMs: deps.retryMs,
      handlers,
    });
  }

  return {
    publish(sessionId, event) {
      // Local first: the publishing pod's own streams must not wait for the
      // notification round trip. Then tell the other pods.
      delivery.deliver(sessionId, event);
      notifier.notify(
        NOTIFY_CHANNELS.sessionEvents,
        encodeSessionEventNotice(sessionId, event.seq, podId),
      );
    },
    subscribe: delivery.subscribe,
    deliver: delivery.deliver,
    handleNotice,
    ready: listeners?.ready ?? Promise.resolve(),
    async close() {
      await listeners?.close();
      chains.clear();
    },
  };
}
