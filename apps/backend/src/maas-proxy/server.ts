// #230 (M19-b) / #125 — the translating proxy's Fastify instance. A SECOND
// entrypoint of the same image (`apps/backend/dist/maas-proxy.js`): no
// `createApp`, no auth plugin, no DB, no gateway connection, no static SPA.
//
// The surface is closed by construction: `GET /health` (unauthenticated,
// kubelet-only; it sits outside the Route's `/maas` prefix),
// `POST /maas/v1/messages` and `POST /maas/v1/responses` (bearer required).
// Every other method on those paths answers 405 `Allow: POST`, every other
// path 404 — it cannot become a general gateway. The messages path is
// #230's request-shape transform; the responses path is #125's stateless
// Responses ↔ chat-completions translator (codex 0.172 dropped
// `wire_api="chat"`, and MaaS's reliable tool-call surface is chat).
//
// Invariant 3: the `authorization` header is inspected exactly once, and only
// for the `Bearer ` scheme prefix — then forwarded verbatim and never
// decoded, logged, stored, cached or echoed in an error. Request/upstream
// error text never reaches the client (constant envelopes) and only the
// upstream STATUS reaches the log.
//
// `MAAS_PROXY_MAX_INFLIGHT` (review A): the Route is internet-reachable and
// the bearer cannot be validated locally, so a process-wide in-flight
// counter — incremented in the route's `onRequest`, i.e. before Fastify
// buffers the body, and released when the request settles — bounds the
// worst case at `maxInflight × bodyLimitBytes` of buffered request bytes
// (plus the translated chat object on the responses path, so roughly 2×
// bodyLimit per request) plus one upstream socket each. Above it the (N+1)-th
// request answers 429 `rate_limit_error` with `retry-after: 1` and never
// reaches the upstream. This is not a general rate limiter: no window, no
// per-key bucket.
//
// `MAAS_PROXY_REQUEST_TIMEOUT_MS` (review round 2, availability): the
// counter alone lets N stalled uploads (any `Bearer x` passes the prefix
// gate) hold every slot forever. Node's whole-request receive deadline
// closes such a request; its slot is then released by `onRequestAbort`, so
// the bound is self-healing. The deadline covers receiving the request only
// — a message that arrived in full leaves Node's tracking list, so a long
// streaming response is never cut.
//
// `STREAM_IDLE_TIMEOUT_MS` (#125): the responses path translates an upstream
// SSE body, so a stalled upstream must be bounded by the proxy itself —
// otherwise the client would sit in silence until the Route's 300 s edge
// timeout and get a 504 with no Responses terminal event. 60 s is longer
// than any plausible token gap and well under the Route's bound; on expiry
// the upstream body is cancelled and the translator emits its constant
// `response.failed` frame.

import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { UsageCounts } from '@agents-jukebox/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from 'fastify';
import Fastify, { LogController } from 'fastify';

import type { MaasProxyConfig } from './config.js';
import type { TranslatedChatRequest } from './responses-request.js';
import {
  MalformedResponsesBodyError,
  RESPONSES_PATH,
  translateResponsesRequest,
} from './responses-request.js';
import { ChatToResponsesTranslator, type StreamLimits } from './responses-stream.js';
import type { HoistResult } from './transform.js';
import { hoistInlineSystemEntries, MalformedMessagesBodyError } from './transform.js';
import { createUsageSniffer, UsageAggregator, type UsageSniffer } from './usage.js';
import { createUsageIngest, type UsageIngest } from './usage-ingest.js';

export { RESPONSES_PATH };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const MESSAGES_PATH = '/maas/v1/messages';
export const HEALTH_PATH = '/health';

/** The responses path's upstream-inactivity bound (#125). Construction
 *  option `streamIdleTimeoutMs` overrides it (test-only; not env config). */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

export type ProxyRouteKind = 'messages' | 'responses';

export type ProxyErrorStatus = 400 | 401 | 404 | 405 | 413 | 415 | 429 | 500 | 502 | 504;

export interface ProxyErrorBody {
  type: 'error';
  error: { type: string; message: string };
}

// Every message is a constant: no interpolation, no request text, no
// upstream text (invariant 3 / CWE-209).
const ERROR_TABLE: Record<ProxyErrorStatus, { type: string; message: string }> = {
  400: {
    type: 'invalid_request_error',
    message: 'request body is not a valid Anthropic Messages request',
  },
  401: { type: 'authentication_error', message: 'Authorization: Bearer is required' },
  404: { type: 'not_found_error', message: 'not found' },
  405: { type: 'invalid_request_error', message: 'method not allowed' },
  413: { type: 'invalid_request_error', message: 'request body too large' },
  415: { type: 'invalid_request_error', message: 'content-type must be application/json' },
  // Review A: the in-flight bound, answered before the body is read.
  429: { type: 'rate_limit_error', message: 'too many in-flight requests' },
  500: { type: 'api_error', message: 'proxy error' },
  502: { type: 'api_error', message: 'upstream unavailable' },
  504: { type: 'api_error', message: 'upstream timed out' },
};

// The responses path's local 400 names its own contract; every other status
// shares the table above.
const RESPONSES_400 = {
  type: 'invalid_request_error',
  message: 'request body is not a valid Responses request',
};

export function proxyError(
  status: ProxyErrorStatus,
  kind: ProxyRouteKind = 'messages',
): ProxyErrorBody {
  const entry = status === 400 && kind === 'responses' ? RESPONSES_400 : ERROR_TABLE[status];
  return { type: 'error', error: { type: entry.type, message: entry.message } };
}

// The only request headers that leave the proxy. `authorization` is the
// credential: inspected for the `Bearer ` scheme prefix only, then forwarded
// verbatim (never decoded, logged, stored or cached); `x-api-key` and
// `cookie` are deliberately absent — the supervisor substitutes a bearer,
// nothing else.
const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'anthropic-version',
  'anthropic-beta',
  'accept',
] as const;

// The only upstream response headers that reach the client. Everything else
// (content-length, content-encoding — fetch already decompressed —,
// transfer-encoding and every hop-by-hop header) is dropped by
// deny-by-default.
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'cache-control',
  'retry-after',
  'request-id',
  'x-request-id',
] as const;

// An id header is relayed only when it is a plain id: a value with CR/LF or
// an exotic byte must never reach the wire (#125 review r1).
const ID_HEADER_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** The allowlisted upstream response headers that ride to the client, minus
 *  `skip`. Both copy sites (the verbatim relay and the SSE header build) go
 *  through here so the id-header gate has exactly one implementation: a
 *  CR/LF-bearing or exotic `request-id`/`x-request-id` is dropped rather
 *  than written to the wire (#125 security review r1). */
function forwardableResponseHeaders(
  upstream: Response,
  skip: readonly string[] = [],
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    if (skip.includes(name)) {
      continue;
    }
    const value = upstream.headers.get(name);
    if (value === null) {
      continue;
    }
    if ((name === 'request-id' || name === 'x-request-id') && !ID_HEADER_PATTERN.test(value)) {
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

interface RequestRecord {
  startedAt: bigint;
  requestBytes: number;
  /** Which owner emits the one completion line — set before either can fire. */
  owner: 'handler' | null;
  /** True while this request holds an in-flight slot (review A). */
  counted: boolean;
  transformed: boolean | undefined;
  hoisted: number | undefined;
  upstreamStatus: number | undefined;
  responseBytes: number;
  // #125 — responses-path counters (absent from the messages line).
  streamed: boolean;
  toolCalls: number;
  textBytes: number;
  droppedItems: number;
}

// A WeakMap rather than a symbol property: the request type stays untouched
// (no `declare module 'fastify'` augmentation in this process) and the entry
// dies with the request.
const records = new WeakMap<FastifyRequest, RequestRecord>();

function isMediaType(value: string | string[] | null | undefined, expected: string): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const mediaType = value.split(';')[0];
  return mediaType !== undefined && mediaType.trim().toLowerCase() === expected;
}

export interface MaasProxyAppOptions {
  config: MaasProxyConfig;
  fetchImpl?: FetchLike; // default: the runtime's global fetch
  /** #388 — the usage flusher's POST seam (tests capture it); default the
   *  runtime's global fetch. */
  usageFetchImpl?: FetchLike;
  logger?: FastifyServerOptions['logger']; // default false (tests silent)
  /** Responses-path upstream-inactivity bound; test-only (default
   *  `STREAM_IDLE_TIMEOUT_MS`). Not env config. */
  streamIdleTimeoutMs?: number;
  /** Responses-path stream caps; test-only (defaults in responses-stream). */
  streamLimits?: Partial<StreamLimits>;
}

export async function createMaasProxyApp(options: MaasProxyAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;

  const app = Fastify({
    logger: options.logger ?? false,
    // #230 — Fastify's own request/completion lines are off: the proxy emits
    // exactly one structured line per request (the one below).
    logController: new LogController({ disableRequestLogging: true }),
    exposeHeadRoutes: false, // HEAD is registered explicitly in the route table
    bodyLimit: config.bodyLimitBytes,
    // Review round 2 (availability): the whole-request receive deadline.
    // A request whose headers and body have not fully arrived within it is
    // closed by Node, and `onRequestAbort` below frees its in-flight slot,
    // so a stalled upload cannot hold a slot forever.
    requestTimeout: config.requestTimeoutMs,
  });

  // Node's connections checker swaps the two deadlines when the server's
  // `headersTimeout` (60 s by default) is greater than `requestTimeout`, so
  // a configured deadline below 60 s would silently become 60 s. Equal
  // values keep the whole-request deadline exactly as configured; the
  // header phase is covered by the same deadline (the whole request must
  // arrive within it anyway). Both are plain server properties read by the
  // checker on every tick.
  app.server.headersTimeout = config.requestTimeoutMs;

  // #388 — the counts-only metering hand-off: OFF unless both the ingest URL
  // and the file secret are configured (D2). The aggregate is bounded in
  // memory; the flusher is the proxy's only new outbound call and logs
  // counts/status numbers only. `onClose` performs the final flush.
  let usageAggregator: UsageAggregator | undefined;
  let usageIngest: UsageIngest | undefined;
  if (config.usageIngest !== undefined) {
    usageAggregator = new UsageAggregator();
    usageIngest = createUsageIngest({
      aggregator: usageAggregator,
      url: config.usageIngest.url,
      secret: config.usageIngest.secret,
      intervalMs: config.usageIngest.flushIntervalMs,
      ...(options.usageFetchImpl === undefined ? {} : { fetchImpl: options.usageFetchImpl }),
      log: app.log,
    });
    usageIngest.start();
    app.addHook('onClose', async () => {
      await usageIngest?.stop();
    });
  }

  // One slot per request that passed the route's bearer gate (review A).
  // The record flag is the single release guard: whichever settlement point
  // observes the request first decrements, every later one is a no-op.
  let inFlight = 0;
  const releaseSlot = (record: RequestRecord | undefined): void => {
    if (record?.counted === true) {
      record.counted = false;
      inFlight -= 1;
    }
  };

  // The exact bytes, not a re-serialised object: the messages no-op path
  // must forward the caller's body unchanged.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  app.addHook('onRequest', async (request) => {
    records.set(request, {
      startedAt: process.hrtime.bigint(),
      requestBytes: 0,
      owner: null,
      counted: false,
      transformed: undefined,
      hoisted: undefined,
      upstreamStatus: undefined,
      responseBytes: 0,
      streamed: false,
      toolCalls: 0,
      textBytes: 0,
      droppedItems: 0,
    });
  });

  // A client that aborts while its body is still being uploaded never gets a
  // response, so no `onResponse` (and for a body-parser error, no handler
  // `finally`) would release its slot: without this hook a few aborted
  // uploads would leave the counter permanently at the bound.
  app.addHook('onRequestAbort', async (request) => {
    releaseSlot(records.get(request));
  });

  app.get(HEALTH_PATH, async () => ({ status: 'ok' }));

  /** Status + the allowlisted response headers (id headers only when they
   *  are plain ids) + the body streamed unchanged — the messages path's
   *  relay (a non-2xx answers verbatim) and the responses path's non-2xx
   *  branch (review r1: MaaS's envelope and status stay intact so codex's
   *  HTTP error path sees the real error). A client abort or a mid-stream
   *  upstream error is absorbed: the completion line in the handler's
   *  `finally` records what was written. */
  const relayUpstreamBlock = async (
    upstream: Response,
    reply: FastifyReply,
    record: RequestRecord,
    sniffer?: UsageSniffer,
  ): Promise<UsageCounts | undefined> => {
    const responseHeaders = forwardableResponseHeaders(upstream);
    reply.hijack();
    reply.raw.writeHead(upstream.status, responseHeaders);
    reply.raw.flushHeaders();

    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        record.responseBytes += chunk.length;
        // #388 — the sniffer only reads; the chunk passes through unchanged.
        sniffer?.push(chunk);
        callback(null, chunk);
      },
    });

    try {
      if (upstream.body === null) {
        reply.raw.end();
      } else {
        await pipeline(
          Readable.fromWeb(upstream.body as unknown as WebReadableStream),
          counter,
          reply.raw,
        );
      }
    } catch {
      reply.raw.destroy();
    }
    // After the relay ended (or aborted): the counts the body carried, if
    // any. A sniffer-over-cap body yields whatever was observed, or none.
    return sniffer?.finish();
  };

  /** The #230 messages body (unchanged): hoist inline `role:"system"` entries
   *  and forward the exact bytes on the no-op path. */
  const runMessages = async (
    request: FastifyRequest,
    reply: FastifyReply,
    record: RequestRecord,
  ): Promise<unknown> => {
    let result: HoistResult;
    try {
      result = hoistInlineSystemEntries(request.body as Buffer);
    } catch (err) {
      if (err instanceof MalformedMessagesBodyError) {
        // Local 400, no upstream call.
        return reply.code(400).send(proxyError(400));
      }
      throw err;
    }
    record.transformed = result.transformed;
    record.hoisted = result.hoisted;

    // Host and path are fixed (`UPSTREAM_BASE_URL` + `/messages`); only
    // the caller's query string rides through unchanged, by design — it
    // can select MaaS-side options but cannot change the origin
    // (deployment.md § MaaS translating proxy).
    const searchStart = request.url.indexOf('?');
    const search = searchStart === -1 ? '' : request.url.slice(searchStart);
    const url = `${config.upstreamBaseUrl}/messages${search}`;
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') {
        headers[name] = value;
      }
    }

    // The timer bounds ONLY the response-header wait: it is cleared the
    // moment `fetch` resolves, so a long SSE body is never cut.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstreamHeaderTimeoutMs);
    let upstream: Response;
    try {
      upstream = await fetchImpl(url, {
        method: 'POST',
        headers,
        // A Buffer IS a BodySource at runtime; @types/node 22's variance
        // rejects it and copying up to the body limit to satisfy a type
        // is not acceptable.
        body: result.body as unknown as RequestInit['body'],
        signal: controller.signal,
        // Never follow: a redirect would be a second, unvetted origin
        // (and the fetch spec would drop the authorization on it anyway).
        redirect: 'manual',
      });
    } catch {
      const status = controller.signal.aborted ? 504 : 502;
      request.log.warn({ status }, 'maas-proxy: upstream call failed');
      return reply.code(status).send(proxyError(status));
    } finally {
      clearTimeout(timer);
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      // The proxy answers the proxy's own 502: no Location, no redirect
      // body relayed (the client must not learn a second origin).
      try {
        await upstream.body?.cancel();
      } catch {
        // The 502 stands regardless.
      }
      request.log.warn({ status: 502 }, 'maas-proxy: upstream call failed');
      return reply.code(502).send(proxyError(502));
    }

    record.upstreamStatus = upstream.status;
    reply.statusCode = upstream.status;
    // #388 — only a 2xx body is a billed turn; the sniffer is chosen from the
    // upstream content-type and reads the relayed chunks without altering
    // them.
    const sniffer =
      usageAggregator === undefined || upstream.status < 200 || upstream.status >= 300
        ? undefined
        : createUsageSniffer(upstream.headers.get('content-type'));
    const counts = await relayUpstreamBlock(upstream, reply, record, sniffer);
    if (usageAggregator !== undefined && counts !== undefined) {
      usageAggregator.add(counts);
    }
    return undefined;
  };

  /** The #125 responses body: translate one Responses request into one chat
   *  request and one chat SSE body into a Responses SSE stream. */
  const runResponses = async (
    request: FastifyRequest,
    reply: FastifyReply,
    record: RequestRecord,
  ): Promise<unknown> => {
    let translated: TranslatedChatRequest;
    try {
      translated = translateResponsesRequest(request.body as Buffer);
    } catch (err) {
      if (err instanceof MalformedResponsesBodyError) {
        // Local 400, no upstream call.
        return reply.code(400).send(proxyError(400, 'responses'));
      }
      throw err;
    }

    // Fixed upstream (`UPSTREAM_BASE_URL` + `/chat/completions`); only the
    // caller's query string rides through, by design, and cannot change the
    // origin.
    const searchStart = request.url.indexOf('?');
    const search = searchStart === -1 ? '' : request.url.slice(searchStart);
    const url = `${config.upstreamBaseUrl}/chat/completions${search}`;
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') {
        headers[name] = value;
      }
    }
    // The only response shape this path produces is SSE; a caller-supplied
    // `accept` cannot ask for a non-streamed body.
    headers.accept = 'text/event-stream';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstreamHeaderTimeoutMs);
    let upstream: Response;
    try {
      upstream = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: translated.body as unknown as RequestInit['body'],
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch {
      const status = controller.signal.aborted ? 504 : 502;
      request.log.warn({ status }, 'maas-proxy: upstream call failed');
      return reply.code(status).send(proxyError(status));
    } finally {
      clearTimeout(timer);
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      try {
        await upstream.body?.cancel();
      } catch {
        // The 502 stands regardless.
      }
      request.log.warn({ status: 502 }, 'maas-proxy: upstream call failed');
      return reply.code(502).send(proxyError(502));
    }

    record.upstreamStatus = upstream.status;
    if (upstream.status < 200 || upstream.status >= 300) {
      // Review r1: non-2xx is relayed verbatim, never translated and never
      // hijacked as SSE.
      reply.statusCode = upstream.status;
      await relayUpstreamBlock(upstream, reply, record);
      return undefined;
    }

    // Exact media type (parameters stripped): `text/event-streamfoo` is not
    // SSE, so a prefix match would hand a non-SSE body to the translator.
    if (!isMediaType(upstream.headers.get('content-type'), 'text/event-stream')) {
      try {
        await upstream.body?.cancel();
      } catch {
        // The 502 stands regardless.
      }
      request.log.warn({ status: 502 }, 'maas-proxy: upstream call failed');
      return reply.code(502).send(proxyError(502));
    }

    const translator = new ChatToResponsesTranslator({
      responseId: `resp_${randomUUID().replaceAll('-', '')}`,
      customTools: new Set(translated.stats.customTools),
      limits: options.streamLimits,
      // #388 — reuse the translator's already-captured usage (never a second
      // parse): the callback fires once per turn.
      ...(usageAggregator === undefined
        ? {}
        : { onUsage: (usage: UsageCounts) => usageAggregator?.add(usage) }),
    });

    // Reuse the allowlist (id headers gated), then override the two headers
    // this path owns.
    const responseHeaders = forwardableResponseHeaders(upstream, ['content-type', 'cache-control']);
    responseHeaders['content-type'] = 'text/event-stream; charset=utf-8';
    responseHeaders['cache-control'] = 'no-cache';

    reply.statusCode = upstream.status;
    reply.hijack();
    reply.raw.writeHead(upstream.status, responseHeaders);
    reply.raw.flushHeaders();
    record.streamed = true;

    // Abort-safe writes (review r1, high): the Route is public and a client
    // may destroy the connection at any moment. An unguarded write on a
    // destroyed response throws ERR_STREAM_DESTROYED, which would be an
    // uncaught error in this process — i.e. every harness's proxy dies.
    let writable = true;
    reply.raw.on('error', () => {
      writable = false;
      reply.raw.destroy();
    });
    const writeFrame = async (frame: string): Promise<boolean> => {
      if (!writable || reply.raw.destroyed || reply.raw.writableEnded) {
        return false;
      }
      if (frame === '') {
        return true;
      }
      record.responseBytes += Buffer.byteLength(frame, 'utf8');
      try {
        if (reply.raw.write(frame)) {
          return true;
        }
        // Backpressure: one writer at a time, so drain/error/close is
        // enough — never a second concurrent write.
        await new Promise<void>((resolve) => {
          const done = (): void => {
            reply.raw.off('drain', done);
            reply.raw.off('error', done);
            reply.raw.off('close', done);
            resolve();
          };
          reply.raw.once('drain', done);
          reply.raw.once('error', done);
          reply.raw.once('close', done);
        });
        return writable;
      } catch {
        writable = false;
        reply.raw.destroy();
        return false;
      }
    };

    await writeFrame(translator.created());

    // The stream-idle bound (#125): race every read against one timer, so a
    // stalled upstream body becomes a terminal `response.failed` frame
    // instead of edge silence.
    let idleFired = false;
    let readError = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let fireIdle: () => void = () => {};
    const idle = new Promise<'idle'>((resolve) => {
      fireIdle = () => resolve('idle');
    });
    const armIdle = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(fireIdle, streamIdleTimeoutMs);
    };
    armIdle();

    const body = upstream.body;
    const readable = body === null ? null : Readable.fromWeb(body as unknown as WebReadableStream);
    try {
      if (readable !== null) {
        const iterator = readable[Symbol.asyncIterator]();
        for (;;) {
          const next = await Promise.race([iterator.next(), idle]);
          if (next === 'idle') {
            idleFired = true;
            break;
          }
          if (next.done === true) {
            break;
          }
          armIdle();
          const chunk = next.value;
          const result = translator.push(
            Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
          );
          let wroteAll = true;
          for (const frame of result.frames) {
            if (!(await writeFrame(frame))) {
              wroteAll = false;
              break;
            }
          }
          // Terminal stops the read: a cap breach or an upstream error event
          // has already produced the one terminal frame.
          if (result.terminal || !wroteAll) {
            break;
          }
        }
      }
    } catch {
      // Anything the read throws (a body error, a destroyed stream) is an
      // upstream failure; the finally below still terminates the turn.
      readError = true;
    } finally {
      clearTimeout(idleTimer);
      // Stop the reader. `destroy()` is what cancels the web body: the async
      // iterator's `return()` queues behind a pending read, so on a stalled
      // upstream it would wait forever. The explicit `cancel()` then closes a
      // body the reader no longer holds; it is best-effort by contract.
      readable?.destroy();
      try {
        await upstream.body?.cancel();
      } catch {
        // Locked by the reader, or already closed.
      }

      if (idleFired) {
        controller.abort();
        for (const frame of translator.fail('upstream_timeout')) {
          if (!(await writeFrame(frame))) {
            break;
          }
        }
      } else if (readError) {
        for (const frame of translator.fail('upstream_error')) {
          if (!(await writeFrame(frame))) {
            break;
          }
        }
      }

      // Always terminate: the Responses stream that closes without a terminal
      // event is exactly the #125 hang. `finish()` returns no frames when a
      // terminal (or a client abort) already ended the turn.
      const finished = translator.finish();
      record.toolCalls = finished.stats.toolCalls;
      record.textBytes = finished.stats.textBytes;
      record.droppedItems = finished.stats.droppedItems;
      for (const frame of finished.frames) {
        if (!(await writeFrame(frame))) {
          break;
        }
      }
      if (writable && !reply.raw.destroyed && !reply.raw.writableEnded) {
        try {
          reply.raw.end();
        } catch {
          reply.raw.destroy();
        }
      }
    }
    return undefined;
  };

  const routes: ReadonlyArray<{ path: string; kind: ProxyRouteKind }> = [
    { path: MESSAGES_PATH, kind: 'messages' },
    { path: RESPONSES_PATH, kind: 'responses' },
  ];

  for (const route of routes) {
    app.route({
      method: ['POST', 'GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
      url: route.path,
      // Header-only, before the body is read: a 401 beats a 413, and a
      // non-JSON body is refused before Fastify's parsers see it. The
      // media-type gate is POST-only, so a GET/PUT/... probe without a
      // content-type gets the honest 405 `allow: POST` instead of a 415 about
      // a header that method never needed (review B).
      onRequest: async (request, reply) => {
        if (!/^Bearer [^\s]/i.test(request.headers.authorization ?? '')) {
          return reply.code(401).header('www-authenticate', 'Bearer').send(proxyError(401));
        }
        if (
          request.method === 'POST' &&
          !isMediaType(request.headers['content-type'], 'application/json')
        ) {
          return reply.code(415).send(proxyError(415));
        }
        // Review A — the concurrency bound. Counted here, after the gates and
        // before the body parser allocates anything; the rejected request is
        // neither counted nor forwarded.
        const record = records.get(request);
        if (record === undefined) {
          // Unreachable: the instance-level onRequest hook above always runs
          // first.
          return reply.code(500).send(proxyError(500));
        }
        if (inFlight >= config.maxInflight) {
          return reply.code(429).header('retry-after', '1').send(proxyError(429));
        }
        inFlight += 1;
        record.counted = true;
        return undefined;
      },
      handler: async (request, reply) => {
        const record = records.get(request);
        if (record === undefined) {
          // Unreachable: the global onRequest hook always runs first.
          return reply.code(500).send(proxyError(500));
        }
        // The handler owns the completion line from its first statement on,
        // so a handler-produced 400/405/502/504 line is emitted once (the
        // parallel `onResponse` hook skips when it sees this flag) and never
        // doubles.
        record.owner = 'handler';
        record.requestBytes = Buffer.isBuffer(request.body) ? request.body.length : 0;

        try {
          if (request.method !== 'POST') {
            return reply.code(405).header('allow', 'POST').send(proxyError(405));
          }
          return route.kind === 'responses'
            ? await runResponses(request, reply, record)
            : await runMessages(request, reply, record);
        } finally {
          // Review A: release on every handler settlement — a hijacked reply
          // that the client aborted is destroyed without a `finish` event, so
          // `onResponse` may never fire for it; the idempotent flag makes the
          // later `onResponse` a no-op.
          releaseSlot(record);
          const durationMs = Math.round(Number(process.hrtime.bigint() - record.startedAt) / 1e6);
          if (route.kind === 'responses') {
            request.log.info(
              {
                method: request.method,
                path: RESPONSES_PATH,
                status: reply.statusCode,
                durationMs,
                requestBytes: record.requestBytes,
                responseBytes: record.responseBytes,
                toolCalls: record.toolCalls,
                textBytes: record.textBytes,
                droppedItems: record.droppedItems,
                streamed: record.streamed,
                upstreamStatus: record.upstreamStatus,
              },
              'maas-proxy request',
            );
          } else {
            request.log.info(
              {
                method: request.method,
                path: MESSAGES_PATH,
                status: reply.statusCode,
                durationMs,
                requestBytes: record.requestBytes,
                responseBytes: record.responseBytes,
                transformed: record.transformed,
                hoisted: record.hoisted,
                upstreamStatus: record.upstreamStatus,
              },
              'maas-proxy request',
            );
          }
        }
      },
    });
  }

  app.setNotFoundHandler((_request, reply) => reply.code(404).send(proxyError(404)));

  app.setErrorHandler((err: { code?: string }, request, reply) => {
    // Review round 2 (error mapping): the POST-only media gate above answers
    // a non-JSON POST before the parser, so an unregistered media type
    // reaches Fastify's parser only for a non-POST; it must get the honest
    // 405 `allow: POST`, not a 500. The POST arm is kept for completeness
    // (a future gate change) and still answers 415.
    if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      const status: ProxyErrorStatus = request.method === 'POST' ? 415 : 405;
      if (status === 405) {
        reply.header('allow', 'POST');
      }
      void reply.code(status).send(proxyError(status));
      return;
    }
    // The content-type gate above makes Fastify's own 415 unreachable, so
    // only the body-limit error has a distinct status; everything else is a
    // constant 500 (`err.message` never reaches the client).
    const status: ProxyErrorStatus = err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 413 : 500;
    reply.code(status).send(proxyError(status));
  });

  // The other half of the single-line contract: every response the handler
  // did not produce (401/404/405/413/415/429, a 500) is logged here instead.
  // It is also the release point for a request that never reached the
  // handler (a 429, a body-limit 413): this hook runs off the raw response's
  // `finish`/`error`, which a hijacked reply that ended cleanly emits too
  // (verified by the streamed-success and abort tests).
  app.addHook('onResponse', async (request, reply) => {
    const record = records.get(request);
    releaseSlot(record);
    if (record?.owner === 'handler') {
      return;
    }
    const contentLength = Number(reply.getHeader('content-length') ?? 0);
    request.log.info(
      {
        method: request.method,
        // The route template, or the literal `unmatched` — never the
        // caller's URL (the query can carry anything).
        path: request.routeOptions?.url ?? 'unmatched',
        status: reply.statusCode,
        durationMs:
          record === undefined
            ? 0
            : Math.round(Number(process.hrtime.bigint() - record.startedAt) / 1e6),
        requestBytes: record?.requestBytes ?? 0,
        responseBytes: Number.isFinite(contentLength) ? contentLength : 0,
      },
      'maas-proxy request',
    );
  });

  return app;
}
