// #179 — unit tests for `agents/agent-lock.ts`: FIFO serialization per
// key, cross-key independence, the bounded wait (→
// AgentLockWaitTimeoutError), the cancel-on-timeout contract (a timed-out
// caller's queued fn is cancelled — it never runs; later callers
// serialize behind the cancelled tail's FIFO slot), fn-rejection
// isolation (no unhandled rejection, no poisoned chain) and the
// delete-on-idle identity guard.

/** #179 fix round 1 (boundary L3) — `lockEntryCount` (a tiny exported
 *  test hook on agent-lock.ts): how many keys currently hold a
 *  registered (not yet settled) lock tail in the module-local map. Lets
 *  the delete-on-idle test assert cleanup directly instead of inferring
 *  it from elapsed time (which passes either way). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentLockWaitTimeoutError,
  lockEntryCount,
  networkApprovalLockKey,
  withAgentLock,
} from '../agents/agent-lock.js';

/** A manual promise (the deferred pattern): resolve/reject from the test
 *  body while the code under test awaits the promise. */
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const unhandled: unknown[] = [];
const onUnhandled = (err: unknown): void => {
  unhandled.push(err);
};

beforeEach(() => {
  // Install the collector BEFORE each test — the first test's rejection
  // window is then pinned too — and clear the array, so a single leak
  // fails exactly the test that caused it.
  unhandled.length = 0;
  process.off('unhandledRejection', onUnhandled);
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  // Assert the collector at the end of EVERY test (macrotask flush so a
  // same-tick rejection has been delivered): the primitive's rejection
  // plumbing (prev.then(noop, noop), tail.catch, timeout.catch) must
  // consume every rejection it produces. Asserting here (not only where
  // rejections are expected) pins the no-unhandled-rejection contract
  // against future regressions, including ones a test forgets to check.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('withAgentLock', () => {
  it('serializes N concurrent callers on one key without interleaving (FIFO)', async () => {
    const log: string[] = [];
    const gate = deferred();
    const run = (name: string) =>
      withAgentLock('a1', 5_000, async () => {
        log.push(`enter:${name}`);
        if (name === 'first') {
          await gate.promise;
        }
        log.push(`exit:${name}`);
      });
    const calls = ['first', 'second', 'third'].map(run);
    await Promise.resolve(); // let the queue settle into its order
    gate.resolve();
    await Promise.all(calls);
    expect(log).toEqual([
      'enter:first',
      'exit:first',
      'enter:second',
      'exit:second',
      'enter:third',
      'exit:third',
    ]);
  });

  it('different keys never wait on each other', async () => {
    const gate = deferred();
    let finished = false;
    const held = withAgentLock('a1', 5_000, async () => {
      await gate.promise;
      finished = true;
    });
    const other = withAgentLock('a2', 5_000, async () => 'other');
    await expect(other).resolves.toBe('other');
    expect(finished).toBe(false);
    gate.resolve();
    await held;
  });

  it('a wait past the bound rejects the LATER caller; the earlier fn still completes', async () => {
    const gate = deferred();
    let completed = false;
    const held = withAgentLock('a1', 10_000, async () => {
      await gate.promise;
      completed = true;
    });
    await expect(withAgentLock('a1', 5, async () => {})).rejects.toBeInstanceOf(
      AgentLockWaitTimeoutError,
    );
    expect(completed).toBe(false);
    gate.resolve();
    await held;
    expect(completed).toBe(true);
  });

  it('the queued fn of a timed-out caller is cancelled (no zombie tail); later callers serialize behind its slot', async () => {
    const gate = deferred();
    const order: string[] = [];
    const held = withAgentLock('a1', 10_000, async () => {
      await gate.promise;
      order.push('first');
    });
    const cancelled = withAgentLock('a1', 5, async () => {
      order.push('zombie');
    });
    await expect(cancelled).rejects.toBeInstanceOf(AgentLockWaitTimeoutError);
    // The next acquisition still queues behind the cancelled tail (not
    // behind the holder's tail directly) — the cancelled tail occupies
    // its FIFO slot — but the cancelled fn itself NEVER runs.
    const after = withAgentLock('a1', 10_000, async () => {
      order.push('after');
    });
    gate.resolve();
    await held;
    await after;
    expect(order).toEqual(['first', 'after']);
  });

  it('a fn rejection reaches only its own waiter; the chain stays usable', async () => {
    const first = withAgentLock('a1', 5_000, async () => {
      throw new Error('boom');
    });
    await expect(first).rejects.toThrow('boom');
    const log: string[] = [];
    await withAgentLock('a1', 5_000, async () => {
      log.push('ran');
    });
    expect(log).toEqual(['ran']);
  });

  it('map cleanup: after quiescence a fresh acquisition is instant and the entry count returns to zero (delete-on-idle)', async () => {
    await withAgentLock('a1', 5_000, async () => {});
    // Microtask+macrotask flush so the settle-time cleanup ran.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(lockEntryCount()).toBe(0);
    const start = Date.now();
    await withAgentLock('a1', 5_000, async () => {});
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it('a settled acquisition leaves no live timer: vitest would flag the 60 s wait as a hanging loop', async () => {
    await withAgentLock('a1', 60_000, async () => {});
  });

  // #175 — the approve route's key space. A collision with the raw-id
  // lifecycle key would queue the probe behind the held fn and reject at
  // its 50 ms bound; the distinct prefixed key runs immediately.
  it('networkApprovalLockKey is a distinct key space from the lifecycle key', async () => {
    expect(networkApprovalLockKey('a1')).toBe('network-approval:a1');
    const gate = deferred();
    const held = withAgentLock('a1', 5_000, async () => {
      await gate.promise;
    });
    await expect(withAgentLock(networkApprovalLockKey('a1'), 50, async () => 'ok')).resolves.toBe(
      'ok',
    );
    gate.resolve();
    await held;
  });
});
