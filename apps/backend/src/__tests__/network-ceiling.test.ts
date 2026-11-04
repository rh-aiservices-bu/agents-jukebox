// #91 — unit tests for the TTL ceiling provider (`policy/network-ceiling.ts`):
// the cache window, `invalidate()`, the fail-closed refresh failure and the
// pure row mapping. Exemplar: `network-request-counts.test.ts` (the shipped
// TTL-cache pattern this module mirrors: fake timers + a spy sink).
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type CeilingState,
  ceilingStateFromRow,
  createNetworkCeilingProvider,
  NETWORK_CEILING_TTL_MS,
  resolveCeiling,
} from '../policy/network-ceiling.js';

const OPEN: CeilingState = { globalAllow: ['*'], globalBlock: [], source: 'env' };
const RESTRICTED: CeilingState = {
  globalAllow: ['github.com'],
  globalBlock: ['evil.example.com'],
  source: 'database',
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createNetworkCeilingProvider', () => {
  it('TTL hit — one load inside the window, a reload after it expires', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => RESTRICTED);
    const provider = createNetworkCeilingProvider({ load, ttlMs: NETWORK_CEILING_TTL_MS });

    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    expect(load).toHaveBeenCalledTimes(1);

    load.mockResolvedValueOnce(OPEN);
    vi.advanceTimersByTime(NETWORK_CEILING_TTL_MS + 1);
    await expect(provider.get()).resolves.toEqual(OPEN);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('invalidate() forces a reload on the next get', async () => {
    const load = vi.fn(async () => RESTRICTED);
    const provider = createNetworkCeilingProvider({ load });
    await provider.get();
    load.mockResolvedValueOnce(OPEN);
    provider.invalidate();
    // Still inside the TTL, but the admin write marked it stale.
    await expect(provider.get()).resolves.toEqual(OPEN);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a stale refresh failure serves the last-known ceiling with exactly one warn — never a fall-open', async () => {
    vi.useFakeTimers();
    const log = { warn: vi.fn() };
    const load = vi
      .fn<() => Promise<CeilingState>>()
      .mockResolvedValueOnce(RESTRICTED)
      .mockRejectedValue(new Error('db down'));
    const provider = createNetworkCeilingProvider({ load, ttlMs: 15_000, log });

    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    vi.advanceTimersByTime(15_001);
    // The failed refresh must not widen the ceiling to ['*'].
    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toEqual({ err: 'db down' });
    // The next call retries (expired entry) and warns once more on failure.
    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('an invalidate() landing during an in-flight load discards the raced result (never re-cached)', async () => {
    // `load` reads the state synchronously when invoked, so the first read
    // captures RESTRICTED; the invalidate + state swap land before its
    // promise resolves (a microtask later), which is exactly the race.
    let state: CeilingState = RESTRICTED;
    const load = vi.fn(async () => state);
    const provider = createNetworkCeilingProvider({ load });

    const pending = provider.get();
    provider.invalidate();
    state = OPEN;
    await expect(pending).resolves.toEqual(OPEN);
    await expect(provider.get()).resolves.toEqual(OPEN);
  });

  it('the cold race discards the raced value and reads fresh', async () => {
    let state: CeilingState = OPEN;
    const load = vi.fn(async () => state);
    const provider = createNetworkCeilingProvider({ load });

    const pending = provider.get();
    provider.invalidate();
    state = RESTRICTED;
    await expect(pending).resolves.toEqual(RESTRICTED);
  });

  it('the warm race serves the last-known entry instead of the raced value', async () => {
    vi.useFakeTimers();
    let state: CeilingState = RESTRICTED;
    const load = vi.fn(async () => state);
    const provider = createNetworkCeilingProvider({ load, ttlMs: 15_000 });
    // Prime the cache, then let it expire so the next get re-reads.
    await expect(provider.get()).resolves.toEqual(RESTRICTED);
    vi.advanceTimersByTime(15_001);

    // The refresh is in flight when the admin write invalidates: the raced
    // value is discarded and the last-known (pre-write) entry is served —
    // never the raced answer, and never a fall-open.
    state = OPEN;
    const pending = provider.get();
    provider.invalidate();
    await expect(pending).resolves.toEqual(RESTRICTED);
    // The next call is fresh.
    await expect(provider.get()).resolves.toEqual(OPEN);
  });

  it('a cold failure (no cache) rejects — the caller maps it, nothing is invented', async () => {
    const load = vi.fn(async () => {
      throw new Error('db down');
    });
    const provider = createNetworkCeilingProvider({ load });
    await expect(provider.get()).rejects.toThrow('db down');
  });
});

describe('ceilingStateFromRow', () => {
  it('open mode maps to ["*"] and keeps the blocklist', () => {
    const state = ceilingStateFromRow(
      {
        mode: 'open',
        allowedHosts: [],
        blockedHosts: ['evil.example.com'],
      },
      ['env.example.com'],
    );
    expect(state).toEqual({
      globalAllow: ['*'],
      globalBlock: ['evil.example.com'],
      source: 'database',
    });
  });

  it('allowlist mode passes the stored entries through', () => {
    const state = ceilingStateFromRow(
      {
        mode: 'allowlist',
        allowedHosts: ['github.com', '*.example.com'],
        blockedHosts: [],
      },
      ['*'],
    );
    expect(state).toEqual({
      globalAllow: ['github.com', '*.example.com'],
      globalBlock: [],
      source: 'database',
    });
  });

  it('an absent row is the env fallback (source env, no blocklist)', () => {
    expect(ceilingStateFromRow(undefined, ['github.com'])).toEqual({
      globalAllow: ['github.com'],
      globalBlock: [],
      source: 'env',
    });
    expect(ceilingStateFromRow(undefined, ['*'])).toEqual(OPEN);
  });
});

describe('resolveCeiling', () => {
  it('no provider -> the env fallback (the pre-#91 behavior)', async () => {
    await expect(resolveCeiling(undefined, ['github.com'])).resolves.toEqual({
      globalAllow: ['github.com'],
      globalBlock: [],
      source: 'env',
    });
  });

  it('a provider -> its fresh state', async () => {
    const provider = { get: vi.fn(async () => RESTRICTED), invalidate: vi.fn() };
    await expect(resolveCeiling(provider, ['*'])).resolves.toEqual(RESTRICTED);
  });
});
