// Session channel endpoint (#353, M23; ADR-016 § 3-4, D-D). The session host
// in the sandbox dials `wss://<console>/agent-channel/<agentId>`; the
// OpenShell provider substitutes the bearer credential in the handshake and
// the console verifies `sha256(value)` against `agent_channel_keys` before
// the WebSocket upgrade completes. Only ids, types, counts and close codes
// are logged — never a frame, a header or a payload (invariant 9).
//
// The handler owns one frame pipeline per channel: hello (5 s) → resume acks
// + ordered outbox drain → events (stored, acked) / command_ack. Registration
// is replay-pending until that drain finishes (#375): a command committed in
// the window stays in the outbox and the drain retries, so a wake can never
// deliver a live prompt ahead of the queued backlog. A second valid channel
// replaces the first (4414). A foreign agent `hello` closes 4413; an
// event for a session this agent does not have (deleted, another agent's) or
// whose content retention already deleted answers a per-session `revoked`
// frame and is never stored, acked or published — the channel stays open for
// the agent's other sessions (#362).
// Frames above the protocol cap close 4411; the token bucket closes 4412.
//
// #376 — after the resume acks a synthesized `session_load`/`session_new`
// command continues the agent's most recent session; the outbox drain is held
// until its ack (the load-before-prompts order), and a `started` carrying
// `continuesFrom` replaces the stored harness id.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  AGENT_ID_PATTERN,
  type Agent,
  CONSOLE_CHANNEL_PATH_PREFIX,
  checkSessionEventDraft,
  SESSION_CLOSE_FOREIGN,
  SESSION_CLOSE_FRAME_TOO_LARGE,
  SESSION_CLOSE_PROTOCOL,
  SESSION_CLOSE_RATE_LIMIT,
  SESSION_CLOSE_REPLACED,
  SESSION_FRAME_MAX_BYTES,
  SESSION_PROTOCOL_VERSION,
  type SessionCommand,
  type SessionEvent,
  type SessionEventDraft,
  type SessionFrame,
} from '@agents-jukebox/shared';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';

import type { AgentStore } from '../agents/store.js';
import type { ChannelKeyRow } from '../db/stores/channel-key-store.js';
import {
  type AppendSessionEventResult,
  SessionContentDeletedError,
  SessionNotFoundError,
} from '../db/stores/session-event-store.js';
import type { OutboxRow } from '../db/stores/session-outbox-store.js';
import type { InsertPermissionRequestInput } from '../db/stores/session-permission-store.js';
import type { SessionRow } from '../db/stores/session-store.js';
import {
  awaitUpgradeLookup,
  rejectUpgrade,
  type UpgradeLookup,
  type UpgradeRoute,
} from '../upgrade.js';
import type { ChannelKeyStore } from './channel-credential.js';
import { permissionRequestInput } from './permissions.js';
import { type ChannelRegistry, createChannelRegistry } from './registry.js';

/** One channel per agent carries at most this many sessions on resume; the
 *  same bound batches the outbox. Both are defensively large, not user-set. */
const RESUME_SESSION_LIMIT = 1000;
const OUTBOX_FLUSH_LIMIT = 1000;
/** The host has this long to send its first `hello`. */
const HELLO_TIMEOUT_MS = 5_000;
/** S18 held a channel open 60 min with 20 s pings; two misses terminate. */
const PING_INTERVAL_MS = 20_000;
const PING_MISS_LIMIT = 2;

/** #376 — how long the hello holds the outbox drain for the resume/new
 *  command's ack. Sized for a cold ACP spawn plus a multi-turn `session/load`
 *  replay (S19: a five-turn replay completed in a few seconds), and far
 *  inside #375's 300 s wake wait. A timeout fails open to the drain, whose
 *  prompts still carry their own harness-id hint. */
const RESUME_GATE_TIMEOUT_MS = 30_000;

/** The session stores the channel reads. The bound forms live in
 *  `sessions/index.ts`; the channel never sees a pool. */
export interface SessionStore {
  listForAgent(agentId: string, limit: number): Promise<SessionRow[]>;
  getForAgent(agentId: string, sessionId: string): Promise<SessionRow | undefined>;
  bindHarnessSession(sessionId: string, harnessSessionId: string): Promise<SessionRow | undefined>;
  /** #376 — the fallback's new harness session wins (see the store). */
  replaceHarnessSession(
    sessionId: string,
    harnessSessionId: string,
  ): Promise<SessionRow | undefined>;
  end(sessionId: string): Promise<SessionRow | undefined>;
}

export interface SessionEventStore {
  append(draft: SessionEventDraft): Promise<AppendSessionEventResult>;
  /** #356 — one transaction: the `requested` event and its permission row
   *  commit together. Required (not optional): a miswired app is a compile
   *  error, never a silently unrow'd approval. */
  appendPermissionRequested(
    draft: SessionEventDraft,
    input: InsertPermissionRequestInput,
  ): Promise<AppendSessionEventResult>;
}

export interface SessionOutboxStore {
  /** #375 — the sessions with at least one undelivered command; the drain
   *  walks each session's keyset separately because acceptance order is per
   *  session. */
  listPendingSessions(agentId: string): Promise<string[]>;
  /** Acceptance order within the session (#375); `after` is the previous
   *  page's last `acceptSeq` (a monotone number unique per session,
   *  migration `030`). */
  listUndelivered(
    agentId: string,
    sessionId: string,
    limit: number,
    after?: number,
  ): Promise<OutboxRow[]>;
  markDelivered(agentId: string, id: string): Promise<boolean>;
}

export interface ChannelLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface SessionChannelDeps {
  store: Pick<AgentStore, 'getAgentWithShares'>;
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  frameRate: number;
  upgradeRoutes: UpgradeRoute[];
  log: ChannelLog;
  /** #356 — the deploy setting every `requested` row's `expires_at` uses
   *  (the same value #354 composes into the sandbox as the host backstop). */
  permissionTimeoutS: number;
  /** #376 — the harness catalog's `sessionResume` for this agent (one PK read
   *  per hello). Required: a forgotten production wiring is a compile error,
   *  never a silent "never resume". DB-free test blocks pass
   *  `async () => false` (the fail-closed new-session path). */
  sessionResumeSupported: (agent: Agent) => Promise<boolean>;
  /** Test seam; production uses RESUME_GATE_TIMEOUT_MS. */
  resumeGateTimeoutMs?: number;
  /** #355 wires the in-process event bus; absent is a no-op in #353. */
  publish?: (event: SessionEvent) => void;
  /** #361 — the session presence tier: a stored `status` event writes it,
   *  an identity-checked close clears it. Injected (the collector's
   *  `upsertReported` pattern), never a pool. */
  upsertSession: (
    agentId: string,
    input: { state: string; kind: string | null },
  ) => Promise<unknown>;
  clearSession: (agentId: string) => Promise<unknown>;
  /** Test seam; production uses the module constants. */
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  registry?: ChannelRegistry;
}

// #361 — one presence chain per agent: the session-tier write and the close
// clear run in enqueue order across sockets, so a predecessor's in-flight
// write can never commit after (and clobber) a successor's, and a clear
// always runs after the writes enqueued before it. The queue's map entry is
// dropped once the chain drains.
const presenceChains = new Map<string, Promise<void>>();

function enqueuePresence(agentId: string, run: () => Promise<void>): Promise<void> {
  const next = (presenceChains.get(agentId) ?? Promise.resolve()).catch(() => undefined).then(run);
  presenceChains.set(agentId, next);
  void next
    .catch(() => undefined)
    .then(() => {
      if (presenceChains.get(agentId) === next) {
        presenceChains.delete(agentId);
      }
    });
  return next;
}

interface ChannelState {
  hello: boolean;
  closeReason: string;
  events: number;
  commands: number;
}

function rawBytes(data: RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.length, 0);
  }
  return Buffer.isBuffer(data) ? data.length : data.byteLength;
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function secretMatches(value: string, expectedHex: string): boolean {
  const actual = sha256Hex(value);
  if (actual.length !== expectedHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

function send(socket: WebSocket, frame: SessionFrame | Record<string, unknown>): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(frame));
  }
}

function closeWith(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    socket.terminate();
  }
}

/** #376 — the most recently active session a fresh host can continue:
 *  active, harness session id stored, content not deleted. Recency is
 *  `lastEventAt ?? createdAt` (ISO-8601 UTC, so string order is time order);
 *  `lastSeq` then `id` break ties deterministically. */
function selectResumeTarget(sessions: readonly SessionRow[]): ResumeTarget | undefined {
  let best: ResumeTarget | undefined;
  let bestAt = '';
  for (const session of sessions) {
    const harnessSessionId = session.harnessSessionId;
    if (
      session.state !== 'active' ||
      harnessSessionId === null ||
      session.contentDeletedAt !== null
    ) {
      continue;
    }
    const at = session.lastEventAt ?? session.createdAt;
    if (
      best === undefined ||
      at > bestAt ||
      (at === bestAt && session.lastSeq > best.session.lastSeq) ||
      (at === bestAt && session.lastSeq === best.session.lastSeq && session.id > best.session.id)
    ) {
      best = { session, harnessSessionId };
      bestAt = at;
    }
  }
  return best;
}

interface ChannelLookup {
  agentId: string;
  /** #376 — the catalog read at hello (`harness`, and the create-time pin the
   *  console composed). */
  agent: Agent;
  key: ChannelKeyRow;
}

/** #376 — the session the connect gate continues, with the id narrowed. */
interface ResumeTarget {
  session: SessionRow;
  harnessSessionId: string;
}

/** #376 — one synthesized command per hello whose ack releases the drain. */
interface ResumeGate {
  id: string;
  timer: NodeJS.Timeout;
}

/**
 * Registers the `/agent-channel/` upgrade surface. The caller owns the one
 * dispatcher (`app.ts` installs it after every surface has pushed its route).
 */
export function registerSessionChannelRoutes(deps: SessionChannelDeps): void {
  const registry = deps.registry ?? createChannelRegistry();
  const frameRate = deps.frameRate;
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * SESSION_FRAME_MAX_BYTES,
  });

  function handleUpgrade(
    req: Parameters<UpgradeRoute['handle']>[0],
    socket: Parameters<UpgradeRoute['handle']>[1],
    head: Buffer,
    _url: URL,
    pathname: string,
  ): void {
    const rawId = pathname.slice(CONSOLE_CHANNEL_PATH_PREFIX.length);
    if (!AGENT_ID_PATTERN.test(rawId)) {
      rejectUpgrade(socket, 404, 'agent_not_found');
      return;
    }
    const token = bearerToken(req.headers.authorization);
    if (token === undefined) {
      rejectUpgrade(socket, 401, 'channel_unauthorized');
      return;
    }
    const lookup = (async (): Promise<ChannelLookup | undefined> => {
      const found = await deps.store.getAgentWithShares(rawId);
      if (found === undefined) {
        return undefined;
      }
      const key = await deps.keyStore.get(rawId);
      if (key === undefined) {
        return undefined;
      }
      return { agentId: rawId, agent: found.agent, key };
    })();
    void (async () => {
      let outcome: UpgradeLookup<ChannelLookup>;
      try {
        outcome = await awaitUpgradeLookup(socket, lookup);
      } catch (err) {
        deps.log.error(
          { agentId: rawId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session channel: agent lookup failed',
        );
        rejectUpgrade(socket, 500, 'channel_lookup_failed');
        return;
      }
      if (outcome.kind === 'timeout') {
        rejectUpgrade(socket, 503, 'channel_lookup_timeout');
        return;
      }
      if (outcome.kind === 'gone' || outcome.found === undefined) {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      if (!secretMatches(token, outcome.found.key.keySha256)) {
        rejectUpgrade(socket, 401, 'channel_unauthorized');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        attach(ws, outcome.found as ChannelLookup);
      });
    })();
  }

  function attach(ws: WebSocket, lookup: ChannelLookup): void {
    const { agentId } = lookup;
    const state: ChannelState = { hello: false, closeReason: 'peer', events: 0, commands: 0 };
    let tokens = frameRate * 2;
    let lastRefill = Date.now();
    let missedPings = 0;
    let helloTimer: NodeJS.Timeout | undefined;
    let pingTimer: NodeJS.Timeout | undefined;
    let queue = Promise.resolve();

    const resumeGateTimeoutMs = deps.resumeGateTimeoutMs ?? RESUME_GATE_TIMEOUT_MS;
    let resumeGate: ResumeGate | undefined;

    const clearResumeGate = (): void => {
      if (resumeGate !== undefined) {
        clearTimeout(resumeGate.timer);
        resumeGate = undefined;
      }
    };

    const close = (code: number, reason: string): void => {
      state.closeReason = reason;
      closeWith(ws, code, reason);
    };

    // Token bucket: `frameRate` frames/s with a 2x burst; every inbound frame
    // (including hello/ack) costs one token.
    const allowFrame = (): boolean => {
      const now = Date.now();
      tokens = Math.min(frameRate * 2, tokens + ((now - lastRefill) / 1000) * frameRate);
      lastRefill = now;
      if (tokens < 1) {
        return false;
      }
      tokens -= 1;
      return true;
    };

    const flushResume = (sessions: readonly SessionRow[]): void => {
      for (const session of sessions) {
        // The resume ack carries no host id; the host trims its journal from
        // event acks, where the host id is known.
        send(ws, {
          type: 'ack',
          sessionId: session.id,
          upTo: session.lastSeq,
          hostEventId: '',
        });
      }
    };

    // #375 — the ordered outbox drain. The socket registered before this ran
    // is replay-pending: the registry refuses command sends and records a
    // nudge instead, so a prompt committed mid-drain cannot overtake the
    // backlog. The walk is per session — acceptance order is per session —
    // and keyset-paged over the durable outbox in that session's acceptance
    // order (`accept_seq`, migration `030`: the accepting event's `seq` or
    // the session counter's next number, both assigned under the session row
    // lock inside the accepting transaction, so it is the accepting
    // transaction's commit order — the `202` is answered after that commit —
    // not the transaction-start `created_at`).
    // A row that commits late can therefore never sort behind the cursor —
    // no higher number can commit before it within the session — which is
    // the ordering a `created_at` cursor could not give. A full page asks
    // for the rows after its last acceptance number, so a backlog larger
    // than one page is fully sent before the socket may turn ready. Ids
    // already sent are skipped (a row stays undelivered until its
    // `command_ack`). A nudge restarts the walk from the oldest pending
    // session, so a row accepted after the last read still goes out before
    // the socket turns ready. Only when no nudge is pending does the channel
    // turn ready — that check and `markReady` run without an await between
    // them, so a send either lands in this drain or starts after it.
    const drainOutbox = async (): Promise<void> => {
      const sent = new Set<string>();
      for (;;) {
        for (const sessionId of await deps.outboxStore.listPendingSessions(agentId)) {
          let after: number | undefined;
          for (;;) {
            const pending = await deps.outboxStore.listUndelivered(
              agentId,
              sessionId,
              OUTBOX_FLUSH_LIMIT,
              after,
            );
            for (const row of pending) {
              if (sent.has(row.id)) {
                continue;
              }
              sent.add(row.id);
              send(ws, { type: 'command', id: row.id, command: row.payload });
              state.commands += 1;
            }
            if (pending.length < OUTBOX_FLUSH_LIMIT) {
              break;
            }
            after = pending.at(-1)?.acceptSeq;
          }
        }
        if (!registry.takeQueued(agentId, ws)) {
          break;
        }
      }
      registry.markReady(agentId, ws);
    };

    /** #376 — runs the held drain; a replaced/closed socket never drains. */
    const startDrain = async (): Promise<void> => {
      if (!registry.isCurrent(agentId, ws)) {
        return;
      }
      try {
        await drainOutbox();
      } catch (err) {
        deps.log.error(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session channel: resume flush failed',
        );
        close(1011, 'resume_failed');
      }
    };

    // #374 (fix r10) — delivery without a later hello. A message accepted
    // while the intent looked stopped leaves its prompt in the outbox, and
    // the wake can restore `running` on the SAME sandbox (or the reconciler
    // aborts the stop it claimed), so no hello follows to replay it. The
    // accept, and the reconciler's aborted stop, ask this channel for the
    // same ordered walk again. One walk at a time: a request inside a walk
    // sets the flag the walk re-reads. The walk is idempotent — only
    // un-ACKed rows are re-offered, in `accept_seq` order, and the host
    // de-duplicates by command id.
    let drainRequested = false;
    let drainRunning = false;
    const requestDrain = (): void => {
      if (!registry.isCurrent(agentId, ws)) {
        return;
      }
      drainRequested = true;
      if (drainRunning) {
        return;
      }
      drainRunning = true;
      void (async () => {
        try {
          while (drainRequested) {
            drainRequested = false;
            await drainOutbox();
          }
        } catch (err) {
          deps.log.error(
            { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session channel: outbox drain failed',
          );
          close(1011, 'resume_failed');
        } finally {
          drainRunning = false;
        }
      })();
    };

    /** #376 — the connect gate. No eligible session: drain now. Otherwise
     *  send ONE synthesized command (the catalog's `sessionResume` picks
     *  `session_load` vs `session_new` + `continuesFrom`) and hold the drain
     *  for its ack; the timeout fails open. The host decides freshness, so a
     *  reconnect's load is a no-op there (D4). */
    const openResumeGate = async (sessions: readonly SessionRow[]): Promise<void> => {
      const target = selectResumeTarget(sessions);
      if (target === undefined) {
        await startDrain();
        return;
      }
      const resume = await deps.sessionResumeSupported(lookup.agent);
      if (!registry.isCurrent(agentId, ws)) {
        return;
      }
      const command: SessionCommand = resume
        ? {
            kind: 'session_load',
            sessionId: target.session.id,
            harnessSessionId: target.harnessSessionId,
          }
        : {
            kind: 'session_new',
            sessionId: target.session.id,
            continuesFrom: target.harnessSessionId,
          };
      const id = randomUUID();
      resumeGate = {
        id,
        timer: setTimeout(() => {
          if (resumeGate?.id !== id) {
            return;
          }
          resumeGate = undefined;
          deps.log.warn(
            { agentId, sessionId: target.session.id },
            'session channel: resume gate timed out',
          );
          void startDrain();
        }, resumeGateTimeoutMs),
      };
      send(ws, { type: 'command', id, command });
      state.commands += 1;
    };

    const onHello = async (frame: { protocol: number; agentId: string }): Promise<void> => {
      if (state.hello) {
        close(SESSION_CLOSE_PROTOCOL, 'duplicate_hello');
        return;
      }
      if (frame.protocol !== SESSION_PROTOCOL_VERSION) {
        close(SESSION_CLOSE_PROTOCOL, 'protocol');
        return;
      }
      if (frame.agentId !== agentId) {
        close(SESSION_CLOSE_FOREIGN, 'foreign_agent');
        return;
      }
      state.hello = true;
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer);
        helloTimer = undefined;
      }
      const previous = registry.register(agentId, ws, requestDrain);
      if (previous !== undefined) {
        closeWith(previous, SESSION_CLOSE_REPLACED, 'replaced');
      }
      deps.log.info({ agentId }, 'session channel open');
      try {
        const sessions = await deps.sessionStore.listForAgent(agentId, RESUME_SESSION_LIMIT);
        flushResume(sessions);
        // #375 — a replacement during the resume reads owns the next drain;
        // this socket must not keep draining or turn anything ready.
        if (!registry.isCurrent(agentId, ws)) {
          return;
        }
        await openResumeGate(sessions);
      } catch (err) {
        deps.log.error(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session channel: resume flush failed',
        );
        close(1011, 'resume_failed');
      }
    };

    // #362 — a session whose row is gone (owner delete, or an id that never
    // belonged to this agent) or whose content retention already deleted is
    // terminal per session: tell the host to drop its unacknowledged events
    // instead of closing the whole channel, so a delete/expiry that raced a
    // disconnect cannot turn into a reconnect/replay loop and the agent's
    // other sessions stay live. Nothing is stored, acked or published; ids
    // only (invariant 9).
    const revokeSession = (
      sessionId: string,
      reason: 'session_deleted' | 'session_not_found',
      log: { code: string; message: string },
    ): void => {
      send(ws, { type: 'revoked', sessionId, reason });
      deps.log.warn({ agentId, sessionId, code: log.code }, log.message);
    };
    const revokeMissing = (sessionId: string): void => {
      revokeSession(sessionId, 'session_not_found', {
        code: 'session_not_found',
        message: 'session event refused: session not found',
      });
    };

    const onEvent = async (draft: SessionEventDraft): Promise<void> => {
      const session = await deps.sessionStore.getForAgent(agentId, draft.sessionId);
      if (session === undefined) {
        revokeMissing(draft.sessionId);
        return;
      }
      const permission = permissionRequestInput(draft, agentId, deps.permissionTimeoutS);
      let appended: AppendSessionEventResult;
      try {
        appended =
          permission === undefined
            ? await deps.eventStore.append(draft)
            : await deps.eventStore.appendPermissionRequested(draft, permission);
      } catch (err) {
        if (err instanceof SessionContentDeletedError) {
          // #362 — a late host event (a replay after reconnect) for a session
          // whose content retention deleted. The row and its next_seq stay
          // (that is what keeps a stale resume cursor safe), so the per-session
          // `revoked` frame is what makes the host drop its unacknowledged
          // journal lines: without it one event per reconnect would replay
          // forever. Nothing is stored, acked or published, and the channel
          // stays open for every other session. Ids only: never the payload
          // (invariant 9).
          revokeSession(draft.sessionId, 'session_deleted', {
            code: 'content_deleted',
            message: 'session event refused: content deleted',
          });
          return;
        }
        if (err instanceof SessionNotFoundError) {
          // The owner deleted the row between the check above and the
          // append's row lock: the same per-session terminal answer.
          revokeMissing(draft.sessionId);
          return;
        }
        throw err;
      }
      if (draft.type === 'lifecycle') {
        const { state: lifecycleState, harnessSessionId, continuesFrom } = draft.payload;
        if (
          (lifecycleState === 'started' || lifecycleState === 'resumed') &&
          typeof harnessSessionId === 'string' &&
          harnessSessionId.length > 0
        ) {
          // #376 — a `started` carrying `continuesFrom` replaced the stored
          // harness session: the new id wins. The ordinary bind stays
          // first-wins so a replayed started/resumed event can never clobber a
          // newer binding.
          if (lifecycleState === 'started' && continuesFrom !== undefined) {
            await deps.sessionStore.replaceHarnessSession(draft.sessionId, harnessSessionId);
          } else {
            await deps.sessionStore.bindHarnessSession(draft.sessionId, harnessSessionId);
          }
        } else if (lifecycleState === 'ended') {
          await deps.sessionStore.end(draft.sessionId);
        }
      }
      state.events += 1;
      deps.publish?.({ ...draft, seq: appended.seq } as SessionEvent);
      // #361 — the session presence tier: a stored `status` event is the only
      // writer (never the payload's detail/commandId). Awaited inside the
      // frame queue so a write still in flight at disconnect finishes before
      // the close-path clear (security review LOW); a failed write is logged
      // and never fails the channel.
      if (draft.type === 'status') {
        const { state, detail } = draft.payload;
        await enqueuePresence(agentId, async () => {
          // A replaced socket's queued write is dropped at its turn; a write
          // that already passed this check still orders before a successor's
          // (per-agent FIFO), so the live tier is never clobbered.
          if (!registry.isCurrent(agentId, ws)) {
            return;
          }
          await deps
            .upsertSession(agentId, {
              state,
              kind: state === 'blocked' && detail === 'permission_requested' ? 'permission' : null,
            })
            .catch((err: unknown) =>
              deps.log.warn(
                { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                'session presence write failed',
              ),
            );
          // The write may land after its channel left and after a successor's
          // close already cleared: never leave an unaged tier with no live
          // channel (replaced-socket sequence, acceptance review).
          if (!registry.has(agentId)) {
            await deps
              .clearSession(agentId)
              .catch((err: unknown) =>
                deps.log.warn(
                  { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                  'session presence clear failed',
                ),
              );
          }
        }).catch((err: unknown) =>
          deps.log.warn(
            { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session presence chain failed',
          ),
        );
      }
      send(ws, {
        type: 'ack',
        sessionId: draft.sessionId,
        upTo: appended.seq,
        hostEventId: draft.hostEventId,
      });
    };

    const onMessage = async (data: RawData, isBinary: boolean): Promise<void> => {
      if (isBinary) {
        close(SESSION_CLOSE_PROTOCOL, 'binary_frame');
        return;
      }
      if (rawBytes(data) > SESSION_FRAME_MAX_BYTES) {
        close(SESSION_CLOSE_FRAME_TOO_LARGE, 'frame_too_large');
        return;
      }
      if (!allowFrame()) {
        close(SESSION_CLOSE_RATE_LIMIT, 'rate_limit');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText(data));
      } catch {
        close(SESSION_CLOSE_PROTOCOL, 'invalid_json');
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        close(SESSION_CLOSE_PROTOCOL, 'invalid_frame');
        return;
      }
      const frame = parsed as Record<string, unknown>;
      switch (frame.type) {
        case 'hello': {
          if (
            typeof frame.protocol !== 'number' ||
            !Number.isInteger(frame.protocol) ||
            typeof frame.agentId !== 'string' ||
            frame.agentId.length === 0
          ) {
            close(SESSION_CLOSE_PROTOCOL, 'invalid_hello');
            return;
          }
          await onHello({ protocol: frame.protocol, agentId: frame.agentId });
          return;
        }
        case 'event': {
          if (!state.hello) {
            close(SESSION_CLOSE_PROTOCOL, 'hello_required');
            return;
          }
          const checked = checkSessionEventDraft(frame.event);
          if (!checked.ok) {
            close(
              checked.reason === 'too_large'
                ? SESSION_CLOSE_FRAME_TOO_LARGE
                : SESSION_CLOSE_PROTOCOL,
              checked.reason,
            );
            return;
          }
          await onEvent(checked.event);
          return;
        }
        case 'command_ack': {
          if (!state.hello || typeof frame.id !== 'string' || frame.id.length === 0) {
            close(SESSION_CLOSE_PROTOCOL, 'invalid_command_ack');
            return;
          }
          // #376 — the resume/new command's ack releases the held drain. The
          // gate id is synthesized and never belongs to an outbox row, so the
          // delivery write is skipped for it.
          if (resumeGate !== undefined && frame.id === resumeGate.id) {
            clearResumeGate();
            await startDrain();
            return;
          }
          await deps.outboxStore.markDelivered(agentId, frame.id);
          return;
        }
        default:
          close(SESSION_CLOSE_PROTOCOL, 'unexpected_frame');
      }
    };

    ws.on('message', (data, isBinary) => {
      queue = queue
        .then(() => onMessage(data, isBinary))
        .catch((err: unknown) => {
          deps.log.error(
            { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session channel: frame handling failed',
          );
          close(1011, 'internal_error');
        });
    });

    ws.on('pong', () => {
      missedPings = 0;
    });
    pingTimer = setInterval(() => {
      if (missedPings >= PING_MISS_LIMIT) {
        close(1011, 'ping_timeout');
        return;
      }
      missedPings += 1;
      try {
        ws.ping();
      } catch {
        close(1011, 'ping_failed');
      }
    }, pingIntervalMs);

    helloTimer = setTimeout(() => {
      if (!state.hello) {
        close(SESSION_CLOSE_PROTOCOL, 'hello_timeout');
      }
    }, helloTimeoutMs);

    ws.on('close', (code) => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      clearResumeGate();
      // #361 — the session tier's lifetime is the connection. Only the socket
      // that was still the registered one may clear it: a replaced socket's
      // close must not clear its successor's tier. Chained onto the frame
      // queue (prior errors swallowed) so an in-flight status write always
      // lands before the clear — otherwise it could resurrect the tier.
      if (registry.remove(agentId, ws)) {
        void enqueuePresence(agentId, async () => {
          // A successor may have registered before this clear's turn: its
          // tier is live, so the predecessor must not clear it.
          if (registry.has(agentId)) {
            return;
          }
          await deps
            .clearSession(agentId)
            .catch((err: unknown) =>
              deps.log.warn(
                { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                'session presence clear failed',
              ),
            );
        });
      }
      deps.log.info(
        {
          agentId,
          closeCode: code,
          reason: state.closeReason,
          events: state.events,
          commands: state.commands,
        },
        'session channel closed',
      );
    });
    ws.on('error', (err: NodeJS.ErrnoException) => {
      deps.log.warn({ agentId, code: err.code ?? null }, 'session channel socket error');
    });
  }

  deps.upgradeRoutes.push({ pathPrefix: CONSOLE_CHANNEL_PATH_PREFIX, handle: handleUpgrade });
}
