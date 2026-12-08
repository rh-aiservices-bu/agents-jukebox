// #388 — the MaaS proxy's counts-only usage flusher: the proxy's ONLY new
// outbound call. No DB, no auth plugin, no SPA; it POSTs bounded
// `{ batchId, counts }` batches to the console's internal ingest. A failed
// flush keeps the batch UNCHANGED (same id) for the next attempt, so a commit
// whose HTTP response was lost is answered `{ accepted: 0 }` instead of
// double-counting; repeated failures back off so a permanent 401/404 does not
// warn on every tick. The pending queue is bounded: past
// `USAGE_PENDING_MAX_BATCHES` the OLDEST batch is dropped and only the count
// is logged. Logs carry counts/status/dropped numbers only — never the URL,
// the secret, the bearer, a body or any upstream text (invariant 3/9).
import { randomUUID } from 'node:crypto';

import type { UsageIngestCount } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import type { UsageAggregator } from './usage.js';

export const USAGE_FLUSH_TIMEOUT_MS = 3_000;
export const USAGE_PENDING_MAX_BATCHES = 8;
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

interface PendingBatch {
  batchId: string;
  counts: UsageIngestCount[];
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
  const pending: PendingBatch[] = [];
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = false;
  let tail: Promise<void> = Promise.resolve();
  let droppedBatches = 0;
  let failureStreak = 0;
  let skipTicks = 0;

  const flushOnce = async (): Promise<void> => {
    // Always drain the aggregate into the bounded pending queue: a stuck head
    // (401/404/5xx) must not stop new turns from being recorded. Past the
    // bound the OLDEST pending batch is dropped; only the count is logged.
    const drained = options.aggregator.takeBatch(randomUUID());
    if (drained.counts.length > 0) {
      if (pending.length >= USAGE_PENDING_MAX_BATCHES) {
        pending.shift();
        droppedBatches += 1;
      }
      pending.push(drained);
    }
    while (pending.length > 0) {
      const batch = pending[0] as PendingBatch;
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
