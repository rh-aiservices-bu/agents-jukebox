import type { Agent, AgentShare } from '@agents-jukebox/shared';
import type { TransactionalDb } from '../db/connection.js';
import {
  type AgentPatch,
  type AgentPrincipal,
  type AgentWithShares,
  bumpAgentGeneration,
  type CreateAgentInput,
  createAgent,
  createAgentWithinLimit,
  deleteAgent,
  getAgentWithShares,
  listAllAgents,
  listVisibleAgents,
  replaceShares,
  type ShareGrant,
  updateAgent,
} from '../db/index.js';

// The agent API's view of the store (#78): bound to a Queryable in
// production (index.ts), an in-memory fake in route tests.
export interface AgentStore {
  listVisibleAgents(principal: AgentPrincipal): Promise<Agent[]>;
  listAllAgents(): Promise<Agent[]>;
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
}

export function bindAgentStore(db: TransactionalDb): AgentStore {
  return {
    listVisibleAgents: (principal) => listVisibleAgents(db, principal),
    listAllAgents: () => listAllAgents(db),
    getAgentWithShares: (id) => getAgentWithShares(db, id),
    createAgent: (input) => createAgent(db, input),
    createAgentWithinLimit: (input, maxOwnedAgents) =>
      createAgentWithinLimit(db, input, maxOwnedAgents),
    updateAgent: (id, patch) => updateAgent(db, id, patch),
    bumpGeneration: (id) => bumpAgentGeneration(db, id),
    deleteAgent: (id) => deleteAgent(db, id),
    replaceShares: (agentId, grants, grantedBy) => replaceShares(db, agentId, grants, grantedBy),
  };
}
