// #87 test doubles for the credential relay (deliberately separate from
// `helpers/agents.ts`: #85 and #88 both edit that file, this one is
// credential-only). `createMemoryCredentialStore` mirrors the SQL
// semantics of `db/stores/agent-credential-store.ts` closely enough for
// route tests to run without a database; `createFakeCredentialGateway`
// records every facade call and optionally fails the named operation, so
// tests can assert on compensation ordering without a gateway.
import type { AgentCredential, Harness } from '@agents-jukebox/shared';
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';
import type { CredentialStore } from '../../credentials/store.js';
import type { AgentCredentialRefreshRow, AgentCredentialRowInput } from '../../db/index.js';
import type {
  DetachResult,
  ProfileDiagnostic,
  ProfileImportItem,
  ProfileImportResult,
  ProfileInit,
  ProfileLive,
  ProfileUpdateResult,
  ProviderInit,
} from '../../gateway/client.js';

interface StoredCredential {
  row: AgentCredential;
  providerName: string;
}

export interface MemoryCredentialStore extends CredentialStore {
  /** Test seam: the harness the SQL JOIN reads from the agent row. */
  setAgentHarness(agentId: string, harness: Harness): void;
}

export function createMemoryCredentialStore(): MemoryCredentialStore {
  // Keyed by agentId; per-agent insertion order mirrors ORDER BY created_at.
  const byAgent = new Map<string, StoredCredential[]>();
  const rowsOf = (agentId: string): StoredCredential[] => byAgent.get(agentId) ?? [];
  // #191 — the agent-row harness the SQL JOIN reads; unset = absent.
  const harnesses = new Map<string, Harness>();

  return {
    setAgentHarness(agentId: string, harness: Harness): void {
      harnesses.set(agentId, harness);
    },
    async insert(input: AgentCredentialRowInput): Promise<AgentCredential> {
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        throw new Error('AgentCredentialNameTakenError: invalid agent id');
      }
      const rows = rowsOf(input.agentId);
      if (rows.some((s) => s.row.name === input.name)) {
        // The route only discriminates by `err.name === 'AgentCredentialNameTakenError'`.
        const err = new Error(`an agent credential named ${input.name} already exists`);
        err.name = 'AgentCredentialNameTakenError';
        throw err;
      }
      if (rows.some((s) => s.providerName === input.providerName)) {
        // The `provider_name` unique is a generator bug (a uuid-derived
        // `aj-<uuid>` cannot collide in practice) — a plain 500.
        throw new Error('agent credential provider name already exists');
      }
      if (
        input.connectionId !== undefined &&
        input.connectionId !== null &&
        rows.some((s) => s.row.connectionId === input.connectionId)
      ) {
        // #455 — the `(agent_id, connection_id)` partial unique.
        const err = new Error(`connection ${input.connectionId} already linked`);
        err.name = 'AgentCredentialConnectionTakenError';
        throw err;
      }
      const row: AgentCredential = {
        id: input.id,
        name: input.name,
        envVar: input.envVar,
        hosts: [...input.hosts],
        createdAt: new Date().toISOString(),
        ...(input.connectionId !== undefined && input.connectionId !== null
          ? { connectionId: input.connectionId }
          : {}),
      };
      rows.push({ row, providerName: input.providerName });
      byAgent.set(input.agentId, rows);
      return { ...row, hosts: [...row.hosts] };
    },

    async insertWithinLimit(
      input: AgentCredentialRowInput,
      maxPerAgent: number,
    ): Promise<AgentCredential> {
      // #184 — the counted insert's SQL semantics, mirrored: count rows by
      // agentId, throw the name-discriminated error at/over the cap. max 0
      // is "never throws limit" for symmetry (the route never calls it
      // with 0 — it uses plain insert there).
      if (maxPerAgent >= 1 && rowsOf(input.agentId).length >= maxPerAgent) {
        const err = new Error(`an agent may have at most ${maxPerAgent} credentials`);
        err.name = 'AgentCredentialLimitError';
        throw err;
      }
      return this.insert(input);
    },

    async list(agentId: string): Promise<AgentCredential[]> {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      return rowsOf(agentId).map((s) => ({ ...s.row, hosts: [...s.row.hosts] }));
    },

    async get(agentId: string, credentialId: string): Promise<AgentCredential | undefined> {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const found = rowsOf(agentId).find((s) => s.row.id === credentialId);
      return found === undefined ? undefined : { ...found.row, hosts: [...found.row.hosts] };
    },

    async delete(agentId: string, credentialId: string): Promise<boolean> {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return false;
      }
      const rows = rowsOf(agentId);
      const idx = rows.findIndex((s) => s.row.id === credentialId);
      if (idx === -1) {
        return false;
      }
      rows.splice(idx, 1);
      return true;
    },

    async listProviderNames(agentId: string): Promise<string[]> {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      return rowsOf(agentId).map((s) => s.providerName);
    },

    async listForHarness(harness: Harness): Promise<AgentCredentialRefreshRow[]> {
      const out: AgentCredentialRefreshRow[] = [];
      for (const [agentId, rows] of byAgent) {
        if (harnesses.get(agentId) !== harness) {
          continue;
        }
        for (const stored of rows) {
          out.push({
            id: stored.row.id,
            agentId,
            name: stored.row.name,
            providerName: stored.providerName,
            hosts: [...stored.row.hosts],
            envVar: stored.row.envVar,
            harness,
          });
        }
      }
      return out;
    },
  };
}

export interface FakeCredentialGateway {
  importPlatformProfiles(items: ProfileImportItem[]): Promise<ProfileImportResult>;
  listPlatformProfiles(): Promise<ProfileLive[]>;
  // #342 r1 — the workspace-scoped provider INSTANCES (name → the profile id
  // its `type` names) plus the STORED credential key names `listProviders`
  // projects (#342 r4; values never exist in this fake — invariant 3).
  listProviders(): Promise<Array<{ name: string; type: string; credentialKeys: string[] }>>;
  updatePlatformProfile(
    id: string,
    profile: ProfileInit,
    resourceVersion: bigint,
  ): Promise<ProfileUpdateResult>;
  createProvider(init: ProviderInit): Promise<void>;
  deleteProvider(name: string): Promise<void>;
  deleteProviderProfile(id: string): Promise<void>;
  detachSandboxProvider(sandboxName: string, providerName: string): Promise<DetachResult>;
  calls: Array<
    | { op: 'importPlatformProfiles'; items: ProfileImportItem[] }
    | { op: 'listPlatformProfiles' }
    | { op: 'listProviders' }
    | { op: 'updatePlatformProfile'; id: string; profile: ProfileInit; resourceVersion: bigint }
    | { op: 'createProvider'; init: ProviderInit }
    | { op: 'deleteProvider'; name: string }
    | { op: 'deleteProviderProfile'; id: string }
    | { op: 'detachSandboxProvider'; sandboxName: string; providerName: string }
  >;
  /** Per-op projections: tests assert on
   *  `imports`/`updates`/`creates`/`providerDeletes`/`profileDeletes`/`detachCalls`
   *  instead of narrowing the discriminated union inline. */
  imports: ProfileImportItem[][];
  updates: Array<{ id: string; profile: ProfileInit; resourceVersion: bigint }>;
  creates: ProviderInit[];
  providerDeletes: string[];
  profileDeletes: string[];
  detachCalls: Array<{ sandboxName: string; providerName: string }>;
  /** #191 — the live platform-profile list `listPlatformProfiles` returns;
   *  tests seed it with `gateway.liveProfiles.push(...)`. */
  liveProfiles: ProfileLive[];
  /** #342 r1/r4 — the live provider INSTANCES `listProviders` returns;
   *  tests seed it with `gateway.providers.push(...)`. */
  providers: Array<{ name: string; type: string; credentialKeys: string[] }>;
}

export interface FakeCredentialGatewayOptions {
  failImport?: boolean;
  // A severity === 'error' diagnostic makes the route compensate exactly
  // like a throw (ADR-012 § Design 6 step 6) without a thrown error.
  importErrorDiagnostics?: boolean;
  failCreateProvider?: boolean;
  failDeleteProvider?: boolean;
  failDeleteProviderProfile?: boolean;
  failDetachSandboxProvider?: boolean;
  // #191 — the marker / refresh paths.
  failListPlatformProfiles?: boolean;
  // #342 r1 — the attach guard's live instance read.
  failListProviders?: boolean;
  /** #191 — a stale-RV / conflict style refusal: the RPC answers
   *  `updated`/`imported` false instead of throwing (optionally with one
   *  severity-"warning" diagnostic), the shape the refresh must classify as
   *  a failed row rather than a success. */
  platformProfileNotApplied?: { op: 'update' | 'import'; warningDiagnostic?: boolean };
}

function warningDiagnostic(profileId: string): ProfileDiagnostic {
  return {
    source: 'console',
    profileId,
    field: 'profile',
    message: 'fake warning diagnostic',
    severity: 'warning',
  };
}

/** Fake `CredentialGateway` for route tests: records every facade call in
 *  order and optionally fails the named operation (once or always), so
 *  tests can assert on the create/compensate/delete ordering without a
 *  cluster. Defaults return a clean import result. */
export function createFakeCredentialGateway(
  opts?: FakeCredentialGatewayOptions,
): FakeCredentialGateway {
  const calls: FakeCredentialGateway['calls'] = [];
  const imports: ProfileImportItem[][] = [];
  const updates: FakeCredentialGateway['updates'] = [];
  const liveProfiles: ProfileLive[] = [];
  const providers: Array<{ name: string; type: string; credentialKeys: string[] }> = [];
  const creates: ProviderInit[] = [];
  const providerDeletes: string[] = [];
  const profileDeletes: string[] = [];
  const detachCalls: FakeCredentialGateway['detachCalls'] = [];
  return {
    calls,
    imports,
    updates,
    creates,
    providerDeletes,
    profileDeletes,
    detachCalls,
    liveProfiles,
    providers,
    async importPlatformProfiles(items) {
      calls.push({ op: 'importPlatformProfiles', items });
      imports.push(items);
      if (opts?.failImport) {
        throw new Error('fake provider profile import failure');
      }
      if (opts?.importErrorDiagnostics) {
        return {
          diagnostics: [
            {
              source: 'console',
              profileId: items[0]?.profile.id ?? 'unknown',
              field: 'profile',
              message: 'fake import diagnostic',
              severity: 'error',
            },
          ],
          profiles: [],
          imported: false,
        };
      }
      if (opts?.platformProfileNotApplied?.op === 'import') {
        const profileId = items[0]?.profile.id ?? 'unknown';
        return {
          diagnostics: opts.platformProfileNotApplied.warningDiagnostic
            ? [warningDiagnostic(profileId)]
            : [],
          profiles: [],
          imported: false,
        };
      }
      return { diagnostics: [], profiles: [], imported: true };
    },
    async listPlatformProfiles() {
      calls.push({ op: 'listPlatformProfiles' });
      if (opts?.failListPlatformProfiles) {
        throw new Error('fake platform profile list failure');
      }
      return liveProfiles;
    },
    async listProviders() {
      calls.push({ op: 'listProviders' });
      if (opts?.failListProviders) {
        throw new Error('fake provider instance list failure');
      }
      return providers;
    },
    async updatePlatformProfile(id, profile, resourceVersion) {
      calls.push({ op: 'updatePlatformProfile', id, profile, resourceVersion });
      updates.push({ id, profile, resourceVersion });
      if (opts?.platformProfileNotApplied?.op === 'update') {
        return {
          diagnostics: opts.platformProfileNotApplied.warningDiagnostic
            ? [warningDiagnostic(id)]
            : [],
          updated: false,
        };
      }
      return { diagnostics: [], updated: true };
    },
    async createProvider(init) {
      calls.push({ op: 'createProvider', init });
      creates.push(init);
      if (opts?.failCreateProvider) {
        throw new Error('fake createProvider failure');
      }
    },
    async deleteProvider(name) {
      calls.push({ op: 'deleteProvider', name });
      providerDeletes.push(name);
      if (opts?.failDeleteProvider) {
        throw new Error('fake deleteProvider failure');
      }
    },
    async deleteProviderProfile(id) {
      calls.push({ op: 'deleteProviderProfile', id });
      profileDeletes.push(id);
      if (opts?.failDeleteProviderProfile) {
        throw new Error('fake deleteProviderProfile failure');
      }
    },
    async detachSandboxProvider(sandboxName, providerName) {
      calls.push({ op: 'detachSandboxProvider', sandboxName, providerName });
      detachCalls.push({ sandboxName, providerName });
      if (opts?.failDetachSandboxProvider) {
        throw new Error('fake detachSandboxProvider failure');
      }
      return { detached: true, receiptId: null };
    },
  };
}
