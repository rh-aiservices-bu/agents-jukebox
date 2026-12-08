// Cross-pod notifications (#271, M28 28.2) — the PostgreSQL LISTEN/NOTIFY
// plumbing the console uses once it runs more than one replica.
//
// One rule keeps invariant 9 safe here: a payload carries ids and numbers
// only (a session id and seq, an agent id). A frame body, prompt text or
// credential never rides a notification; the receiver reads the row it
// names. Notification loss is never fatal — every receiver also reads its
// backlog or polls, so `notify` is fire-and-forget and a failure is logged
// without the id.
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, PoolClient } from 'pg';

/** The three cross-pod channels. Names are ours, never user input, so they
 *  can be interpolated into `LISTEN` (PostgreSQL has no bind parameters
 *  for it). */
export const NOTIFY_CHANNELS = {
  sessionEvents: 'jukebox_session_events',
  channel: 'jukebox_channel',
  access: 'jukebox_access',
} as const;

export type NotifyChannel = (typeof NOTIFY_CHANNELS)[keyof typeof NOTIFY_CHANNELS];

export interface Notifier {
  /** Fire-and-forget. A failed notification is logged (channel only) and
   *  repaired by the receiver's backlog read or poll; it never throws into
   *  the caller's write path. */
  notify(channel: NotifyChannel, payload: string): void;
}

export function createNotifier(
  pool: Pick<Pool, 'query'>,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Notifier {
  return {
    notify(channel, payload) {
      pool.query('SELECT pg_notify($1, $2)', [channel, payload]).catch(() => {
        log.warn({ channel }, 'cross-pod notification failed; the receiver will read its backlog');
      });
    },
  };
}

export interface PgListeners {
  /** Resolves once the connection is subscribed (a test seam; production
   *  never waits — a notice published before the subscription is repaired
   *  by the receiver's backlog or poll). Also settles on close. */
  ready: Promise<void>;
  /** Stops listening and destroys the dedicated connection. Idempotent. */
  close(): Promise<void>;
}

export interface PgListenersDeps {
  pool: Pool;
  /** Handlers by channel; a channel absent here is still subscribed (so a
   *  later handler addition needs no reconnect) but its payloads are
   *  dropped. A handler must not throw; a throw is logged and dropped. */
  handlers: Partial<Record<NotifyChannel, (payload: string) => void>>;
  log: Pick<FastifyBaseLogger, 'warn' | 'info'>;
  /** First reconnect delay; doubles to 30 s. Test seam. */
  retryMs?: number;
}

/**
 * One dedicated pooled connection per listener set: `LISTEN` on every
 * channel and dispatch by channel name. A dropped connection reconnects
 * with a full resubscribe and a capped backoff — a missed notification is
 * repaired by the receiver's own backlog read (session streams) or poll
 * (channel frames, revocation), never by delivery guarantees.
 *
 * `close()` destroys the connection rather than returning it to the pool: a
 * released client keeps its subscriptions, which would leak them into the
 * next user of that connection.
 */
export function createPgListeners(deps: PgListenersDeps): PgListeners {
  const channels = Object.values(NOTIFY_CHANNELS);
  const baseRetry = deps.retryMs ?? 1_000;
  let retryMs = baseRetry;
  let closed = false;
  let client: PoolClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  let reconnectScheduled = false;
  let destroyCurrent: (() => void) | undefined;
  let markReady: () => void = () => {};
  const readyDone = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  function scheduleReconnect(): void {
    // One pending reconnect per listener set: the 'end' handler and the
    // subscribe-failure catch can both fire for one connection.
    if (closed || reconnectScheduled) return;
    reconnectScheduled = true;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, 30_000);
    timer = setTimeout(() => {
      timer = undefined;
      reconnectScheduled = false;
      void connect();
    }, delay);
    timer.unref();
  }

  async function connect(): Promise<void> {
    if (closed) return;
    let next: PoolClient;
    try {
      next = await deps.pool.connect();
    } catch {
      deps.log.warn('cross-pod listener could not connect; retrying');
      scheduleReconnect();
      return;
    }
    if (closed) {
      next.release(true);
      return;
    }
    client = next;
    let released = false;
    const destroy = (): void => {
      if (released) return;
      released = true;
      try {
        next.release(true);
      } catch {
        // Already destroyed.
      }
    };
    destroyCurrent = destroy;
    next.on('notification', (message) => {
      const handler = deps.handlers[message.channel as NotifyChannel];
      if (handler === undefined || message.payload === undefined) return;
      try {
        handler(message.payload);
      } catch {
        // A handler bug must not kill the listener: the missed signal is
        // repaired by the polling safety net.
        deps.log.warn({ channel: message.channel }, 'cross-pod handler failed');
      }
    });
    next.on('error', () => {
      // 'end' follows; reconnect there.
    });
    next.on('end', () => {
      if (client === next) client = undefined;
      // A server-closed connection is dead: destroy its pool slot so the
      // pool does not keep counting a client it will never hand out.
      destroy();
      if (closed) return;
      deps.log.warn('cross-pod listener connection ended; reconnecting');
      scheduleReconnect();
    });
    try {
      for (const channel of channels) {
        await next.query(`LISTEN ${channel}`);
      }
      retryMs = baseRetry;
      deps.log.info({ channels }, 'cross-pod listener connected');
      markReady();
    } catch {
      deps.log.warn('cross-pod listener could not subscribe; retrying');
      destroy();
      if (client === next) client = undefined;
      destroyCurrent = undefined;
      scheduleReconnect();
    }
  }

  void connect();

  return {
    ready: readyDone,
    async close() {
      if (closed) return;
      closed = true;
      markReady();
      if (timer !== undefined) clearTimeout(timer);
      // The one teardown path: the same guard the 'end' handler uses. When a
      // client was checked out, destroyCurrent owns the single release.
      if (destroyCurrent !== undefined) {
        destroyCurrent();
        destroyCurrent = undefined;
      } else {
        const current = client;
        client = undefined;
        current?.release(true);
      }
      client = undefined;
    },
  };
}
