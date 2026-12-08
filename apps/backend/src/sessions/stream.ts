// Session event stream (#355, M23; ADR-016 § Decision D7). Server-sent
// events on a plain authenticated GET, plus the POST routes in `routes.ts`,
// is the FINAL transport for the session layer: the ticketed-WebSocket
// fallback on the `/term` pattern is documented in ADR-016 and deliberately
// not built. One serialized writer per stream; no compression plugin exists
// and `reply.hijack()` bypasses Fastify's onSend/serialization pipeline, so
// `text/event-stream` is never gzipped or buffered.
//
// Resume is purely sequence-based: `Last-Event-ID` (header first) or
// `?after=` names the last seq the client saw, the stream subscribes BEFORE
// reading the backlog, buffers live events until the backlog cursor passes
// them, and de-duplicates by `seq`. There is no server-side per-client
// cursor.
//
// Invariant 9: frames carry conversation content, logs do not. Only ids,
// seqs, counts, statuses and close reasons may be logged.
import type { SessionEvent } from '@agents-jukebox/shared';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';

import { type AgentErrorBody, agentError } from '../agents/access.js';
import type { TermPrincipal } from '../auth/tickets.js';
import type { TermRevocation } from '../term/revocation.js';
import type { SessionBus } from './bus.js';

export const SESSION_STREAM_HEARTBEAT_MS = 15_000;
export const STREAM_LIMIT_REACHED: AgentErrorBody = agentError(
  'stream_limit_reached',
  'too many open session streams',
);
export const SESSION_STREAM_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const;

/** Bytes a client may fall behind by — in the emit queue or in the
 *  pre-backlog live buffer — before the stream is destroyed; the client
 *  resumes from `Last-Event-ID`. */
const PENDING_BYTES_MAX = 1_048_576;
const BACKLOG_PAGE_SIZE_DEFAULT = 500;

export interface SessionStreamLimits {
  maxPerAgent: number;
  maxPerUser: number;
}

export interface SessionStreamDeps {
  listEvents(sessionId: string, afterSeq?: number, limit?: number): Promise<SessionEvent[]>;
  /** #271 — the highest stored seq (the heartbeat's repair check); absent in
   *  fixtures that do not exercise the cross-pod repair. */
  maxSeq?: (sessionId: string) => Promise<number | undefined>;
  bus: Pick<SessionBus, 'subscribe'>;
  revocation?: Pick<TermRevocation, 'registerStream'>;
  /** #362 — the post-registration existence re-check. A delete can commit
   *  after the route's lookup and before this stream reached `openStreams`;
   *  the route's `closeSession` would then have missed it and the entry
   *  would hold a heartbeat slot forever. Absent in fixtures that do not
   *  exercise the race. */
  sessionExists?: (agentId: string, sessionId: string) => Promise<boolean>;
  limits: SessionStreamLimits;
  log: Pick<FastifyBaseLogger, 'warn'>;
  /** Test seams only; production uses the module constants. */
  heartbeatMs?: number;
  backlogPageSize?: number;
}

export interface OpenSessionStreamInput {
  req: FastifyRequest;
  reply: FastifyReply;
  agentId: string;
  sessionId: string;
  /** The caller's principal snapshot: `callerFromRequest(req, adminGroup)`. */
  principal: TermPrincipal;
  after: number;
}

export interface SessionStreams {
  open(
    input: OpenSessionStreamInput,
  ): Promise<{ ok: true } | { ok: false; status: 429; body: AgentErrorBody }>;
  closeAll(reason: 'shutdown'): void;
  /** Owner delete (#362): close every open stream of ONE session with the
   *  existing `revoked` frame and terminal FIN. Per-session by design — the
   *  agent's other conversations stay open (never `closeAll`). */
  closeSession(agentId: string, sessionId: string): void;
}

interface StreamEntry {
  raw: FastifyReply['raw'];
  agentId: string;
  sub: string;
  sessionId: string;
  closed: boolean;
  lastSeq: number;
  backlogDone: boolean;
  buffered: SessionEvent[];
  bufferedBytes: number;
  /** #271 — a seq gap found on a live event is being filled from the
   *  backlog; live events buffer meanwhile so the fill's older seqs are not
   *  deduped away by a newer one arriving first. */
  fillingGap: boolean;
  queue: string[];
  pendingBytes: number;
  pumping: boolean;
  unsubscribe?: () => void;
  timer?: NodeJS.Timeout;
}

export function createSessionStreams(deps: SessionStreamDeps): SessionStreams {
  const byAgent = new Map<string, number>();
  const byUser = new Map<string, number>();
  const openStreams = new Set<StreamEntry>();
  const heartbeatMs = deps.heartbeatMs ?? SESSION_STREAM_HEARTBEAT_MS;
  const backlogPageSize = deps.backlogPageSize ?? BACKLOG_PAGE_SIZE_DEFAULT;

  /** Releases every admission slot exactly once and stops the side effects
   *  (timer, bus subscription). Idempotent through `entry.closed`. */
  function release(entry: StreamEntry): void {
    const agentCount = byAgent.get(entry.agentId);
    if (agentCount !== undefined) {
      if (agentCount <= 1) byAgent.delete(entry.agentId);
      else byAgent.set(entry.agentId, agentCount - 1);
    }
    const userCount = byUser.get(entry.sub);
    if (userCount !== undefined) {
      if (userCount <= 1) byUser.delete(entry.sub);
      else byUser.set(entry.sub, userCount - 1);
    }
    openStreams.delete(entry);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.unsubscribe?.();
    entry.unsubscribe = undefined;
  }

  /** A client disconnect or a local failure: no frame, no error body (the
   *  reply is already claimed). */
  function teardown(entry: StreamEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.buffered.length = 0;
    entry.bufferedBytes = 0;
    entry.queue.length = 0;
    entry.pendingBytes = 0;
    release(entry);
  }

  function destroy(entry: StreamEntry): void {
    teardown(entry);
    try {
      entry.raw.destroy();
    } catch {
      // Already gone; nothing to do.
    }
  }

  /** A protocol close (revocation or shutdown): one final `revoked` frame
   *  then FIN, so the socket closes and the shutdown drain never waits on a
   *  keep-alive SSE connection. Pending frames are dropped. */
  function close(entry: StreamEntry, reason: 'revoked' | 'shutdown'): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.buffered.length = 0;
    entry.bufferedBytes = 0;
    entry.queue.length = 0;
    entry.pendingBytes = 0;
    release(entry);
    const raw = entry.raw;
    if (raw.destroyed || raw.writableEnded) return;
    try {
      raw.write(
        `event: revoked\ndata: ${JSON.stringify({ sessionId: entry.sessionId, reason })}\n\n`,
      );
      raw.shouldKeepAlive = false;
      raw.end();
    } catch {
      raw.destroy();
    }
  }

  function waitForDrain(entry: StreamEntry): Promise<boolean> {
    const raw = entry.raw;
    return new Promise<boolean>((resolve) => {
      const done = (writable: boolean): void => {
        raw.off('drain', onDrain);
        raw.off('error', onError);
        raw.off('close', onClose);
        resolve(writable);
      };
      const onDrain = (): void => done(true);
      const onError = (): void => done(false);
      const onClose = (): void => done(false);
      raw.once('drain', onDrain);
      raw.once('error', onError);
      raw.once('close', onClose);
    });
  }

  async function pump(entry: StreamEntry): Promise<void> {
    if (entry.pumping) return;
    entry.pumping = true;
    try {
      while (!entry.closed && entry.queue.length > 0) {
        const frame = entry.queue.shift();
        if (frame === undefined) break;
        entry.pendingBytes -= Buffer.byteLength(frame, 'utf8');
        resetHeartbeat(entry);
        try {
          if (!entry.raw.write(frame)) {
            const writable = await waitForDrain(entry);
            if (!writable) {
              destroy(entry);
              return;
            }
          }
        } catch {
          destroy(entry);
          return;
        }
      }
    } finally {
      entry.pumping = false;
    }
  }

  function enqueue(entry: StreamEntry, frame: string): void {
    if (entry.closed) return;
    entry.pendingBytes += Buffer.byteLength(frame, 'utf8');
    if (entry.pendingBytes > PENDING_BYTES_MAX) {
      destroy(entry);
      return;
    }
    entry.queue.push(frame);
    void pump(entry);
  }

  /** A live event that commits while the backlog is still being paged in.
   *  Bounded by the same byte cap as the emit queue: a producer that floods
   *  this window closes the stream (the client resumes from `Last-Event-ID`)
   *  instead of growing the buffer without limit. */
  function bufferLive(entry: StreamEntry, event: SessionEvent): void {
    entry.bufferedBytes += Buffer.byteLength(JSON.stringify(event), 'utf8');
    if (entry.bufferedBytes > PENDING_BYTES_MAX) {
      destroy(entry);
      return;
    }
    entry.buffered.push(event);
  }

  function emit(entry: StreamEntry, event: SessionEvent): void {
    if (entry.closed) return;
    // Dedupe by seq only: a live event that also appeared in a backlog page
    // is sent once.
    if (event.seq <= entry.lastSeq) return;
    entry.lastSeq = event.seq;
    enqueue(entry, `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  /** #271 — a cross-pod notice can be lost (a LISTEN reconnect); a live
   *  event whose seq skips ahead means one or more earlier events are
   *  missing. Read them from the store before emitting the new one, so the
   *  stream's own cursor never runs past an event it never sent. */
  async function fillGap(entry: StreamEntry, sessionId: string): Promise<void> {
    if (entry.closed || entry.fillingGap) return;
    entry.fillingGap = true;
    entry.backlogDone = false;
    try {
      // Up to four passes: a second gap can open while a page is being read
      // (a live event buffered past another lost notice). Each pass re-reads
      // from the cursor; the final flush refuses to send past any gap.
      for (let pass = 0; pass < 4; pass += 1) {
        let cursor = entry.lastSeq;
        try {
          for (;;) {
            if (entry.closed) return;
            const page = await deps.listEvents(sessionId, cursor, backlogPageSize);
            if (entry.closed) return;
            for (const event of page) emit(entry, event);
            if (page.length < backlogPageSize) break;
            const last = page[page.length - 1];
            if (last === undefined) break;
            cursor = last.seq;
          }
        } catch (err) {
          deps.log.warn(
            { sessionId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session stream gap fill failed',
          );
          destroy(entry);
          return;
        }
        entry.buffered.sort((a, b) => a.seq - b.seq);
        const oldest = entry.buffered[0];
        if (oldest !== undefined && oldest.seq > entry.lastSeq + 1) {
          continue;
        }
        break;
      }
      entry.buffered.sort((a, b) => a.seq - b.seq);
      const buffered = entry.buffered.splice(0);
      entry.bufferedBytes = 0;
      for (const event of buffered) {
        if (entry.closed) return;
        if (event.seq > entry.lastSeq + 1) {
          // Never send a newer event past a gap: the client resumes.
          destroy(entry);
          return;
        }
        emit(entry, event);
      }
    } finally {
      entry.fillingGap = false;
      entry.backlogDone = true;
    }
  }

  function resetHeartbeat(entry: StreamEntry): void {
    clearTimeout(entry.timer);
    const timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.closed) return;
      // #271 — the last event's notice can be the one lost: compare the
      // store's highest seq with the cursor on every heartbeat and repair.
      if (deps.maxSeq !== undefined && !entry.fillingGap && entry.backlogDone) {
        const sessionId = entry.sessionId;
        void deps
          .maxSeq(sessionId)
          .then((max) => {
            if (!entry.closed && max !== undefined && max > entry.lastSeq) {
              void fillGap(entry, sessionId);
            }
          })
          .catch(() => {
            // A read failure: the next heartbeat retries.
          });
      }
      enqueue(entry, ': keep-alive\n\n');
      resetHeartbeat(entry);
    }, heartbeatMs);
    // A stream must never keep the process (or a test) alive on its own.
    timer.unref();
    entry.timer = timer;
  }

  return {
    async open(input) {
      const { agentId, sessionId, principal, reply } = input;
      const agentCount = byAgent.get(agentId) ?? 0;
      if (agentCount >= deps.limits.maxPerAgent) {
        return { ok: false, status: 429 as const, body: STREAM_LIMIT_REACHED };
      }
      const userCount = byUser.get(principal.sub) ?? 0;
      // Admins are exempt from the per-user bound only; the per-agent bound
      // above still applies.
      if (!principal.admin && userCount >= deps.limits.maxPerUser) {
        return { ok: false, status: 429 as const, body: STREAM_LIMIT_REACHED };
      }
      byAgent.set(agentId, agentCount + 1);
      byUser.set(principal.sub, userCount + 1);

      const entry: StreamEntry = {
        raw: reply.raw,
        agentId,
        sub: principal.sub,
        sessionId,
        closed: false,
        lastSeq: input.after,
        backlogDone: false,
        buffered: [],
        bufferedBytes: 0,
        fillingGap: false,
        queue: [],
        pendingBytes: 0,
        pumping: false,
      };

      try {
        reply.hijack();
        reply.raw.writeHead(200, SESSION_STREAM_HEADERS);
        reply.raw.flushHeaders();
      } catch {
        // The reply is claimed; destroying it is the only safe answer.
        release(entry);
        reply.raw.destroy();
        return { ok: true };
      }

      openStreams.add(entry);
      // The RESPONSE's close: on modern Node the request's own IncomingMessage
      // emits 'close' when the request body completes, which would tear down
      // every stream immediately.
      reply.raw.once('close', () => teardown(entry));
      reply.raw.on('error', () => destroy(entry));

      // Registration re-checks once against a fresh row, so a revocation
      // that raced the route's lookup still closes this stream.
      deps.revocation?.registerStream(agentId, principal, {
        close: () => close(entry, 'revoked'),
        onClosed: (listener) => reply.raw.once('close', listener),
      });
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        teardown(entry);
        return { ok: true };
      }

      // #362 — the route looked the session up before calling `open`, so a
      // delete that committed in between found no entry for its
      // `closeSession`. The entry is registered now; re-reading the row
      // closes that window: a session already gone terminates here exactly
      // like a revoke (frame + FIN + slot release), and a delete arriving
      // after this read finds the entry in `openStreams`. A failed re-check
      // fails closed: a transient read error is not proof of deletion, so no
      // `revoked` frame, but the stream is released like a failed backlog
      // (a kept entry could hold a deleted session's heartbeat slot until
      // disconnect) and the client reconnects and re-checks.
      if (deps.sessionExists !== undefined) {
        let exists: boolean;
        try {
          exists = await deps.sessionExists(agentId, sessionId);
        } catch (err) {
          deps.log.warn(
            { sessionId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session stream existence re-check failed',
          );
          destroy(entry);
          return { ok: true };
        }
        if (entry.closed) return { ok: true };
        if (!exists) {
          close(entry, 'revoked');
          return { ok: true };
        }
      }

      // Subscribe BEFORE the backlog: a live event that commits while the
      // backlog is read is buffered and flushed after it.
      entry.unsubscribe = deps.bus.subscribe(sessionId, (event) => {
        if (entry.closed) return;
        if (!entry.backlogDone) {
          bufferLive(entry, event);
          return;
        }
        // #271 — a skipped seq means a lost cross-pod notice: fill it from
        // the store before this event, never past it.
        if (event.seq > entry.lastSeq + 1) {
          void fillGap(entry, sessionId);
          bufferLive(entry, event);
          return;
        }
        emit(entry, event);
      });

      resetHeartbeat(entry);

      let cursor = input.after;
      try {
        for (;;) {
          if (entry.closed) return { ok: true };
          const page = await deps.listEvents(sessionId, cursor, backlogPageSize);
          if (entry.closed) return { ok: true };
          for (const event of page) emit(entry, event);
          if (page.length < backlogPageSize) break;
          const last = page[page.length - 1];
          if (last === undefined) break;
          cursor = last.seq;
        }
      } catch (err) {
        deps.log.warn(
          { sessionId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session stream backlog failed',
        );
        destroy(entry);
        return { ok: true };
      }

      entry.backlogDone = true;
      entry.buffered.sort((a, b) => a.seq - b.seq);
      const buffered = entry.buffered.splice(0);
      entry.bufferedBytes = 0;
      for (const event of buffered) {
        // #271 — a buffered event that skips a seq means the notice for the
        // one before it was lost during the backlog window. End the stream
        // (the client resumes from Last-Event-ID) rather than skip an event.
        if (event.seq > entry.lastSeq + 1) {
          destroy(entry);
          return { ok: true };
        }
        emit(entry, event);
      }
      return { ok: true };
    },

    closeAll(reason) {
      for (const entry of [...openStreams]) close(entry, reason);
    },

    closeSession(agentId, sessionId) {
      for (const entry of [...openStreams]) {
        if (entry.agentId === agentId && entry.sessionId === sessionId) {
          close(entry, 'revoked');
        }
      }
    },
  };
}
