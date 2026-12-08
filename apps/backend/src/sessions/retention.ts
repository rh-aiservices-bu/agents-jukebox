// #362 — content retention (D1, ADR-016). The sweep deletes conversation
// content in bounded batches and keeps the session row; counts only in logs.
// #390 — the Telegram notification projection's bound rides the same hourly
// tick: the bot's feed read purges too, but it cannot be the guarantee (with
// the channel switched off there is no bot and no unlink route, while linked
// agents keep writing rows).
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
  /** Oldest-first ids whose content is still present and past the cutoff;
   *  `excludeIds` are the ids that already failed earlier in this tick. */
  listExpired(
    retentionDays: number,
    limit: number,
    excludeIds: readonly string[],
  ): Promise<string[]>;
  /** True when this call found a due row and deleted its content. The
   *  cutoff is re-checked inside the delete transaction, so a row that got
   *  fresh activity after the candidate query answers false and keeps its
   *  content; a repeat or already-gone row is false too. */
  deleteContent(sessionId: string, retentionDays: number): Promise<boolean>;
}

/** The cross-replica tick lock; the advisory lock itself lives in the store. */
export interface RetentionLock {
  release(): Promise<void>;
}

/** #390 — the channel notification projection's bound. Its own retention days
 *  (1..365, the channel's setting) are independent of the session content
 *  setting, so it runs even when session retention is 0. */
export interface ChannelNotificationRetention {
  retentionDays: number;
  /** Deletes rows past the bound; resolves to the number removed. */
  purge(retentionDays: number): Promise<number>;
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
 *  never touches the stores or the locker, except the optional
 *  `notifications` purge, which has its own days and always runs (it is the
 *  only bound when the channel is switched off and the bot's feed read never
 *  happens). The cutoff is re-checked inside
 *  `deleteContent`'s transaction, so a message accepted between the
 *  candidate query and the delete keeps the session's content. One
 *  session's failure is isolated: it is counted, its id is excluded from
 *  every later candidate query in the same tick (so it cannot be
 *  re-selected ahead of later rows), and it stays due for the next tick
 *  (one attempt per row per tick) — never an aborted tick. A failed tick
 *  logs the error's code and the counts so far; a failed notification purge
 *  logs its code and never aborts the session sweep. */
export function createRetentionSweeper(deps: {
  stores: RetentionStores;
  tryLock: () => Promise<RetentionLock | undefined>;
  retentionDays: number;
  notifications?: ChannelNotificationRetention;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
}): RetentionSweeper {
  const { stores, tryLock, retentionDays, notifications, log } = deps;
  let timer: NodeJS.Timeout | undefined;
  let firstTimer: NodeJS.Timeout | undefined;
  let ticking = false;

  async function sweepOnce(): Promise<number> {
    if (ticking) return 0;
    ticking = true;
    let lock: RetentionLock | undefined;
    let deleted = 0;
    let failed = 0;
    let batches = 0;
    let lastFailureCode: string | null = null;
    // Ids whose delete threw: excluded from every later candidate query in
    // this tick, so a poison row cannot be re-selected ahead of later rows
    // (one attempt per row per tick; it stays due for the next tick).
    const excluded = new Set<string>();
    try {
      // #390 — before and independent of the session gate: the channel
      // notification bound has its own retention days and must hold with
      // session retention off and the bot gone. Idempotent DELETE, no lock
      // (every replica may run it); a failure logs its code only and never
      // aborts the session sweep.
      if (notifications !== undefined) {
        try {
          const purged = await notifications.purge(notifications.retentionDays);
          if (purged > 0) {
            log.info({ purged }, 'channel notification retention sweep');
          }
        } catch (err) {
          log.warn(
            { code: (err as NodeJS.ErrnoException).code ?? null },
            'channel notification retention sweep failed',
          );
        }
      }
      if (retentionDays <= 0) return 0;
      lock = await tryLock();
      if (lock === undefined) return 0; // another replica sweeps this tick
      for (;;) {
        const ids = await stores.listExpired(retentionDays, SESSION_RETENTION_BATCH, [...excluded]);
        batches += 1;
        for (const id of ids) {
          try {
            if (await stores.deleteContent(id, retentionDays)) deleted += 1;
          } catch (err) {
            // One session must not abort the batch: count it, keep going,
            // and leave its content due for the next tick.
            failed += 1;
            lastFailureCode = (err as NodeJS.ErrnoException).code ?? null;
            excluded.add(id);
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
      // #390 — the notification purge schedules even when session retention is
      // off; with neither, `0` still means "keep everything, no timers".
      if ((retentionDays <= 0 && notifications === undefined) || timer !== undefined) return;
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
