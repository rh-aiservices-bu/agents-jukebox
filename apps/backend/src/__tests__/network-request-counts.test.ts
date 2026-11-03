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
});
