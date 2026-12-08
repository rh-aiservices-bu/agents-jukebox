// #388 — the proxy's counts-only metering primitives: the passive messages
// sniffer (JSON and SSE), its bounds, the bounded day/model aggregator, and
// the flusher's bounded pending queue and failure backoff. Counts and a model
// id only; no request/response text is retained.

import { setTimeout as sleep } from 'node:timers/promises';

import {
  USAGE_INGEST_MAX_COUNTS,
  USAGE_MAX_COUNT,
  USAGE_MODEL_MAX_LENGTH,
  type UsageCounts,
  type UsageIngestCount,
} from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  createUsageSniffer,
  USAGE_AGGREGATE_MAX_KEYS,
  USAGE_JSON_MAX_BYTES,
  USAGE_SSE_MAX_LINE_BYTES,
  UsageAggregator,
} from '../maas-proxy/usage.js';
import {
  createUsageIngest,
  retrySkipTicks,
  USAGE_INGEST_MAX_BATCH_BYTES,
} from '../maas-proxy/usage-ingest.js';
import { parseUsageIngestBody } from '../usage/validation.js';

function sniff(contentType: string, chunks: readonly Buffer[]): UsageCounts | undefined {
  const sniffer = createUsageSniffer(contentType);
  if (sniffer === undefined) {
    return undefined;
  }
  for (const chunk of chunks) {
    sniffer.push(chunk);
  }
  return sniffer.finish();
}

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function sse(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

describe('createUsageSniffer — JSON bodies', () => {
  it('reads the Anthropic usage shape', () => {
    expect(
      sniff('application/json; charset=utf-8', [
        json({ model: 'claude-x', usage: { input_tokens: 25, output_tokens: 120 } }),
      ]),
    ).toEqual({ model: 'claude-x', inputTokens: 25, outputTokens: 120, totalTokens: 145 });
  });

  it('reads the chat usage shape, falling back to input+output and an unknown model', () => {
    expect(
      sniff('application/json', [
        json({ model: 'gemma', usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      ]),
    ).toEqual({ model: 'gemma', inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(
      sniff('application/json', [
        json({
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 },
        }),
      ]),
    ).toEqual({ model: 'unknown', inputTokens: 10, outputTokens: 5, totalTokens: 99 });
  });

  it('returns nothing for no usage, invalid JSON or a non-JSON content type', () => {
    expect(sniff('application/json', [json({ model: 'x' })])).toBeUndefined();
    expect(sniff('application/json', [json({ usage: { foo: 1 } })])).toBeUndefined();
    expect(sniff('application/json', [Buffer.from('not json', 'utf8')])).toBeUndefined();
    expect(createUsageSniffer('text/plain')).toBeUndefined();
    expect(createUsageSniffer(null)).toBeUndefined();
  });

  it('stops accumulating past the JSON cap (bounded)', () => {
    expect(
      sniff('application/json', [Buffer.alloc(USAGE_JSON_MAX_BYTES + 1, 0x20)]),
    ).toBeUndefined();
  });
});

describe('createUsageSniffer — SSE bodies', () => {
  it('reads Anthropic frames split at arbitrary byte boundaries (CRLF, UTF-8)', () => {
    const frames = [
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { model: 'claude-é', usage: { input_tokens: 25, output_tokens: 1 } },
      })}\r\n\r\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        usage: { output_tokens: 120 },
      })}\r\n\r\n`,
    ].join('');
    const whole = Buffer.from(frames, 'utf8');
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < whole.length; offset += 3) {
      chunks.push(whole.subarray(offset, offset + 3));
    }
    // The initial `output_tokens: 1` must never win over the final value.
    expect(sniff('text/event-stream; charset=utf-8', chunks)).toEqual({
      model: 'claude-é',
      inputTokens: 25,
      outputTokens: 120,
      totalTokens: 145,
    });
  });

  it('reads the chat usage chunk and ignores comments, event lines, non-JSON and [DONE]', () => {
    const stream = [
      ': keep-alive\n\n',
      'event: chunk\n',
      sse({ choices: [{ index: 0, delta: { content: 'hi' } }] }),
      sse({
        model: 'gemma',
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      'data: not-json\n\n',
      'data: [DONE]\n\n',
    ].join('');
    expect(sniff('text/event-stream', [Buffer.from(stream, 'utf8')])).toEqual({
      model: 'gemma',
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it('an over-long line stops parsing but keeps what was already observed (never throws)', () => {
    const observed = sse({
      model: 'gemma',
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    const longLine = `data: ${'x'.repeat(USAGE_SSE_MAX_LINE_BYTES + 1)}\n\n`;
    expect(
      sniff('text/event-stream', [Buffer.from(observed, 'utf8'), Buffer.from(longLine, 'utf8')]),
    ).toEqual({ model: 'gemma', inputTokens: 3, outputTokens: 2, totalTokens: 5 });
  });

  it('the frame cap stops parsing but keeps what was already observed', () => {
    const observed = sse({
      model: 'gemma',
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    const flood = 'data: {}\n\n'.repeat(10_005);
    expect(
      sniff('text/event-stream', [Buffer.from(observed, 'utf8'), Buffer.from(flood, 'utf8')]),
    ).toEqual({ model: 'gemma', inputTokens: 3, outputTokens: 2, totalTokens: 5 });
  });
});

describe('UsageAggregator', () => {
  const counts = (model: string, input = 10, output = 5): UsageCounts => ({
    model,
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
  });

  it('sums two adds on one UTC day and splits at the day boundary', () => {
    const aggregator = new UsageAggregator();
    aggregator.add(counts('gemma'), Date.parse('2026-03-05T23:59:00.000Z'));
    aggregator.add(counts('gemma'), Date.parse('2026-03-05T10:00:00.000Z'));
    aggregator.add(counts('gemma'), Date.parse('2026-03-06T00:00:00.000Z'));
    expect(aggregator.takeBatch()).toEqual([
      {
        day: '2026-03-05',
        model: 'gemma',
        inputTokens: 20,
        outputTokens: 10,
        totalTokens: 30,
        turns: 2,
      },
      {
        day: '2026-03-06',
        model: 'gemma',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        turns: 1,
      },
    ]);
  });

  it('falls back to unknown, truncates the model and clamps counters', () => {
    const aggregator = new UsageAggregator();
    aggregator.add(
      { model: '', inputTokens: -5, outputTokens: 1.9, totalTokens: Number.NaN },
      Date.parse('2026-03-05T00:00:00.000Z'),
    );
    aggregator.add(
      { model: 'x'.repeat(300), inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      Date.parse('2026-03-05T00:00:00.000Z'),
    );
    expect(aggregator.takeBatch()).toEqual([
      {
        day: '2026-03-05',
        model: 'unknown',
        inputTokens: 0,
        outputTokens: 1,
        totalTokens: 0,
        turns: 1,
      },
      {
        day: '2026-03-05',
        model: 'x'.repeat(USAGE_MODEL_MAX_LENGTH),
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        turns: 1,
      },
    ]);
  });

  it('drains on takeBatch and drops the oldest key past the bound', () => {
    const aggregator = new UsageAggregator();
    aggregator.add(counts('first'), Date.parse('2026-03-05T00:00:00.000Z'));
    expect(aggregator.takeBatch()).toHaveLength(1);
    expect(aggregator.takeBatch()).toEqual([]);

    for (let index = 0; index < USAGE_AGGREGATE_MAX_KEYS + 1; index += 1) {
      aggregator.add(counts(`m${index}`), Date.parse('2026-03-05T00:00:00.000Z'));
    }
    const batch = aggregator.takeBatch();
    expect(batch).toHaveLength(USAGE_AGGREGATE_MAX_KEYS);
    expect(batch.some((count) => count.model === 'm0')).toBe(false);
    expect(aggregator.takeDropped()).toBe(1);
    expect(aggregator.takeDropped()).toBe(0);
  });
});

const SILENT_LOG = {
  info: () => undefined,
  warn: () => undefined,
} as unknown as Pick<FastifyBaseLogger, 'info' | 'warn'>;

/** A `takeBatch` stub: each take yields one identifiable count, so a test can
 *  name the batch a failed or successful push carried without inspecting the
 *  private pending queue. */
class CountingAggregator extends UsageAggregator {
  private taken = 0;

  constructor(private readonly limit: number = Number.POSITIVE_INFINITY) {
    super();
  }

  override takeBatch(): UsageIngestCount[] {
    this.taken += 1;
    if (this.taken > this.limit) {
      return [];
    }
    return [
      {
        day: '2026-03-05',
        model: `m${this.taken}`,
        inputTokens: 1,
        outputTokens: 0,
        totalTokens: 1,
        turns: 1,
      },
    ];
  }
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met within the timeout');
    }
    await sleep(10);
  }
}

describe('usage flusher queue and backoff (#388)', () => {
  const USAGE_URL = 'http://console.invalid/internal/usage/maas';

  it('retrySkipTicks grows 1, 2, 4, 8 … and caps at the 5-minute bound', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(retrySkipTicks)).toEqual([0, 1, 2, 4, 8, 16, 20, 20]);
  });

  it('does not attempt a flush on every tick while the console keeps failing', async () => {
    let attempts = 0;
    const ingest = createUsageIngest({
      aggregator: new CountingAggregator(),
      url: USAGE_URL,
      secret: 'ingest-secret',
      intervalMs: 1,
      fetchImpl: async () => {
        attempts += 1;
        return new Response('{"error":"down"}', { status: 503 });
      },
      log: SILENT_LOG,
    });
    ingest.start();
    try {
      await sleep(30);
    } finally {
      await ingest.stop();
    }
    // Ticks 1, 3, 6, 11, 20 … attempt; without the backoff it would be one
    // attempt per 1 ms tick (~30 in this window).
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThan(15);
  });

  it('drops the OLDEST pending batch past the bound and never accepts it', async () => {
    const calls: Array<{ batchId: string; model: string }> = [];
    const ingest = createUsageIngest({
      aggregator: new CountingAggregator(9),
      url: USAGE_URL,
      secret: 'ingest-secret',
      intervalMs: 1,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as {
          batchId: string;
          counts: UsageIngestCount[];
        };
        calls.push({ batchId: body.batchId, model: body.counts[0]?.model ?? '' });
        return calls.length <= 9
          ? new Response('{"error":"down"}', { status: 503 })
          : new Response('{"accepted":1}', { status: 200 });
      },
      log: SILENT_LOG,
    });
    ingest.start();
    try {
      // Nine failed attempts: the first eight fill the queue, the ninth drops
      // the oldest (m1) as it pushes m9 and fails on the new head (m2). A
      // recovery flush then drains m2..m9, m2 with the id it already failed
      // with.
      await until(() => calls.length >= 17);
    } finally {
      await ingest.stop();
    }
    const failed = calls.slice(0, 9);
    expect(failed.slice(0, 8).every((call) => call.model === 'm1')).toBe(true);
    expect(new Set(failed.slice(0, 8).map((call) => call.batchId)).size).toBe(1);
    expect(failed[8]?.model).toBe('m2');
    const accepted = calls.slice(9);
    expect(accepted.map((call) => call.model)).toEqual([
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
      'm7',
      'm8',
      'm9',
    ]);
    // The retried head keeps its id across the failure; the dropped oldest
    // batch id is never accepted.
    expect(accepted[0]?.batchId).toBe(failed[8]?.batchId);
    expect(accepted.some((call) => call.batchId === failed[0]?.batchId)).toBe(false);
  });

  it('splits a drained aggregate into POST bodies under the console body limit', async () => {
    const aggregator = new UsageAggregator();
    const at = Date.parse('2026-03-05T00:00:00.000Z');
    const models: string[] = [];
    for (let index = 0; index < USAGE_INGEST_MAX_COUNTS; index += 1) {
      // 200 UTF-16 units of 3-byte characters: the measured worst-case model
      // shape, which the 256-count cap alone cannot bound in bytes (a single
      // batch serializes to ~176 KB, past the console's 128 KiB limit).
      const model = `${String(index).padStart(3, '0')}${'€'.repeat(197)}`;
      models.push(model);
      aggregator.add({ model, inputTokens: 1, outputTokens: 1, totalTokens: 2 }, at);
    }
    const expected: UsageIngestCount[] = models.map((model) => ({
      day: '2026-03-05',
      model,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      turns: 1,
    }));

    const bodies: Array<{ batchId: string; counts: UsageIngestCount[] }> = [];
    const ingest = createUsageIngest({
      aggregator,
      url: USAGE_URL,
      secret: 'ingest-secret',
      intervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        const raw = String(init.body);
        // Every REAL POST body fits the budget and the console's parser.
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(USAGE_INGEST_MAX_BATCH_BYTES);
        const parsed = parseUsageIngestBody(JSON.parse(raw));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          bodies.push(parsed.value);
        }
        return new Response('{"accepted":1}', { status: 200 });
      },
      log: SILENT_LOG,
    });

    // Never started: stop() still performs the one final flush.
    await ingest.stop();

    expect(bodies.length).toBeGreaterThan(1);
    expect(
      bodies.every(
        (body) => body.counts.length > 0 && body.counts.length <= USAGE_INGEST_MAX_COUNTS,
      ),
    ).toBe(true);
    // Each chunk carries its own retry id …
    expect(new Set(bodies.map((body) => body.batchId)).size).toBe(bodies.length);
    // … and the union of the chunks is the whole drained aggregate, in order.
    expect(bodies.flatMap((body) => body.counts)).toEqual(expected);
  });

  it('clamps a finite 1e21 upstream count to a chunk the console parser accepts', async () => {
    const at = Date.parse('2026-03-05T00:00:00.000Z');
    const huge = 1e21;
    const expectedCounts: UsageCounts = {
      model: 'gemma',
      inputTokens: USAGE_MAX_COUNT,
      outputTokens: USAGE_MAX_COUNT,
      totalTokens: USAGE_MAX_COUNT,
    };
    // JSON (no total_tokens: the input+output fallback must clamp) and SSE
    // (a reported total must clamp). Unclamped, every counter serializes as
    // `1e+21`, which the console's `isSafeCount` rejects with a 400.
    const jsonCounts = sniff('application/json', [
      json({ model: 'gemma', usage: { prompt_tokens: huge, completion_tokens: huge } }),
    ]);
    const sseCounts = sniff('text/event-stream', [
      Buffer.from(
        sse({
          model: 'gemma',
          choices: [],
          usage: { prompt_tokens: huge, completion_tokens: huge, total_tokens: huge },
        }),
        'utf8',
      ),
    ]);
    expect(jsonCounts).toEqual(expectedCounts);
    expect(sseCounts).toEqual(expectedCounts);

    // Two adds on one day+model, each already at the bound: the sum clamps too.
    const aggregator = new UsageAggregator();
    for (const counts of [jsonCounts, sseCounts]) {
      if (counts !== undefined) {
        aggregator.add(counts, at);
      }
    }

    const bodies: UsageIngestCount[] = [];
    const ingest = createUsageIngest({
      aggregator,
      url: USAGE_URL,
      secret: 'ingest-secret',
      intervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        const raw = String(init.body);
        // The pathology this fixes: `1e+21` in the body is a 400 and the
        // chunk would retry unchanged forever.
        expect(raw).not.toContain('e+');
        const parsed = parseUsageIngestBody(JSON.parse(raw));
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          bodies.push(...parsed.value.counts);
        }
        return new Response('{"accepted":1}', { status: 200 });
      },
      log: SILENT_LOG,
    });
    // Never started: stop() still performs the one final flush.
    await ingest.stop();

    expect(bodies).toEqual([
      {
        day: '2026-03-05',
        model: 'gemma',
        inputTokens: USAGE_MAX_COUNT,
        outputTokens: USAGE_MAX_COUNT,
        totalTokens: USAGE_MAX_COUNT,
        turns: 2,
      },
    ]);
    expect(bodies.every((count) => Number.isSafeInteger(count.totalTokens))).toBe(true);
  });
});
