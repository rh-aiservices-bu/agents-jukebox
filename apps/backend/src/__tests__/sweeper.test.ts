import { SdkError } from '@nvidia/openshell-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { CloneSweepCandidate } from '../gateway/client.js';
import { DELETE_TIMEOUT_MS } from '../repos/clone.js';
import { startCloneSweeper, sweepOnce } from '../repos/sweeper.js';

// Direct dependency injection — the deps are the seam (no Fastify app, no
// fake timers: `sweepOnce` IS the tick, `startCloneSweeper` is verified
// through a spied setInterval).

interface LogSpy {
  error: Mock;
  debug: Mock;
  info: Mock;
  warn: Mock;
}

function makeLog(): FastifyBaseLogger & LogSpy {
  return {
    error: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  } as unknown as FastifyBaseLogger & LogSpy;
}

// Aged past the default 600_000 threshold by one ms (no exact-boundary
// assertion — clock race).
const BASE: CloneSweepCandidate = {
  name: 'clone-repo-a',
  sandboxId: 'sb-1',
  phase: 'completed',
  labels: { 'agents-jukebox.io/clone': 'repo-a' },
  createdAtMs: Date.now() - 600_000 - 1,
};

async function tick(candidates: CloneSweepCandidate[] = [BASE]) {
  const gateway = {
    listCloneSweepCandidates: vi.fn(async () => candidates),
    deleteAndWait: vi.fn(),
  };
  gateway.deleteAndWait.mockResolvedValue(undefined);
  const log = makeLog();
  await sweepOnce({ gateway, ageMs: 600_000, log });
  return { gateway, log };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sweepOnce', () => {
  it('deletes an aged terminal clone-labeled sandbox (happy sweep)', async () => {
    const { gateway } = await tick();
    expect(gateway.deleteAndWait).toHaveBeenCalledWith('clone-repo-a', DELETE_TIMEOUT_MS, 'sb-1');
  });

  it.each(['error', 'stopped'] as const)(
    'deletes the other terminal phases (%s)',
    async (phase) => {
      const { gateway } = await tick([{ ...BASE, phase }]);
      expect(gateway.deleteAndWait).toHaveBeenCalledWith('clone-repo-a', DELETE_TIMEOUT_MS, 'sb-1');
    },
  );

  it('never sweeps an in-flight phase', async () => {
    const { gateway } = await tick([{ ...BASE, phase: 'ready' }]);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('never sweeps a sandbox inside the age window', async () => {
    const { gateway } = await tick([{ ...BASE, createdAtMs: Date.now() - 600_000 + 5_000 }]);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('never sweeps a sandbox the gateway shipped without a creation timestamp (fail-safe)', async () => {
    const { gateway } = await tick([{ ...BASE, createdAtMs: undefined }]);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('never sweeps a sandbox without the clone label', async () => {
    const { gateway } = await tick([
      { ...BASE, labels: { 'agents-jukebox.io/launch': 'clone-repo-a' } },
    ]);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('never sweeps a name without the clone- prefix', async () => {
    const { gateway } = await tick([{ ...BASE, name: 'ccbox-repo-a' }]);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('tolerates a list failure: resolves, deletes nothing, logs the error', async () => {
    const gateway = {
      listCloneSweepCandidates: vi.fn(() => Promise.reject(new SdkError('rpc', 'boom'))),
      deleteAndWait: vi.fn(),
    };
    const log = makeLog();
    await sweepOnce({ gateway, ageMs: 600_000, log });
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('tolerates a delete failure and still attempts the remaining candidates', async () => {
    const candidates = [
      BASE,
      {
        ...BASE,
        name: 'clone-repo-b',
        sandboxId: 'sb-2',
        labels: { 'agents-jukebox.io/clone': 'repo-b' },
      },
    ];
    const gateway = {
      listCloneSweepCandidates: vi.fn(async () => candidates),
      deleteAndWait: vi.fn((name: string) =>
        name === 'clone-repo-a'
          ? Promise.reject(new SdkError('rpc', 'delete failed'))
          : Promise.resolve(),
      ),
    };
    const log = makeLog();
    await sweepOnce({ gateway, ageMs: 600_000, log });
    expect(gateway.deleteAndWait).toHaveBeenCalledTimes(2);
    expect(gateway.deleteAndWait).toHaveBeenNthCalledWith(
      1,
      'clone-repo-a',
      DELETE_TIMEOUT_MS,
      'sb-1',
    );
    expect(gateway.deleteAndWait).toHaveBeenNthCalledWith(
      2,
      'clone-repo-b',
      DELETE_TIMEOUT_MS,
      'sb-2',
    );
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

describe('startCloneSweeper', () => {
  it("runs one tick immediately and installs an unref'd interval on the configured period", async () => {
    const gateway = { listCloneSweepCandidates: vi.fn(async () => []), deleteAndWait: vi.fn() };
    const unref = vi.fn();
    const unrefSpy = vi
      .spyOn(global, 'setInterval')
      .mockReturnValue({ unref } as unknown as NodeJS.Timeout);

    startCloneSweeper({
      gateway,
      config: { cloneSweepIntervalMs: 60_000, cloneOrphanAgeMs: 600_000 },
      log: makeLog(),
    });

    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(unrefSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(unref).toHaveBeenCalledTimes(1);
    const timer = unrefSpy.mock.results[0]?.value as NodeJS.Timeout | undefined;
    clearInterval(timer);
    // Microtask flush: the registration tick resolved its list call once.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(gateway.listCloneSweepCandidates).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});
