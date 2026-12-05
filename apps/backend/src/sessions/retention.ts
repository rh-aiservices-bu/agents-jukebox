// #362 — content retention (D1, ADR-016). The sweep deletes conversation
// content in bounded batches and keeps the session row; counts only in logs.
import type { FastifyBaseLogger } from 'fastify';

/** Hourly; a session's content expires only after the whole day is past. */
export const SESSION_RETENTION_INTERVAL_MS = 3_600_000;
/** ~1 min after boot, so a fresh rollout does not wait an hour. */
export const SESSION_RETENTION_FIRST_SWEEP_DELAY_MS = 60_000;
/** Ids per candidate query. */
export const SESSION_RETENTION_BATCH = 500;
/** ≤10 000 rows per tick; the next tick takes the rest. */
export const SESSION_RETENTION_MAX_BATCHES = 20;

/** The retention sweep's bound store slice. Both functions are ids-only:
 *  retention never selects conversation content. */
export interface RetentionStores {
  /** Oldest-first ids whose content is still present and past the cutoff. */
  listExpired(retentionDays: number, limit: number): Promise<string[]>;
  /** True when this call found and deleted the session's content. */
  deleteContent(sessionId: string): Promise<boolean>;
}

/** The cross-replica tick lock; the advisory lock itself lives in the store. */
export interface RetentionLock {
  release(): Promise<void>;
}

export interface RetentionSweeper {
  start(): void;
  stop(): void;
  /** One tick; resolves to the number of sessions whose content it deleted. */
  sweepOnce(): Promise<number>;
}

/** The sweep factory (the `createPermissionSweeper` shape): an in-process
 *  `ticking` guard and `unref()`ed timers. `retentionDays <= 0` is the
 *  deployment's "keep everything" setting — nothing is scheduled and a tick
 *  never touches the stores or the locker. One session's failure is isolated
 *  (counted, its content stays due) so a poison history can never abort the
 *  tick; a failed tick logs the error's code and the counts so far, and the
 *  rows stay due for the next one. */
export function createRetentionSweeper(deps: {
  stores: RetentionStores;
  tryLock: () => Promise<RetentionLock | undefined>;
  retentionDays: number;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}): RetentionSweeper {
  const { stores, tryLock, retentionDays, log } = deps;
  let timer: NodeJS.Timeout | undefined;
  let firstTimer: NodeJS.Timeout | undefined;
  let ticking = false;

  async function sweepOnce(): Promise<number> {
    if (retentionDays <= 0 || ticking) return 0;
    ticking = true;
    let lock: RetentionLock | undefined;
    let deleted = 0;
    let failed = 0;
    let batches = 0;
    let lastFailureCode: string | null = null;
    try {
      lock = await tryLock();
      if (lock === undefined) return 0; // another replica sweeps this tick
      for (;;) {
        const ids = await stores.listExpired(retentionDays, SESSION_RETENTION_BATCH);
        batches += 1;
        for (const id of ids) {
          try {
            if (await stores.deleteContent(id)) deleted += 1;
          } catch (err) {
            // One session must not abort the batch: count it, keep going,
            // and leave its content due for the next tick.
            failed += 1;
            lastFailureCode = (err as NodeJS.ErrnoException).code ?? null;
          }
        }
        if (ids.length < SESSION_RETENTION_BATCH || batches === SESSION_RETENTION_MAX_BATCHES) {
          break;
        }
      }
      if (failed > 0) {
        // Counts and a code only: no ids, titles, agent ids or text.
        log.warn({ code: lastFailureCode, failed, batches }, 'session content delete failed');
      }
      if (deleted > 0) {
        // Counts only: no ids, titles, agent ids or text (invariant 9, D8).
        log.info({ deleted, failed, batches }, 'session content retention sweep');
      }
      return deleted;
    } catch (err) {
      // The true count: sessions deleted before the failure did commit.
      log.warn(
        { code: (err as NodeJS.ErrnoException).code ?? null, deleted, failed, batches },
        'session retention sweep failed',
      );
      return deleted;
    } finally {
      if (lock !== undefined) {
        try {
          await lock.release();
        } catch (err) {
          log.warn(
            { code: (err as NodeJS.ErrnoException).code ?? null },
            'session retention lock release failed',
          );
        }
      }
      ticking = false;
    }
  }

  return {
    start() {
      if (retentionDays <= 0 || timer !== undefined) return;
      firstTimer = setTimeout(() => {
        firstTimer = undefined;
        void sweepOnce();
      }, SESSION_RETENTION_FIRST_SWEEP_DELAY_MS);
      firstTimer.unref();
      timer = setInterval(() => {
        void sweepOnce();
      }, SESSION_RETENTION_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (firstTimer !== undefined) {
        clearTimeout(firstTimer);
        firstTimer = undefined;
      }
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    sweepOnce,
  };
}
