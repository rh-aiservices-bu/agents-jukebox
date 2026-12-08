// #388 — the proxy's counts-only metering primitives: a passive sniffer for
// the messages path's upstream body (JSON or SSE) and the bounded in-memory
// day/model aggregate. No I/O, no logging, no DB: the flusher
// (`usage-ingest.ts`) is the only outbound call. Counts and a model id only
// (invariant 9) — request bodies, response text, headers and the bearer are
// never read; the sniffer's buffers stop growing at their caps and are
// dropped by `finish()`.

import {
  USAGE_MODEL_MAX_LENGTH,
  type UsageCounts,
  type UsageIngestCount,
} from '@agents-jukebox/shared';

export const USAGE_JSON_MAX_BYTES = 1_048_576; // non-streaming sniff cap
export const USAGE_SSE_MAX_BYTES = 8_388_608; // parsed data-line budget
export const USAGE_SSE_MAX_LINE_BYTES = 65_536; // one SSE line
export const USAGE_SSE_MAX_FRAMES = 10_000;
export const USAGE_AGGREGATE_MAX_KEYS = 256;

/** Passive messages-path extractor. Decides JSON vs SSE from the upstream
 *  content-type; reads chunks, never alters them. */
export interface UsageSniffer {
  push(chunk: Buffer): void;
  /** The counts observed, or undefined when the body had no usage / the cap
   *  was hit before anything usable. */
  finish(): UsageCounts | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The largest count either ingest feed accepts (`isSafeCount` in the
 *  console's `usage/validation.ts` and the session store's clamp). */
export const USAGE_MAX_COUNT = Number.MAX_SAFE_INTEGER;

/** A wire count never breaks metering: non-finite/absent values become 0,
 *  negative/fractional values truncate to a non-negative integer, and an
 *  oversized one (a hostile finite `1e21`, which would serialize as `1e+21`)
 *  clamps to `USAGE_MAX_COUNT`. One rule, shared by the messages sniffer,
 *  the responses translator's `onUsage` producer and `UsageAggregator.add`:
 *  a count the console parser rejects must never leave the proxy, because the
 *  ingest chunk would then 400 and be retried forever. */
export function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(0, Math.trunc(value)), USAGE_MAX_COUNT)
    : 0;
}

/** A fallback total is a sum of two bounded counts and gets the same bound. */
function sumTokenCounts(left: number, right: number): number {
  return Math.min(left + right, USAGE_MAX_COUNT);
}

/** The one model-id convention, shared by the sniffer, the aggregate and the
 *  responses translator: an empty/absent model is `unknown`; an over-long id
 *  is truncated (a model id is not content, and the rollup's model key stays
 *  bounded). */
export function normalizeModel(value: unknown): string {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, USAGE_MODEL_MAX_LENGTH)
    : 'unknown';
}

interface ObservedCounters {
  input: number;
  output: number;
  reportedTotal: number | undefined;
  seen: boolean;
}

/** Anthropic `input_tokens`/`output_tokens` or chat
 *  `prompt_tokens`/`completion_tokens`; `total_tokens` when reported. */
function readUsageCounters(usage: Record<string, unknown>): ObservedCounters {
  const hasAnthropic =
    typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number';
  const inputValue = hasAnthropic ? usage.input_tokens : usage.prompt_tokens;
  const outputValue = hasAnthropic ? usage.output_tokens : usage.completion_tokens;
  const totalValue = usage.total_tokens;
  return {
    input: tokenCount(inputValue),
    output: tokenCount(outputValue),
    reportedTotal: typeof totalValue === 'number' ? tokenCount(totalValue) : undefined,
    seen:
      typeof inputValue === 'number' ||
      typeof outputValue === 'number' ||
      typeof totalValue === 'number',
  };
}

function countsFrom(counters: ObservedCounters, model: string): UsageCounts {
  return {
    model,
    inputTokens: counters.input,
    outputTokens: counters.output,
    totalTokens: counters.reportedTotal ?? sumTokenCounts(counters.input, counters.output),
  };
}

function createJsonSniffer(): UsageSniffer {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let disabled = false;
  return {
    push(chunk) {
      if (disabled) {
        return;
      }
      bytes += chunk.length;
      if (bytes > USAGE_JSON_MAX_BYTES) {
        disabled = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    },
    finish() {
      if (disabled) {
        return undefined;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return undefined;
      }
      if (!isPlainRecord(parsed) || !isPlainRecord(parsed.usage)) {
        return undefined;
      }
      const counters = readUsageCounters(parsed.usage);
      return counters.seen ? countsFrom(counters, normalizeModel(parsed.model)) : undefined;
    },
  };
}

function createSseSniffer(): UsageSniffer {
  const decoder = new TextDecoder();
  let lineBuffer = '';
  let dataLines: string[] = [];
  let dataBytes = 0;
  let frames = 0;
  let disabled = false;
  let model: string | undefined;
  let input = 0;
  let output = 0;
  let total = 0;
  let hasTotal = false;
  let observed = false;

  const observe = (usage: Record<string, unknown>, modelValue: unknown): void => {
    const counters = readUsageCounters(usage);
    if (!counters.seen) {
      return;
    }
    observed = true;
    // A running maximum: Anthropic sends CUMULATIVE output_tokens across
    // message_start/message_delta, so a max never double-counts.
    input = Math.max(input, counters.input);
    output = Math.max(output, counters.output);
    if (counters.reportedTotal !== undefined) {
      total = Math.max(total, counters.reportedTotal);
      hasTotal = true;
    }
    if (model === undefined && typeof modelValue === 'string' && modelValue.length > 0) {
      model = normalizeModel(modelValue);
    }
  };

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      return;
    }
    const data = dataLines.join('\n');
    dataLines = [];
    frames += 1;
    if (frames > USAGE_SSE_MAX_FRAMES) {
      disabled = true;
      return;
    }
    if (data === '[DONE]') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) {
      return;
    }
    const message = isPlainRecord(parsed.message) ? parsed.message : undefined;
    const usage = isPlainRecord(message?.usage)
      ? message.usage
      : isPlainRecord(parsed.usage)
        ? parsed.usage
        : undefined;
    if (usage !== undefined) {
      observe(usage, message?.model ?? parsed.model);
    }
  };

  const line = (raw: string): void => {
    if (raw.length > USAGE_SSE_MAX_LINE_BYTES) {
      disabled = true;
      dataLines = [];
      return;
    }
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') {
      dispatch();
      return;
    }
    if (!text.startsWith('data:')) {
      return;
    }
    let value = text.slice(5);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    dataBytes += Buffer.byteLength(value, 'utf8') + 1;
    if (dataBytes > USAGE_SSE_MAX_BYTES) {
      disabled = true;
      dataLines = [];
      return;
    }
    dataLines.push(value);
  };

  return {
    push(chunk) {
      if (disabled) {
        return;
      }
      lineBuffer += decoder.decode(chunk, { stream: true });
      let start = 0;
      for (;;) {
        const newline = lineBuffer.indexOf('\n', start);
        if (newline === -1) {
          break;
        }
        line(lineBuffer.slice(start, newline));
        start = newline + 1;
        if (disabled) {
          lineBuffer = '';
          return;
        }
      }
      lineBuffer = lineBuffer.slice(start);
      if (lineBuffer.length > USAGE_SSE_MAX_LINE_BYTES) {
        disabled = true;
        lineBuffer = '';
      }
    },
    finish() {
      if (!disabled && lineBuffer.length > 0) {
        line(lineBuffer);
        lineBuffer = '';
      }
      return observed
        ? {
            model: model ?? 'unknown',
            inputTokens: input,
            outputTokens: output,
            totalTokens: hasTotal ? total : sumTokenCounts(input, output),
          }
        : undefined;
    },
  };
}

export function createUsageSniffer(contentType: string | null): UsageSniffer | undefined {
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
  if (mediaType === 'application/json') {
    return createJsonSniffer();
  }
  if (mediaType === 'text/event-stream') {
    return createSseSniffer();
  }
  return undefined;
}

/** Bounded in-memory aggregate keyed UTC day + model (the proxy's only new
 *  state). One add = one 2xx upstream response = one turn. */
export class UsageAggregator {
  private readonly entries = new Map<string, UsageIngestCount>();
  private dropped = 0;

  add(counts: UsageCounts, at: number = Date.now()): void {
    const day = new Date(at).toISOString().slice(0, 10);
    const model = normalizeModel(counts.model);
    const key = `${day}\u0000${model}`;
    const input = tokenCount(counts.inputTokens);
    const output = tokenCount(counts.outputTokens);
    const total = tokenCount(counts.totalTokens);
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      // A sum of two bounded counts can pass the bound; clamp it so a drained
      // aggregate is as ingestable as one response's counts.
      existing.inputTokens = sumTokenCounts(existing.inputTokens, input);
      existing.outputTokens = sumTokenCounts(existing.outputTokens, output);
      existing.totalTokens = sumTokenCounts(existing.totalTokens, total);
      existing.turns += 1;
      return;
    }
    if (this.entries.size >= USAGE_AGGREGATE_MAX_KEYS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.dropped += 1;
      }
    }
    this.entries.set(key, {
      day,
      model,
      inputTokens: input,
      outputTokens: output,
      totalTokens: total,
      turns: 1,
    });
  }

  /** Drains the aggregate; a second call is empty. Batch ids belong to the
   *  flusher, which splits the drained counts into POST-sized chunks
   *  (`splitUsageBatch`) so one chunk can never exceed the console's body
   *  limit. */
  takeBatch(): UsageIngestCount[] {
    const counts = [...this.entries.values()];
    this.entries.clear();
    return counts;
  }

  /** Keys dropped by the bound since the last call (count-only evidence). */
  takeDropped(): number {
    const dropped = this.dropped;
    this.dropped = 0;
    return dropped;
  }
}
