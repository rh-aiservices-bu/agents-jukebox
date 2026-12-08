// #388 — the proxy's counts-only metering primitives: the passive messages
// sniffer (JSON and SSE), its bounds, and the bounded day/model aggregator.
// Counts and a model id only; no request/response text is retained.

import { USAGE_MODEL_MAX_LENGTH, type UsageCounts } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import {
  createUsageSniffer,
  USAGE_AGGREGATE_MAX_KEYS,
  USAGE_JSON_MAX_BYTES,
  USAGE_SSE_MAX_LINE_BYTES,
  UsageAggregator,
} from '../maas-proxy/usage.js';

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
    const batch = aggregator.takeBatch('b1');
    expect(batch.batchId).toBe('b1');
    expect(batch.counts).toEqual([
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
    const batch = aggregator.takeBatch('b1');
    expect(batch.counts).toEqual([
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
    expect(aggregator.takeBatch('b1').counts).toHaveLength(1);
    expect(aggregator.takeBatch('b2').counts).toEqual([]);

    for (let index = 0; index < USAGE_AGGREGATE_MAX_KEYS + 1; index += 1) {
      aggregator.add(counts(`m${index}`), Date.parse('2026-03-05T00:00:00.000Z'));
    }
    const batch = aggregator.takeBatch('b3');
    expect(batch.counts).toHaveLength(USAGE_AGGREGATE_MAX_KEYS);
    expect(batch.counts.some((count) => count.model === 'm0')).toBe(false);
    expect(aggregator.takeDropped()).toBe(1);
    expect(aggregator.takeDropped()).toBe(0);
  });
});
