/**
 * Terminal bridge: browser websocket → gRPC exec stream (S3 transport boundary).
 *
 * The backend proxies the OpenShell gateway's gRPC exec stream over a plain
 * websocket. The one upgrade target on this raw listener is
 * `/term/:agentId` (#81), the per-agent terminal. A ticket is minted only by
 * `POST /api/agents/:id/term/ticket` (agents/routes.ts), bound to the agent
 * id plus a principal snapshot taken at mint. The upgrade re-authorizes
 * against a fresh row (`decideAgentAccess`) before attaching — defense in
 * depth, closing the mint→upgrade TOCTOU (overview.md § Terminal frame
 * protocol).
 *
 * xterm.js on the frontend speaks the frame protocol defined in the issue
 * spec (Decision 2026-10-13, OQ-5) and documented in overview.md.
 *
 * tmux layout: each sandbox gets a socket-named tmux server
 * (`tmux -L jukebox-<name> -f /dev/null`). The bridge idempotently bootstraps
 * a detached session on connect (durable setsid daemonization — S3) and then
 * attaches to it, so the PTY outlives any single websocket connection. The
 * bootstrap starts the agent's effective harness argv — the catalog row's
 * `defaultCommand` when non-empty and valid, else the compiled CLI (#198) —
 * cwd'd into its home mount (#81, D7), reading the catalog row only when the
 * session is actually created. It also sets the tmux server's
 * `default-command` so a window
 * or pane opened later carries the same CLI shim (#154). On exit the pane
 * drops to a login shell. Stop deletes the pod,
 * so the next attach after Start re-bootstraps a fresh harness session
 * (`HOME` persists across Stop/Start, #83/#84 — no in-pane continuity).
 * Every authorized principal (owner, shared user/group, admin) attaches the
 * identical tmux session, so they are clients of one shared pane (#81, D6).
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

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Agent } from '@agents-jukebox/shared';
import {
  TERM_CLOSE_AGENT_NOT_RUNNING,
  TERM_CLOSE_INVALID_FRAME,
  TERM_CLOSE_NOT_FOUND,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { type WebSocket, WebSocketServer } from 'ws';
import type { HarnessStore } from '../admin/store.js';
import { decideAgentAccess } from '../agents/access.js';
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { TermTicket, TicketStore } from '../auth/tickets.js';
import type { BackendConfig } from '../config.js';
import type { AgentWithShares } from '../db/index.js';
import {
  errorCode,
  type GatewayClient,
  type TermSessionControl,
  type TermStreamEvent,
} from '../gateway/client.js';
import {
  agentBootstrapRecipe,
  attachCommand,
  type HarnessArgvLog,
  nameSocket,
} from './bootstrap.js';
import type { TermRevocation } from './revocation.js';

export interface TermDeps {
  gateway: GatewayClient;
  config: BackendConfig;
  app: FastifyInstance;
  tickets?: TicketStore;
  allowedOrigin?: string;
  // #81 — needed to re-authorize and bootstrap an agent terminal; absent
  // when no agent API is wired (every upgrade is then refused 401).
  agents?: {
    store: Pick<AgentStore, 'getAgentWithShares'>;
    runtime: Pick<AgentRuntime, 'statusOf'>;
    // #198 — the catalog row the bootstrap recipe reads when it creates a
    // session (absent = the compiled HARNESS_CLI default, the pre-#198
    // behavior; term-only/DB-free apps keep working).
    harnessStore?: Pick<HarnessStore, 'getHarness'>;
  };
  // #150 — live revocation: app.ts creates one registry and hands the same
  // instance to the agent routes (whose share replacement and delete
  // re-decide it). Absent = no live revocation; the upgrade's own
  // fresh-row re-check still runs.
  revocation?: TermRevocation;
}

const TMUX_NO_SERVER_EXIT = 1;
const STDIN_OVERFLOW_EXIT = 74;
const OUTPUT_BACKPRESSURE_BYTES = 1_048_576;
// Poll cadence while the socket is backpressured (bufferedAmount ≥ 1 MiB).
const OUTPUT_BACKPRESSURE_INTERVAL_MS = 5;
const GEOMETRY_MAX = 500;
const CLOSE_EXEC_ERROR = 1011;
const CLOSE_NORMAL = 1000;
// #152 — an authenticated upgrade waits at most this long for its fresh-row
// re-authorization read before answering a raw 503. Bounds this socket's
// admission only: the store call is not cancelled. While it waits for a pool
// client only the pool's own connection-acquire timeout (default 10 s)
// bounds it, and a query that got a client is bounded by the workload pool's
// `statement_timeout` (default 10 s) and client `query_timeout` (default
// 30 s) — `db/connection.ts` `createPool`.
const AGENT_LOOKUP_TIMEOUT_MS = 5_000;
// #101 — the ticket consume's socket bound. It runs ahead of the 5 s agent
// re-check on every attach, so it must not stack a second long wait. Like
// AGENT_LOOKUP_TIMEOUT_MS it bounds this socket's answer only: the DELETE is
// not cancelled. A query that holds a workload-pool client (max 10) is
// bounded by the server's statement_timeout (default 10 s) or the client
// query_timeout (default 30 s), then releases it (db/connection.ts,
// createPool). Residual (Decision 2026-11-25, residual A): every /term
// upgrade with a well-formed path and a present ticket now costs one indexed
// DELETE on the console pool; the raw listener is outside Fastify's gate and
// rate limits, and the bound is this socket answer plus those pool timeouts.
const TICKET_LOOKUP_TIMEOUT_MS = 2_000;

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
  signal?: AbortSignal,
): Promise<DrainResult> {
  let exitCode: number | null = null;
  const parts: string[] = [];
  for await (const event of gateway.execStream(sandboxName, command, { signal })) {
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

const REASON_PHRASES: Record<401 | 403 | 404 | 500 | 503, string> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/** Raw HTTP rejection before the ws handshake completes — mirrors the `ws`
 * library's own `abortHandshake` pattern. Used so the browser never gets a
 * switched-protocol response for a request we are refusing; the ticket (and
 * any other auth detail) is never included in the body. */
function rejectUpgrade(socket: Duplex, status: 401 | 403 | 404 | 500 | 503, code: string): void {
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

type UpgradeLookup =
  | { kind: 'done'; found: AgentWithShares | undefined }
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
function awaitUpgradeLookup(
  socket: Duplex,
  lookup: Promise<AgentWithShares | undefined>,
): Promise<UpgradeLookup> {
  return new Promise<UpgradeLookup>((resolve, reject) => {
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

type UpgradeTicket =
  | { kind: 'done'; ticket: TermTicket | undefined }
  | { kind: 'timeout' }
  | { kind: 'gone' };

/** #101 — settles once with the first of: the ticket consume resolving,
 * TICKET_LOOKUP_TIMEOUT_MS, or the raw socket closing. A consume rejection
 * that wins is re-thrown (the caller's one error log and raw 401). Every
 * losing settlement — including a late rejection — is observed and absorbed
 * here without logging, so it can neither act on the socket nor surface as an
 * unhandled rejection. The timer and the consume-only 'close' listener are
 * retired on every path; the upgrade's own 'error' listener is untouched.
 * Does not cancel the DELETE. Mirrors awaitUpgradeLookup (#152). */
function awaitUpgradeTicket(
  socket: Duplex,
  consume: Promise<TermTicket | undefined>,
): Promise<UpgradeTicket> {
  return new Promise<UpgradeTicket>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settle(() => resolve({ kind: 'timeout' }));
    }, TICKET_LOOKUP_TIMEOUT_MS);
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
    consume.then(
      (ticket) => {
        settle(() => resolve({ kind: 'done', ticket }));
      },
      (err: unknown) => {
        settle(() => reject(err));
      },
    );
    // A socket destroyed before this ran may already have emitted 'close';
    // the consume promise stays observed through the handlers above.
    if (socket.destroyed) {
      settle(() => resolve({ kind: 'gone' }));
    }
  });
}

/** The gateway sandbox name, bootstrap recipe and a pre-attach running
 *  check for an agent terminal, consumed by `handleSocket` (D5). */
interface TermTarget {
  sandboxName: string;
  recipe: () => Promise<string[]>;
  precheck: () => Promise<'ok' | 'not_running'>;
  // Lets the 4409 precheck close log which agent a "not running" report
  // belongs to without a DB lookup (quality review L3).
  agentId: string;
}

function agentTarget(
  agent: Agent,
  runtime: Pick<AgentRuntime, 'statusOf'>,
  harnessStore: Pick<HarnessStore, 'getHarness'> | undefined,
  log: HarnessArgvLog,
): TermTarget {
  return {
    sandboxName: agent.sandboxName,
    agentId: agent.id,
    // #198 — read only when the bootstrap actually runs (handleSocket calls
    // this only after `tmux ls` exits 1): one query per FRESH session, never
    // per attach. A store error propagates to the existing `internal` close
    // path — never a silent fallback for a read failure.
    recipe: async () => {
      const row =
        harnessStore === undefined ? undefined : await harnessStore.getHarness(agent.harness);
      return agentBootstrapRecipe(agent.sandboxName, agent.harness, row?.defaultCommand, log);
    },
    precheck: async () => {
      const status = await runtime.statusOf(agent);
      return status === 'running' ? 'ok' : 'not_running';
    },
  };
}

export function registerTermRoutes(app: FastifyInstance, deps: TermDeps): void {
  const { config, tickets, allowedOrigin, agents } = deps;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.termMaxFrameBytes,
  });
  // noServer mode reports bad upgrades as 'error' (wsClientError); unhandled
  // this would crash the process.
  wss.on('error', (err) => {
    app.log.error(err, 'term websocket server error');
  });

  // #184 — connection caps: each socket is tracked ONCE in each of two
  // DISTINCT maps — `socketsByAgent` under the agent id (the per-agent
  // bound) and `socketsBySub` under the caller's sub (the per-user bound).
  // The two keys are equal by construction (the lookup runs BY the
  // ticket's agentId and term.ts's upgrade listener refuses a path !=
  // ticket id), but they index different maps. A socket is added in the
  // handleUpgrade callback and removed by its own 'close' listener (own
  // bookkeeping — the revocation registry is entitlement-driven and
  // optional, never a counter).
  const socketsByAgent = new Map<string, Set<WebSocket>>();
  const socketsBySub = new Map<string, Set<WebSocket>>();
  function trackSocket(sub: string, agentId: string, ws: WebSocket): void {
    for (const [map, key] of [
      [socketsByAgent, agentId],
      [socketsBySub, sub],
    ] as const) {
      let set = map.get(key);
      if (set === undefined) {
        set = new Set<WebSocket>();
        map.set(key, set);
      }
      set.add(ws);
    }
    ws.once('close', () => {
      for (const [map, key] of [
        [socketsByAgent, agentId],
        [socketsBySub, sub],
      ] as const) {
        const set = map.get(key);
        if (set === undefined) continue;
        set.delete(ws);
        if (set.size === 0) map.delete(key);
      }
    });
  }
  app.addHook('onClose', (_instance, done) => {
    wss.close();
    done();
  });
  // #180 — graceful shutdown: close every attached client with the bare
  // RFC 6455 Going Away code (1001) BEFORE the server stops. The frontend's
  // close-code ladder treats 1001 as the retryable abnormal-close branch
  // (Terminal.tsx) and auto-reconnects to the replacement pod with a fresh
  // ticket mint. `wss.close()` (the onClose hook above) only removes
  // listeners — ws keeps `clients` populated in noServer mode — so this
  // explicit loop is the only thing that sends a close frame at all.
  // preClose hooks are invoked with no arguments and auto-done when sync
  // (fastify@5.12.5 lib/hooks.js wrap) — NOT the onClose (instance, done)
  // signature; the two-arg form throws `done is not a function` at close.
  app.addHook('preClose', () => {
    for (const ws of wss.clients) ws.close(1001);
  });

  // A WebSocket emits 'error' for a protocol violation by the peer (bad
  // opcode, oversized frame, ...) as soon as the handshake completes — while
  // the tmux bootstrap is still awaiting the gateway, before runSession
  // attaches its own handlers. An 'error' with no listener throws and kills
  // the process, so one is attached the moment the socket is handed over.
  function onEarlyWsError(err: Error & { code?: string }): void {
    app.log.debug({ code: err.code }, 'term websocket error');
  }

  // #81 (D4) — authorizes a `kind: 'agent'` ticket against a fresh row
  // (F2: the upgrade listener has no FastifyRequest, so it calls the pure
  // `decideAgentAccess` directly instead of `loadAgentForUser`) and hands
  // off to `handleSocket` with the agent's bootstrap target. Never throws
  // out: any unexpected failure logs and answers a raw 500, same shape as
  // every other pre-upgrade rejection. A lookup that has not settled within
  // `AGENT_LOOKUP_TIMEOUT_MS` answers a raw 503 `agent_lookup_timeout`, a
  // socket that closed meanwhile is just destroyed, and a late result is
  // ignored (#152).
  async function upgradeAgent(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    consumed: TermTicket,
    params: URLSearchParams,
  ): Promise<void> {
    try {
      if (agents === undefined) {
        rejectUpgrade(socket, 401, 'unauthenticated');
        return;
      }
      const outcome = await awaitUpgradeLookup(
        socket,
        agents.store.getAgentWithShares(consumed.agentId),
      );
      if (outcome.kind === 'gone') {
        socket.destroy();
        return;
      }
      if (outcome.kind === 'timeout') {
        rejectUpgrade(socket, 503, 'agent_lookup_timeout');
        return;
      }
      const lookup = decideAgentAccess(outcome.found, consumed.principal, { requireOwner: false });
      if (!lookup.ok) {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      // The client may have reset during the await above.
      if (socket.destroyed || !socket.writable) {
        socket.destroy();
        return;
      }
      // #184 — connection caps (raw pre-handshake rejection; the browser
      // cannot read it and the frontend's reconnect budget applies).
      // Admin exempt from the per-user bound ONLY (ADR-011, D2); the
      // per-agent cap applies to admins too.
      const agentSet = socketsByAgent.get(lookup.agent.id);
      if (agentSet !== undefined && agentSet.size >= config.termMaxSocketsPerAgent) {
        rejectUpgrade(socket, 503, 'terminal_limit_reached');
        return;
      }
      if (!consumed.principal.admin) {
        const subSet = socketsBySub.get(consumed.principal.sub);
        if (subSet !== undefined && subSet.size >= config.termMaxSocketsPerUser) {
          rejectUpgrade(socket, 503, 'terminal_limit_reached');
          return;
        }
      }
      const target = agentTarget(lookup.agent, agents.runtime, agents.harnessStore, app.log);
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', onEarlyWsError);
        // #150 — the socket becomes revocable the moment it exists. The
        // registry's one fresh-row re-check (inside `register`) is what
        // keeps the revocation bound true for a socket whose upgrade
        // decision raced the revoking request's own re-decide.
        deps.revocation?.register(consumed.agentId, consumed.principal, ws);
        // #184 — tracked in both maps; the socket's own 'close' listener
        // (trackSocket) does the removal. No await between the cap check
        // above and this tracked insert: the cap is exact.
        trackSocket(consumed.principal.sub, consumed.agentId, ws);
        void handleSocket(ws, target, params, deps);
      });
    } catch (err) {
      app.log.error({ agentId: consumed.agentId, err }, 'term agent upgrade: authorization failed');
      rejectUpgrade(socket, 500, 'internal');
    }
  }

  /** #101 — the ticket leg's async half. The listener stays synchronous so the
   * Origin check and the ticket-presence check keep their order; this wrapper
   * owns only the consume and the binding check. Never lets a rejection escape
   * (upgradeAgent's own contract: it catches and answers raw 500). */
  async function handleTicketUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    pathname: string,
    ticket: string,
    store: TicketStore,
  ): Promise<void> {
    let consumed: TermTicket;
    try {
      const outcome = await awaitUpgradeTicket(socket, store.consume(ticket));
      if (outcome.kind === 'gone') {
        socket.destroy();
        return;
      }
      if (outcome.kind === 'timeout' || outcome.ticket === undefined) {
        rejectUpgrade(socket, 401, 'unauthenticated');
        return;
      }
      consumed = outcome.ticket;
    } catch (err) {
      app.log.error({ err }, 'term upgrade: ticket lookup failed');
      rejectUpgrade(socket, 401, 'unauthenticated');
      return;
    }
    // A ticket bound to another agent id (or any other path): 401, never a
    // shape check — the mint only ever binds ids that passed AGENT_ID_PATTERN
    // via the store, so equality implies the same shape.
    const name = pathname.slice('/term/'.length);
    if (name !== consumed.agentId) {
      rejectUpgrade(socket, 401, 'unauthenticated');
      return;
    }
    await upgradeAgent(req, socket, head, consumed, url.searchParams);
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
    // '/term/' prefix check or the ticket-binding check below — never a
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
    if (ticket === null || tickets === undefined) {
      rejectUpgrade(socket, 401, 'unauthenticated');
      return;
    }
    const store = tickets; // narrowed once; the async wrapper needs a non-optional store
    void handleTicketUpgrade(req, socket, head, url, pathname, ticket, store);
  });
}

async function handleSocket(
  ws: WebSocket,
  target: TermTarget,
  params: URLSearchParams,
  deps: TermDeps,
): Promise<void> {
  const { gateway, app } = deps;
  const { sandboxName } = target;
  // #105 — a client that leaves during the async bootstrap must stop the
  // gateway calls it already started and the ones it has not started yet.
  const gone = new AbortController();
  const onGone = (): void => {
    gone.abort();
  };
  ws.once('close', onGone);
  ws.once('error', onGone);
  // #105 — one record for both abandonment sites (the pre-step guard and the
  // aborted-RPC catch) so the wording cannot drift between them, with the
  // cause distinguished: `gone` aborts when the client's 'close'/'error'
  // reaches us, while a socket that is merely no longer OPEN (the peer
  // started the close handshake; 'close' or 'error' has not fired yet) has
  // no abort at all.
  const logAbandoned = (): void => {
    if (gone.signal.aborted) {
      app.log.debug(
        { agentId: target.agentId },
        'term attach abandoned: client left during bootstrap',
      );
      return;
    }
    app.log.debug(
      { agentId: target.agentId },
      'term attach abandoned: socket no longer open during bootstrap',
    );
  };
  const abandoned = (): boolean => {
    if (!gone.signal.aborted && ws.readyState === 1) return false;
    logAbandoned();
    return true;
  };
  try {
    if ((await target.precheck()) === 'not_running') {
      app.log.debug({ agentId: target.agentId }, 'term attach: agent not running, closing 4409');
      ws.close(TERM_CLOSE_AGENT_NOT_RUNNING);
      return;
    }

    const ls = await drainExecStream(
      gateway,
      sandboxName,
      ['tmux', '-L', nameSocket(sandboxName), 'ls'],
      gone.signal,
    );
    if (ls.exitCode === null) {
      throw new Error('bootstrap ls stream ended without an exit event');
    }
    if (ls.exitCode === TMUX_NO_SERVER_EXIT) {
      // No pre-ls check on purpose: the signal covers the first call, and a
      // completed single-step bootstrap keeps the existing attach-then-
      // cancel path below (M2). Only a step that would START after the
      // client left is skipped.
      if (abandoned()) return;
      // Idempotent bootstrap: no tmux server on this socket yet.
      const recipe = await drainExecStream(
        gateway,
        sandboxName,
        await target.recipe(),
        gone.signal,
      );
      if (recipe.exitCode !== 0) {
        // #81 F5 — bootstrap race: two clients attaching at once both see
        // `tmux ls` exit 1 and both run `new-session`; the loser's
        // `new-session` fails with "duplicate session" (non-zero). Re-check
        // once rather than treating that as a real failure.
        if (abandoned()) return;
        const recheck = await drainExecStream(
          gateway,
          sandboxName,
          ['tmux', '-L', nameSocket(sandboxName), 'ls'],
          gone.signal,
        );
        if (recheck.exitCode !== 0) {
          throw new Error(
            `tmux bootstrap recipe exited ${recipe.exitCode}: ${recipe.stdout.trim()}`,
          );
        }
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
    // #105 — an aborted bootstrap RPC is a client that left, not an error:
    // no in-band error frame, no error record (the socket is dead anyway).
    if (gone.signal.aborted) {
      logAbandoned();
      return;
    }
    const code = errorCode(err);
    if (code === 'not_found') {
      app.log.warn(`term attach: sandbox ${sandboxName} not found`);
      ws.close(TERM_CLOSE_NOT_FOUND);
      return;
    }
    app.log.error(err, `term attach failed for sandbox ${sandboxName}`);
    sendJson(ws, {
      type: 'error',
      code: code ?? 'internal',
      message: fixedErrorMessage(code),
    });
    ws.close(CLOSE_EXEC_ERROR);
  } finally {
    ws.off('close', onGone);
    ws.off('error', onGone);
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
  // Set immediately before every bridge-initiated session.cancel() (idle
  // timer, detach frame, onTerminated on ws 'close'/'error') and nowhere
  // else, so it also says whether the bridge had asked to end the exec when
  // `done` settles (#122).
  let closing = false;
  // #105 — the done observer and the output pump both see the same genuine
  // failure (the SDK settles `done` and rejects the in-flight pull together).
  // Whichever settles first logs it; the other keeps its wire behaviour.
  let failureReported = false;
  function reportFailure(err: unknown, message: string): void {
    if (failureReported) return;
    failureReported = true;
    app.log.error(err, message);
  }
  let idleTimer: NodeJS.Timeout | null = null;

  // #122 — `done` is observed once, from the start. Every bridge cancel runs
  // in a later timer or ws-event callback, and Node runs all pending promise
  // reactions between callbacks, so a session that settled on its own first
  // is classified while `closing` is still false — any code, including a
  // gateway-side cancel or deadline (the SDK reports both as `canceled`).
  // Only the bridge's own cancellation is routine: debug, the code only.
  // Every other outcome keeps the error record, also after the socket
  // closed. A single observer also logs once when ws emits 'error' and then
  // 'close', and keeps the rejection handled.
  void session.done.catch((err: unknown) => {
    const code = errorCode(err);
    if (closing && code === 'canceled') {
      app.log.debug({ code }, `term session canceled by the bridge for sandbox ${sandboxName}`);
      return;
    }
    reportFailure(err, `term session done (socket closed) for sandbox ${sandboxName}`);
  });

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
        reportFailure(err, `term output pump failed for sandbox ${sandboxName}`);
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
      ws.close(TERM_CLOSE_INVALID_FRAME);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      app.log.warn(`term ${sandboxName}: malformed frame (not an object)`);
      ws.close(TERM_CLOSE_INVALID_FRAME);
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
      ws.close(TERM_CLOSE_INVALID_FRAME);
      return;
    }
    switch (frame.type) {
      case 'input': {
        if (typeof frame.data !== 'string') {
          app.log.warn(`term ${sandboxName}: malformed input frame`);
          ws.close(TERM_CLOSE_INVALID_FRAME);
          return;
        }
        const bytes = Buffer.byteLength(frame.data, 'utf8');
        if (pendingIn + bytes > config.termStdinWatermarkBytes) {
          app.log.warn(`term ${sandboxName}: stdin watermark breached (best-effort)`);
          ws.close(TERM_CLOSE_INVALID_FRAME);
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
          ws.close(TERM_CLOSE_INVALID_FRAME);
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
          ws.close(TERM_CLOSE_INVALID_FRAME);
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
        ws.close(TERM_CLOSE_INVALID_FRAME);
      }
    }
  }

  ws.on('message', (data) => {
    // #150 — only an OPEN socket may type. `ws.close()` starts a closing
    // handshake the peer can ignore, and the socket (and its attached exec)
    // stays alive until 'close' — ws keeps emitting 'message' for every
    // frame the peer sends meanwhile. Without this gate a revoked client
    // that ignores the 4403 close frame would keep shell write access for
    // up to the close timeout; the dropped frames never reach the PTY.
    if (ws.readyState !== 1) return;
    resetIdle();
    handleInputFrame(toFrameBuffer(data).toString('utf8'));
  });

  // Runs on 'close' and on 'error' (ws emits 'close' after 'error' too), so
  // it must stay idempotent; the `done` observer above does the logging.
  function onTerminated(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!closing) {
      closing = true;
      session.cancel();
    }
  }

  ws.on('close', onTerminated);
  ws.on('error', (err) => {
    app.log.error(err, `term websocket error for sandbox ${sandboxName}`);
    onTerminated();
  });

  resetIdle();
}
