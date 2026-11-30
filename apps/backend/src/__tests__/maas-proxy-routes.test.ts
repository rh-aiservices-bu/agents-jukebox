// #230 (M19-b) — the proxy's HTTP contract. `app.inject` for the request
// matrix, a capturing `fetchImpl` for what leaves the proxy, and one real
// socket for the post-hijack abort path (inject cannot destroy a connection
// mid-stream).

import type { ClientRequest, Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildLoggerOptions } from '../logging.js';
import type { MaasProxyConfig } from '../maas-proxy/config.js';
import {
  createMaasProxyApp,
  type FetchLike,
  MESSAGES_PATH,
  type ProxyErrorStatus,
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
    calls.push({ url, init, body: Buffer.isBuffer(init.body) ? init.body : undefined });
    return respond();
  };
  return { fetchImpl, calls };
}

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

async function makeApp(fetchImpl: FetchLike): Promise<FastifyInstance> {
  return createMaasProxyApp({ config: CONFIG, fetchImpl, logger: false });
}

async function makeAppWith(
  overrides: Partial<MaasProxyConfig>,
  fetchImpl: FetchLike,
): Promise<FastifyInstance> {
  return createMaasProxyApp({ config: { ...CONFIG, ...overrides }, fetchImpl, logger: false });
}

const OK_UPSTREAM = (): Response =>
  new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });

const USER_BODY = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });

describe('maas proxy routes', () => {
  it('401 without Authorization — and the body is never parsed', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      // 2 KiB body under a 1 KiB limit: a 413 would prove the body was read.
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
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
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: { authorization: 'Basic abc', 'content-type': 'application/json' },
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(401);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('415 for a non-JSON content type', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: { authorization: 'Bearer sk-test-token', 'content-type': 'text/plain' },
        payload: '{}',
      });
      expect(response.statusCode).toBe(415);
      expect(response.json()).toStrictEqual(proxyError(415));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it.each([['/maas/v1/models'], ['/v1/messages'], ['/']])('404 for %s', async (url) => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: AUTH_HEADERS,
        payload: '{}',
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toStrictEqual(proxyError(404));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it.each([['GET'], ['PUT'], ['PATCH'], ['DELETE'], ['OPTIONS'], ['HEAD']])(
    '405 + Allow: POST for %s on the messages path',
    async (method) => {
      const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
      const app = await makeApp(fetchImpl);
      try {
        const response = await app.inject({ method, url: MESSAGES_PATH, headers: AUTH_HEADERS });
        expect(response.statusCode).toBe(405);
        expect(response.headers.allow).toBe('POST');
        expect(calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    },
  );

  it.each([['GET'], ['PUT'], ['HEAD']])(
    '405 + Allow: POST for %s without any content-type (the media-type gate is POST-only)',
    async (method) => {
      const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
      const app = await makeApp(fetchImpl);
      try {
        // Review B: a probe without a body/header must get the honest 405,
        // not a 415 about a header the method never needed — and the bearer
        // gate still runs first (asserted by the 401 test below).
        const response = await app.inject({
          method,
          url: MESSAGES_PATH,
          headers: { authorization: 'Bearer sk-test-token' },
        });
        expect(response.statusCode).toBe(405);
        expect(response.headers.allow).toBe('POST');
        expect(calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    },
  );

  it('a non-POST without a content-type still gets 401 before anything else', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({ method: 'GET', url: MESSAGES_PATH });
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  // Review round 2 (error mapping): an unregistered media type on a
  // non-POST must not surface as a 500. GET/HEAD are bodyless for Fastify's
  // parser, so the parser-error path is reached by a body-carrying method
  // such as PUT; all of them must answer the honest 405 `allow: POST`.
  it.each([['GET'], ['PUT'], ['PATCH'], ['DELETE']])(
    '405 + Allow: POST for %s with an unregistered content-type',
    async (method) => {
      const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
      const app = await makeApp(fetchImpl);
      try {
        const response = await app.inject({
          method,
          url: MESSAGES_PATH,
          headers: {
            authorization: 'Bearer sk-test-token',
            'content-type': 'application/octet-stream',
          },
        });
        expect(response.statusCode).toBe(405);
        expect(response.headers.allow).toBe('POST');
        expect(response.json()).toStrictEqual(proxyError(405));
        expect(calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    },
  );

  it('415 for POST with an unregistered content-type', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: {
          authorization: 'Bearer sk-test-token',
          'content-type': 'application/octet-stream',
        },
      });
      expect(response.statusCode).toBe(415);
      expect(response.json()).toStrictEqual(proxyError(415));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('413 above the body limit', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: 'x'.repeat(2048),
      });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toStrictEqual(proxyError(413));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  // --- the in-flight bound (review A) --------------------------------------

  it('429 + retry-after above the bound: the rejected request is neither parsed nor forwarded', async () => {
    const gate = deferred<void>();
    const reachedUpstream = deferred<void>();
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      reachedUpstream.resolve();
      await gate.promise;
      return OK_UPSTREAM();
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

      const rejected = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers['retry-after']).toBe('1');
      expect(rejected.json()).toStrictEqual(proxyError(429));
      // Only the held request reached the upstream.
      expect(calls).toHaveLength(1);

      gate.resolve();
      expect((await held).statusCode).toBe(200);
    } finally {
      gate.resolve();
      await app.close();
    }
  });

  it('a completed request frees its slot (two sequential requests at limit 1)', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeAppWith({ maxInflight: 1 }, fetchImpl);
    try {
      for (const label of ['first', 'second']) {
        const response = await app.inject({
          method: 'POST',
          url: MESSAGES_PATH,
          headers: AUTH_HEADERS,
          payload: USER_BODY,
        });
        expect(response.statusCode, label).toBe(200);
      }
      expect(calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('a 401 does not consume a slot', async () => {
    const gate = deferred<void>();
    const reachedUpstream = deferred<void>();
    const fetchImpl: FetchLike = async () => {
      reachedUpstream.resolve();
      await gate.promise;
      return OK_UPSTREAM();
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

      // At the bound, the bearer gate still owns the answer: 401, not 429.
      const unauthorized = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: { 'content-type': 'application/json' },
        payload: USER_BODY,
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.json()).toStrictEqual(proxyError(401));

      gate.resolve();
      expect((await held).statusCode).toBe(200);
    } finally {
      gate.resolve();
      await app.close();
    }
  });

  it('a hijacked/streamed success releases its slot', async () => {
    // The success path never calls reply.send: the raw response is written
    // directly, so this test is what proves the release actually happens
    // (and that Fastify's onResponse fires for a cleanly-ended hijacked
    // reply).
    const events = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    const fetchImpl: FetchLike = async () =>
      new Response(events, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const app = await makeAppWith({ maxInflight: 1 }, fetchImpl);
    try {
      for (const label of ['first', 'second']) {
        const response = await app.inject({
          method: 'POST',
          url: MESSAGES_PATH,
          headers: AUTH_HEADERS,
          payload: USER_BODY,
        });
        expect(response.statusCode, label).toBe(200);
        expect(response.body, label).toBe(events);
      }
    } finally {
      await app.close();
    }
  });

  it('a body-limit 413 releases its slot', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeAppWith({ maxInflight: 1 }, fetchImpl);
    try {
      const tooBig = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: 'x'.repeat(2048),
      });
      expect(tooBig.statusCode).toBe(413);
      const ok = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(ok.statusCode).toBe(200);
      expect(calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['malformed JSON', '{"messages": ['],
    ['a non-object body', '[]'],
  ])('400 for %s, with no upstream call', async (_label, payload) => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toStrictEqual(proxyError(400));
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('no-op forwards the original bytes and exactly the allowlisted headers', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      // Irregular whitespace/key order: a re-serialisation would not match.
      const payload = '{\n  "model" : "m" ,\n  "messages": [ {"role":"user", "content":"hi"} ]\n}';
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: {
          ...AUTH_HEADERS,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'tools-2024-04-04',
          accept: 'application/json',
          'x-api-key': 'sk-should-not-leak',
          cookie: 'SESSION=should-not-leak',
          'user-agent': 'claude-cli/2.1.303',
          'x-custom': 'nope',
        },
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (call === undefined) {
        throw new Error('expected exactly one upstream call');
      }
      expect(Buffer.compare(call.body ?? Buffer.alloc(0), Buffer.from(payload))).toBe(0);
      const sentHeaders = call.init.headers as Record<string, string>;
      expect(Object.keys(sentHeaders).sort()).toStrictEqual([
        'accept',
        'anthropic-beta',
        'anthropic-version',
        'authorization',
        'content-type',
      ]);
      expect(sentHeaders.authorization).toBe('Bearer sk-test-token');
      // The timer bounds only the header wait.
      expect(call.init.signal).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('transform path forwards the hoisted JSON', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const payload = JSON.stringify({
        model: 'm',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'system', content: 'be nice' },
        ],
      });
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload,
      });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse((calls[0]?.body ?? Buffer.alloc(0)).toString('utf8'))).toStrictEqual({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        system: [{ type: 'text', text: 'be nice' }],
      });
    } finally {
      await app.close();
    }
  });

  it('forwards the upstream status and only the allowlisted response headers', async () => {
    const upstream = (): Response =>
      new Response('too many', {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '5',
          'request-id': 'req_plain',
          'x-request-id': 'req_x',
          'content-length': '999',
          'content-encoding': 'gzip',
        },
      });
    const { fetchImpl } = captureFetch(upstream);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });

      expect(response.statusCode).toBe(429);
      expect(response.body).toBe('too many');
      expect(response.headers['retry-after']).toBe('5');
      expect(response.headers['request-id']).toBe('req_plain');
      expect(response.headers['x-request-id']).toBe('req_x');
      expect(response.headers['content-type']).toBe('application/json');
      expect(response.headers['content-length']).toBeUndefined();
      expect(response.headers['content-encoding']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('streams an SSE body unchanged', async () => {
    const events =
      'event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
    const { fetchImpl } = captureFetch(
      () =>
        new Response(events, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('text/event-stream');
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.body).toBe(events);
    } finally {
      await app.close();
    }
  });

  it('upstream fetch rejection → 502', async () => {
    const fetchImpl: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toStrictEqual(proxyError(502));
      expect(response.body).not.toContain('fetch failed');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['302', 302],
    ['307', 307],
  ])('an upstream %s answers the proxy 502 without the Location', async (_label, status) => {
    const { fetchImpl, calls } = captureFetch(
      () =>
        new Response('redirecting', {
          status,
          headers: { location: 'https://evil.invalid/collect' },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(502);
      expect(response.headers.location).toBeUndefined();
      expect(response.json()).toStrictEqual(proxyError(502));
      expect(response.body).not.toContain('evil.invalid');
      expect(calls[0]?.init.redirect).toBe('manual');
    } finally {
      await app.close();
    }
  });

  it('no upstream headers within the timeout → 504', async () => {
    // Executor form (not `Promise.withResolvers` — the repo's ES2022 lib);
    // the rejection is driven by the proxy's own abort signal, no sleep.
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(504);
      expect(response.json()).toStrictEqual(proxyError(504));
    } finally {
      await app.close();
    }
  });

  it('the header timeout does not cut a slow body', async () => {
    // A real delay on purpose: the property under test is that the real
    // header-timeout timer is cleared when headers arrive, and fake timers
    // cannot reach into a Response body's ReadableStream. Four times the
    // 50 ms header timeout keeps the window unambiguous.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('late-chunk'));
          controller.close();
        }, CONFIG.upstreamHeaderTimeoutMs * 4);
      },
    });
    const { fetchImpl } = captureFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('late-chunk');
    } finally {
      await app.close();
    }
  });

  it('forwards the query string, not the caller path', async () => {
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await makeApp(fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: `${MESSAGES_PATH}?beta=true`,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(calls[0]?.url).toBe('https://maas.example.invalid/v1/messages?beta=true');
    } finally {
      await app.close();
    }
  });

  it('a client abort mid-stream logs the single completion line and attempts no further response', async () => {
    const { stream, lines, completion } = captureStream();
    // A real delay on purpose: the scenario is a real socket destroyed while
    // a real response stream is mid-flight, which fake timers cannot stage.
    // A fresh stream per call: the follow-up request at the end reuses this
    // fetch, and a Response cannot wrap an already-disturbed body.
    const makeBody = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1'));
          setTimeout(() => {
            try {
              controller.enqueue(new TextEncoder().encode('chunk-2'));
              controller.close();
            } catch {
              // The client is already gone; nothing to deliver.
            }
          }, 300);
        },
      });
    const fetchImpl: FetchLike = async () =>
      new Response(makeBody(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const app = await createMaasProxyApp({
      // Review A: one slot, so the follow-up request below only succeeds if
      // the aborted hijacked stream released its slot.
      config: { ...CONFIG, maxInflight: 1 },
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = app.server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      expect(port).toBeGreaterThan(0);

      // Executor form (not `Promise.withResolvers` — the repo's ES2022 lib).
      const receivedStatus = await new Promise<number>((resolve) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port,
          path: `${MESSAGES_PATH}?beta=true`,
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
        req.end(USER_BODY);
      });
      expect(receivedStatus).toBe(200);

      const logged = await completion;
      expect(logged.status).toBe(200);
      expect(logged.upstreamStatus).toBe(200);
      // One task-boundary yield: a hypothetical error-handler line from the
      // same request would already be in the capture by now.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(lines().filter((line) => line.msg === 'maas-proxy request')).toHaveLength(1);
      // A rethrown pipeline error would reach setErrorHandler, which cannot
      // send on a hijacked reply and logs the already-sent error instead.
      expect(JSON.stringify(lines())).not.toContain('FST_ERR');

      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      // Review A: the aborted hijacked stream released its slot when the
      // pipeline settled (the completion line is emitted after the release),
      // so a new request at limit 1 is accepted rather than 429'd.
      const after = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(after.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('a stalled upload hits the request deadline, frees its slot, and never reaches the upstream', async () => {
    // Review round 2 (availability): with only the in-flight bound, a client
    // that sends headers and a partial body (any `Bearer x` passes the prefix
    // gate) would hold its slot forever. The whole-request receive deadline
    // closes the connection; `onRequestAbort` must free the slot so the
    // endpoint recovers instead of 429-ing every caller.
    const { fetchImpl, calls } = captureFetch(OK_UPSTREAM);
    const app = await createMaasProxyApp({
      config: { ...CONFIG, maxInflight: 1, requestTimeoutMs: 200 },
      fetchImpl,
      logger: false,
    });
    // Node enforces `requestTimeout`/`headersTimeout` from its connections
    // checker (default cadence 30 s), so the check cadence — not the
    // deadline the proxy configures — is shortened here to observe the
    // 200 ms deadline promptly. A removed `requestTimeout` still never
    // closes the connection; a removed `headersTimeout` swap makes the
    // deadline 60 s. Both spell a test failure.
    // `connectionsCheckingInterval` is a documented `http.createServer`
    // option (default 30000) that Node stores on the server; @types/node
    // declares only the option, not the property.
    (app.server as Server & { connectionsCheckingInterval: number }).connectionsCheckingInterval =
      25;
    let stalled: ClientRequest | undefined;
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = app.server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      expect(port).toBeGreaterThan(0);

      const startedAt = Date.now();
      const closed = await new Promise<boolean>((resolve) => {
        // Executor form (not `Promise.withResolvers` — the repo's ES2022 lib).
        // The watchdog is a real timer on purpose: Node enforces the deadline
        // from its connections checker against `uv_hrtime()`, which fake
        // timers cannot advance, so a deterministic clock is not available.
        const watchdog = setTimeout(() => resolve(false), 8_000);
        const finish = (): void => {
          clearTimeout(watchdog);
          resolve(true);
        };
        stalled = httpRequest({
          host: '127.0.0.1',
          port,
          path: MESSAGES_PATH,
          method: 'POST',
          headers: AUTH_HEADERS,
        });
        // Node answers its own raw 408 before destroying the socket; the
        // status is not the proxy's and is not asserted. Only the close is.
        stalled.on('response', (res) => res.resume());
        stalled.on('error', finish); // ECONNRESET after the server's close is expected
        stalled.on('close', finish);
        // Headers plus a partial body, never completed.
        stalled.write('{"messages":');
      });
      expect(closed).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      // The stalled request never reached the handler/upstream.
      expect(calls).toHaveLength(0);

      // One task-boundary yield so the server-side `close` handler
      // (`onRequestAbort`) has run before the next request is measured.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      // The aborted upload released its slot, so a fresh request at limit 1
      // is accepted rather than 429'd.
      const after = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(after.statusCode).toBe(200);
      expect(calls).toHaveLength(1);
    } finally {
      stalled?.destroy();
      await app.close();
    }
  });

  it('proxyError() covers every status with a constant message', () => {
    const statuses: ProxyErrorStatus[] = [400, 401, 404, 405, 413, 415, 429, 500, 502, 504];
    for (const status of statuses) {
      const body = proxyError(status);
      expect(body.type).toBe('error');
      expect(body.error.type.length).toBeGreaterThan(0);
      expect(body.error.message.length).toBeGreaterThan(0);
      expect(body.error.message).not.toContain('%s');
      expect(body.error.message).not.toContain('${');
    }
  });
});
