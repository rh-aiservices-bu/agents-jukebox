// #230 (M19-b) — the log contract and the credential leak sweep. The
// proxy's only observability is one structured `maas-proxy request` line
// per request: it must carry the documented fields and nothing that came
// from a header or a body (invariant 3).

import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { buildLoggerOptions } from '../logging.js';
import type { MaasProxyConfig } from '../maas-proxy/config.js';
import {
  createMaasProxyApp,
  type FetchLike,
  MESSAGES_PATH,
  RESPONSES_PATH,
} from '../maas-proxy/server.js';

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

// pino's base bindings plus Fastify's request-id child binding: everything
// else on a line is ours.
const BASE_KEYS = ['hostname', 'level', 'msg', 'pid', 'reqId', 'time'];

function captureStream(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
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
  };
}

function ownKeys(line: Record<string, unknown>): string[] {
  return Object.keys(line)
    .filter((key) => !BASE_KEYS.includes(key))
    .sort();
}

describe('maas proxy logging', () => {
  it('no header, cookie, x-api-key or body marker reaches any line', async () => {
    const { stream, lines } = captureStream();
    const fetchImpl: FetchLike = async () =>
      new Response('ok', { status: 200, headers: { 'content-type': 'application/json' } });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    const headers = {
      ...AUTH_HEADERS,
      authorization: 'Bearer sk-MARKER-TOKEN',
      cookie: 'SESSION=MARKER-COOKIE',
      'x-api-key': 'MARKER-XKEY',
    };
    try {
      await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers,
        payload: JSON.stringify({ messages: [{ role: 'user', content: 'MARKER-BODY' }] }),
      });
      // The 415 leg never reaches the handler and logs through onResponse.
      await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: { ...headers, 'content-type': 'text/plain' },
        payload: 'MARKER-BODY',
      });
    } finally {
      await app.close();
    }

    const text = JSON.stringify(lines());
    for (const marker of ['sk-MARKER-TOKEN', 'MARKER-COOKIE', 'MARKER-XKEY', 'MARKER-BODY']) {
      expect(text).not.toContain(marker);
    }
    expect(lines().length).toBeGreaterThan(0);
  });

  it('the completion line carries exactly the documented field set', async () => {
    const { stream, lines } = captureStream();
    const fetchImpl: FetchLike = async () =>
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    try {
      await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: JSON.stringify({
          messages: [
            { role: 'system', content: 'be nice' },
            { role: 'user', content: 'hi' },
          ],
        }),
      });
      // 401: emitted by the onResponse owner before the handler exists.
      await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
    } finally {
      await app.close();
    }

    const logged = lines().filter((line) => line.msg === 'maas-proxy request');
    expect(logged).toHaveLength(2);
    const [proxyLine, unauthorizedLine] = logged;
    expect(ownKeys(proxyLine as Record<string, unknown>)).toStrictEqual([
      'durationMs',
      'hoisted',
      'method',
      'path',
      'requestBytes',
      'responseBytes',
      'status',
      'transformed',
      'upstreamStatus',
    ]);
    expect(ownKeys(unauthorizedLine as Record<string, unknown>)).toStrictEqual([
      'durationMs',
      'method',
      'path',
      'requestBytes',
      'responseBytes',
      'status',
    ]);
    expect(proxyLine?.transformed).toBe(true);
    expect(proxyLine?.hoisted).toBe(1);
    expect(proxyLine?.upstreamStatus).toBe(200);
    expect(unauthorizedLine?.status).toBe(401);
  });

  it("path is the route template or 'unmatched', never the caller's URL", async () => {
    const { stream, lines } = captureStream();
    const fetchImpl: FetchLike = async () =>
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    try {
      await app.inject({
        method: 'POST',
        url: `${MESSAGES_PATH}?beta=true`,
        headers: AUTH_HEADERS,
        payload: JSON.stringify({ messages: [] }),
      });
      await app.inject({ method: 'GET', url: '/secret-looking-path' });
    } finally {
      await app.close();
    }

    const logged = lines().filter((line) => line.msg === 'maas-proxy request');
    expect(logged.map((line) => line.path)).toStrictEqual([MESSAGES_PATH, 'unmatched']);
    const text = JSON.stringify(lines());
    expect(text).not.toContain('beta=true');
    expect(text).not.toContain('secret-looking-path');
  });

  it('requestBytes and responseBytes are exact', async () => {
    const upstreamBody = 'data: {"ok": true}\n\n';
    expect(Buffer.byteLength(upstreamBody)).toBe(20);
    const payload = JSON.stringify({
      messages: [
        { role: 'system', content: 'x' },
        { role: 'user', content: 'hi' },
      ],
    });
    const { stream, lines } = captureStream();
    const fetchImpl: FetchLike = async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    try {
      await app.inject({ method: 'POST', url: MESSAGES_PATH, headers: AUTH_HEADERS, payload });
    } finally {
      await app.close();
    }

    const logged = lines().find((line) => line.msg === 'maas-proxy request');
    expect(logged?.requestBytes).toBe(Buffer.byteLength(payload));
    expect(logged?.responseBytes).toBe(20);
  });

  it('a 502 logs only a status, no upstream error text', async () => {
    const { stream, lines } = captureStream();
    const fetchImpl: FetchLike = () =>
      Promise.reject(new TypeError('connect ECONNREFUSED 10.0.0.1:443'));
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    try {
      await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
    } finally {
      await app.close();
    }

    const logged = lines();
    const text = JSON.stringify(logged);
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('10.0.0.1');
    const warn = logged.find((line) => line.msg === 'maas-proxy: upstream call failed');
    expect(warn).toMatchObject({ status: 502 });
    expect(ownKeys(warn as Record<string, unknown>)).toStrictEqual(['status']);
    const completion = logged.find((line) => line.msg === 'maas-proxy request');
    expect(completion?.status).toBe(502);
  });

  // #125 — the responses path has its own documented field set; the messages
  // line above stays pinned exactly as before.
  it('the responses completion line carries exactly the documented field set', async () => {
    const { stream, lines } = captureStream();
    const upstreamBody =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    const fetchImpl: FetchLike = async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const app = await createMaasProxyApp({
      config: CONFIG,
      fetchImpl,
      logger: buildLoggerOptions('info', stream),
    });
    const payload = JSON.stringify({
      model: 'gemma',
      stream: true,
      input: [{ type: 'message', role: 'user', content: 'hi' }],
    });
    try {
      await app.inject({ method: 'POST', url: RESPONSES_PATH, headers: AUTH_HEADERS, payload });
    } finally {
      await app.close();
    }

    const logged = lines().filter((line) => line.msg === 'maas-proxy request');
    expect(logged).toHaveLength(1);
    const line = logged[0] as Record<string, unknown>;
    expect(ownKeys(line)).toStrictEqual([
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
    expect(line.path).toBe(RESPONSES_PATH);
    expect(line.status).toBe(200);
    expect(line.upstreamStatus).toBe(200);
    expect(line.streamed).toBe(true);
    expect(line.textBytes).toBe(2);
    expect(line.requestBytes).toBe(Buffer.byteLength(payload));
    expect(line.droppedItems).toBe(0);
    // No credential or body marker can ride this line either.
    expect(JSON.stringify(lines())).not.toContain('sk-test-token');
    expect(JSON.stringify(lines())).not.toContain('"hi"');
  });
});
