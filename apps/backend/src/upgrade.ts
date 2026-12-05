// #113 — the ONE raw `'upgrade'` listener. Before this module the listener
// lived in `term/term.ts` and destroyed every path that was not `/term/`;
// the proxied-app surface adds a second matched prefix, so the listener
// moved here and routes are handed to it as a table (one entry per
// surface: `/term/` from `term.ts`, `/apps/` from `apps/routes.ts`).
//
// The listener is outside Fastify: it installs the socket's `'error'`
// handler first (Node removes its own before emitting `'upgrade'`; an
// unhandled error here kills the process), parses the URL, percent-decodes
// the pathname fail-closed, refuses non-GET, matches the table in order and
// destroys an unknown prefix (once any upgrade listener exists, Node no
// longer destroys sockets it does not claim). Only a MATCHED route runs the
// shared Origin check — an unknown prefix must still be destroyed, never
// answered with a 403.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { checkUpgradeOrigin } from './auth/origin.js';
import type { AgentWithShares } from './db/index.js';

export interface UpgradeRoute {
  /** '/term/' | '/apps/' — the decoded pathname must start with it. */
  pathPrefix: string;
  handle(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, pathname: string): void;
}

// #152 — an authenticated upgrade waits at most this long for its fresh-row
// re-authorization read before answering a raw 503. Bounds this socket's
// admission only: the store call is not cancelled. While it waits for a pool
// client only the pool's own connection-acquire timeout (default 10 s)
// bounds it, and a query that got a client is bounded by the workload pool's
// `statement_timeout` (default 10 s) and client `query_timeout` (default
// 30 s) — `db/connection.ts` `createPool`.
export const AGENT_LOOKUP_TIMEOUT_MS = 5_000;

/** Status → reason phrase. 400 is #113's malformed client handshake (no
 *  `Sec-WebSocket-Key`/`Version`, or `Upgrade` not `websocket`), rejected
 *  before any upstream dial; 409 is new with #113 (`rejectUpgrade(409)` must
 *  not write `HTTP/1.1 409 undefined`); 502 is the proxied app's failed
 *  upstream handshake. */
export const REASON_PHRASES: Record<400 | 401 | 403 | 404 | 409 | 500 | 502 | 503, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

/** Raw HTTP rejection before the ws handshake completes — mirrors the `ws`
 * library's own `abortHandshake` pattern. Used so the browser never gets a
 * switched-protocol response for a request we are refusing; the ticket (and
 * any other auth detail) is never included in the body. */
export function rejectUpgrade(
  socket: Duplex,
  status: 400 | 401 | 403 | 404 | 409 | 500 | 502 | 503,
  code: string,
): void {
  // The peer may already be gone (FIN/RST); never write to a dead socket.
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code } });
  const response =
    `HTTP/1.1 ${status} ${REASON_PHRASES[status]}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  socket.once('finish', () => socket.destroy());
  socket.end(response);
}

export type UpgradeLookup<T = AgentWithShares> =
  | { kind: 'done'; found: T | undefined }
  | { kind: 'timeout' }
  | { kind: 'gone' };

/** #152 — settles once with the first of: the agent lookup resolving, the
 * AGENT_LOOKUP_TIMEOUT_MS deadline, or the raw socket closing. A lookup
 * rejection that wins is re-thrown (the caller's error log and raw 500).
 * Every losing settlement — including a late rejection — is observed and
 * absorbed here without logging, so it can neither act on the socket nor
 * surface as an unhandled rejection. The timer and the lookup-only
 * 'close' listener are retired on every path; the upgrade's own 'error'
 * listener is never touched. Does not cancel the store call. A peer FIN
 * alone is not observed (the upgrade socket is half-open and not yet
 * read), so a half-closed peer waits out the deadline. */
export function awaitUpgradeLookup<T>(
  socket: Duplex,
  lookup: Promise<T | undefined>,
): Promise<UpgradeLookup<T>> {
  return new Promise<UpgradeLookup<T>>((resolve, reject) => {
    let settled = false;
    // `settle` and `onClose` are only ever invoked asynchronously or after
    // every binding below is initialized.
    const timer = setTimeout(() => {
      settle(() => resolve({ kind: 'timeout' }));
    }, AGENT_LOOKUP_TIMEOUT_MS);
    const onClose = (): void => {
      settle(() => resolve({ kind: 'gone' }));
    };
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('close', onClose);
      finish();
    };
    socket.once('close', onClose);
    lookup.then(
      (found) => {
        settle(() => resolve({ kind: 'done', found }));
      },
      (err: unknown) => {
        settle(() => reject(err));
      },
    );
    // A socket destroyed before this ran may already have emitted 'close';
    // the store promise stays observed through the handlers attached above.
    if (socket.destroyed) {
      settle(() => resolve({ kind: 'gone' }));
    }
  });
}

/**
 * Installs the single `'upgrade'` listener. The listener closes over the
 * route table, so entries pushed after installation (each surface pushes its
 * own during registration) are visible at event time.
 */
export function installUpgradeDispatcher(
  app: FastifyInstance,
  routes: readonly UpgradeRoute[],
  opts: { allowedOrigin?: string },
): void {
  app.server.on('upgrade', (req, socket, head) => {
    // Node removes its own 'error' listener from the socket before emitting
    // 'upgrade'. Without one, a peer RST while we write a rejection (or at
    // any point before `ws` installs its own) is an unhandled 'error' event
    // that kills the process. Installed first so every path below — reject,
    // destroy, handoff to ws — is covered. Never rethrows; logs only the
    // error code (no request data).
    socket.on('error', (err: NodeJS.ErrnoException) => {
      app.log.debug({ code: err.code }, 'upgrade socket error');
      socket.destroy();
    });
    // Guard against an unparsable absolute-form request-target (e.g. a
    // malformed host like `http://[::1`): the WHATWG URL parser throws,
    // and this listener runs outside Fastify's error handling — an
    // uncaught throw here would crash the whole process.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    // Percent-decode defensively (mirrors plugin.ts's gate normalisation):
    // an undecodable pathname is kept raw, which still fails every
    // prefix check — never a bypass, only fail-closed.
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // keep raw pathname
    }
    if (req.method !== 'GET') {
      socket.destroy();
      return;
    }
    const route = routes.find((entry) => pathname.startsWith(entry.pathPrefix));
    if (route === undefined) {
      // Once any upgrade listener exists, Node no longer destroys sockets
      // it does not claim — an unknown upgrade would hang the client
      // (no response, no close) instead of being torn down.
      socket.destroy();
      return;
    }
    if (!checkUpgradeOrigin(req, opts.allowedOrigin)) {
      rejectUpgrade(socket, 403, 'origin_mismatch');
      return;
    }
    route.handle(req, socket, head, url, pathname);
  });
}
