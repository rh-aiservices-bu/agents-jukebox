// In-memory AgentStore (#78): mirrors the SQL semantics of
// db/stores/agent-store.ts closely enough for route tests to run without a
// database. Access resolution reuses the real `resolveAgentAccess`, so the
// matching logic under test is the production one, not a reimplementation.
import type {
  Agent,
  AgentOfferingRelease,
  AgentShare,
  AgentStatus,
  KeptVolume,
  NetworkPolicyRule,
} from '@agents-jukebox/shared';
import { AGENT_ID_PATTERN, agentSandboxName, normalizeAgentHost } from '@agents-jukebox/shared';
import type { AgentLimits } from '../../agents/limits.js';
import {
  type AgentRuntime,
  AgentRuntimeError,
  type AgentRuntimeErrorCode,
  projectAgentStatus,
} from '../../agents/runtime.js';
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
  type AgentPrincipal,
  AgentSandboxNameTakenError,
  type CreateAgentInput,
  type LifecycleState,
  resolveAgentAccess,
  SharedVolumeRegistryMissingError,
} from '../../db/index.js';
import type { SandboxSummary } from '../../gateway/client.js';

// #139/#143: a cap of 0 disables the per-user limit; most existing tests do
// not exercise the caps and pass this explicitly.
export const NO_AGENT_LIMIT: AgentLimits = {
  maxAgentsPerUser: 0,
  maxKeptVolumesPerUser: 0,
};

export const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };
export const SHARED_USER: SessionClaims = { sub: 'shared-sub', username: 'shared', groups: [] };
export const GROUP_MEMBER: SessionClaims = {
  sub: 'member-sub',
  username: 'member',
  groups: ['/team-a'],
};
export const STRANGER: SessionClaims = {
  sub: 'stranger-sub',
  username: 'stranger',
  groups: ['/team-b'],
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

export interface MemoryAgentStore extends AgentStore {
  /** #143 — the kept-volume ledger rows, keyed by `pvc_name` (the SQL
   *  primary key). Seeded by tests to arrange a bound. */
  readonly keptVolumes: Map<string, KeptVolume>;
}

export function createMemoryAgentStore(opts?: {
  knownOwners?: readonly string[];
  // #80: the next createAgent/createAgentWithinLimit call throws
  // AgentSandboxNameTakenError once (then resets), so the route's one-time
  // id-regeneration retry can be exercised without a real UUID collision.
  collideSandboxNameOnce?: boolean;
  // #92 r1 M6: when set to a PVC name, a shared-mode create whose
  // sharedVolumeName matches throws SharedVolumeRegistryMissingError —
  // the memory mirror of the FOR SHARE read's zero-row outcome.
  failCreateSharedVolume?: string;
  // #143 — the next recordKeptVolume call rejects once (then resets): the
  // ledger-insert-failure convergence case (500, agent intact, retry works).
  failRecordKeptVolumeOnce?: boolean;
  // #143 — every countKeptVolumes call rejects: the fail-closed preflight.
  failCountKeptVolumes?: boolean;
}): MemoryAgentStore {
  // #85: one config row per agent, mirroring the agent_config table.
  const configById = new Map<
    string,
    {
      allowedHosts: string[];
      env: Record<string, string>;
      configVersion: number;
      appliedConfigVersion: number;
      appliedGeneration: number;
      updatedAt: string | null;
    }
  >();
  const byId = new Map<string, StoredAgent>();
  const bySandboxName = new Set<string>();
  const insertionOrder: string[] = [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  let collideOnce = opts?.collideSandboxNameOnce ?? false;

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
    if (collideOnce) {
      collideOnce = false;
      throw new AgentSandboxNameTakenError();
    }
    // #92 r1 M6: the registry-row check (the FOR SHARE read) refusing a
    // shared-mode create.
    if (
      opts?.failCreateSharedVolume !== undefined &&
      input.sharedVolumeName === opts.failCreateSharedVolume
    ) {
      throw new SharedVolumeRegistryMissingError(input.sharedVolumeName);
    }
    const sandboxName = agentSandboxName(input.id);
    if (bySandboxName.has(sandboxName)) {
      throw new AgentSandboxNameTakenError();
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
      sandboxName,
      ...(input.offering !== undefined ? { offering: input.offering } : {}),
      createdAt,
      updatedAt: createdAt,
    };
    byId.set(agent.id, { agent, shares: [] });
    bySandboxName.add(sandboxName);
    insertionOrder.push(agent.id);
    return { ...agent };
  }

  // #111: the approved-rule rows (agent → rows), mirroring the
  // agent_approved_rules table — with #93's origin column and the
  // rule_name/approved_by/approved_at trio the audit read returns.
  const approvedRulesByAgent = new Map<
    string,
    Array<{
      chunkId: string;
      host: string;
      port: number;
      binaries: string[];
      origin: 'denial' | 'advisor';
      approvedBy: string;
      ruleName: string;
      approvedAt: string;
    }>
  >();
  // #93: one override row per agent, mirroring agent_policy_overrides.
  const policyOverridesByAgent = new Map<
    string,
    { rawYaml: string; createdBy: string; createdAt: string; updatedAt: string }
  >();
  // #201: one presence row per agent, mirroring the agent_status table
  // (the reported/manifest tiers + the stamps). READ-ONLY fake: no
  // writer is modelled — nothing populates agentStatusById except a test
  // seeding it directly, and only getAgentStatus plus the delete cascade
  // touch it. The SQL stamp/CASE writer semantics — upsertReported and
  // upsertManifest each stamp lastActivity only on their own state-word
  // change — are pinned by the PG integration suite (CI), not here.
  const agentStatusById = new Map<
    string,
    {
      reportedState: string | null;
      reportedKind: string | null;
      reportedMsg: string | null;
      reportedProgress: number | null;
      reportedApp: string | null;
      reportedAt: string | null;
      manifestState: string | null;
      manifestAt: string | null;
      sessionState: string | null;
      sessionKind: string | null;
      lastActivityAt: string | null;
      seenAt: string | null;
    }
  >();

  // #183 — the list bodies factored into local closures so the paired
  // count methods share the exact same visibility loops.
  const visibleTo = (principal: AgentPrincipal): Agent[] => {
    const result: Agent[] = [];
    for (const id of insertionOrder) {
      const stored = byId.get(id);
      if (stored === undefined) continue;
      if (resolveAgentAccess(stored.agent, stored.shares, principal) !== 'none') {
        result.push({ ...stored.agent });
      }
    }
    return result;
  };
  const allAgents = (): Agent[] => {
    const result: Agent[] = [];
    for (const id of insertionOrder) {
      const stored = byId.get(id);
      if (stored !== undefined) result.push({ ...stored.agent });
    }
    return result;
  };
  // #195/#94 — the owner predicate shared by `listOwnedAgents` and the #195
  // list/count pair: rows by owner_sub, insertion order (= created_at, id).
  const ownedBy = (ownerSub: string): Agent[] => {
    const result: Agent[] = [];
    for (const id of insertionOrder) {
      const stored = byId.get(id);
      if (stored !== undefined && stored.agent.ownerSub === ownerSub) {
        result.push({ ...stored.agent });
      }
    }
    return result;
  };

  // #143 — the kept-volume ledger, mirroring `agent_kept_volumes`: keyed by
  // `pvc_name` (the primary key), no FK semantics (never cascaded by
  // deleteAgent), owner-filtered reads and kept_at ordering.
  const keptVolumes = new Map<string, KeptVolume>();
  let failRecordKeptVolumeOnce = opts?.failRecordKeptVolumeOnce ?? false;

  return {
    keptVolumes,
    async listVisibleAgents(principal, limit) {
      const result = visibleTo(principal);
      return limit === undefined ? result : result.slice(0, limit);
    },

    async listAllAgents(limit) {
      const result = allAgents();
      return limit === undefined ? result : result.slice(0, limit);
    },

    // #183 — the paired untruncated counts for the list envelope's `total`.
    async countVisibleAgents(principal) {
      return visibleTo(principal).length;
    },

    async countAllAgents() {
      return allAgents().length;
    },

    // #94 — mirrors `listOwnedAgents`'s SQL: rows by owner_sub, same order.
    async listOwnedAgents(ownerSub) {
      return ownedBy(ownerSub);
    },

    async listAgentsByOwner(ownerSub, limit) {
      const result = ownedBy(ownerSub);
      return limit === undefined ? result : result.slice(0, limit);
    },

    async countAgentsByOwner(ownerSub) {
      return ownedBy(ownerSub).length;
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

    // #92 r1 M6: same semantics as createAgent here — the memory store has
    // no transaction to hold the lock in; the hook above models the zero-
    // row FOR SHARE outcome.
    async createAgentWithSharedVolume(input) {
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

    async updateAgent(id, patch, ownerSub) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const stored = byId.get(id);
      if (stored === undefined || stored.agent.ownerSub !== ownerSub) {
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

    async bumpGeneration(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const stored = byId.get(id);
      if (stored === undefined) {
        return undefined;
      }
      stored.agent = {
        ...stored.agent,
        generation: stored.agent.generation + 1,
        updatedAt: nextTimestamp(),
      };
      return { ...stored.agent };
    },

    async deleteAgent(id, ownerSub) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return false;
      }
      const stored = byId.get(id);
      if (stored === undefined || stored.agent.ownerSub !== ownerSub) {
        return false;
      }
      const existed = byId.delete(id);
      // #85: mirrors the ON DELETE CASCADE both config tables carry.
      configById.delete(id);
      // #201: the agent_status FK CASCADE mirror.
      agentStatusById.delete(id);
      // #148 — mirrors the row-scoped unique sandbox_name: the row (and
      // therefore its name) is gone, so a re-insert may reuse it. The one
      // map a delete must NOT free is #143's kept-volume ledger below
      // (that row deliberately outlives the agent).
      bySandboxName.delete(stored.agent.sandboxName);
      if (existed) {
        const idx = insertionOrder.indexOf(id);
        if (idx !== -1) insertionOrder.splice(idx, 1);
      }
      return existed;
    },

    // #143 — the kept-volume ledger (mirrors kept-volume-store.ts).
    // `record` inserts only if the pvc_name is absent (ON CONFLICT DO
    // NOTHING) and stamps `nextTimestamp()`; reads return copies.
    async countKeptVolumes(ownerSub, excludePvcName) {
      if (opts?.failCountKeptVolumes === true) {
        throw new Error('fake countKeptVolumes failure');
      }
      let n = 0;
      for (const row of keptVolumes.values()) {
        if (row.ownerSub === ownerSub && row.pvcName !== excludePvcName) n += 1;
      }
      return n;
    },

    async recordKeptVolume(input) {
      if (failRecordKeptVolumeOnce) {
        failRecordKeptVolumeOnce = false;
        throw new Error('fake recordKeptVolume failure');
      }
      if (keptVolumes.has(input.pvcName)) {
        return; // ON CONFLICT (pvc_name) DO NOTHING
      }
      keptVolumes.set(input.pvcName, {
        pvcName: input.pvcName,
        ownerSub: input.ownerSub,
        agentId: input.agentId,
        agentName: input.agentName,
        keptAt: nextTimestamp(),
      });
    },

    async listKeptVolumes(ownerSub, limit) {
      return [...keptVolumes.values()]
        .filter((row) => row.ownerSub === ownerSub)
        .sort((a, b) =>
          a.keptAt === b.keptAt ? (a.pvcName < b.pvcName ? -1 : 1) : a.keptAt < b.keptAt ? 1 : -1,
        )
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },

    async listAllKeptVolumes(limit) {
      return [...keptVolumes.values()]
        .sort((a, b) =>
          a.keptAt === b.keptAt ? (a.pvcName < b.pvcName ? -1 : 1) : a.keptAt < b.keptAt ? 1 : -1,
        )
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },

    async getKeptVolume(pvcName) {
      const row = keptVolumes.get(pvcName);
      return row === undefined ? undefined : { ...row };
    },

    async deleteKeptVolume(pvcName) {
      return keptVolumes.delete(pvcName);
    },

    // #224 — the lifecycle-attempt stamp (mirrors stampAgentUpdatedAt's SQL):
    // only `updatedAt` moves; unknown/malformed ids return undefined.
    async stampUpdatedAt(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const stored = byId.get(id);
      if (stored === undefined) {
        return undefined;
      }
      stored.agent = { ...stored.agent, updatedAt: nextTimestamp() };
      return { ...stored.agent };
    },

    async replaceShares(agentId, grants, grantedBy, ownerSub) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        throw new Error('replaceShares: invalid agent id');
      }
      const stored = byId.get(agentId);
      if (stored === undefined || stored.agent.ownerSub !== ownerSub) {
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

    // #85: mirrors the SQL semantics of db/stores/agent-config-store.ts.
    async getConfig(id) {
      const defaults = {
        allowedHosts: [] as string[],
        env: {} as Record<string, string>,
        configVersion: 0,
        appliedGeneration: 0,
        restartRequired: false,
        updatedAt: null as string | null,
      };
      if (!AGENT_ID_PATTERN.test(id)) {
        return defaults;
      }
      const row = configById.get(id);
      if (row === undefined) {
        return defaults;
      }
      return { ...row, restartRequired: row.configVersion > row.appliedConfigVersion };
    },
    async replaceConfig(id, input) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      // Mirrors the store: hosts are canonicalized (sorted/deduped) on
      // every write, but only an `env` change bumps the version (S11 Q2:
      // host changes apply live, no restart needed).
      const allowedHosts = [...new Set(input.allowedHosts)].sort();
      const row = configById.get(id);
      if (row === undefined) {
        // The insert leg always writes configVersion 1.
        const created = {
          allowedHosts,
          env: { ...input.env },
          configVersion: 1,
          appliedConfigVersion: 0,
          appliedGeneration: 0,
          updatedAt: nextTimestamp(),
        };
        configById.set(id, created);
        return { ...created, restartRequired: true };
      }
      // The env IS DISTINCT FROM mirror: key-set + values.
      const envKeysChanged =
        Object.keys(row.env).length !== Object.keys(input.env).length ||
        Object.keys(row.env).some((k) => row.env[k] !== input.env[k]);
      if (envKeysChanged) {
        row.allowedHosts = allowedHosts;
        row.env = { ...input.env };
        row.configVersion += 1;
        row.updatedAt = nextTimestamp();
      } else {
        row.allowedHosts = allowedHosts;
      }
      return { ...row, restartRequired: row.configVersion > row.appliedConfigVersion };
    },
    async bumpConfigVersion(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const row = configById.get(id);
      if (row === undefined) {
        const created = {
          allowedHosts: [] as string[],
          env: {} as Record<string, string>,
          configVersion: 1,
          appliedConfigVersion: 0,
          appliedGeneration: 0,
          updatedAt: nextTimestamp(),
        };
        configById.set(id, created);
        return { ...created, restartRequired: true };
      }
      row.configVersion += 1;
      row.updatedAt = nextTimestamp();
      return { ...row, restartRequired: row.configVersion > row.appliedConfigVersion };
    },
    // #169 — mirrors the store's compare-and-set: stamps only the version
    // the caller composed; a moved version writes nothing.
    async markConfigApplied(id, generation, composedVersion) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const row = configById.get(id);
      if (row === undefined) {
        // The SQL insert leg carries the table's now() default on
        // created_at/updated_at, so the fake mirrors a timestamp here.
        const created = {
          allowedHosts: [] as string[],
          env: {} as Record<string, string>,
          configVersion: 0,
          appliedConfigVersion: 0,
          appliedGeneration: generation,
          updatedAt: nextTimestamp(),
        };
        configById.set(id, created);
        if (composedVersion === 0) {
          return { applied: true, config: { ...created, restartRequired: false } };
        }
        return { applied: false };
      }
      if (row.configVersion !== composedVersion) {
        return { applied: false }; // nothing written — the WHERE mirror
      }
      row.appliedConfigVersion = composedVersion;
      row.appliedGeneration = generation;
      return {
        applied: true,
        config: { ...row, restartRequired: row.configVersion > row.appliedConfigVersion },
      };
    },
    // #111: mirrors the agent_approved_rules table — one row per (agent,
    // chunk, host, port), recorded after the gateway confirms an approval;
    // the approved-rule tests assert on these calls directly.
    async listApprovedNetworkRules(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      const rows = approvedRulesByAgent.get(agentId) ?? [];
      const byHostPort = new Map<
        string,
        { host: string; port: number; binaries: string[]; origin: 'denial' | 'advisor' }
      >();
      for (const row of rows) {
        const key = `${row.host}\u0000${row.port}`;
        const existing = byHostPort.get(key);
        if (existing === undefined) {
          byHostPort.set(key, {
            host: row.host,
            port: row.port,
            binaries: [...row.binaries],
            origin: row.origin,
          });
        } else {
          const merged = new Set([...existing.binaries, ...row.binaries]);
          existing.binaries = [...merged];
        }
      }
      return [...byHostPort.values()].sort((a, b) =>
        a.host < b.host ? -1 : a.host > b.host ? 1 : a.port - b.port,
      );
    },
    // #93 — the audit rows (the panel's WHO half), oldest first, one
    // entry per chunk (the earliest approval). Every stored row IS an
    // approval record — no origin filter (mirrors the SQL store).
    async listApprovedRuleAudit(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      const rows = approvedRulesByAgent.get(agentId) ?? [];
      const byChunk = new Map<
        string,
        { chunkId: string; ruleName: string; approvedBy: string; approvedAt: string }
      >();
      for (const row of rows) {
        const existing = byChunk.get(row.chunkId);
        if (existing === undefined || row.approvedAt < existing.approvedAt) {
          byChunk.set(row.chunkId, {
            chunkId: row.chunkId,
            ruleName: row.ruleName,
            approvedBy: row.approvedBy,
            approvedAt: row.approvedAt,
          });
        }
      }
      return [...byChunk.values()].sort((a, b) => (a.approvedAt < b.approvedAt ? -1 : 1));
    },
    async recordApprovedNetworkRule(input) {
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        return;
      }
      // Mirrors the SQL store's defence in depth: only endpoints the
      // composer and the CHECK can read survive (a normalized,
      // non-wildcard host and an integer port 1..65535), and the stored
      // host is the normalized one.
      const endpoints = input.endpoints.flatMap(({ host, port }) => {
        const normalized = normalizeAgentHost(host);
        if (
          normalized === undefined ||
          normalized.startsWith('*.') ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535
        ) {
          return [];
        }
        return [{ host: normalized, port }];
      });
      if (endpoints.length === 0) {
        return;
      }
      const rows = approvedRulesByAgent.get(input.agentId) ?? [];
      for (const endpoint of endpoints) {
        rows.push({
          chunkId: input.chunkId,
          host: endpoint.host,
          port: endpoint.port,
          binaries: [...input.binaries],
          origin: input.origin,
          ruleName: input.ruleName,
          approvedBy: input.approvedBy,
          approvedAt: nextTimestamp(),
        });
      }
      approvedRulesByAgent.set(input.agentId, rows);
    },
    // #193 — the chunk-scoped read, ordered like the SQL statement
    // (host, port, approved_at); every row carries its own approver.
    async listApprovedRuleRows(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      const rows = approvedRulesByAgent.get(agentId) ?? [];
      return [...rows]
        .sort((a, b) => {
          if (a.host !== b.host) return a.host < b.host ? -1 : 1;
          if (a.port !== b.port) return a.port - b.port;
          if (a.approvedAt === b.approvedAt) return 0;
          return a.approvedAt < b.approvedAt ? -1 : 1;
        })
        .map((row) => ({
          chunkId: row.chunkId,
          ruleName: row.ruleName,
          host: row.host,
          port: row.port,
          binaries: [...row.binaries],
          origin: row.origin,
          approvedBy: row.approvedBy,
          approvedAt: row.approvedAt,
        }));
    },
    // #193 — every chunk row for one endpoint; returns the count removed.
    async deleteApprovedNetworkRules(agentId, host, port) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return 0;
      }
      const rows = approvedRulesByAgent.get(agentId) ?? [];
      const remaining = rows.filter((row) => !(row.host === host && row.port === port));
      approvedRulesByAgent.set(agentId, remaining);
      return rows.length - remaining.length;
    },
    // #93 — mirrors the agent_policy_overrides table: one row per agent.
    async getPolicyOverride(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const row = policyOverridesByAgent.get(agentId);
      return row === undefined ? undefined : { ...row };
    },
    async setOfferingPendingOpenings(agentId, hosts) {
      const stored = byId.get(agentId);
      if (stored === undefined) return;
      if (hosts.length === 0) {
        delete stored.agent.offeringPendingOpenings;
      } else {
        stored.agent.offeringPendingOpenings = [...hosts];
      }
      stored.agent.updatedAt = nextTimestamp();
    },

    async setOfferingAttachFailure(agentId, failure) {
      const stored = byId.get(agentId);
      if (stored === undefined) return;
      if (failure === null) {
        delete stored.agent.offeringAttachFailure;
      } else {
        stored.agent.offeringAttachFailure = { ...failure, providers: [...failure.providers] };
      }
      stored.agent.updatedAt = nextTimestamp();
    },

    async setOfferingAllowedHosts(agentId, hosts) {
      const stored = byId.get(agentId);
      if (stored === undefined) return;
      if (hosts.length === 0) {
        delete stored.agent.offeringAllowedHosts;
      } else {
        stored.agent.offeringAllowedHosts = [...hosts];
      }
      stored.agent.updatedAt = nextTimestamp();
    },

    async setOfferingHostsError(agentId, error) {
      const stored = byId.get(agentId);
      if (stored === undefined) return;
      if (error === null) {
        delete stored.agent.offeringHostsError;
      } else {
        stored.agent.offeringHostsError = error;
      }
      stored.agent.updatedAt = nextTimestamp();
    },

    async clearOfferingStartError(agentId) {
      const stored = byId.get(agentId);
      if (stored === undefined) return false;
      const current = stored.agent.offeringStartError;
      if (current === undefined) return true;
      if (current === 'skill_install_failed' || current === 'skill_install_unsupported') {
        return false;
      }
      delete stored.agent.offeringStartError;
      stored.agent.updatedAt = nextTimestamp();
      return true;
    },

    async setOfferingStartError(agentId, error) {
      const stored = byId.get(agentId);
      if (stored === undefined) return;
      if (error === null) {
        delete stored.agent.offeringStartError;
      } else {
        stored.agent.offeringStartError = error;
      }
      stored.agent.updatedAt = nextTimestamp();
    },

    async putPolicyOverride(input) {
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        throw new Error('putPolicyOverride: invalid agent id');
      }
      const existing = policyOverridesByAgent.get(input.agentId);
      const now = nextTimestamp();
      const row = {
        rawYaml: input.rawYaml,
        createdBy: input.createdBy,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      policyOverridesByAgent.set(input.agentId, row);
      return { ...row };
    },
    // #201 — the presence read (the SQL store's `undefined`-when-absent
    // contract; malformed ids read as absent, like getConfig's guard).
    async getAgentStatus(id) {
      if (!AGENT_ID_PATTERN.test(id)) {
        return undefined;
      }
      const row = agentStatusById.get(id);
      return row === undefined ? undefined : { agentId: id, ...row };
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
  // #92 — the fake PVC registry the admin shared-volume registration check
  // GETs: keys are PVC names, values the `openshell.ai/sandbox-attachable`
  // label (true = attachable). Names absent from the map answer 404.
  pvcs?: Record<string, boolean>;
  // #92 r1 M3 — per-PVC admission overrides for the extended PvcSnapshot:
  // the workspace label, the accessModes and the agent label a name
  // answers with (defaults mirror composeAgentPvc's stamped labels).
  // null = the label is explicitly ABSENT (distinguishes it from the
  // stamped default); agentLabel null == undefined = not agent-owned.
  pvcMeta?: Record<
    string,
    { workspaceLabel?: string | null; accessModes?: string[]; agentLabel?: string | null }
  >;
  // #92 — makes the GET itself throw (the fail-closed 500 internal path).
  failGetPvc?: boolean;
  // #180 — when true, an agent-<uuid>-shaped name absent from `pvcs`
  // answers the exists:false snapshot (the start/recreate self-heal's
  // trigger); shared names keep today's absent → exists:false answer.
  // When false/absent, agent-shaped unknown names answer `exists: true`
  // — what keeps every pre-#180 start/recreate case green (no stray
  // provision call).
  missingAgentPvc?: boolean;
  // #401 — makes the start/create steps' Bound wait fail (the named
  // `volume_provision_failed` step path; the routes themselves never wait).
  failAwaitBound?: boolean;
}): AgentVolumes & {
  calls: Array<{ op: 'provision' | 'remove' | 'orphan'; volumeName: string; agentId?: string }>;
  // #180 — additive provision record beside `calls` (extending `calls`
  // itself would break the exact-`toEqual` assertions the create-path
  // tests pin): what the self-heal asked for, size included.
  provisionCalls: Array<{ agentId: string; volumeName: string; size?: string }>;
} {
  const calls: Array<{
    op: 'provision' | 'remove' | 'orphan';
    volumeName: string;
    agentId?: string;
  }> = [];
  // #92 — the fake PVC registry (attachability map); absent name = 404.
  const pvcs = opts?.pvcs ?? {};
  const pvcMeta = opts?.pvcMeta ?? {};
  // #180 — the additive provision record (see the return type above).
  const provisionCalls: Array<{ agentId: string; volumeName: string; size?: string }> = [];
  return {
    calls,
    provisionCalls,
    // #92 — the registration check (D3): existence + the admission shape
    // (r1 M3), binding deliberately unchecked. The defaults mirror what
    // composeAgentPvc stamps on an agent PVC; a test opts a claim out of
    // the agent label via pvcMeta.
    async getPvc(name) {
      if (opts?.failGetPvc) {
        throw new AgentVolumeError('pvc_lookup_failed', 'fake PVC lookup failure');
      }
      const attachable = pvcs[name];
      if (attachable === undefined) {
        // #180 — an agent-<uuid>-shaped name with no registry entry is an
        // agent claim: the pre-#180 fake answered exists:false and no
        // route ever read an agent's own claim, so the default here is
        // exists:true (no start/recreate case provisions spuriously);
        // `missingAgentPvc` opts the self-heal cases into the exists:false
        // trigger. A NON-agent-shaped absent name (a shared claim) keeps
        // today's exists:false — the #92/#214 registration semantics are
        // untouched.
        if (opts?.missingAgentPvc !== true && name.startsWith('agent-')) {
          return {
            exists: true,
            attachable: true,
            workspaceLabel: 'default',
            accessModes: ['ReadWriteMany'],
            agentLabel: name,
          };
        }
        return {
          exists: false,
          attachable: false,
          workspaceLabel: undefined,
          accessModes: [],
          agentLabel: undefined,
        };
      }
      const meta = pvcMeta[name];
      return {
        exists: true,
        attachable,
        workspaceLabel:
          meta?.workspaceLabel === null ? undefined : (meta?.workspaceLabel ?? 'default'),
        accessModes: meta?.accessModes ?? ['ReadWriteMany'],
        agentLabel: meta?.agentLabel === null ? undefined : meta?.agentLabel,
      };
    },
    async provision(input) {
      calls.push({ op: 'provision', volumeName: input.volumeName, agentId: input.agentId });
      provisionCalls.push({
        agentId: input.agentId,
        volumeName: input.volumeName,
        ...(input.size !== undefined ? { size: input.size } : {}),
      });
      if (opts?.failProvision) {
        throw new AgentVolumeError(
          opts.failProvisionCode ?? 'create_failed',
          'fake provision failure',
          opts.failProvisionStatus,
        );
      }
    },
    async awaitBound(_volumeName) {
      if (opts?.failAwaitBound) {
        throw new AgentVolumeError('bind_timeout', 'fake bind failure');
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

/** #94 — a `statusMap()` projection fixture: one sandbox entry per
 *  (agent, phase), keyed by sandbox name (what `runtime.statusMap` returns). */
export function agentStatusMap(
  entries: ReadonlyArray<{ agent: Agent; phase: SandboxSummary['phase'] }>,
): Map<string, SandboxSummary> {
  return new Map(
    entries.map(({ agent, phase }) => [
      agent.sandboxName,
      {
        id: `sbx-${agent.sandboxName}`,
        name: agent.sandboxName,
        workspace: 'default',
        phase,
        labels: { 'agents-jukebox.io/agent': agent.id, 'agents-jukebox.io/kind': 'agent' },
        resourceVersion: '1',
        serviceUrls: {},
        restartCount: 0,
      },
    ]),
  );
}

/** #372 — the lifecycle state that projects to a given wire status (the
 *  running-cap / list fixtures). `generation` defaults to the agent's own, so
 *  `running` projects `running` (applied >= generation). */
export function lifecycleStateFor(
  agent: Pick<Agent, 'id' | 'generation'>,
  status: AgentStatus,
): LifecycleState {
  switch (status) {
    case 'running':
      return {
        agentId: agent.id,
        desiredState: 'running',
        observedState: 'running',
        appliedGeneration: agent.generation,
        generation: agent.generation,
        attempts: 0,
        lastError: null,
        chatComposed: false,
        channelState: null,
        stopReason: null,
        idleStopAt: null,
        keepRunningUntil: null,
      };
    case 'starting':
      return {
        agentId: agent.id,
        desiredState: 'running',
        observedState: 'off',
        appliedGeneration: agent.generation,
        generation: agent.generation,
        attempts: 0,
        lastError: null,
        chatComposed: false,
        channelState: null,
        stopReason: null,
        idleStopAt: null,
        keepRunningUntil: null,
      };
    case 'stopping':
      return {
        agentId: agent.id,
        desiredState: 'stopped',
        observedState: 'running',
        appliedGeneration: agent.generation,
        generation: agent.generation,
        attempts: 0,
        lastError: null,
        chatComposed: false,
        channelState: null,
        stopReason: null,
        idleStopAt: null,
        keepRunningUntil: null,
      };
    case 'error':
      return {
        agentId: agent.id,
        desiredState: 'running',
        observedState: 'error',
        appliedGeneration: agent.generation,
        generation: agent.generation,
        attempts: 0,
        lastError: null,
        chatComposed: false,
        channelState: null,
        stopReason: null,
        idleStopAt: null,
        keepRunningUntil: null,
      };
    case 'off':
      return {
        agentId: agent.id,
        desiredState: 'stopped',
        observedState: 'off',
        appliedGeneration: agent.generation,
        generation: agent.generation,
        attempts: 0,
        lastError: null,
        chatComposed: false,
        channelState: null,
        stopReason: null,
        idleStopAt: null,
        keepRunningUntil: null,
      };
  }
}

/** #372 — a lifecycle-states map fixture (the `agentStatusMap` counterpart
 *  for the durable projection): one entry per (agent, projected status). */
export function agentLifecycleStates(
  entries: ReadonlyArray<{ agent: Pick<Agent, 'id' | 'generation'>; status?: AgentStatus }>,
): Map<string, LifecycleState> {
  return new Map(
    entries.map(({ agent, status }) => [agent.id, lifecycleStateFor(agent, status ?? 'off')]),
  );
}

/** #80/#372 fake `AgentRuntime` for route tests: records every call and
 *  returns fixed/configurable statuses without a gateway. Defaults project a
 *  quiescent 'off' agent everywhere so most route tests never need to
 *  configure it at all. The step ops (`start`/`stop`/`recreate`/`remove`)
 *  exist so a test can prove a ROUTE never calls them (#372: only the
 *  reconciler does). */
export function createFakeAgentRuntime(opts?: {
  statusOf?: AgentStatus;
  // #94 — a real projection map (keyed by sandbox name) so the app-proxy /
  // presence tests can arrange phases.
  statusMap?: Map<string, SandboxSummary>;
  // #372 — the durable projection fixture (the list/cap/quotas read path).
  lifecycleStates?: Map<string, LifecycleState>;
  statusOfThrows?: boolean;
  // #94 — the statusMap sweep itself fails (the apps-proxy/presence contract).
  statusMapThrows?: boolean;
  // #372 — the durable read fails (the list degrades, the cap 500s).
  lifecycleStatesThrows?: boolean;
  projectionThrows?: boolean;
  startStatus?: AgentStatus;
  stopStatus?: AgentStatus;
  recreateStatus?: AgentStatus;
  // #372 — `requestX` returning undefined = the agent row vanished (404).
  requestStartUndefined?: boolean;
  requestStopUndefined?: boolean;
  requestRecreateUndefined?: boolean;
  // #375 — the message wake: an undefined return (the row vanished), a
  // projected status, or a thrown AgentRuntimeError.
  requestWakeUndefined?: boolean;
  wakeStatus?: AgentStatus;
  /** #375 — the store's write outcome: false models the burst guard's no-op
   *  (the intent was already current), so the route must not mark `woke`. */
  wakeWrote?: boolean;
  /** #374 (fix r10) — a live reconciler lease on the row (the claimed stop). */
  wakeStopClaimed?: boolean;
  wakeThrows?: AgentRuntimeErrorCode;
  // #372 — the fake's `observe` answer (the reconciler's read).
  observeStatus?: AgentStatus;
  observeThrows?: boolean;
  discardState?: LifecycleState;
  failStart?: AgentRuntimeErrorCode;
  failStop?: AgentRuntimeErrorCode;
  failRecreate?: AgentRuntimeErrorCode;
  failRemove?: AgentRuntimeErrorCode;
  // #86 — the live network-policy apply fails with the named code (same
  // shape as failStart: the cause rides `err.cause` via failCause).
  failApplyNetworkPolicy?: AgentRuntimeErrorCode;
  // #80 round-1 sb-r1 L2 fix: the gateway-message-never-leaks test
  // (`agent-routes.test.ts`) asserted a sentinel never appeared in the
  // response body without ever injecting it anywhere, so it could not
  // fail. Carried as `cause` on the thrown `AgentRuntimeError`, the same
  // shape `mapError` (`runtime.ts`) produces for a real gateway error.
  failCause?: unknown;
  recreateAgent?: Agent;
  // #374 — the idle reads and the keep-running switch.
  idleClass?: 'chat' | 'terminal' | 'web';
  idleClassThrows?: boolean;
  readIdleHold?: Date;
  readIdleHoldThrows?: boolean;
  requestKeepRunningUndefined?: boolean;
  keepRunningUntilIso?: string | null;
}): AgentRuntime & {
  calls: Array<{
    op:
      | 'statusOf'
      | 'statusMap'
      | 'observe'
      | 'projectionOf'
      | 'lifecycleStates'
      | 'errorCodeOf'
      | 'requestStart'
      | 'requestWake'
      | 'requestStop'
      | 'requestRecreate'
      | 'discardLifecycleState'
      | 'restoreLifecycleState'
      | 'start'
      | 'stop'
      | 'recreate'
      | 'remove'
      | 'applyNetworkPolicy'
      | 'idleClass'
      | 'readIdleHold'
      | 'lifecycleStateOf'
      | 'requestKeepRunning';
    agentId?: string;
    // #86 — the composed rules the PUT live apply pushed (so a test can
    // pin them, not only the call's occurrence).
    rules?: readonly NetworkPolicyRule[];
    // #372 — the state a DELETE's failure path restored.
    state?: LifecycleState;
    // #374 — the keep-running write's effective minutes.
    minutes?: number;
  }>;
  // #94 — late statusMap injection for the usage/count tests.
  setStatusMap(next: Map<string, SandboxSummary>): void;
  // #372 — late lifecycle-state injection for the list/cap tests.
  setLifecycleStates(next: Map<string, LifecycleState>): void;
} {
  const calls: Array<{
    op:
      | 'statusOf'
      | 'statusMap'
      | 'observe'
      | 'projectionOf'
      | 'lifecycleStates'
      | 'errorCodeOf'
      | 'requestStart'
      | 'requestWake'
      | 'requestStop'
      | 'requestRecreate'
      | 'discardLifecycleState'
      | 'restoreLifecycleState'
      | 'start'
      | 'stop'
      | 'recreate'
      | 'remove'
      | 'applyNetworkPolicy'
      | 'idleClass'
      | 'readIdleHold'
      | 'lifecycleStateOf'
      | 'requestKeepRunning';
    agentId?: string;
    rules?: readonly NetworkPolicyRule[];
    state?: LifecycleState;
    minutes?: number;
  }> = [];
  // #94 — the CURRENT projection map, held locally so late injection works
  // even when the fake was built without opts.
  let currentStatusMap: Map<string, SandboxSummary> | undefined = opts?.statusMap;
  // #372 — the CURRENT durable-projection map (late injection, as above).
  let currentLifecycleStates: Map<string, LifecycleState> | undefined = opts?.lifecycleStates;
  // The synthetic state an unconfigured agent projects: the same five words
  // the old `statusOf` default produced.
  const syntheticState = (agentId: string): LifecycleState =>
    lifecycleStateFor({ id: agentId, generation: 1 }, opts?.statusOf ?? 'off');
  const stateFor = (agentId: string): LifecycleState =>
    currentLifecycleStates?.get(agentId) ?? syntheticState(agentId);
  const runtime: AgentRuntime & {
    calls: typeof calls;
    setStatusMap(next: Map<string, SandboxSummary>): void;
    setLifecycleStates(next: Map<string, LifecycleState>): void;
  } = {
    calls,
    // #94 — late statusMap injection for the usage/count tests (the map the
    // fake returns can be swapped after construction).
    setStatusMap(next: Map<string, SandboxSummary>): void {
      currentStatusMap = next;
    },
    // #372 — late lifecycle-state injection (the list/cap tests).
    setLifecycleStates(next: Map<string, LifecycleState>): void {
      currentLifecycleStates = next;
    },
    async statusOf(agent) {
      calls.push({ op: 'statusOf', agentId: agent.id });
      if (opts?.statusOfThrows) {
        throw new Error('fake statusOf failure');
      }
      return opts?.statusOf ?? 'off';
    },
    async statusMap() {
      calls.push({ op: 'statusMap' });
      if (opts?.statusMapThrows) {
        throw new Error('fake statusMap failure');
      }
      return currentStatusMap ?? new Map();
    },
    async observe(agent) {
      calls.push({ op: 'observe', agentId: agent.id });
      if (opts?.observeThrows) {
        throw new Error('fake observe failure');
      }
      return opts?.observeStatus ?? opts?.statusOf ?? 'off';
    },
    async projectionOf(agentId) {
      calls.push({ op: 'projectionOf', agentId });
      if (opts?.projectionThrows) {
        throw new Error('fake projectionOf failure');
      }
      return projectAgentStatus(stateFor(agentId));
    },
    async errorCodeOf(agentId) {
      calls.push({ op: 'errorCodeOf', agentId });
      return stateFor(agentId).lastError;
    },
    async lifecycleStates(agentIds) {
      calls.push({ op: 'lifecycleStates' });
      if (opts?.lifecycleStatesThrows) {
        throw new Error('fake lifecycleStates failure');
      }
      const out = new Map<string, LifecycleState>();
      for (const agentId of agentIds) {
        out.set(agentId, stateFor(agentId));
      }
      return out;
    },
    async requestStart(agent) {
      calls.push({ op: 'requestStart', agentId: agent.id });
      if (opts?.failStart !== undefined) {
        // The intent write is the only start the routes perform (#372); a
        // failed write is the same AgentRuntimeError the step would raise.
        throw new AgentRuntimeError(opts.failStart, opts.failCause);
      }
      if (opts?.requestStartUndefined) {
        return undefined;
      }
      return opts?.startStatus ?? 'starting';
    },
    async requestWake(agent) {
      calls.push({ op: 'requestWake', agentId: agent.id });
      if (opts?.wakeThrows !== undefined) {
        throw new AgentRuntimeError(opts.wakeThrows, opts.failCause);
      }
      if (opts?.requestWakeUndefined) {
        return undefined;
      }
      return {
        status: opts?.wakeStatus ?? 'starting',
        wrote: opts?.wakeWrote ?? true,
        stopClaimed: opts?.wakeStopClaimed ?? false,
      };
    },
    async requestStop(agent) {
      calls.push({ op: 'requestStop', agentId: agent.id });
      if (opts?.requestStopUndefined) {
        return undefined;
      }
      return opts?.stopStatus ?? 'stopping';
    },
    async requestRecreate(agent) {
      calls.push({ op: 'requestRecreate', agentId: agent.id });
      if (opts?.requestRecreateUndefined) {
        return undefined;
      }
      return {
        agent: opts?.recreateAgent ?? { ...agent, generation: agent.generation + 1 },
        status: opts?.recreateStatus ?? 'starting',
      };
    },
    async discardLifecycleState(agentId) {
      calls.push({ op: 'discardLifecycleState', agentId });
      return opts?.discardState ?? lifecycleStateFor({ id: agentId, generation: 1 }, 'running');
    },
    async restoreLifecycleState(state) {
      calls.push({ op: 'restoreLifecycleState', agentId: state.agentId, state });
    },
    async start(agent) {
      calls.push({ op: 'start', agentId: agent.id });
      if (opts?.failStart !== undefined) {
        throw new AgentRuntimeError(opts.failStart, opts.failCause);
      }
      return opts?.startStatus ?? 'starting';
    },
    async stop(agent) {
      calls.push({ op: 'stop', agentId: agent.id });
      if (opts?.failStop !== undefined) {
        throw new AgentRuntimeError(opts.failStop, opts.failCause);
      }
      return opts?.stopStatus ?? 'stopping';
    },
    async recreate(agent) {
      calls.push({ op: 'recreate', agentId: agent.id });
      if (opts?.failRecreate !== undefined) {
        throw new AgentRuntimeError(opts.failRecreate, opts.failCause);
      }
      return {
        agent: opts?.recreateAgent ?? { ...agent, generation: agent.generation + 1 },
        status: opts?.recreateStatus ?? 'starting',
      };
    },
    async remove(agent) {
      calls.push({ op: 'remove', agentId: agent.id });
      if (opts?.failRemove !== undefined) {
        throw new AgentRuntimeError(opts.failRemove, opts.failCause);
      }
    },
    // #86 — the live network-policy apply; records the composed rules so
    // the PUT live-apply tests can assert what the route applied.
    async applyNetworkPolicy(agent, rules) {
      calls.push({ op: 'applyNetworkPolicy', agentId: agent.id, rules });
      if (opts?.failApplyNetworkPolicy !== undefined) {
        throw new AgentRuntimeError(opts.failApplyNetworkPolicy, opts.failCause);
      }
    },
    // #373 — the reconciler's supervision methods. Routes never call them;
    // the fake only has to satisfy the type contract.
    async ensureSessionHost() {
      return true;
    },
    // #374 — the idle class / hold reads and the keep-running switch.
    async idleClass() {
      calls.push({ op: 'idleClass' });
      if (opts?.idleClassThrows === true) {
        throw new Error('fake idleClass failure');
      }
      return opts?.idleClass ?? 'chat';
    },
    async readIdleHold(agentId) {
      calls.push({ op: 'readIdleHold', agentId });
      if (opts?.readIdleHoldThrows === true) {
        throw new Error('fake readIdleHold failure');
      }
      return opts?.readIdleHold;
    },
    async lifecycleStateOf(agentId) {
      calls.push({ op: 'lifecycleStateOf', agentId });
      if (opts?.projectionThrows === true) {
        throw new Error('fake lifecycleStateOf failure');
      }
      return stateFor(agentId);
    },
    async requestKeepRunning(agent, minutes) {
      calls.push({ op: 'requestKeepRunning', agentId: agent.id, minutes });
      if (opts?.requestKeepRunningUndefined === true) {
        return undefined;
      }
      if (minutes === 0) {
        return null;
      }
      return opts?.keepRunningUntilIso ?? '2026-01-01T01:00:00.000Z';
    },
  };
  return runtime;
}

export async function seedAgentFixture(
  store: AgentStore,
  offering?: AgentOfferingRelease,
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
    ...(offering === undefined ? {} : { offering }),
  });
  await store.replaceShares(
    agentA.id,
    [
      { principalType: 'user', principal: SHARED_USER.sub },
      { principalType: 'group', principal: '/team-a' },
    ],
    OWNER.sub,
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
