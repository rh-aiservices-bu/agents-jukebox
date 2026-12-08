// #388 — the proxy wire-up: the messages path's JSON/SSE sniffing, the
// responses path's translator callback, the 2xx-only rule, the flusher's
// retry (same batch id) and shutdown flush, and the off-by-default state.
// The relayed bytes are asserted identical (the sniffer only reads) and the
// log/body assertions prove counts only — never the marker content, the
// model list, the secret or a body.
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import type { UsageIngestCount } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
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
  bodyLimitBytes: 4096,
  upstreamHeaderTimeoutMs: 50,
  maxInflight: 32,
  requestTimeoutMs: 120_000,
};

const USAGE_URL = 'http://console.invalid/internal/usage/maas';
const USAGE_SECRET = 'ingest-secret';

function withUsage(overrides: Partial<{ flushIntervalMs: number }> = {}): MaasProxyConfig {
  return {
    ...CONFIG,
    usageIngest: {
      url: USAGE_URL,
      secret: USAGE_SECRET,
      flushIntervalMs: overrides.flushIntervalMs ?? 5,
    },
  };
}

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

interface CapturedCall {
  url: string;
  init: RequestInit;
  body: Buffer | undefined;
}

interface Capture {
  fetchImpl: FetchLike;
  calls: CapturedCall[];
}

function captureFetch(respond: () => Response): Capture {
  const calls: CapturedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init, body: Buffer.isBuffer(init.body) ? init.body : undefined });
    return respond();
  };
  return { fetchImpl, calls };
}

interface CapturedUsage {
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface UsageCapture {
  fetchImpl: FetchLike;
  calls: CapturedUsage[];
}

function captureUsage(
  respond: (index: number) => Response = () => new Response('{"accepted":1}', { status: 200 }),
): UsageCapture {
  const calls: CapturedUsage[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: String(init.body),
    });
    return respond(calls.length - 1);
  };
  return { fetchImpl, calls };
}

function captureStream(): {
  stream: Writable;
  raw: () => string;
  lines: () => Array<Record<string, unknown>>;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    raw: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function streamResponse(
  chunks: readonly string[],
  contentType = 'text/event-stream; charset=utf-8',
): { response: Response; bytes: Buffer } {
  const buffers = chunks.map((chunk) => Buffer.from(chunk, 'utf8'));
  const bytes = Buffer.concat(buffers);
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const buffer of buffers) {
          controller.enqueue(new Uint8Array(buffer));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': contentType } },
  );
  return { response, bytes };
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met within the timeout');
    }
    await sleep(10);
  }
}

async function makeApp(
  config: MaasProxyConfig,
  fetchImpl: FetchLike,
  usageFetchImpl?: FetchLike,
  logStream?: Writable,
): Promise<FastifyInstance> {
  return createMaasProxyApp({
    config,
    fetchImpl,
    ...(usageFetchImpl === undefined ? {} : { usageFetchImpl }),
    logger: logStream === undefined ? false : buildLoggerOptions('info', logStream),
  });
}

function ingestBody(call: CapturedUsage | undefined): {
  batchId: string;
  counts: UsageIngestCount[];
} {
  if (call === undefined) {
    throw new Error('expected a usage flush');
  }
  return JSON.parse(call.body) as { batchId: string; counts: UsageIngestCount[] };
}

describe('proxy usage metering (#388)', () => {
  it('messages non-streaming: extracts the JSON usage, relays the exact bytes, logs/forwards no content', async () => {
    const upstreamBody = JSON.stringify({
      model: 'gemma',
      content: [{ type: 'text', text: 'MARKER-CONTENT' }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
    const upstream = captureFetch(
      () =>
        new Response(upstreamBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const usage = captureUsage();
    const log = captureStream();
    const app = await makeApp(withUsage(), upstream.fetchImpl, usage.fetchImpl, log.stream);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(upstreamBody);

      await until(() => usage.calls.length === 1);
      const call = usage.calls[0];
      expect(call?.url).toBe(USAGE_URL);
      expect(call?.headers.authorization).toBe(`Bearer ${USAGE_SECRET}`);
      expect(call?.headers['content-type']).toBe('application/json');
      expect(ingestBody(call)).toEqual({
        batchId: expect.any(String),
        counts: [
          {
            day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
            model: 'gemma',
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 15,
            turns: 1,
          },
        ],
      });
      expect(call?.body).not.toContain('MARKER-CONTENT');
      expect(log.raw()).not.toContain('MARKER-CONTENT');
      expect(log.raw()).not.toContain(USAGE_SECRET);
      expect(log.raw()).not.toContain('sk-test-token');
    } finally {
      await app.close();
    }
  });

  it('messages streaming (Anthropic SSE): relays the exact bytes and meters the cumulative usage', async () => {
    const upstream = streamResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-x","usage":{"input_tokens":25,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"MARKER-CONTENT"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":120}}\n\n',
    ]);
    const usage = captureUsage();
    const app = await makeApp(
      withUsage(),
      captureFetch(() => upstream.response).fetchImpl,
      usage.fetchImpl,
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(Buffer.compare(response.rawPayload, upstream.bytes)).toBe(0);
      await until(() => usage.calls.length === 1);
      expect(ingestBody(usage.calls[0]).counts).toEqual([
        {
          day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          model: 'claude-x',
          inputTokens: 25,
          outputTokens: 120,
          totalTokens: 145,
          turns: 1,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it('messages streaming (chat SSE): extracts the usage chunk', async () => {
    const upstream = streamResponse([
      'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
      'data: {"model":"gemma","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const usage = captureUsage();
    const app = await makeApp(
      withUsage(),
      captureFetch(() => upstream.response).fetchImpl,
      usage.fetchImpl,
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(Buffer.compare(response.rawPayload, upstream.bytes)).toBe(0);
      await until(() => usage.calls.length === 1);
      expect(ingestBody(usage.calls[0]).counts).toEqual([
        {
          day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          model: 'gemma',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it('meters only 2xx upstream bodies', async () => {
    const upstream = captureFetch(
      () =>
        new Response('{"error":{"message":"upstream marker"}}', {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const usage = captureUsage();
    const app = await makeApp(withUsage(), upstream.fetchImpl, usage.fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(400);
      expect(response.body).toBe('{"error":{"message":"upstream marker"}}');
    } finally {
      await app.close();
    }
    expect(usage.calls).toHaveLength(0);
  });

  it('responses path: the translator callback feeds the rollup (no second parse)', async () => {
    const upstream = streamResponse([
      'data: {"model":"gemma","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
      'data: {"model":"gemma","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const usage = captureUsage();
    const app = await makeApp(
      withUsage(),
      captureFetch(() => upstream.response).fetchImpl,
      usage.fetchImpl,
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: RESPONSES_PATH,
        headers: AUTH_HEADERS,
        payload: RESPONSES_BODY,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('event: response.completed');
      expect(response.body).toContain('"total_tokens":15');
      await until(() => usage.calls.length === 1);
      expect(ingestBody(usage.calls[0]).counts).toEqual([
        {
          day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          model: 'gemma',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it('a failed flush is retried with the SAME batch id (a lost response cannot double-count)', async () => {
    const upstream = captureFetch(
      () =>
        new Response(
          JSON.stringify({ model: 'gemma', usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const usage = captureUsage((index) =>
      index === 0
        ? new Response('{"error":"busy"}', { status: 500 })
        : new Response('{"accepted":1}', { status: 200 }),
    );
    const app = await makeApp(withUsage(), upstream.fetchImpl, usage.fetchImpl);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
      await until(() => usage.calls.length >= 2);
      const first = ingestBody(usage.calls[0]);
      const second = ingestBody(usage.calls[1]);
      expect(second.batchId).toBe(first.batchId);
      expect(second.counts).toEqual(first.counts);
    } finally {
      await app.close();
    }
  });

  it('flushes once on shutdown without waiting for the interval', async () => {
    const upstream = captureFetch(
      () =>
        new Response(
          JSON.stringify({ model: 'gemma', usage: { input_tokens: 2, output_tokens: 3 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const usage = captureUsage();
    const app = await makeApp(
      withUsage({ flushIntervalMs: 600_000 }),
      upstream.fetchImpl,
      usage.fetchImpl,
    );
    const response = await app.inject({
      method: 'POST',
      url: MESSAGES_PATH,
      headers: AUTH_HEADERS,
      payload: USER_BODY,
    });
    expect(response.statusCode).toBe(200);
    expect(usage.calls).toHaveLength(0);
    await app.close();
    expect(usage.calls).toHaveLength(1);
    expect(ingestBody(usage.calls[0]).counts[0]).toMatchObject({ inputTokens: 2, outputTokens: 3 });
  });

  it('off by default: no usageIngest means no flush call and no flush line', async () => {
    const upstream = captureFetch(
      () =>
        new Response(
          JSON.stringify({ model: 'gemma', usage: { input_tokens: 2, output_tokens: 3 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const usage = captureUsage();
    const log = captureStream();
    const app = await makeApp(CONFIG, upstream.fetchImpl, usage.fetchImpl, log.stream);
    try {
      const response = await app.inject({
        method: 'POST',
        url: MESSAGES_PATH,
        headers: AUTH_HEADERS,
        payload: USER_BODY,
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(usage.calls).toHaveLength(0);
    expect(log.lines().some((line) => line.msg === 'maas-proxy usage flush')).toBe(false);
  });
});
