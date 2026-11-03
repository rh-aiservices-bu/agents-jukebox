// Pending network-request badge counts (#111): a TTL cache over
// `getDraftPolicy(statusFilter: 'pending')` per visible agent, feeding
// `AgentSummary.pendingNetworkRequests` in the list handler. The route and
// the UI never branch on it — one `countsFor(agents)` per list call, with
// an injectable warn sink (app.ts wires the Fastify `app.log`) that fires
// ONE `warn({ agentId, code })` per failing agent per sweep.
//
// S11 Q4 partial: `watchSandbox` ran but no `draftPolicyUpdate` event was
// captured on 0.1.5 → TTL polling only, no subscription. If a later
// re-probe proves the event, the subscription lands INSIDE this module
// writing `totalPending` into the same cache — the consumers never change.
//
// Cache semantics: `not_found` ⇒ 0 (cached — a recreate re-creates the
// same-named sandbox with fresh draft state, and `invalidate` clears the
// entry on decisions); a rejected read ⇒ the agent is OMITTED from the map
// + one warn per sweep (never a thrown rejection — `countsFor` never
// rejects). `invalidate` drops one entry. Stale non-running sandboxes keep
// their drafts (stop ≠ delete), so the sweep covers every visible agent.
import type { Agent } from '@agents-jukebox/shared';
import { errorCode, type GatewayClient } from '../gateway/client.js';

const PENDING_COUNT_TTL_MS = 15_000;

export interface PendingNetworkRequestCounts {
  /** One entry per agent with a readable pending count; never rejects. */
  countsFor(agents: readonly Agent[]): Promise<Map<string, number>>;
  invalidate(agentId: string): void;
}

export function createPendingNetworkRequestCounts(deps: {
  drafts: Pick<GatewayClient, 'getDraftPolicy'>;
  ttlMs?: number;
  // Injectable warn sink (round-1 M2): a failing read must leave ONE
  // `warn({ agentId, code })` per failing agent per sweep — never a thrown
  // rejection (`countsFor` never rejects), never the gateway message.
  // Wired from app.ts with the Fastify `app.log`; optional so the unit
  // tests can pass a spy.
  log?: { warn(obj: unknown, msg: string): void };
}): PendingNetworkRequestCounts {
  const { drafts, log } = deps;
  const ttlMs = deps.ttlMs ?? PENDING_COUNT_TTL_MS;
  const cache = new Map<string, { value: number; expiresAt: number }>();

  async function readOne(
    agent: Agent,
  ): Promise<{ id: string; count: number } | { id: string; failed: true; code: string | null }> {
    try {
      const policy = await drafts.getDraftPolicy(agent.sandboxName, { statusFilter: 'pending' });
      return { id: agent.id, count: policy.chunks.length };
    } catch (err) {
      if (errorCode(err) === 'not_found') {
        return { id: agent.id, count: 0 };
      }
      return { id: agent.id, failed: true, code: errorCode(err) };
    }
  }

  return {
    async countsFor(agents) {
      const now = Date.now();
      const out = new Map<string, number>();
      const stale = agents.filter((agent) => {
        const entry = cache.get(agent.id);
        if (entry === undefined || entry.expiresAt <= now) {
          return true;
        }
        out.set(agent.id, entry.value);
        return false;
      });
      if (stale.length === 0) {
        return out;
      }
      const settled = await Promise.allSettled(stale.map((agent) => readOne(agent)));
      for (const outcome of settled) {
        if (outcome.status !== 'fulfilled') {
          // readOne never rejects; this arm is defense-in-depth.
          continue;
        }
        const read = outcome.value;
        if ('failed' in read) {
          // One warn per failing agent per sweep — the code only, never
          // the gateway message (the gateway text could echo a token).
          log?.warn(
            { agentId: read.id, code: read.code },
            'agent pending-network-request count read failed',
          );
          continue;
        }
        cache.set(read.id, { value: read.count, expiresAt: Date.now() + ttlMs });
        out.set(read.id, read.count);
      }
      return out;
    },

    invalidate(agentId) {
      cache.delete(agentId);
    },
  };
}
