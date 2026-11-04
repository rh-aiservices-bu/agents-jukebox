import type {
  Agent,
  AgentConfig,
  AgentShare,
  ApprovedNetworkRule,
  UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';

import type { TransactionalDb } from '../db/connection.js';
import {
  type AgentPatch,
  type AgentPrincipal,
  type AgentWithShares,
  type ApprovedRuleRowInput,
  bumpAgentConfigVersion,
  bumpAgentGeneration,
  type CreateAgentInput,
  createAgent,
  createAgentWithinLimit,
  deleteAgent,
  getAgentConfig,
  getAgentWithShares,
  listAllAgents,
  listApprovedNetworkRules,
  listOwnedAgents,
  listVisibleAgents,
  markAgentConfigApplied,
  recordApprovedNetworkRule,
  replaceAgentConfig,
  replaceShares,
  type ShareGrant,
  updateAgent,
} from '../db/index.js';

// The agent API's view of the store (#78): bound to a Queryable in
// production (index.ts), an in-memory fake in route tests.
export interface AgentStore {
  listVisibleAgents(principal: AgentPrincipal): Promise<Agent[]>;
  listAllAgents(): Promise<Agent[]>;
  // #94 — one owner's rows (the running-cap count and the GET /api/quotas
  // usage): ownership, not the caller's visibility set.
  listOwnedAgents(ownerSub: string): Promise<Agent[]>;
  getAgentWithShares(id: string): Promise<AgentWithShares | undefined>;
  createAgent(input: CreateAgentInput): Promise<Agent>;
  // #139: the row-locked, capped create path — only called when a cap
  // applies (non-admin, cap > 0).
  createAgentWithinLimit(input: CreateAgentInput, maxOwnedAgents: number): Promise<Agent>;
  updateAgent(id: string, patch: AgentPatch): Promise<Agent | undefined>;
  // #80 D6: recreate's generation bump.
  bumpGeneration(id: string): Promise<Agent | undefined>;
  deleteAgent(id: string): Promise<boolean>;
  replaceShares(
    agentId: string,
    grants: readonly ShareGrant[],
    grantedBy: string,
  ): Promise<AgentShare[]>;
  // #85: one row per agent; a missing row reads as the empty config (version 0).
  getConfig(id: string): Promise<AgentConfig>;
  replaceConfig(id: string, input: UpdateAgentConfigRequest): Promise<AgentConfig | undefined>;
  // The #87 credential routes and the PUT-config failure paths call this; always bumps.
  bumpConfigVersion(id: string): Promise<AgentConfig | undefined>;
  // #86/#88's composer calls this after a successful gateway create; #85 ships it unwired.
  markConfigApplied(id: string, generation: number): Promise<AgentConfig | undefined>;
  // #111 — the approved pending-rule rows: read at the three composition
  // sites (create compose, effective-policy report, PUT live apply) and
  // written after the gateway confirms an approval. Approvals are NOT an
  // agent_config write — no bumpConfigVersion call is added.
  listApprovedNetworkRules(agentId: string): Promise<ApprovedNetworkRule[]>;
  recordApprovedNetworkRule(input: ApprovedRuleRowInput): Promise<void>;
}

export function bindAgentStore(db: TransactionalDb): AgentStore {
  return {
    listVisibleAgents: (principal) => listVisibleAgents(db, principal),
    listAllAgents: () => listAllAgents(db),
    listOwnedAgents: (ownerSub) => listOwnedAgents(db, ownerSub),
    getAgentWithShares: (id) => getAgentWithShares(db, id),
    createAgent: (input) => createAgent(db, input),
    createAgentWithinLimit: (input, maxOwnedAgents) =>
      createAgentWithinLimit(db, input, maxOwnedAgents),
    updateAgent: (id, patch) => updateAgent(db, id, patch),
    bumpGeneration: (id) => bumpAgentGeneration(db, id),
    deleteAgent: (id) => deleteAgent(db, id),
    replaceShares: (agentId, grants, grantedBy) => replaceShares(db, agentId, grants, grantedBy),
    getConfig: (id) => getAgentConfig(db, id),
    replaceConfig: (id, input) => replaceAgentConfig(db, id, input),
    bumpConfigVersion: (id) => bumpAgentConfigVersion(db, id),
    markConfigApplied: (id, generation) => markAgentConfigApplied(db, id, generation),
    listApprovedNetworkRules: (agentId) => listApprovedNetworkRules(db, agentId),
    recordApprovedNetworkRule: (input) => recordApprovedNetworkRule(db, input),
  };
}
