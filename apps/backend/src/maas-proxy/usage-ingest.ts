// #388 — the MaaS proxy's counts-only usage flusher: the proxy's ONLY new
// outbound call. No DB, no auth plugin, no SPA; it POSTs bounded
// `{ batchId, counts }` batches to the console's internal ingest. A drained
// aggregate is split into chunks whose serialized body fits
// `USAGE_INGEST_MAX_BATCH_BYTES` (well under the console's parser limit) and
// every chunk gets its own id, so one oversized batch can never 413 forever
// and block the queue behind it. A failed flush keeps the chunk UNCHANGED
// (same id) for the next attempt, so a commit whose HTTP response was lost is
// answered `{ accepted: 0 }` instead of double-counting; repeated failures
// back off so a permanent 401/404 does not warn on every tick. The pending
// queue is bounded: past `USAGE_PENDING_MAX_BATCHES` the OLDEST batch is
// dropped and only the count is logged. Logs carry counts/status/dropped
// numbers only — never the URL, the secret, the bearer, a body or any
// upstream text (invariant 3/9).
import { randomUUID } from 'node:crypto';

import type { UsageIngestCount } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import type { UsageAggregator } from './usage.js';

export const USAGE_FLUSH_TIMEOUT_MS = 3_000;
export const USAGE_PENDING_MAX_BATCHES = 8;
/** The console's ingest parser refuses a body over 131,072 bytes
 *  (`usage/routes.ts` bodyLimit). The aggregate's 256-count cap alone does
 *  not bound bytes: 256 distinct 200-char model ids serialize to ~176 KB, so
 *  one POST would answer 413 and be retried unchanged forever, blocking every
 *  later count behind it. Half the parser bound is the producer-side budget;
 *  the count cap stays the second bound. */
export const USAGE_INGEST_MAX_BATCH_BYTES = 65_536;
/** After the Nth consecutive failure the next attempt waits `2^(N-1)` ticks,
 *  capped here: 20 ticks at the default 15 s interval is ~5 min. */
export const USAGE_RETRY_MAX_SKIP_TICKS = 20;

/** The retry backoff: 0, 1, 2, 4, 8, … skipped interval ticks, capped. A
 *  successful flush resets the streak that feeds this. */
export function retrySkipTicks(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) {
    return 0;
  }
  return Math.min(2 ** (consecutiveFailures - 1), USAGE_RETRY_MAX_SKIP_TICKS);
}

export type UsageFetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** One POST body: a drained-and-chunked counts slice and its own retry id. */
export interface UsageIngestBatch {
  batchId: string;
  counts: UsageIngestCount[];
}

/** The `{"batchId":"<uuid>","counts":[]}` envelope in bytes; a batch's
 *  serialized size is this plus each count's JSON and one comma between
 *  counts (all counted in UTF-8 bytes, never UTF-16 units). */
function envelopeBytes(batchId: string): number {
  return Buffer.byteLength(JSON.stringify({ batchId, counts: [] }), 'utf8');
}

/** Splits one drained aggregate into independent batches whose serialized
 *  `{ batchId, counts }` body is at most `maxBytes`; each gets its own id, so
 *  a chunk keeps its id across retries while its siblings proceed. A single
 *  entry larger than the budget still forms a one-entry batch (progress, never
 *  a loop); the shared 200-char model bound keeps that unreachable. */
export function splitUsageBatch(
  counts: readonly UsageIngestCount[],
  maxBytes: number = USAGE_INGEST_MAX_BATCH_BYTES,
  newBatchId: () => string = randomUUID,
): UsageIngestBatch[] {
  const batches: UsageIngestBatch[] = [];
  let batchId = newBatchId();
  let current: UsageIngestCount[] = [];
  let bytes = envelopeBytes(batchId);
  for (const count of counts) {
    const entryBytes = Buffer.byteLength(JSON.stringify(count), 'utf8');
    const separator = current.length === 0 ? 0 : 1;
    if (current.length > 0 && bytes + separator + entryBytes > maxBytes) {
      batches.push({ batchId, counts: current });
      batchId = newBatchId();
      current = [];
      bytes = envelopeBytes(batchId);
    }
    bytes += (current.length === 0 ? 0 : 1) + entryBytes;
    current.push(count);
  }
  if (current.length > 0) {
    batches.push({ batchId, counts: current });
  }
  return batches;
}

export interface UsageIngestOptions {
  aggregator: UsageAggregator;
  url: string;
  secret: string;
  intervalMs: number;
  fetchImpl?: UsageFetchLike; // test seam; default global fetch
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}

export interface UsageIngest {
  start(): void;
  stop(): Promise<void>;
}

export function createUsageIngest(options: UsageIngestOptions): UsageIngest {
  const fetchImpl: UsageFetchLike =
    options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const pending: UsageIngestBatch[] = [];
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = false;
  let tail: Promise<void> = Promise.resolve();
  let droppedBatches = 0;
  let failureStreak = 0;
  let skipTicks = 0;

  const flushOnce = async (): Promise<void> => {
    // Always drain the aggregate into the bounded pending queue: a stuck head
    // (401/404/5xx) must not stop new turns from being recorded. The drain is
    // split into POST-sized chunks (each with its own id) BEFORE it enters the
    // queue, so no single batch can exceed the console's body limit. Past the
    // bound the OLDEST pending batch is dropped; only the count is logged.
    for (const batch of splitUsageBatch(options.aggregator.takeBatch())) {
      if (pending.length >= USAGE_PENDING_MAX_BATCHES) {
        pending.shift();
        droppedBatches += 1;
      }
      pending.push(batch);
    }
    while (pending.length > 0) {
      const batch = pending[0] as UsageIngestBatch;
      const dropped = droppedBatches + options.aggregator.takeDropped();
      try {
        const response = await fetchImpl(options.url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.secret}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(USAGE_FLUSH_TIMEOUT_MS),
        });
        if (!response.ok) {
          failureStreak += 1;
          skipTicks = retrySkipTicks(failureStreak);
          droppedBatches = 0;
          options.log.warn(
            dropped > 0
              ? { status: response.status, counts: batch.counts.length, dropped }
              : { status: response.status, counts: batch.counts.length },
            'maas-proxy usage flush failed',
          );
          return;
        }
        // Drain so the connection is reusable; the body is never inspected.
        await response.arrayBuffer();
        pending.shift();
        failureStreak = 0;
        skipTicks = 0;
        droppedBatches = 0;
        options.log.info(
          dropped > 0 ? { counts: batch.counts.length, dropped } : { counts: batch.counts.length },
          'maas-proxy usage flush',
        );
      } catch {
        failureStreak += 1;
        skipTicks = retrySkipTicks(failureStreak);
        droppedBatches = 0;
        options.log.warn(
          dropped > 0 ? { counts: batch.counts.length, dropped } : { counts: batch.counts.length },
          'maas-proxy usage flush failed',
        );
        return;
      }
    }
  };

  // At most one flush loop at a time: an interval tick that arrives during a
  // flush is coalesced into one follow-up, never a second concurrent loop.
  const schedule = (): Promise<void> => {
    if (running) {
      return tail;
    }
    running = true;
    tail = flushOnce().finally(() => {
      running = false;
    });
    return tail;
  };

  return {
    start() {
      if (timer !== undefined || stopped) {
        return;
      }
      timer = setInterval(() => {
        if (skipTicks > 0) {
          skipTicks -= 1;
          return;
        }
        void schedule();
      }, options.intervalMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      // One final flush: await an in-flight loop, then drain what is left.
      await tail;
      await flushOnce();
    },
  };
}
