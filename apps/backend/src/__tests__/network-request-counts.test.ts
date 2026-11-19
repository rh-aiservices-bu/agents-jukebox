// #111 — unit tests for `agents/network-request-counts.ts`: the TTL cache
// semantics (hit inside TTL → one read per agent, expiry re-reads),
// `not_found ⇒ 0` (cached), a failing read omits the agent + one warn per
// sweep, `invalidate` drops one entry, and per-agent isolation. No cluster:
// the gateway is faked at the `getDraftPolicy` seam.
import { randomUUID } from 'node:crypto';
import type { Agent } from '@agents-jukebox/shared';
import { agentSandboxName } from '@agents-jukebox/shared';
import { SdkError } from '@nvidia/openshell-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPendingNetworkRequestCounts } from '../agents/network-request-counts.js';
import type { DraftChunkView, DraftPolicyView } from '../gateway/client.js';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    name: 'my-agent',
    description: '',
    ownerSub: 'owner-sub',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    generation: 1,
    sandboxName: agentSandboxName(id),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface FakeDrafts {
  calls: Array<{ sandbox: string; statusFilter?: string }>;
  queue: Array<() => Promise<DraftPolicyView>>;
  getDraftPolicy: (
    sandbox: string,
    opts?: { statusFilter?: 'pending' },
  ) => Promise<DraftPolicyView>;
}

function createFakeDrafts(): FakeDrafts {
  const drafts: FakeDrafts = {
    calls: [],
    queue: [],
    async getDraftPolicy(sandbox, opts) {
      drafts.calls.push({ sandbox, statusFilter: opts?.statusFilter });
      const next = drafts.queue.shift();
      if (next === undefined) {
        return { chunks: [], rollingSummary: '' };
      }
      return next();
    },
  };
  return drafts;
}

describe('pending network-request counts (#111)', () => {
  let drafts: FakeDrafts;

  beforeEach(() => {
    drafts = createFakeDrafts();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('two sweeps inside the TTL make one getDraftPolicy call per agent', async () => {
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const counts = createPendingNetworkRequestCounts({ drafts: drafts, ttlMs: 15_000 });
    const agent = makeAgent();

    const first = await counts.countsFor([agent]);
    expect(first.get(agent.id)).toBe(1);
    const readsAfterFirst = drafts.calls.length;

    const second = await counts.countsFor([agent]);
    expect(second.get(agent.id)).toBe(1);
    expect(drafts.calls.length).toBe(readsAfterFirst);
  });

  it('expiry re-reads the gateway', async () => {
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const counts = createPendingNetworkRequestCounts({ drafts: drafts, ttlMs: 15_000 });
    const agent = makeAgent();

    await counts.countsFor([agent]);
    const readsAfterFirst = drafts.calls.length;

    vi.advanceTimersByTime(16_000);
    await counts.countsFor([agent]);
    expect(drafts.calls.length).toBe(readsAfterFirst + 1);
  });

  it('not_found maps to 0 and is cached', async () => {
    drafts.queue.push(async () => {
      throw new SdkError('not_found', 'sandbox gone');
    });
    const counts = createPendingNetworkRequestCounts({ drafts: drafts, ttlMs: 15_000 });
    const agent = makeAgent();

    const first = await counts.countsFor([agent]);
    expect(first.get(agent.id)).toBe(0);
    const readsAfterFirst = drafts.calls.length;

    const second = await counts.countsFor([agent]);
    expect(second.get(agent.id)).toBe(0);
    expect(drafts.calls.length).toBe(readsAfterFirst);
  });

  it('a failing read omits the agent, never rejects, and warns exactly once', async () => {
    drafts.queue.push(async () => {
      throw new SdkError('rpc', 'gateway down');
    });
    const warns: Array<{ obj: unknown; msg: string }> = [];
    const counts = createPendingNetworkRequestCounts({
      drafts: drafts,
      ttlMs: 15_000,
      log: {
        warn: (obj: unknown, msg: string) => {
          warns.push({ obj, msg });
        },
      },
    });
    const agent = makeAgent();

    const out = await counts.countsFor([agent]);
    expect(out.has(agent.id)).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({ agentId: agent.id, code: 'rpc' });
    // Never the gateway message (it could echo user-controlled text).
    expect(warns[0]?.msg).not.toContain('gateway down');

    // A second sweep inside the TTL: the failed read was not cached, so the
    // agent is re-read (the queue is empty → success) and adds no warn.
    const second = await counts.countsFor([agent]);
    expect(second.get(agent.id)).toBe(0);
    expect(warns).toHaveLength(1);
  });

  it('a healthy sweep warns nothing', async () => {
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const warns: unknown[] = [];
    const counts = createPendingNetworkRequestCounts({
      drafts: drafts,
      ttlMs: 15_000,
      log: {
        warn: (obj: unknown) => {
          warns.push(obj);
        },
      },
    });

    const out = await counts.countsFor([makeAgent()]);
    expect(out.size).toBe(1);
    expect(warns).toEqual([]);
  });

  it('invalidate drops one entry so the next sweep re-reads', async () => {
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const counts = createPendingNetworkRequestCounts({ drafts: drafts, ttlMs: 15_000 });
    const agent = makeAgent();

    await counts.countsFor([agent]);
    const readsAfterFirst = drafts.calls.length;

    counts.invalidate(agent.id);
    await counts.countsFor([agent]);
    expect(drafts.calls.length).toBe(readsAfterFirst + 1);
  });

  it('per-agent isolation: a second agent is not served from the first cache entry', async () => {
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const counts = createPendingNetworkRequestCounts({ drafts: drafts, ttlMs: 15_000 });
    const a = makeAgent();

    await counts.countsFor([a]);
    const readsAfterFirst = drafts.calls.length;

    const b = makeAgent();
    const out = await counts.countsFor([b]);
    expect(drafts.calls.length).toBe(readsAfterFirst + 1);
    expect(out.get(b.id)).toBe(0);
    expect(out.has(a.id)).toBe(false);
  });

  // #183 — the bounded draft-read pool: never more than 4 getDraftPolicy
  // calls in flight, every count still resolved.
  it('a stale set larger than DRAFT_READ_CONCURRENCY resolves every count with bounded in-flight reads', async () => {
    vi.useRealTimers();
    const N = 10;
    const agents = Array.from({ length: N }, () => makeAgent());
    let inFlight = 0;
    let maxInFlight = 0;
    // Each read parks on its own deferred promise (no real-time sleep);
    // resolving the previous read releases the next worker, so the pool's
    // concurrency limit is what paces the reads.
    let releaseNext: (() => void) | undefined;
    const drafts2 = {
      calls: [] as Array<{ sandbox: string }>,
      getDraftPolicy: async (sandbox: string) => {
        drafts2.calls.push({ sandbox });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const previous = releaseNext;
        await new Promise<void>((resolve) => {
          releaseNext = resolve;
        });
        previous?.();
        inFlight -= 1;
        return { chunks: [{} as DraftChunkView], rollingSummary: '' };
      },
    };
    const counts = createPendingNetworkRequestCounts({ drafts: drafts2, ttlMs: 15_000 });
    let out: Map<string, number> | undefined;
    const sweep = counts.countsFor(agents).then((m) => {
      out = m;
    });
    // Settle the reads breadth-first: the workers run concurrently, so
    // flushing microtasks advances every parked gate round by round.
    for (let i = 0; i < N * 4; i += 1) {
      await Promise.resolve();
      releaseNext?.();
      await Promise.resolve();
    }
    await sweep;
    expect(drafts2.calls).toHaveLength(N);
    for (const agent of agents) {
      expect(out?.get(agent.id)).toBe(1);
    }
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  // #183 — the sweep prune: an agent absent from the current list is
  // evicted, so a later sweep that lists it again re-reads.
  it("entries for agents absent from countsFor's list are evicted", async () => {
    // ttlMs maxed so EXPIRY can never cause a re-read — only eviction does.
    // Four queued one-chunk reads (the fake consumes one entry PER READ):
    // sweep [a,b] consumes two, sweep [a,c] one (c is stale), and the final
    // sweep one more for the re-read of the evicted b.
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    drafts.queue.push(async () => ({ chunks: [{} as DraftChunkView], rollingSummary: '' }));
    const counts = createPendingNetworkRequestCounts({
      drafts: drafts,
      ttlMs: Number.MAX_SAFE_INTEGER,
    });
    const a = makeAgent();
    const b = makeAgent();
    const c = makeAgent();

    await counts.countsFor([a, b]);
    const afterFirst = drafts.calls.length;

    // Sweep [a, c]: c is stale (the sweep reads, so its prune runs) and b
    // is absent from THIS caller's list — b's entry is evicted.
    await counts.countsFor([a, c]);
    expect(drafts.calls.length).toBe(afterFirst + 1);

    // Sweep [a, b] again: a cached (TTL never expires), b re-read — its
    // entry was evicted, not expired (the eviction proof).
    const out = await counts.countsFor([a, b]);
    expect(drafts.calls.length).toBe(afterFirst + 2);
    expect(out.get(a.id)).toBe(1);
    expect(out.get(b.id)).toBe(1);
    // c is ABSENT from the final sweep's list, so its entry is pruned —
    // out carries only the listed agents (the eviction is symmetric).
  });
});
