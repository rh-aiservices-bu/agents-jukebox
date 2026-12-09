// #362 — the content retention sweeper (unit, no DB). The fake stores and the
// fake locker make every branch observable; no failure mode here needs a real
// database (the SQL itself is `session-retention.integration.test.ts`, which
// runs in CI's PostgreSQL job).
//
// Invariant 9: the assertions prove the log lines carry counts and codes only,
// never a session id or any conversation content.
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  createRetentionSweeper,
  type RetentionLock,
  SESSION_RETENTION_BATCH,
  SESSION_RETENTION_FIRST_SWEEP_DELAY_MS,
  SESSION_RETENTION_INTERVAL_MS,
  SESSION_RETENTION_MAX_BATCHES,
} from '../sessions/index.js';

function fakeLock(): RetentionLock {
  return { release: vi.fn(async () => undefined) };
}

function fakeLog(): { info: Mock; warn: Mock } {
  return { info: vi.fn(), warn: vi.fn() };
}

function ids(count: number, prefix = 'session'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
}

const MESSAGE = 'session content retention sweep';

afterEach(() => {
  vi.useRealTimers();
});

describe('createRetentionSweeper', () => {
  it('retention 0 never locks or deletes', async () => {
    vi.useFakeTimers();
    const listExpired = vi.fn(async () => [] as string[]);
    const deleteContent = vi.fn(async () => true);
    const tryLock = vi.fn(async (): Promise<RetentionLock | undefined> => fakeLock());
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock,
      retentionDays: 0,
      log,
    });
    sweeper.start();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(tryLock).not.toHaveBeenCalled();
    expect(listExpired).not.toHaveBeenCalled();
    expect(deleteContent).not.toHaveBeenCalled();

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(tryLock).not.toHaveBeenCalled();
    expect(listExpired).not.toHaveBeenCalled();
    sweeper.stop();
  });

  it('one short batch deletes and logs counts only', async () => {
    const listExpired = vi.fn(async () => ['id-alpha', 'id-beta']);
    const deleteContent = vi.fn(async () => true);
    const lock = fakeLock();
    const tryLock = vi.fn(async (): Promise<RetentionLock | undefined> => lock);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock,
      retentionDays: 30,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(2);
    expect(listExpired).toHaveBeenCalledTimes(1);
    expect(listExpired).toHaveBeenCalledWith(30, SESSION_RETENTION_BATCH, []);
    expect(deleteContent).toHaveBeenCalledTimes(2);
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith({ deleted: 2, failed: 0, batches: 1 }, MESSAGE);
    expect(log.warn).not.toHaveBeenCalled();
    // Counts only: no id ever reaches a log line.
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('id-alpha');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('id-beta');
  });

  it('full batches repeat until a short one', async () => {
    const listExpired = vi
      .fn(async () => ids(SESSION_RETENTION_BATCH))
      .mockResolvedValueOnce(ids(SESSION_RETENTION_BATCH, 'a'))
      .mockResolvedValueOnce(ids(SESSION_RETENTION_BATCH, 'b'))
      .mockResolvedValueOnce(ids(3, 'c'));
    const deleteContent = vi.fn(async () => true);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(SESSION_RETENTION_BATCH * 2 + 3);
    expect(listExpired).toHaveBeenCalledTimes(3);
    expect(log.info).toHaveBeenCalledWith(
      { deleted: SESSION_RETENTION_BATCH * 2 + 3, failed: 0, batches: 3 },
      MESSAGE,
    );
  });

  it('the per-tick batch bound stops a backlog', async () => {
    const listExpired = vi.fn(async () => ids(SESSION_RETENTION_BATCH));
    const deleteContent = vi.fn(async () => true);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(
      SESSION_RETENTION_BATCH * SESSION_RETENTION_MAX_BATCHES,
    );
    expect(listExpired).toHaveBeenCalledTimes(SESSION_RETENTION_MAX_BATCHES);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('another replica holds the lock', async () => {
    const listExpired = vi.fn(async () => ['id-alpha']);
    const deleteContent = vi.fn(async () => true);
    const tryLock = vi.fn(async (): Promise<RetentionLock | undefined> => undefined);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock,
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(tryLock).toHaveBeenCalledTimes(1);
    expect(listExpired).not.toHaveBeenCalled();
    expect(deleteContent).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a failed tick logs a code only and stays non-fatal', async () => {
    const failure = Object.assign(new Error('connection terminated'), { code: '57P01' });
    const listExpired = vi.fn(async () => {
      throw failure;
    });
    const deleteContent = vi.fn(async () => true);
    const lock = fakeLock();
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => lock,
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { code: '57P01', deleted: 0, failed: 0, batches: 0 },
      'session retention sweep failed',
    );
    expect(log.info).not.toHaveBeenCalled();
    expect(lock.release).toHaveBeenCalledTimes(1);
    // The fields are code-only: no message, no id.
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('connection terminated');
  });

  it('a full failing batch is never reselected in the same tick (#362 acceptance fix)', async () => {
    const poison = ids(SESSION_RETENTION_BATCH, 'poison');
    const listExpired = vi.fn().mockResolvedValueOnce(poison).mockResolvedValueOnce(ids(3, 'good'));
    const deleteContent = vi.fn(async (id: string) => {
      if (id.startsWith('poison')) {
        throw Object.assign(new Error('statement timeout'), { code: '57014' });
      }
      return true;
    });
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    // The poison batch is attempted once, excluded from the next query (the
    // short good batch then ends the tick), so later rows are not starved by
    // 29 retries of the same ordered prefix.
    await expect(sweeper.sweepOnce()).resolves.toBe(3);
    expect(deleteContent).toHaveBeenCalledTimes(SESSION_RETENTION_BATCH + 3);
    expect(listExpired).toHaveBeenCalledTimes(2);
    expect(listExpired.mock.calls[1]?.[2]).toEqual(poison);
    expect(log.warn).toHaveBeenCalledWith(
      { code: '57014', failed: SESSION_RETENTION_BATCH, batches: 2 },
      'session content delete failed',
    );
    expect(log.info).toHaveBeenCalledWith(
      { deleted: 3, failed: SESSION_RETENTION_BATCH, batches: 2 },
      MESSAGE,
    );
    const logged = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
    expect(logged).not.toContain('poison');
    expect(logged).not.toContain('good');
  });

  it('a failed id is retried on the next tick', async () => {
    const listExpired = vi.fn(async () => ['id-poison']);
    let attempts = 0;
    const deleteContent = vi.fn(async (id: string, _days: number) => {
      attempts += 1;
      if (id === 'id-poison' && attempts === 1) {
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }
      return true;
    });
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    // A new tick starts with an empty exclusion set: the row is due again.
    await expect(sweeper.sweepOnce()).resolves.toBe(1);
    expect(listExpired).toHaveBeenNthCalledWith(1, 90, SESSION_RETENTION_BATCH, []);
    expect(listExpired).toHaveBeenNthCalledWith(2, 90, SESSION_RETENTION_BATCH, []);
    expect(deleteContent).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledWith({ deleted: 1, failed: 0, batches: 1 }, MESSAGE);
  });

  it('a row refused by the cutoff is not counted', async () => {
    const listExpired = vi.fn(async () => ['id-still-fresh']);
    const deleteContent = vi.fn(async () => false);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(deleteContent).toHaveBeenCalledWith('id-still-fresh', 90);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('isolates one failing session and keeps the batch going (#362 review)', async () => {
    const listExpired = vi.fn(async () => ['id-good-a', 'id-poison', 'id-good-b']);
    const deleteContent = vi.fn(async (id: string) => {
      if (id === 'id-poison') {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        });
      }
      return true;
    });
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    // The poison session neither aborts the tick nor hides the two deletes.
    await expect(sweeper.sweepOnce()).resolves.toBe(2);
    expect(deleteContent).toHaveBeenCalledTimes(3);
    expect(listExpired).toHaveBeenCalledWith(90, SESSION_RETENTION_BATCH, []);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { code: '57014', failed: 1, batches: 1 },
      'session content delete failed',
    );
    expect(log.info).toHaveBeenCalledWith({ deleted: 2, failed: 1, batches: 1 }, MESSAGE);
    // Counts and the code only: the ids never reach a log line.
    const logged = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
    expect(logged).not.toContain('id-good');
    expect(logged).not.toContain('id-poison');
    expect(logged).not.toContain('canceling statement');
  });

  it('a mid-tick failure returns and logs the sessions already deleted (#362 review)', async () => {
    const failure = Object.assign(new Error('connection terminated'), { code: '57P01' });
    const listExpired = vi
      .fn()
      .mockResolvedValueOnce(ids(SESSION_RETENTION_BATCH))
      .mockRejectedValueOnce(failure);
    const deleteContent = vi.fn(async () => true);
    const lock = fakeLock();
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => lock,
      retentionDays: 90,
      log,
    });

    // The first full batch committed before the next candidate query failed:
    // the count is the truth, not 0, and the tick still releases its lock.
    await expect(sweeper.sweepOnce()).resolves.toBe(SESSION_RETENTION_BATCH);
    expect(log.warn).toHaveBeenCalledWith(
      { code: '57P01', deleted: SESSION_RETENTION_BATCH, failed: 0, batches: 1 },
      'session retention sweep failed',
    );
    expect(log.info).not.toHaveBeenCalled();
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('a row deleted by a concurrent agent delete is not counted', async () => {
    const listExpired = vi.fn(async () => ['id-gone']);
    const deleteContent = vi.fn(async () => false);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 90,
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(deleteContent).toHaveBeenCalledWith('id-gone', 90);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('start schedules the first sweep and the hourly tick, stop clears both', async () => {
    vi.useFakeTimers();
    const listExpired = vi.fn(async () => [] as string[]);
    const deleteContent = vi.fn(async () => true);
    const tryLock = vi.fn(async (): Promise<RetentionLock | undefined> => fakeLock());
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock,
      retentionDays: 90,
      log,
    });

    sweeper.start();
    sweeper.start(); // idempotent: one timer pair
    await vi.advanceTimersByTimeAsync(SESSION_RETENTION_FIRST_SWEEP_DELAY_MS - 1);
    expect(listExpired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(listExpired).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SESSION_RETENTION_INTERVAL_MS);
    expect(listExpired).toHaveBeenCalledTimes(2);

    sweeper.stop();
    await vi.advanceTimersByTimeAsync(SESSION_RETENTION_INTERVAL_MS * 3);
    expect(listExpired).toHaveBeenCalledTimes(2);
  });

  it('the channel notification purge runs with session retention off, before the session gate', async () => {
    vi.useFakeTimers();
    const listExpired = vi.fn(async () => [] as string[]);
    const deleteContent = vi.fn(async () => true);
    const tryLock = vi.fn(async (): Promise<RetentionLock | undefined> => fakeLock());
    const purge = vi.fn(async () => 3);
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock,
      retentionDays: 0,
      notifications: { retentionDays: 7, purge },
      log,
    });

    // Scheduled even though session retention is "keep everything": the
    // projection's own bound is the only one left when the bot is gone.
    sweeper.start();
    await vi.advanceTimersByTimeAsync(SESSION_RETENTION_FIRST_SWEEP_DELAY_MS);
    expect(purge).toHaveBeenCalledWith(7);
    expect(tryLock).not.toHaveBeenCalled();
    expect(listExpired).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith({ purged: 3 }, 'channel notification retention sweep');

    await expect(sweeper.sweepOnce()).resolves.toBe(0);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(tryLock).not.toHaveBeenCalled();
    sweeper.stop();
  });

  it('a failed channel notification purge logs a code only and the session sweep still runs', async () => {
    const listExpired = vi.fn(async () => ['id-alpha']);
    const deleteContent = vi.fn(async () => true);
    const purge = vi.fn(async () => {
      throw Object.assign(new Error('relation "channel_notifications" does not exist'), {
        code: '42P01',
      });
    });
    const log = fakeLog();
    const sweeper = createRetentionSweeper({
      stores: { listExpired, deleteContent },
      tryLock: async () => fakeLock(),
      retentionDays: 30,
      notifications: { retentionDays: 7, purge },
      log,
    });

    await expect(sweeper.sweepOnce()).resolves.toBe(1);
    expect(log.warn).toHaveBeenCalledWith(
      { code: '42P01' },
      'channel notification retention sweep failed',
    );
    expect(log.info).toHaveBeenCalledWith({ deleted: 1, failed: 0, batches: 1 }, MESSAGE);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('id-alpha');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('relation');
  });
});
