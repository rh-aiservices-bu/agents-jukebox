// In-memory AgentStore (#78): mirrors the SQL semantics of
// db/stores/agent-store.ts closely enough for route tests to run without a
// database. Access resolution reuses the real `resolveAgentAccess`, so the
// matching logic under test is the production one, not a reimplementation.
import type { Agent, AgentShare } from '@agents-jukebox/shared';
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';
import type { AgentLimits } from '../../agents/limits.js';
import type { AgentStore } from '../../agents/store.js';
import {
  AgentVolumeError,
  type AgentVolumeErrorCode,
  type AgentVolumes,
} from '../../agents/volumes.js';
import type { SessionClaims } from '../../auth/session.js';
import {
  AgentLimitReachedError,
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  type CreateAgentInput,
  resolveAgentAccess,
} from '../../db/index.js';

// #139: a cap of 0 disables the per-user limit; most existing tests do
// not exercise the cap and pass this explicitly.
export const NO_AGENT_LIMIT: AgentLimits = { maxAgentsPerUser: 0 };

export const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };
export const SHARED_USER: SessionClaims = { sub: 'shared-sub', username: 'shared', groups: [] };
export const GROUP_MEMBER: SessionClaims = {
  sub: 'member-sub',
  username: 'member',
  groups: ['team-a'],
};
export const STRANGER: SessionClaims = {
  sub: 'stranger-sub',
  username: 'stranger',
  groups: ['team-b'],
};

interface StoredAgent {
  agent: Agent;
  shares: AgentShare[];
}

function shareSortKey(s: AgentShare): string {
  return `${s.principalType}\u0000${s.principal}`;
}

function sortShares(shares: AgentShare[]): AgentShare[] {
  return [...shares].sort((a, b) => (shareSortKey(a) < shareSortKey(b) ? -1 : 1));
}

export function createMemoryAgentStore(opts?: { knownOwners?: readonly string[] }): AgentStore {
  const byId = new Map<string, StoredAgent>();
  const insertionOrder: string[] = [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');

  function nextTimestamp(): string {
    now += 1000;
    return new Date(now).toISOString();
  }

  function nameTaken(ownerSub: string, name: string, excludeId?: string): boolean {
    for (const stored of byId.values()) {
      if (stored.agent.id === excludeId) continue;
      if (stored.agent.ownerSub === ownerSub && stored.agent.name === name) return true;
    }
    return false;
  }

  async function createAgentImpl(input: CreateAgentInput): Promise<Agent> {
    if (opts?.knownOwners !== undefined && !opts.knownOwners.includes(input.ownerSub)) {
      throw new AgentOwnerUnknownError();
    }
    if (nameTaken(input.ownerSub, input.name)) {
      throw new AgentNameTakenError(input.name);
    }
    const createdAt = nextTimestamp();
    const agent: Agent = {
      id: input.id,
      name: input.name,
      description: input.description,
      ownerSub: input.ownerSub,
      harness: input.harness,
      storageMode: input.storageMode,
      volumeName: input.volumeName,
      sharedVolumeName: input.sharedVolumeName,
      generation: 1,
      createdAt,
      updatedAt: createdAt,
    };
    byId.set(agent.id, { agent, shares: [] });
    insertionOrder.push(agent.id);
    return { ...agent };
  }

  return {
    async listVisibleAgents(principal) {
      const result: Agent[] = [];
      for (const id of insertionOrder) {
        const stored = byId.get(id);
        if (stored === undefined) continue;
        if (resolveAgentAccess(stored.agent, stored.shares, principal) !== 'none') {
          result.push({ ...stored.agent });
        }
      }
      return result;
    },

    async listAllAgents() {
      const result: Agent[] = [];
      for (const id of insertionOrder) {
        const stored = byId.get(id);
        if (stored !== undefined) result.push({ ...stored.agent });
      }
      return result;
    },

    async getAgentWithShares(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const stored = byId.get(id);
      if (stored === undefined) {
        return undefined;
      }
      return { agent: { ...stored.agent }, shares: stored.shares.map((s) => ({ ...s })) };
    },

    async createAgent(input) {
      return createAgentImpl(input);
    },

    // #139: mirrors createAgentWithinLimit's SQL semantics — owner check
    // first, then count owned rows, then delegate to createAgentImpl. No
    // `await` happens between the count and the insert (atomic in the
    // event loop), so this is race-free the same way the real row lock
    // is, for the purposes of route-level unit tests.
    async createAgentWithinLimit(input, max) {
      if (opts?.knownOwners !== undefined && !opts.knownOwners.includes(input.ownerSub)) {
        throw new AgentOwnerUnknownError();
      }
      let owned = 0;
      for (const stored of byId.values()) {
        if (stored.agent.ownerSub === input.ownerSub) owned += 1;
      }
      if (owned >= max) {
        throw new AgentLimitReachedError(max);
      }
      return createAgentImpl(input);
    },

    async updateAgent(id, patch) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const stored = byId.get(id);
      if (stored === undefined) {
        return undefined;
      }
      if (patch.name === undefined && patch.description === undefined) {
        return { ...stored.agent };
      }
      if (patch.name !== undefined && nameTaken(stored.agent.ownerSub, patch.name, id)) {
        throw new AgentNameTakenError(patch.name);
      }
      stored.agent = {
        ...stored.agent,
        name: patch.name ?? stored.agent.name,
        description: patch.description ?? stored.agent.description,
        updatedAt: nextTimestamp(),
      };
      return { ...stored.agent };
    },

    async deleteAgent(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return false;
      }
      const existed = byId.delete(id);
      if (existed) {
        const idx = insertionOrder.indexOf(id);
        if (idx !== -1) insertionOrder.splice(idx, 1);
      }
      return existed;
    },

    async replaceShares(agentId, grants, grantedBy) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        throw new Error('replaceShares: invalid agent id');
      }
      const stored = byId.get(agentId);
      if (stored === undefined) {
        if (grants.length === 0) {
          return [];
        }
        throw new AgentNotFoundError();
      }
      const wanted = new Map<
        string,
        { principalType: AgentShare['principalType']; principal: string }
      >();
      for (const g of grants) {
        wanted.set(`${g.principalType}\u0000${g.principal}`, g);
      }
      const kept: AgentShare[] = [];
      for (const share of stored.shares) {
        if (wanted.has(`${share.principalType}\u0000${share.principal}`)) {
          kept.push(share);
        }
      }
      const keptKeys = new Set(kept.map((s) => `${s.principalType}\u0000${s.principal}`));
      const createdAt = nextTimestamp();
      for (const [key, g] of wanted) {
        if (!keptKeys.has(key)) {
          kept.push({
            principalType: g.principalType,
            principal: g.principal,
            grantedBy,
            createdAt,
          });
        }
      }
      stored.shares = sortShares(kept);
      return stored.shares.map((s) => ({ ...s }));
    },
  };
}

/** #79 fake `AgentVolumes` for route tests: records every call and
 *  optionally throws `AgentVolumeError` for the named operations, so
 *  tests can assert on rollback/orphan behavior without a cluster. */
export function createFakeAgentVolumes(opts?: {
  failProvision?: boolean;
  // #79 round-1: lets a test provoke the "409 on create" rollback-skip
  // path (quality/security L1, boundary F3) without a real Kubernetes
  // 409 response.
  failProvisionStatus?: number;
  // #139: lets a test provoke the quota_exceeded path without a real
  // Kubernetes ResourceQuota rejection.
  failProvisionCode?: AgentVolumeErrorCode;
  failRemove?: boolean;
  failOrphan?: boolean;
}): AgentVolumes & {
  calls: Array<{ op: 'provision' | 'remove' | 'orphan'; volumeName: string; agentId?: string }>;
} {
  const calls: Array<{
    op: 'provision' | 'remove' | 'orphan';
    volumeName: string;
    agentId?: string;
  }> = [];
  return {
    calls,
    async provision(input) {
      calls.push({ op: 'provision', volumeName: input.volumeName, agentId: input.agentId });
      if (opts?.failProvision) {
        throw new AgentVolumeError(
          opts.failProvisionCode ?? 'create_failed',
          'fake provision failure',
          opts.failProvisionStatus,
        );
      }
    },
    async remove(volumeName) {
      calls.push({ op: 'remove', volumeName });
      if (opts?.failRemove) {
        throw new AgentVolumeError('delete_failed', 'fake remove failure');
      }
    },
    async orphan(volumeName) {
      calls.push({ op: 'orphan', volumeName });
      if (opts?.failOrphan) {
        throw new AgentVolumeError('orphan_failed', 'fake orphan failure');
      }
    },
  };
}

export async function seedAgentFixture(
  store: AgentStore,
): Promise<{ agentA: Agent; agentB: Agent }> {
  const agentA = await store.createAgent({
    id: 'a0000000-0000-4000-8000-000000000001',
    name: 'agent-a',
    description: '',
    ownerSub: OWNER.sub,
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: 'agent-a0000000-0000-4000-8000-000000000001',
    sharedVolumeName: null,
  });
  await store.replaceShares(
    agentA.id,
    [
      { principalType: 'user', principal: SHARED_USER.sub },
      { principalType: 'group', principal: 'team-a' },
    ],
    OWNER.sub,
  );
  const agentB = await store.createAgent({
    id: 'b0000000-0000-4000-8000-000000000002',
    name: 'agent-b',
    description: '',
    ownerSub: STRANGER.sub,
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: 'agent-b0000000-0000-4000-8000-000000000002',
    sharedVolumeName: null,
  });
  return { agentA, agentB };
}
