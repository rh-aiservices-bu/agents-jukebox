/**
 * Terminal bridge: browser websocket → gRPC exec stream (S3 transport boundary).
 *
 * The backend proxies the OpenShell gateway's gRPC exec stream over a plain
 * websocket at /term/<sandbox>. There is no browser-facing RPC surface beyond
 * this one websocket; xterm.js on the frontend speaks the frame protocol
 * defined in the issue spec (Decision 2026-10-13, OQ-5).
 *
 * tmux layout: each sandbox gets a socket-named tmux server
 * (`tmux -L jukebox-<name> -f /dev/null`). The bridge idempotently bootstraps
 * a detached session on connect (durable setsid daemonization — S3) and then
 * attaches to it, so the PTY outlives any single websocket connection. For a
 * worker sandbox (`<harness>-<repo>`) the bootstrap starts the harness CLI
 * inside that session (#69, bootstrap.ts); on exit the pane drops to a login
 * shell. Stop deletes the pod, so the next attach after Start re-bootstraps
 * a fresh harness session (no cross-Stop continuity yet).
 *
 * NOTE (#26): the per-create filesystem policy MUST include `/dev/pts` for
 * tmux PTY allocation — Step-0 re-run root cause: under the default
 * discovered policy `posix_openpt`/`openpty` is denied and tmux's
 * socket/session creation fails. The policy field itself belongs to #26;
 * this file only documents the dependency.
 *
 * Fastify 5.12.5 exposes no websocket/upgrade hook (hooks.d.ts lists no
 * 'upgrade' key), so the upgrade is handled on the underlying http.Server via
 * `app.server.on('upgrade', ...)` with a noServer-mode `WebSocketServer`.
 */

import type { Duplex } from 'node:stream';
import type { TermTicketResponse } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { type WebSocket, WebSocketServer } from 'ws';
import type { TicketStore } from '../auth/tickets.js';
import type { BackendConfig } from '../config.js';
import {
  errorCode,
  type GatewayClient,
  type TermSessionControl,
  type TermStreamEvent,
} from '../gateway/client.js';
import { attachCommand, bootstrapRecipe, nameSocket } from './bootstrap.js';

export interface TermDeps {
  gateway: GatewayClient;
  config: BackendConfig;
  app: FastifyInstance;
  tickets?: TicketStore;
  allowedOrigin?: string;
}

const TMUX_NO_SERVER_EXIT = 1;
const STDIN_OVERFLOW_EXIT = 74;
const OUTPUT_BACKPRESSURE_BYTES = 1_048_576;
// Poll cadence while the socket is backpressured (bufferedAmount ≥ 1 MiB).
const OUTPUT_BACKPRESSURE_INTERVAL_MS = 5;
const GEOMETRY_MAX = 500;
const CLOSE_INVALID_FRAME = 4400;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_EXEC_ERROR = 1011;
const CLOSE_NORMAL = 1000;

const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
const NAME_MAX_LENGTH = 63;

const ERROR_MESSAGES: Record<string, string> = {
  not_found: 'sandbox not found',
  canceled: 'terminal session canceled',
  io: 'terminal session input is closed',
  rpc: 'terminal exec failed',
};

function fixedErrorMessage(code: string | null): string {
  if (code === null) return ERROR_MESSAGES.rpc ?? 'terminal exec failed';
  return ERROR_MESSAGES[code] ?? ERROR_MESSAGES.rpc ?? 'terminal exec failed';
}

interface DrainResult {
  exitCode: number | null;
  stdout: string;
}

async function drainExecStream(
  gateway: GatewayClient,
  sandboxName: string,
  command: string[],
): Promise<DrainResult> {
  let exitCode: number | null = null;
  const parts: string[] = [];
  for await (const event of gateway.execStream(sandboxName, command)) {
    if ('type' in event) {
      exitCode = event.exitCode;
    } else if (event.stream === 'stdout') {
      parts.push(event.data.toString('utf8'));
    }
  }
  return { exitCode, stdout: parts.join('') };
}

function isExitEvent(event: TermStreamEvent): event is { type: 'exit'; exitCode: number } {
  return 'type' in event;
}

function parseGeometryParam(raw: string | null): number {
  if (raw === null) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > GEOMETRY_MAX) return 0;
  return value;
}

// setTimeout resolve requires executor form; Promise.withResolvers is
// untyped under the project's ES2022 lib (lib.es2022 has no es2024.promise).
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

// @types/ws delivers WebSocket.RawData (Buffer | ArrayBuffer | Buffer[]);
// normalize to a single Buffer for the frame protocol.
function toFrameBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Raw HTTP rejection before the ws handshake completes — mirrors the `ws`
 * library's own `abortHandshake` pattern. Used for 401/403 so the browser
 * never gets a switched-protocol response for a request we are refusing;
 * the ticket (and any other auth detail) is never included in the body. */
function rejectUpgrade(socket: Duplex, status: number, code: string): void {
  // The peer may already be gone (FIN/RST); never write to a dead socket.
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code } });
  const reason = status === 401 ? 'Unauthorized' : 'Forbidden';
  const response =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  socket.once('finish', () => socket.destroy());
  socket.end(response);
}

export function registerTermRoutes(app: FastifyInstance, deps: TermDeps): void {
  const { config, tickets, allowedOrigin } = deps;

  // #80 (D9, closing the F5 authorization gap, invariant 8/ADR-011):
  // ticket issuance has no per-sandbox ownership check (any authenticated
  // caller could name any sandbox) — admin-only until a scoped,
  // agent-aware ticket path exists. A non-admin session gets 403
  // `forbidden`.
  app.post<{ Body: { sandbox?: unknown } }>(
    '/api/term/ticket',
    { preHandler: app.requireAdmin },
    async (request, reply) => {
      const sandbox = request.body?.sandbox;
      if (
        typeof sandbox !== 'string' ||
        sandbox.length === 0 ||
        sandbox.includes('/') ||
        sandbox.length > NAME_MAX_LENGTH ||
        !NAME_PATTERN.test(sandbox)
      ) {
        return reply
          .code(400)
          .send({ error: { code: 'invalid_name', message: 'invalid sandbox name' } });
      }
      if (tickets === undefined) {
        return reply
          .code(503)
          .send({ error: { code: 'auth_unavailable', message: 'ticket issuance unavailable' } });
      }
      const { ticket, expiresAt } = tickets.issue({ sandbox, sub: request.user.sub });
      const response: TermTicketResponse = { ticket, expiresAt: new Date(expiresAt).toISOString() };
      return response;
    },
  );

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.termMaxFrameBytes,
  });
  // noServer mode reports bad upgrades as 'error' (wsClientError); unhandled
  // this would crash the process.
  wss.on('error', (err) => {
    app.log.error(err, 'term websocket server error');
  });
  app.addHook('onClose', (_instance, done) => {
    wss.close();
    done();
  });

  // A WebSocket emits 'error' for a protocol violation by the peer (bad
  // opcode, oversized frame, ...) as soon as the handshake completes — while
  // the tmux bootstrap is still awaiting the gateway, before runSession
  // attaches its own handlers. An 'error' with no listener throws and kills
  // the process, so one is attached the moment the socket is handed over.
  function onEarlyWsError(err: Error & { code?: string }): void {
    app.log.debug({ code: err.code }, 'term websocket error');
  }

  app.server.on('upgrade', (req, socket, head) => {
    // Node removes its own 'error' listener from the socket before emitting
    // 'upgrade'. Without one, a peer RST while we write a rejection (or at
    // any point before `ws` installs its own) is an unhandled 'error' event
    // that kills the process. Installed first so every path below — reject,
    // destroy, handoff to ws — is covered. Never rethrows; logs only the
    // error code (no request data).
    socket.on('error', (err: NodeJS.ErrnoException) => {
      app.log.debug({ code: err.code }, 'term upgrade socket error');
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
    // an undecodable pathname is kept raw, which still fails the
    // '/term/' prefix check or the NAME_PATTERN check below — never a
    // bypass, only fail-closed.
    let pathname = url.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // keep raw pathname
    }
    if (req.method !== 'GET' || !pathname.startsWith('/term/')) {
      // Once any upgrade listener exists, Node no longer destroys sockets
      // it does not claim — a non-/term/ upgrade would hang the client
      // (no response, no close) instead of being torn down.
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined && origin !== allowedOrigin) {
      rejectUpgrade(socket, 403, 'origin_mismatch');
      return;
    }

    const ticket = url.searchParams.get('ticket');
    const consumed = ticket === null || tickets === undefined ? undefined : tickets.consume(ticket);
    if (consumed === undefined) {
      rejectUpgrade(socket, 401, 'unauthenticated');
      return;
    }

    const name = pathname.slice('/term/'.length);
    if (
      name.length === 0 ||
      name.includes('/') ||
      name.length > NAME_MAX_LENGTH ||
      !NAME_PATTERN.test(name)
    ) {
      // Complete the handshake first so the client gets a real close code
      // (4404) for a shape-invalid name, before any gateway interaction.
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', onEarlyWsError);
        ws.close(CLOSE_NOT_FOUND);
      });
      return;
    }

    if (consumed.sandbox !== name) {
      rejectUpgrade(socket, 401, 'unauthenticated');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', onEarlyWsError);
      void handleSocket(ws, name, url.searchParams, deps);
    });
  });
}

async function handleSocket(
  ws: WebSocket,
  sandboxName: string,
  params: URLSearchParams,
  deps: TermDeps,
): Promise<void> {
  const { gateway, app } = deps;
  try {
    const ls = await drainExecStream(gateway, sandboxName, [
      'tmux',
      '-L',
      nameSocket(sandboxName),
      'ls',
    ]);
    if (ls.exitCode === null) {
      throw new Error('bootstrap ls stream ended without an exit event');
    }
    if (ls.exitCode === TMUX_NO_SERVER_EXIT) {
      // Idempotent bootstrap: no tmux server on this socket yet.
      const recipe = await drainExecStream(gateway, sandboxName, bootstrapRecipe(sandboxName));
      if (recipe.exitCode !== 0) {
        throw new Error(`tmux bootstrap recipe exited ${recipe.exitCode}: ${recipe.stdout.trim()}`);
      }
    } else if (ls.exitCode !== 0) {
      throw new Error(`tmux ls exited ${ls.exitCode}: ${ls.stdout.trim()}`);
    }

    // A real-gateway attach draws a full pane redraw (~450 ms, Step-0 re-run)
    // before the first prompt echo — nothing below assumes instant readiness.
    const session = await gateway.execInteractive(sandboxName, attachCommand(sandboxName), {
      tty: true,
      cols: parseGeometryParam(params.get('cols')),
      rows: parseGeometryParam(params.get('rows')),
    });
    // 1 = OPEN. The client may have closed or reset during the awaits
    // above; its 'close' has then already fired and runSession's handlers
    // would never run, leaking the attached exec. Cancel it instead.
    if (ws.readyState !== 1) {
      session.cancel();
      void session.done.catch(() => {});
      return;
    }
    void runSession(ws, sandboxName, session, deps);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'not_found') {
      app.log.warn(`term attach: sandbox ${sandboxName} not found`);
      ws.close(CLOSE_NOT_FOUND);
      return;
    }
    app.log.error(err, `term attach failed for sandbox ${sandboxName}`);
    sendJson(ws, {
      type: 'error',
      code: code ?? 'internal',
      message: fixedErrorMessage(code),
    });
    ws.close(CLOSE_EXEC_ERROR);
  }
}

function sendJson(ws: WebSocket, payload: unknown): void {
  // 1 = OPEN
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify(payload));
}

function runSession(
  ws: WebSocket,
  sandboxName: string,
  session: TermSessionControl,
  deps: TermDeps,
): void {
  const { config, app } = deps;
  let pendingIn = 0;
  let closing = false;
  let idleTimer: NodeJS.Timeout | null = null;

  function resetIdle(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleTimer = setTimeout(() => {
      closing = true;
      sendJson(ws, { type: 'closed', reason: 'idle' });
      session.cancel();
      ws.close(CLOSE_NORMAL);
    }, config.termIdleCloseMs);
  }

  async function waitBelowBackpressure(): Promise<void> {
    while (ws.readyState === 1 && ws.bufferedAmount >= OUTPUT_BACKPRESSURE_BYTES) {
      await sleep(OUTPUT_BACKPRESSURE_INTERVAL_MS);
    }
  }

  const pump = async (): Promise<void> => {
    try {
      for await (const ev of session.output) {
        if (isExitEvent(ev)) {
          const payload: { type: 'exit'; code: number; reason?: string } = {
            type: 'exit',
            code: ev.exitCode,
          };
          if (ev.exitCode === STDIN_OVERFLOW_EXIT) payload.reason = 'stdin-overflow';
          sendJson(ws, payload);
          ws.close(CLOSE_NORMAL);
          return;
        }
        pendingIn = Math.max(0, pendingIn - ev.data.length);
        await waitBelowBackpressure();
        sendJson(ws, { type: 'output', data: ev.data.toString('base64') });
        resetIdle();
      }
    } catch (err) {
      // session.cancel() rejects the in-flight output pull with
      // SdkError('canceled','exec cancelled') — the control-object rejection,
      // not only `done` (Step-0 binding fact (a)). Deliberate closes
      // (idle/detach/socket death) set `closing` first, so they produce no
      // in-band error + 1011.
      if (!closing) {
        const code = errorCode(err);
        app.log.error(err, `term output pump failed for sandbox ${sandboxName}`);
        sendJson(ws, { type: 'error', code: code ?? 'internal', message: fixedErrorMessage(code) });
        ws.close(CLOSE_EXEC_ERROR);
      }
    }
  };
  void pump();

  function handleInputFrame(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      app.log.warn(`term ${sandboxName}: malformed frame (not JSON)`);
      ws.close(CLOSE_INVALID_FRAME);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      app.log.warn(`term ${sandboxName}: malformed frame (not an object)`);
      ws.close(CLOSE_INVALID_FRAME);
      return;
    }
    const frame = parsed as {
      type?: unknown;
      data?: unknown;
      cols?: unknown;
      rows?: unknown;
      name?: unknown;
    };
    if (typeof frame.type !== 'string') {
      app.log.warn(`term ${sandboxName}: malformed frame (missing type)`);
      ws.close(CLOSE_INVALID_FRAME);
      return;
    }
    switch (frame.type) {
      case 'input': {
        if (typeof frame.data !== 'string') {
          app.log.warn(`term ${sandboxName}: malformed input frame`);
          ws.close(CLOSE_INVALID_FRAME);
          return;
        }
        const bytes = Buffer.byteLength(frame.data, 'utf8');
        if (pendingIn + bytes > config.termStdinWatermarkBytes) {
          app.log.warn(`term ${sandboxName}: stdin watermark breached (best-effort)`);
          ws.close(CLOSE_INVALID_FRAME);
          return;
        }
        pendingIn += bytes;
        try {
          session.write(Buffer.from(frame.data, 'utf8'));
        } catch (err) {
          // Post-cancel race: write throws SdkError('io') — not fatal, the
          // socket close handler cancels anyway.
          app.log.warn(`term ${sandboxName}: write after input close: ${errorCode(err)}`);
        }
        return;
      }
      case 'resize': {
        const cols = typeof frame.cols === 'number' ? frame.cols : Number.NaN;
        const rows = typeof frame.rows === 'number' ? frame.rows : Number.NaN;
        if (
          !Number.isInteger(cols) ||
          !Number.isInteger(rows) ||
          cols < 1 ||
          cols > GEOMETRY_MAX ||
          rows < 1 ||
          rows > GEOMETRY_MAX
        ) {
          app.log.warn(`term ${sandboxName}: invalid resize geometry`);
          ws.close(CLOSE_INVALID_FRAME);
          return;
        }
        try {
          session.resize(cols, rows);
        } catch (err) {
          app.log.warn(`term ${sandboxName}: resize after input close: ${errorCode(err)}`);
        }
        return;
      }
      case 'detach': {
        // Explicit detach — channel-level: cancel the exec, tmux survives
        // (setsid-durable). NEVER a 0x04 (Ctrl-D) byte: input closure is not
        // Ctrl-D (contract 4).
        closing = true;
        session.cancel();
        ws.close(CLOSE_NORMAL);
        return;
      }
      case 'session': {
        const name = frame.name;
        if (
          typeof name !== 'string' ||
          name.length === 0 ||
          name.length > NAME_MAX_LENGTH ||
          !NAME_PATTERN.test(name)
        ) {
          app.log.warn(`term ${sandboxName}: invalid session frame name`);
          ws.close(CLOSE_INVALID_FRAME);
          return;
        }
        if (name === sandboxName) return;
        // OQ-2: accepted but unconsumed — per-tab sessions are not supported
        // in v1. No close: the frame is structurally valid, just unhandled.
        sendJson(ws, {
          type: 'error',
          code: 'session_unsupported',
          message: 'per-tab sessions are not supported in v1',
        });
        return;
      }
      default: {
        app.log.warn(`term ${sandboxName}: unknown frame type ${frame.type}`);
        ws.close(CLOSE_INVALID_FRAME);
      }
    }
  }

  ws.on('message', (data) => {
    resetIdle();
    handleInputFrame(toFrameBuffer(data).toString('utf8'));
  });

  function onTerminated(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!closing) {
      closing = true;
      session.cancel();
    }
    void session.done.catch((err: unknown) => {
      app.log.error(err, `term session done (socket closed) for sandbox ${sandboxName}`);
    });
  }

  ws.on('close', onTerminated);
  ws.on('error', (err) => {
    app.log.error(err, `term websocket error for sandbox ${sandboxName}`);
    onTerminated();
  });

  resetIdle();
}
