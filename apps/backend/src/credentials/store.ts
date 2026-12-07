// The credential API's view of the store (#87, ADR-012 § Design 5): bound
// to a Queryable in production (index.ts), an in-memory fake in route tests
// (`helpers/credentials.ts`). SQL functions over #85's `agent_credentials`
// table — the reference side of the relay, never a credential value
// (invariant 3). Shape of `agents/store.ts`: module-level interface, a
// `bind` factory delegating to the `db/stores/` SQL functions.

import {
  AGENT_ID_PATTERN,
  type AgentCredential,
  type Harness,
  NAME_PATTERN,
} from '@agents-jukebox/shared';

import type { TransactionalDb } from '../db/connection.js';
import {
  AgentCredentialNameTakenError,
  type AgentCredentialRefreshRow,
  type AgentCredentialRowInput,
  deleteAgentCredential,
  getAgentCredential,
  insertAgentCredential,
  insertAgentCredentialWithinLimit,
  listAgentCredentialProviderNames,
  listAgentCredentials,
  listAgentCredentialsWithHarness,
} from '../db/index.js';

// `agentId`/`name` validated against `AGENT_ID_PATTERN`/`NAME_PATTERN`
// before any query where the SQL would otherwise error.
export interface CredentialStore {
  insert(input: AgentCredentialRowInput): Promise<AgentCredential>; // AgentCredentialNameTakenError on 23505
  // #184 — the per-agent cap as a counted insert.
  // AgentCredentialLimitError when at/over the cap.
  insertWithinLimit(input: AgentCredentialRowInput, maxPerAgent: number): Promise<AgentCredential>;
  list(agentId: string): Promise<AgentCredential[]>; // ORDER BY created_at, name
  get(agentId: string, credentialId: string): Promise<AgentCredential | undefined>;
  delete(agentId: string, credentialId: string): Promise<boolean>;
  // TEST-ONLY since #177: production reads rows through `list` +
  // `credentialProviderName` (agents/runtime.ts) and never calls this
  // (the route/integration tests assert row presence through it);
  // deletion is #185-adjacent cleanup.
  listProviderNames(agentId: string): Promise<string[]>; // ORDER BY created_at
  // #191 — the credentials of one harness with the owning agent's harness
  // (the JOIN): the catalog-PUT refresh input. No value column exists.
  listForHarness(harness: Harness): Promise<AgentCredentialRefreshRow[]>;
}

// `TransactionalDb` (#184): the counted insert connects its own transaction
// client, so the bound db must expose `connect` (a Pool does; the SQL
// functions inside db/stores keep their narrower Queryable parameter).
export function bindCredentialStore(db: TransactionalDb): CredentialStore {
  return {
    insert: (input) => {
      if (!AGENT_ID_PATTERN.test(input.agentId) || !NAME_PATTERN.test(input.name)) {
        throw new AgentCredentialNameTakenError(input.name);
      }
      return insertAgentCredential(db, input);
    },
    insertWithinLimit: (input, maxPerAgent) => {
      if (!AGENT_ID_PATTERN.test(input.agentId) || !NAME_PATTERN.test(input.name)) {
        throw new AgentCredentialNameTakenError(input.name);
      }
      return insertAgentCredentialWithinLimit(db, input, maxPerAgent);
    },
    list: (agentId) => {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return Promise.resolve([]);
      }
      return listAgentCredentials(db, agentId);
    },
    get: (agentId, credentialId) => {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return Promise.resolve(undefined);
      }
      return getAgentCredential(db, agentId, credentialId);
    },
    delete: (agentId, credentialId) => {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return Promise.resolve(false);
      }
      return deleteAgentCredential(db, agentId, credentialId);
    },
    listProviderNames: (agentId) => {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return Promise.resolve([]);
      }
      return listAgentCredentialProviderNames(db, agentId);
    },
    listForHarness: (harness) => listAgentCredentialsWithHarness(db, harness),
  };
}

/** #177 — the relayed credentials' declared hosts for one agent, read
 *  through the same store the relay routes write. ONE derivation for the
 *  two wiring sites (the effective-policy report's `listCredentialHosts`
 *  in app.ts and index.ts's admin.policy block) so they cannot drift
 *  apart — the `deriveSharedProviderHosts` pattern
 *  (policy/network-ceiling.ts), homed here because network-ceiling.ts
 *  imports nothing from credentials/ by design. `AgentCredential`
 *  deliberately carries no providerName, and hosts are non-secret (the
 *  list route already returns them) — never a value (invariant 3). */
export function deriveCredentialHosts(store: {
  list(agentId: string): Promise<AgentCredential[]>;
}): (agentId: string) => Promise<readonly string[]> {
  return (agentId: string) => store.list(agentId).then((rows) => rows.flatMap((row) => row.hosts));
}

/** #342 — the relayed credentials' env-var NAMES for one agent, read
 *  through the same store the relay routes write. The
 *  `deriveCredentialHosts` shape (one derivation so app.ts cannot drift
 *  from the store the attachment guard must see); feeds the
 *  shared-provider attachment guard's `takenEnvVars` row source. Names
 *  only, never a value (invariant 3). */
export function deriveCredentialEnvVars(store: {
  list(agentId: string): Promise<AgentCredential[]>;
}): (agentId: string) => Promise<readonly { name: string; envVar: string }[]> {
  return (agentId: string) =>
    store.list(agentId).then((rows) => rows.map((row) => ({ name: row.name, envVar: row.envVar })));
}
