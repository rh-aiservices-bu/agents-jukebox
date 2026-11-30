// #230 (M19-b) — the translating proxy's Fastify instance. A SECOND
// entrypoint of the same image (`apps/backend/dist/maas-proxy.js`): no
// `createApp`, no auth plugin, no DB, no gateway connection, no static SPA.
//
// The surface is closed by construction: `GET /health` (unauthenticated,
// kubelet-only; it sits outside the Route's `/maas` prefix) and
// `POST /maas/v1/messages` (bearer required). Every other method on that
// path answers 405 `Allow: POST`, every other path 404 — it cannot become a
// general gateway.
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
// worst case at `maxInflight × bodyLimitBytes` of buffered request bytes plus
// one upstream socket each. Above it the (N+1)-th request answers 429
// `rate_limit_error` with `retry-after: 1` and never reaches the upstream.
// This is not a general rate limiter: no window, no per-key bucket.
//
// `MAAS_PROXY_REQUEST_TIMEOUT_MS` (review round 2, availability): the
// counter alone lets N stalled uploads (any `Bearer x` passes the prefix
// gate) hold every slot forever. Node's whole-request receive deadline
// closes such a request; its slot is then released by `onRequestAbort`, so
// the bound is self-healing. The deadline covers receiving the request only
// — a message that arrived in full leaves Node's tracking list, so a long
// streaming response is never cut.

import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from 'fastify';
import Fastify, { LogController } from 'fastify';

import type { MaasProxyConfig } from './config.js';
import type { HoistResult } from './transform.js';
import { hoistInlineSystemEntries, MalformedMessagesBodyError } from './transform.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const MESSAGES_PATH = '/maas/v1/messages';
export const HEALTH_PATH = '/health';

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

export function proxyError(status: ProxyErrorStatus): ProxyErrorBody {
  const entry = ERROR_TABLE[status];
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
}

// A WeakMap rather than a symbol property: the request type stays untouched
// (no `declare module 'fastify'` augmentation in this process) and the entry
// dies with the request.
const records = new WeakMap<FastifyRequest, RequestRecord>();

function isJsonContentType(value: string | string[] | undefined): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const mediaType = value.split(';')[0];
  return mediaType !== undefined && mediaType.trim().toLowerCase() === 'application/json';
}

export interface MaasProxyAppOptions {
  config: MaasProxyConfig;
  fetchImpl?: FetchLike; // default: Node 22's global fetch
  logger?: FastifyServerOptions['logger']; // default false (tests silent)
}

export async function createMaasProxyApp(options: MaasProxyAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));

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

  // The exact bytes, not a re-serialised object: the no-op path must
  // forward the caller's body unchanged.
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

  app.route({
    method: ['POST', 'GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    url: MESSAGES_PATH,
    // Header-only, before the body is read: a 401 beats a 413, and a
    // non-JSON body is refused before Fastify's parsers see it. The
    // media-type gate is POST-only, so a GET/PUT/... probe without a
    // content-type gets the honest 405 `allow: POST` instead of a 415 about
    // a header that method never needed (review B).
    onRequest: async (request, reply) => {
      if (!/^Bearer [^\s]/i.test(request.headers.authorization ?? '')) {
        return reply.code(401).header('www-authenticate', 'Bearer').send(proxyError(401));
      }
      if (request.method === 'POST' && !isJsonContentType(request.headers['content-type'])) {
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
      // The handler owns the completion line from its first statement on, so
      // a handler-produced 400/405/502/504 line is emitted once (the parallel
      // `onResponse` hook skips when it sees this flag) and never doubles.
      record.owner = 'handler';
      record.requestBytes = Buffer.isBuffer(request.body) ? request.body.length : 0;

      try {
        if (request.method !== 'POST') {
          return reply.code(405).header('allow', 'POST').send(proxyError(405));
        }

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
        // (deployment.md § MaaS Anthropic proxy).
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

        const responseHeaders: Record<string, string> = {};
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = upstream.headers.get(name);
          if (value !== null) {
            responseHeaders[name] = value;
          }
        }

        reply.hijack();
        reply.raw.writeHead(upstream.status, responseHeaders);
        reply.raw.flushHeaders();

        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            record.responseBytes += chunk.length;
            callback(null, chunk);
          },
        });

        // Post-hijack, Fastify's error machinery is out of the picture (the
        // reply is already claimed): a client abort or a mid-stream upstream
        // error is this catch's to absorb, and the completion line in the
        // `finally` below records what was actually written.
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
        return undefined;
      } finally {
        // Review A: release on every handler settlement — a hijacked reply
        // that the client aborted is destroyed without a `finish` event, so
        // `onResponse` may never fire for it; the idempotent flag makes the
        // later `onResponse` a no-op.
        releaseSlot(record);
        request.log.info(
          {
            method: request.method,
            path: MESSAGES_PATH,
            status: reply.statusCode,
            durationMs: Math.round(Number(process.hrtime.bigint() - record.startedAt) / 1e6),
            requestBytes: record.requestBytes,
            responseBytes: record.responseBytes,
            transformed: record.transformed,
            hoisted: record.hoisted,
            upstreamStatus: record.upstreamStatus,
          },
          'maas-proxy request',
        );
      }
    },
  });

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
