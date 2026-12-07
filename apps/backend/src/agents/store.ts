import type {
  Agent,
  AgentConfig,
  AgentShare,
  ApprovedNetworkRule,
  KeptVolume,
  UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';
import type { TransactionalDb } from '../db/connection.js';
import {
  type AgentPatch,
  type AgentPrincipal,
  type AgentWithShares,
  type ApprovedRuleRowDetail,
  type ApprovedRuleRowInput,
  bumpAgentConfigVersion,
  bumpAgentGeneration,
  type CreateAgentInput,
  clearAgentOfferingStartErrorUnlessSkillGated,
  countAgentsByOwner,
  countAllAgents,
  countKeptVolumes,
  countVisibleAgents,
  createAgent,
  createAgentWithinLimit,
  createAgentWithSharedVolume,
  deleteAgent,
  deleteApprovedNetworkRules,
  deleteKeptVolume,
  getAgentConfig,
  getAgentStatus,
  getAgentWithShares,
  getKeptVolume,
  getPolicyOverride,
  listAgentsByOwner,
  listAllAgents,
  listAllKeptVolumes,
  listApprovedNetworkRules,
  listApprovedRuleAudit,
  listApprovedRuleRows,
  listKeptVolumes,
  listOwnedAgents,
  listVisibleAgents,
  markAgentConfigApplied,
  type PolicyOverrideRow,
  putPolicyOverride,
  type RecordKeptVolumeInput,
  recordApprovedNetworkRule,
  recordKeptVolume,
  replaceAgentConfig,
  replaceShares,
  type ShareGrant,
  setAgentOfferingAllowedHosts,
  setAgentOfferingAttachFailure,
  setAgentOfferingHostsError,
  setAgentOfferingPendingOpenings,
  setAgentOfferingStartError,
  stampAgentUpdatedAt,
  updateAgent,
} from '../db/index.js';
import type { MarkConfigAppliedResult } from '../db/stores/agent-config-store.js';
import type { AgentStatusRow } from '../db/stores/agent-status-store.js';

// The agent API's view of the store (#78): bound to a Queryable in
// production (index.ts), an in-memory fake in route tests.
export interface AgentStore {
  listVisibleAgents(principal: AgentPrincipal, limit?: number): Promise<Agent[]>;
  listAllAgents(limit?: number): Promise<Agent[]>;
  // #183 — the paired untruncated counts for the list envelope's `total`;
  // the SAME visibility predicate as the list methods above.
  countVisibleAgents(principal: AgentPrincipal): Promise<number>;
  countAllAgents(): Promise<number>;
  // #195 — one owner's rows for the admin `?owner=<sub>` filter and its
  // paired count: the SAME predicate as each other.
  listAgentsByOwner(ownerSub: string, limit?: number): Promise<Agent[]>;
  countAgentsByOwner(ownerSub: string): Promise<number>;
  // #94 — one owner's rows (the running-cap count and the GET /api/quotas
  // usage): ownership, not the caller's visibility set.
  listOwnedAgents(ownerSub: string): Promise<Agent[]>;
  getAgentWithShares(id: string): Promise<AgentWithShares | undefined>;
  createAgent(input: CreateAgentInput): Promise<Agent>;
  // #139: the row-locked, capped create path — only called when a cap
  // applies (non-admin, cap > 0).
  createAgentWithinLimit(input: CreateAgentInput, maxOwnedAgents: number): Promise<Agent>;
  // #92 r1 M6: the shared-mode create locks the registry row FOR SHARE for
  // the insert's duration (the same guarantee the capped path's in-line
  // FOR SHARE read gives); a private-mode create is the plain INSERT.
  // Throws SharedVolumeRegistryMissingError when the row vanished.
  createAgentWithSharedVolume(input: CreateAgentInput): Promise<Agent>;
  // #133 — owner-scoped writes: the expected owner (`lookup.agent.ownerSub`)
  // is required, so a caller cannot forget it. A row whose owner_sub no
  // longer matches answers the same 404 as a vanished row.
  updateAgent(id: string, patch: AgentPatch, ownerSub: string): Promise<Agent | undefined>;
  // #80 D6: recreate's generation bump.
  bumpGeneration(id: string): Promise<Agent | undefined>;
  deleteAgent(id: string, ownerSub: string): Promise<boolean>;
  // #143 — the kept-volume ledger. The preflight count and the post-orphan
  // insert live inside the DELETE handler's lock; the list/purge routes read
  // the same six methods. No FK ties a row to the agent it describes.
  // `excludePvcName` is the DELETE preflight's own-agent exemption: the row a
  // failed attempt wrote for this agent's PVC must not wedge its retry.
  countKeptVolumes(ownerSub: string, excludePvcName?: string): Promise<number>;
  recordKeptVolume(input: RecordKeptVolumeInput): Promise<void>;
  listKeptVolumes(ownerSub: string, limit: number): Promise<KeptVolume[]>;
  listAllKeptVolumes(limit: number): Promise<KeptVolume[]>;
  getKeptVolume(pvcName: string): Promise<KeptVolume | undefined>;
  deleteKeptVolume(pvcName: string): Promise<boolean>;
  // #224 — the lifecycle-attempt stamp (start/stop/recreate/delete, success and
  // failure); undefined = no such row (the caller never creates one).
  stampUpdatedAt(id: string): Promise<Agent | undefined>;
  replaceShares(
    agentId: string,
    grants: readonly ShareGrant[],
    grantedBy: string,
    ownerSub: string,
  ): Promise<AgentShare[]>;
  // #85: one row per agent; a missing row reads as the empty config (version 0).
  getConfig(id: string): Promise<AgentConfig>;
  replaceConfig(id: string, input: UpdateAgentConfigRequest): Promise<AgentConfig | undefined>;
  // #201 — the agent's `agent_status` row (the presence tiers), or
  // `undefined` when none is stored (no presence data). Read-only on the
  // facade: the collector writes through the db-store functions directly.
  getAgentStatus(id: string): Promise<AgentStatusRow | undefined>;
  // The #87 credential routes and the PUT-config failure paths call this; always bumps.
  bumpConfigVersion(id: string): Promise<AgentConfig | undefined>;
  // #86/#88's composer calls this after a successful gateway create; #85 ships it unwired.
  // #169: stamps only the version the caller composed — {applied:false} = the
  // stored version moved, nothing written.
  markConfigApplied(
    id: string,
    generation: number,
    composedVersion: number,
  ): Promise<MarkConfigAppliedResult | undefined>;
  // #111 — the approved pending-rule rows: read at the three composition
  // sites (create compose, effective-policy report, PUT live apply) and
  // written after the gateway confirms an approval. Approvals are NOT an
  // agent_config write — no bumpConfigVersion call is added.
  listApprovedNetworkRules(agentId: string): Promise<ApprovedNetworkRule[]>;
  recordApprovedNetworkRule(input: ApprovedRuleRowInput): Promise<void>;
  // #193 — the chunk-scoped row read (the show route renders it) and the
  // revoke's delete (every chunk row for one host:port). The composer keeps
  // reading the merged view above; recomposition after the revoke is the
  // unchanged `listApprovedNetworkRules` path.
  listApprovedRuleRows(agentId: string): Promise<ApprovedRuleRowDetail[]>;
  deleteApprovedNetworkRules(agentId: string, host: string, port: number): Promise<number>;
  // #93 — the approved-rule audit rows (the panel's WHO half): one entry
  // per approval, oldest first. Read-only; no gateway involvement.
  listApprovedRuleAudit(
    agentId: string,
  ): Promise<Array<{ chunkId: string; ruleName: string; approvedBy: string; approvedAt: string }>>;
  // #93 — the per-agent policy override (one row or none), read by the
  // admin panel and by the create compose; written by the PUT-override
  // route. Applies at the NEXT recreate only — never a live apply.
  getPolicyOverride(agentId: string): Promise<PolicyOverrideRow | undefined>;
  // #367 — the offering provisioning state surfaces: the hosts the ceiling
  // refused (pending network openings; never composed) and the last
  // auto-start failure code (cleared on the next successful start).
  setOfferingPendingOpenings(agentId: string, hosts: readonly string[]): Promise<void>;
  setOfferingAttachFailure(
    agentId: string,
    failure: { code: string; providers: string[] } | null,
  ): Promise<void>;
  setOfferingAllowedHosts(agentId: string, hosts: readonly string[]): Promise<void>;
  setOfferingHostsError(agentId: string, error: string | null): Promise<void>;
  setOfferingStartError(agentId: string, error: string | null): Promise<void>;
  /** #368 r3 — confirmation-only clear: returns false (and clears nothing)
   *  when the recorded failure is a skill delivery error. */
  clearOfferingStartError(agentId: string): Promise<boolean>;
  putPolicyOverride(input: {
    agentId: string;
    rawYaml: string;
    createdBy: string;
  }): Promise<PolicyOverrideRow>;
}

export function bindAgentStore(db: TransactionalDb): AgentStore {
  return {
    listVisibleAgents: (principal, limit) => listVisibleAgents(db, principal, limit),
    listAllAgents: (limit) => listAllAgents(db, limit),
    countVisibleAgents: (principal) => countVisibleAgents(db, principal),
    countAllAgents: () => countAllAgents(db),
    listAgentsByOwner: (ownerSub, limit) => listAgentsByOwner(db, ownerSub, limit),
    countAgentsByOwner: (ownerSub) => countAgentsByOwner(db, ownerSub),
    listOwnedAgents: (ownerSub) => listOwnedAgents(db, ownerSub),
    getAgentWithShares: (id) => getAgentWithShares(db, id),
    createAgent: (input) => createAgent(db, input),
    createAgentWithinLimit: (input, maxOwnedAgents) =>
      createAgentWithinLimit(db, input, maxOwnedAgents),
    createAgentWithSharedVolume: (input) => createAgentWithSharedVolume(db, input),
    updateAgent: (id, patch, ownerSub) => updateAgent(db, id, patch, ownerSub),
    bumpGeneration: (id) => bumpAgentGeneration(db, id),
    deleteAgent: (id, ownerSub) => deleteAgent(db, id, ownerSub),
    countKeptVolumes: (ownerSub, excludePvcName) => countKeptVolumes(db, ownerSub, excludePvcName),
    recordKeptVolume: (input) => recordKeptVolume(db, input),
    listKeptVolumes: (ownerSub, limit) => listKeptVolumes(db, ownerSub, limit),
    listAllKeptVolumes: (limit) => listAllKeptVolumes(db, limit),
    getKeptVolume: (pvcName) => getKeptVolume(db, pvcName),
    deleteKeptVolume: (pvcName) => deleteKeptVolume(db, pvcName),
    stampUpdatedAt: (id) => stampAgentUpdatedAt(db, id),
    replaceShares: (agentId, grants, grantedBy, ownerSub) =>
      replaceShares(db, agentId, grants, grantedBy, ownerSub),
    getConfig: (id) => getAgentConfig(db, id),
    replaceConfig: (id, input) => replaceAgentConfig(db, id, input),
    // #201 — the presence tier read (the collector writes through the
    // db-store functions directly).
    getAgentStatus: (id) => getAgentStatus(db, id),
    bumpConfigVersion: (id) => bumpAgentConfigVersion(db, id),
    markConfigApplied: (id, generation, composedVersion) =>
      markAgentConfigApplied(db, id, generation, composedVersion),
    listApprovedNetworkRules: (agentId) => listApprovedNetworkRules(db, agentId),
    recordApprovedNetworkRule: (input) => recordApprovedNetworkRule(db, input),
    listApprovedRuleRows: (agentId) => listApprovedRuleRows(db, agentId),
    deleteApprovedNetworkRules: (agentId, host, port) =>
      deleteApprovedNetworkRules(db, agentId, host, port),
    listApprovedRuleAudit: (agentId) => listApprovedRuleAudit(db, agentId),
    getPolicyOverride: (agentId) => getPolicyOverride(db, agentId),
    putPolicyOverride: (input) => putPolicyOverride(db, input),
    setOfferingPendingOpenings: (agentId, hosts) =>
      setAgentOfferingPendingOpenings(db, agentId, hosts),
    setOfferingAttachFailure: (agentId, failure) =>
      setAgentOfferingAttachFailure(db, agentId, failure),
    setOfferingAllowedHosts: (agentId, hosts) => setAgentOfferingAllowedHosts(db, agentId, hosts),
    setOfferingHostsError: (agentId, error) => setAgentOfferingHostsError(db, agentId, error),
    setOfferingStartError: (agentId, error) => setAgentOfferingStartError(db, agentId, error),
    clearOfferingStartError: (agentId) => clearAgentOfferingStartErrorUnlessSkillGated(db, agentId),
  };
}
