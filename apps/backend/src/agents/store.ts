import type { Agent, AgentShare } from '@agents-jukebox/shared';
import type { Queryable } from '../db/connection.js';
import {
  type AgentPatch,
  type AgentPrincipal,
  type AgentWithShares,
  type CreateAgentInput,
  createAgent,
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
  updateAgent(id: string, patch: AgentPatch): Promise<Agent | undefined>;
  deleteAgent(id: string): Promise<boolean>;
  replaceShares(
    agentId: string,
    grants: readonly ShareGrant[],
    grantedBy: string,
  ): Promise<AgentShare[]>;
}

export function bindAgentStore(db: Queryable): AgentStore {
  return {
    listVisibleAgents: (principal) => listVisibleAgents(db, principal),
    listAllAgents: () => listAllAgents(db),
    getAgentWithShares: (id) => getAgentWithShares(db, id),
    createAgent: (input) => createAgent(db, input),
    updateAgent: (id, patch) => updateAgent(db, id, patch),
    deleteAgent: (id) => deleteAgent(db, id),
    replaceShares: (agentId, grants, grantedBy) => replaceShares(db, agentId, grants, grantedBy),
  };
}
