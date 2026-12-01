// #125 (M19-b) — the `/maas/v1/responses` HTTP contract. `app.inject` for
// the request matrix, a capturing `fetchImpl` for what leaves the proxy, one
// real socket for the post-hijack abort path (inject cannot destroy a
// connection mid-stream), and real timers where the property under test is
// an actual idle bound.

import { request as httpRequest } from 'node:http';
import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildLoggerOptions } from '../logging.js';
import type { MaasProxyConfig } from '../maas-proxy/config.js';
import { RESPONSES_PATH } from '../maas-proxy/responses-request.js';
import {
  createMaasProxyApp,
  type FetchLike,
  type MaasProxyAppOptions,
  MESSAGES_PATH,
  proxyError,
} from '../maas-proxy/server.js';
import { deferred } from './helpers/deferred.js';

const CONFIG: MaasProxyConfig = {
  upstreamBaseUrl: 'https://maas.example.invalid/v1',
  port: 8080,
  bodyLimitBytes: 1024,
  upstreamHeaderTimeoutMs: 50,
  maxInflight: 32,
  requestTimeoutMs: 120_000,
};

const AUTH_HEADERS = {
  authorization: 'Bearer sk-test-token',
  'content-type': 'application/json',
};

const USER_BODY = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });

const RESPONSES_BODY = JSON.stringify({
  model: 'gemma',
  stream: true,
  tools: [{ type: 'function', name: 'exec', description: 'run', parameters: { type: 'object' } }],
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
});

const SSE_BODY =
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'SECRET-ASSISTANT-TEXT' } }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
  'data: [DONE]\n\n';

const SSE_UPSTREAM = (): Response =>
  new Response(SSE_BODY, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private' },
  });

interface CapturedCall {
  url: string;
  init: RequestInit;
  body: Buffer | undefined;
}

interface Capture {
  fetchImpl: FetchLike;
  calls: CapturedCall[];
}

function captureFetch(respond: () => Response | Promise<Response>): Capture {
  const calls: CapturedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = init.body;
    calls.push({
      url,
      init,
      body: Buffer.isBuffer(body) ? body : typeof body === 'string' ? Buffer.from(body) : undefined,
    });
    return respond();
  };
  return { fetchImpl, calls };
}

// pino's base bindings plus Fastify's request-id child binding: everything
// else on a line is ours.
const BASE_KEYS = ['hostname', 'level', 'msg', 'pid', 'reqId', 'time'];

function captureStream(): {
  stream: Writable;
  lines: () => Array<Record<string, unknown>>;
  completion: Promise<Record<string, unknown>>;
} {
  const chunks: string[] = [];
  const completion = deferred<Record<string, unknown>>();
  const stream = new Writable({
    write(chunk, _enc, cb) {
      const text = chunk.toString('utf8');
      chunks.push(text);
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) {
          continue;
        }
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.msg === 'maas-proxy request') {
          completion.resolve(parsed);
        }
      }
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    completion: completion.promise,
  };
}

function ownKeys(line: Record<string, unknown>): string[] {
  return Object.keys(line)
    .filter((key) => !BASE_KEYS.includes(key))
    .sort();
}

async function makeApp(
  fetchImpl: FetchLike,
  options: Partial<MaasProxyAppOptions> = {},
): Promise<FastifyInstance> {
  return createMaasProxyApp({ config: CONFIG, fetchImpl, logger: false, ...options });
}

async function makeAppWith(
  overrides: Partial<MaasProxyConfig>,
  fetchImpl: FetchLike,
  options: Partial<MaasProxyAppOptions> = {},
): Promise<FastifyInstance> {
  return createMaasProxyApp({
    config: { ...CONFIG, ...overrides },
    fetchImpl,
    logger: false,
    ...options,
  });
}

function injectResponses(
  app: FastifyInstance,
  payload: string = RESPONSES_BODY,
  url: string = RESPONSES_PATH,
) {
  return app.inject({ method: 'POST', url, headers: AUTH_HEADERS, payload });
}

function frameEvents(body: string): string[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('event: '))
    .map((line) => line.slice('event: '.length));
}

describe('maas proxy responses route', () => {
  it('401 without Authorization — and the body is never parsed', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: RESPONSES_PATH,
        headers: { 'content-type': 'application/json' },
        payload: 'x'.repeat(2048),
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.json()).toStrictEqual(proxyError(401));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('401 for a non-Bearer scheme', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: RESPONSES_PATH,
        headers: { authorization: 'Basic abc', 'content-type': 'application/json' },
        payload: RESPONSES_BODY,
      });
      expect(response.statusCode).toBe(401);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('415 for a non-JSON content type', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: RESPONSES_PATH,
        headers: { authorization: 'Bearer sk-test-token', 'content-type': 'text/plain' },
        payload: '{}',
      });
      expect(response.statusCode).toBe(415);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it.each([['GET'], ['PUT'], ['PATCH'], ['DELETE'], ['OPTIONS'], ['HEAD']])(
    '405 + Allow: POST for %s on the responses path',
    async (method) => {
      const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
      const app = await makeApp(fetchImpl);
      try {
        const response = await app.inject({ method, url: RESPONSES_PATH, headers: AUTH_HEADERS });
        expect(response.statusCode).toBe(405);
        expect(response.headers.allow).toBe('POST');
        expect(calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    },
  );

  it.each([['/maas/v1/chat/completions'], ['/v1/responses'], ['/']])('404 for %s', async (url) => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: AUTH_HEADERS,
        payload: '{}',
      });
      expect(response.statusCode).toBe(404);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('413 above the body limit', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: RESPONSES_PATH,
        headers: AUTH_HEADERS,
        payload: 'x'.repeat(2048),
      });
      expect(response.statusCode).toBe(413);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('429 shares the in-flight counter with the messages path', async () => {
    const gate = deferred<void>();
    const reachedUpstream = deferred<void>();
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      reachedUpstream.resolve();
      await gate.promise;
      return SSE_UPSTREAM();
    };
    const app = await makeAppWith({ maxInflight: 1 }, fetchImpl);
    try {
      const held = app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      await reachedUpstream.promise;

      const rejected = await injectResponses(app);
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers['retry-after']).toBe('1');
      expect(rejected.json()).toStrictEqual(proxyError(429));
      expect(calls).toHaveLength(1);

      gate.resolve();
      expect((await held).statusCode).toBe(200);
    } finally {
      gate.resolve();
      await app.close();
    }
  });

  it.each([
    ['stream:false', JSON.stringify({ model: 'm', stream: false, input: 'q' })],
    ['a missing input', JSON.stringify({ model: 'm', stream: true })],
    ['malformed JSON', '{"model":'],
  ])('400 for %s with no upstream call', async (_label, payload) => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app, payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toStrictEqual(proxyError(400, 'responses'));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('posts the translated chat body to the fixed /chat/completions path with the caller query', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: `${RESPONSES_PATH}?beta=true`,
        headers: {
          ...AUTH_HEADERS,
          accept: 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': 'sk-should-not-leak',
          cookie: 'SESSION=should-not-leak',
        },
        payload: RESPONSES_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (call === undefined) {
        throw new Error('expected exactly one upstream call');
      }
      expect(call.url).toBe('https://maas.example.invalid/v1/chat/completions?beta=true');
      const sentHeaders = call.init.headers as Record<string, string>;
      expect(Object.keys(sentHeaders).sort()).toStrictEqual([
        'accept',
        'anthropic-version',
        'authorization',
        'content-type',
      ]);
      expect(sentHeaders.authorization).toBe('Bearer sk-test-token');
      expect(sentHeaders.accept).toBe('text/event-stream');
      expect(call.init.redirect).toBe('manual');
      const sent = JSON.parse((call.body ?? Buffer.alloc(0)).toString('utf8')) as Record<
        string,
        unknown
      >;
      expect(sent).toStrictEqual({
        model: 'gemma',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
        tools: [
          {
            type: 'function',
            function: { name: 'exec', description: 'run', parameters: { type: 'object' } },
          },
        ],
      });
    } finally {
      await app.close();
    }
  });

  it('a 2xx without text/event-stream answers 502 and cancels the body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = captureFetch(
      () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toStrictEqual(proxyError(502));
      expect(cancelled).toBe(true);
      expect(response.body).not.toContain('response.created');
    } finally {
      await app.close();
    }
  });

  it('a 2xx whose media type only starts with text/event-stream answers 502', async () => {
    const { fetchImpl } = captureFetch(
      () =>
        new Response('data: {}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-streamx' },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toStrictEqual(proxyError(502));
      expect(response.body).not.toContain('response.created');
    } finally {
      await app.close();
    }
  });

  it('an upstream 302 answers the proxy 502 without the Location', async () => {
    const { fetchImpl, calls } = captureFetch(
      () =>
        new Response('redirecting', { status: 302, headers: { location: 'https://evil.invalid' } }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(502);
      expect(response.headers.location).toBeUndefined();
      expect(response.body).not.toContain('evil.invalid');
      expect(calls[0]?.init.redirect).toBe('manual');
    } finally {
      await app.close();
    }
  });

  it('upstream fetch rejection → 502', async () => {
    const fetchImpl: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(502);
      expect(response.body).not.toContain('fetch failed');
    } finally {
      await app.close();
    }
  });

  it('no upstream headers within the timeout → 504', async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(504);
      expect(response.json()).toStrictEqual(proxyError(504));
    } finally {
      await app.close();
    }
  });

  it('relays an upstream 4xx verbatim, never as SSE', async () => {
    const upstreamBody = '{"error":{"message":"MaaS says nope","type":"invalid_request_error"}}';
    const { fetchImpl } = captureFetch(
      () =>
        new Response(upstreamBody, {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '5',
            'request-id': 'req_upstream',
          },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(429);
      expect(response.body).toBe(upstreamBody);
      expect(response.headers['content-type']).toBe('application/json');
      expect(response.headers['retry-after']).toBe('5');
      expect(response.headers['request-id']).toBe('req_upstream');
      expect(response.body).not.toContain('response.created');
    } finally {
      await app.close();
    }
  });

  it('relays an upstream 5xx verbatim', async () => {
    const { fetchImpl } = captureFetch(
      () => new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(500);
      expect(response.body).toBe('boom');
      expect(response.headers['content-type']).toBe('text/plain');
    } finally {
      await app.close();
    }
  });

  it('drops a non-plain id header on the non-2xx relay instead of writing it', async () => {
    const { fetchImpl } = captureFetch(
      () =>
        new Response('upstream says no', {
          status: 503,
          headers: { 'request-id': 'req_plain', 'x-request-id': 'bad value!' },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(503);
      expect(response.body).toBe('upstream says no');
      expect(response.headers['request-id']).toBe('req_plain');
      // The same id-header gate as the SSE branch: a value that is not a
      // plain id is dropped, never written to the wire.
      expect(response.headers['x-request-id']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('streams the translated SSE frames and logs the pinned responses line', async () => {
    const upstream = (): Response =>
      new Response(SSE_BODY, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'private',
          'request-id': 'req_ok',
          'x-request-id': 'bad value!',
        },
      });
    const { stream, lines, completion } = captureStream();
    const { fetchImpl } = captureFetch(upstream);
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8');
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['request-id']).toBe('req_ok');
      // A value that is not a plain id is dropped rather than written.
      expect(response.headers['x-request-id']).toBeUndefined();
      expect(frameEvents(response.body)).toStrictEqual([
        'response.created',
        'response.output_item.added',
        'response.output_text.delta',
        'response.output_item.done',
        'response.completed',
      ]);
      expect(response.body).toContain('SECRET-ASSISTANT-TEXT');

      const logged = await completion;
      expect(ownKeys(logged)).toStrictEqual([
        'droppedItems',
        'durationMs',
        'method',
        'path',
        'requestBytes',
        'responseBytes',
        'status',
        'streamed',
        'textBytes',
        'toolCalls',
        'upstreamStatus',
      ]);
      expect(logged.path).toBe(RESPONSES_PATH);
      expect(logged.method).toBe('POST');
      expect(logged.status).toBe(200);
      expect(logged.upstreamStatus).toBe(200);
      expect(logged.streamed).toBe(true);
      expect(logged.toolCalls).toBe(0);
      expect(logged.textBytes).toBe('SECRET-ASSISTANT-TEXT'.length);
      expect(logged.responseBytes).toBe(Buffer.byteLength(response.body));
      expect(logged.droppedItems).toBe(0);
      // One line, and no header/body text on it.
      expect(lines().filter((line) => line.msg === 'maas-proxy request')).toHaveLength(1);
      const text = JSON.stringify(lines());
      expect(text).not.toContain('sk-test-token');
      expect(text).not.toContain('SECRET-ASSISTANT-TEXT');
      expect(text).not.toContain('req_ok');
    } finally {
      await app.close();
    }
  });

  it('a client abort mid-stream cancels the upstream body, logs once and frees the slot', async () => {
    const { stream, lines, completion } = captureStream();
    let cancelled = false;
    const encoder = new TextEncoder();
    const makeBody = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'chunk-1' } }] })}\n\n`,
            ),
          );
          // A real delay on purpose: a real socket is destroyed mid-stream
          // while a real Response body is pending, which fake timers cannot
          // stage (they do not drive a ReadableStream's scheduling).
          setTimeout(() => {
            try {
              // Deliberately no `close()`: the body must still be OPEN when
              // the proxy stops reading, or the cancel below is a no-op on a
              // already-closed stream and the property under test vanishes.
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'chunk-2' } }] })}\n\n`,
                ),
              );
            } catch {
              // The client is already gone; nothing to deliver.
            }
          }, 100);
        },
        cancel() {
          cancelled = true;
        },
      });
    // Only the aborted request streams an open, never-closing body; the
    // follow-up below reuses this fetch and must terminate.
    let fetchCalls = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      return fetchCalls === 1
        ? new Response(makeBody(), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        : new Response(SSE_BODY, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
    };
    const app = await createMaasProxyApp({
      // One slot, so the follow-up request only succeeds if the aborted
      // hijacked stream released its slot.
      config: { ...CONFIG, maxInflight: 1 },
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = app.server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      expect(port).toBeGreaterThan(0);

      const receivedStatus = await new Promise<number>((resolve) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port,
          path: RESPONSES_PATH,
          method: 'POST',
          headers: AUTH_HEADERS,
        });
        req.on('response', (res) => {
          res.once('data', () => {
            req.destroy();
          });
          res.on('close', () => resolve(res.statusCode ?? 0));
          res.resume();
        });
        req.on('error', () => {
          // ECONNRESET after our own destroy is expected.
        });
        req.end(RESPONSES_BODY);
      });
      expect(receivedStatus).toBe(200);

      const logged = await completion;
      expect(logged.status).toBe(200);
      expect(logged.streamed).toBe(true);
      // The proxy stopped reading and cancelled the upstream body.
      expect(cancelled).toBe(true);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(lines().filter((line) => line.msg === 'maas-proxy request')).toHaveLength(1);
      // A write after destroy or a rethrown stream error would surface here.
      expect(JSON.stringify(lines())).not.toContain('FST_ERR');
      expect(JSON.stringify(lines())).not.toContain('ERR_STREAM');

      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      const after = await injectResponses(app);
      expect(after.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('an idle upstream body becomes a terminal response.failed and is cancelled', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never yields.
      },
      cancel() {
        cancelled = true;
      },
    });
    const { stream, lines, completion } = captureStream();
    const fetchImpl: FetchLike = async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
      streamIdleTimeoutMs: 50,
    });
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(200);
      expect(frameEvents(response.body)).toStrictEqual(['response.created', 'response.failed']);
      expect(response.body).toContain('upstream_timeout');
      expect(cancelled).toBe(true);
      const logged = await completion;
      expect(logged.status).toBe(200);
      expect(lines().filter((line) => line.msg === 'maas-proxy request')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a cap breach mid-stream ends the turn exactly once', async () => {
    const { stream, lines, completion } = captureStream();
    const { fetchImpl } = captureFetch(SSE_UPSTREAM);
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
      streamLimits: { maxTextBytes: 4 },
    });
    try {
      const response = await injectResponses(app);
      expect(response.statusCode).toBe(200);
      const events = frameEvents(response.body);
      expect(events.filter((event) => event === 'response.failed')).toHaveLength(1);
      expect(events).not.toContain('response.completed');
      expect(response.body).toContain('response_too_large');
      const logged = await completion;
      expect(logged.toolCalls).toBe(0);
      expect(lines().filter((line) => line.msg === 'maas-proxy request')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a completed responses request releases its slot (maxInflight 1)', async () => {
    const { fetchImpl, calls } = captureFetch(SSE_UPSTREAM);
    const app = await makeAppWith({ maxInflight: 1 }, fetchImpl);
    try {
      for (const label of ['first', 'second']) {
        const response = await injectResponses(app);
        expect(response.statusCode, label).toBe(200);
      }
      expect(calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});
