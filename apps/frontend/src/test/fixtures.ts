import type { StubReply } from '@agents-jukebox/client-logic/testing';
import type {
  AgentDetail,
  AgentPresence,
  AgentSummary,
  AuthInfoResponse,
  AvailableProviderProfile,
  CurrentUserResponse,
  HarnessCatalogEntry,
  KeptVolume,
  NetworkRequest,
  QuotasUsage,
  SharedProvider,
  SharedVolumeSummary,
  SharedVolumeWithUsage,
  UsageResponse,
  UsageRow,
} from '@agents-jukebox/shared';
import {
  AGENT_ID_PATTERN,
  agentSandboxName,
  DEFAULT_IDLE_STOP_MINUTES,
  DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
  DEFAULT_MAX_KEEP_RUNNING_MINUTES,
  HARNESS_NAMES,
  platformEnvConflicts,
} from '@agents-jukebox/shared';
import { vi } from 'vitest';
import type { AuthContextValue } from '../contexts/AuthContext';

export const ME_USER: CurrentUserResponse = {
  sub: 'user-1',
  username: 'alice',
  groups: ['/team-a'],
  roles: [],
  authMode: 'oauth',
  expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
};

export const ME_ADMIN: CurrentUserResponse = {
  ...ME_USER,
  sub: 'admin-1',
  username: 'carol',
  groups: ['/agents-jukebox-admins'],
  roles: ['admin'],
};

export const AUTH_INFO: AuthInfoResponse = { mode: 'oauth', oauthLoginUrl: '/api/auth/login' };

export function authenticatedApi(
  user: CurrentUserResponse = ME_USER,
  extra: Record<string, StubReply> = {},
): Record<string, StubReply> {
  return {
    'GET /api/health': { status: 200, body: { status: 'ok' } },
    'GET /api/auth/info': { status: 200, body: AUTH_INFO },
    'GET /api/auth/me': { status: 200, body: user },
    'GET /api/agents': { status: 200, body: { agents: [], total: 0, truncated: false } },
    // #94 — the Agents header (non-admin) reads the caller's quotas.
    'GET /api/quotas': { status: 200, body: makeQuotasUsage() },
    // #143 — every Agents-page test mounts the owner kept-volumes section.
    'GET /api/kept-volumes': { status: 200, body: { volumes: [] } },
    // #90 — the create modal fetches the enabled harness catalog on mount.
    'GET /api/harnesses': {
      status: 200,
      body: HARNESS_NAMES.map((key) => makeHarnessEntry({ key })),
    },
    ...extra,
  };
}

// #94 — one `GET /api/quotas` body for the Agents header and the
// Administration quota-section tests (the seeded singleton: 5 agents, 2
// running, 5 kept volumes, no usage yet).
export function makeQuotasUsage(over: Partial<QuotasUsage> = {}): QuotasUsage {
  return {
    maxAgentsPerUser: 5,
    maxRunningAgentsPerUser: 2,
    maxKeptVolumesPerUser: 5,
    // #374 — the migration-seeded idle periods and keep-running cap.
    idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES,
    idleStopTerminalMinutes: DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
    maxKeepRunningMinutes: DEFAULT_MAX_KEEP_RUNNING_MINUTES,
    ownedAgents: 0,
    runningAgents: 0,
    keptVolumes: 0,
    ...over,
  };
}

// #388 — one usage rollup row for the Administration Usage tests: a session
// row with deterministic token numbers (the section groups by day by default).
export function makeUsageRow(over: Partial<UsageRow> = {}): UsageRow {
  return {
    day: '2026-03-05',
    key: 'agent-1',
    source: 'session',
    model: 'model-a',
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    turns: 1,
    ...over,
  };
}

// #388 — one `GET /api/admin/usage` body: the default range, one session row
// and totals computed from the rows (overridable).
export function makeUsageResponse(over: Partial<UsageResponse> = {}): UsageResponse {
  const rows = over.rows ?? [makeUsageRow()];
  const totals = rows.reduce(
    (sum, row) => ({
      inputTokens: sum.inputTokens + row.inputTokens,
      outputTokens: sum.outputTokens + row.outputTokens,
      totalTokens: sum.totalTokens + row.totalTokens,
      turns: sum.turns + row.turns,
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
  );
  return {
    from: '2026-03-01',
    to: '2026-03-07',
    groupBy: 'day',
    rows,
    totals,
    ...over,
  };
}

// #143 — one ledger row for the kept-volumes section tests: a canonical
// `agent-<uuid>` PVC name and a fixed ISO stamp (deterministic order and a
// renderable date).
export function makeKeptVolume(over: Partial<KeptVolume> = {}): KeptVolume {
  return {
    pvcName: 'agent-22222222-2222-4222-8222-222222222222',
    agentId: '22222222-2222-4222-8222-222222222222',
    agentName: 'kept-demo',
    ownerSub: ME_USER.sub,
    keptAt: '2026-11-20T00:00:00.000Z',
    ...over,
  };
}

export function anonymousApi(extra: Record<string, StubReply> = {}): Record<string, StubReply> {
  return {
    'GET /api/health': { status: 200, body: { status: 'ok' } },
    'GET /api/auth/info': { status: 200, body: AUTH_INFO },
    'GET /api/auth/me': {
      status: 401,
      body: { error: { code: 'unauthenticated', message: 'sign-in required' } },
    },
    ...extra,
  };
}

export function makeAgent(over: Partial<AgentDetail> = {}): AgentDetail {
  const id = over.id ?? '11111111-1111-4111-8111-111111111111';
  return {
    id,
    name: 'demo',
    description: '',
    ownerSub: ME_USER.sub,
    harness: 'ompbox',
    storageMode: 'private',
    volumeName: 'agent-11111111-1111-4111-8111-111111111111',
    sharedVolumeName: null,
    generation: 1,
    // Most callers pass a canonical UUID, but some pre-#80 tests (e.g.
    // `agentStore.test.tsx`) use short synthetic ids like `'1'` — fall back
    // to a simple derived name rather than making every such test produce a
    // real UUID just to satisfy this invariant-checked helper.
    sandboxName: AGENT_ID_PATTERN.test(id) ? agentSandboxName(id) : `agent-${id}`,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    status: 'off',
    role: 'owner',
    shares: [],
    ...over,
  };
}

// #380 — an agent created from an offering with the recorded display labels
// (migration 037) and a chat primary interface.
export function makeOfferingAgent(over: Partial<AgentDetail> = {}): AgentDetail {
  return makeAgent({
    name: 'Paul',
    description: 'Coding Assistant',
    harness: 'ocbox',
    offering: {
      id: 'paul',
      version: '1.3.1',
      source: { source: 'unverified', sha256: 'a'.repeat(64) },
      image: `quay.io/example/ocbox:1@sha256:${'b'.repeat(64)}`,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      skillRevisions: [],
      runtime: {
        cpu: '1',
        memory: '2Gi',
        volumeSize: '5Gi',
        interface: { primary: 'chat', supported: ['chat', 'terminal'] },
      },
      policyBaseline: {
        version: 1,
        filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox'] },
        landlock: { compatibility: 'hard_requirement' },
        networkPolicies: {},
      },
      name: 'Paul',
      role: 'Coding Assistant',
    },
    ...over,
  });
}

// #90 — one harness catalog row for the Administration/create-modal tests:
// the enabled ccbox entry with the seeded pin and resources.
export function makeHarnessEntry(over: Partial<HarnessCatalogEntry> = {}): HarnessCatalogEntry {
  return {
    key: 'ccbox',
    displayName: null,
    image: `quay.io/example/ccbox:1@sha256:${'a'.repeat(64)}`,
    tag: '1',
    digest: 'a'.repeat(64),
    defaultCommand: [],
    cpu: '2',
    memory: '4Gi',
    volumeSize: null,
    enabled: true,
    profileTemplate: null,
    exposedPort: null,
    serviceName: null,
    interfaces: ['terminal'],
    sessionCommand: [],
    sessionResume: false,
    updatedBy: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  };
}

// #111 — one pending network-request row for the review-list tests. The
// flagged shape (blocked host) is the default so a test that forgets to
// assert the red label cannot silently pass an unflagged row. `makeAgent`
// needs no change: `pendingNetworkRequests` rides `Partial<AgentDetail>`.
export function makeNetworkRequest(over: Partial<NetworkRequest> = {}): NetworkRequest {
  return {
    chunkId: 'allow_github_com_443',
    ruleName: 'allow_github_com_443',
    endpoints: [{ host: 'github.com', port: 443 }],
    binary: '/usr/bin/gh',
    origin: 'denial',
    stage: 'draft',
    rationale: 'connection denied by the policy',
    securityNotes: '',
    validationResult: '',
    applicationError: '',
    hitCount: 3,
    firstSeen: '2026-11-01T00:00:00.000Z',
    lastSeen: '2026-11-01T12:00:00.000Z',
    blockedByPolicy: true,
    blockedHosts: ['github.com'],
    unsupportedHosts: [],
    unapprovableFields: [],
    ...over,
  };
}

// #92 — one registered shared provider for the Administration/attach tests:
// metadata only (invariant 3) — no `value`-shaped field may appear here.
export function makeSharedProvider(over: Partial<SharedProvider> = {}): SharedProvider {
  const envVar = over.envVar ?? 'ANTHROPIC_AUTH_TOKEN';
  return {
    providerName: 'm8-ccbox-claude-maas',
    displayName: 'Claude (MaaS)',
    harness: 'ccbox',
    hosts: ['maas.example.com'],
    envVar,
    // #342 — derived from the committed platform tables, like the backend;
    // an explicit override wins (a test forcing the warning off).
    platformEnvConflicts: platformEnvConflicts(envVar),
    createdBy: 'admin-1',
    createdAt: '2026-11-06T00:00:00.000Z',
    ...over,
    // #454 — after the spread so the optional override cannot widen the type.
    bindingRefs: over.bindingRefs ?? [],
    accessRule: over.accessRule ?? { kind: 'everyone' },
  };
}

export function makeSharedVolumeSummary(
  over: Partial<SharedVolumeSummary> = {},
): SharedVolumeSummary {
  return {
    pvcName: 'team-data',
    displayName: 'Team data',
    description: 'The team\u2019s shared dataset',
    ...over,
  };
}

export function makeSharedVolumeWithUsage(
  over: Partial<SharedVolumeWithUsage> = {},
): SharedVolumeWithUsage {
  return {
    ...makeSharedVolumeSummary(over),
    createdBy: 'admin-1',
    createdAt: '2026-11-06T00:00:00.000Z',
    // `over` re-applies last so an `attachedAgents` override wins.
    attachedAgents: 0,
    ...over,
  };
}

// #92 — one live gateway provider INSTANCE for the registration modal,
// joined to its platform profile (hosts and env-var NAMES only; a profile
// never carries a value). `providerName` is the instance name — the
// submitted registry key (the runbook's `github` from `github-https`).
export function makeAvailableProfile(
  over: Partial<AvailableProviderProfile> = {},
): AvailableProviderProfile {
  return {
    providerName: 'm8-ccbox-claude-maas',
    type: 'm8-ccbox-claude-maas',
    displayName: 'Claude (MaaS)',
    category: 'inference',
    hosts: ['maas.example.com'],
    envVars: ['ANTHROPIC_AUTH_TOKEN'],
    profileFound: true,
    registered: false,
    ...over,
  };
}

// #203 — one live presence row for the card-label and banner tests. The
// default is `blocked` with a kind + msg (the shape that exercises the
// most UI), so a test that forgets to assert cannot silently pass on an
// absent presence. `lastActivityAt` is a fixed ISO stamp, not `Date.now()`,
// so unseen-rule assertions stay deterministic.
export function makePresence(over: Partial<AgentPresence> = {}): AgentPresence {
  return {
    state: 'blocked',
    kind: 'permission',
    msg: 'Allow /usr/bin/curl?',
    lastActivityAt: '2026-11-09T00:00:00.000Z',
    ...over,
  };
}

export const AGENT_OWNED = makeAgent();

export const AGENT_SHARED = makeAgent({
  id: '22222222-2222-4222-8222-222222222222',
  name: 'team-bot',
  ownerSub: 'user-2',
  role: 'shared',
  shares: [
    {
      principalType: 'user',
      principal: ME_USER.sub,
      grantedBy: 'user-2',
      createdAt: '2026-10-23T00:00:00.000Z',
    },
  ],
});

export const AGENT_ADMIN_VIEW = makeAgent({
  id: '33333333-3333-4333-8333-333333333333',
  name: 'ops-agent',
  ownerSub: 'user-3',
  role: 'admin',
});

export function toSummary(a: AgentDetail): AgentSummary {
  const { shares, ...summary } = a;
  return summary;
}

export function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    status: 'authenticated',
    isLoading: false,
    isAuthenticated: true,
    user: ME_USER,
    isAdmin: false,
    hasRole: (role) => ME_USER.roles.includes(role),
    canLogin: true,
    notice: null,
    login: vi.fn(),
    logout: vi.fn(async () => {}),
    clearNotice: vi.fn(),
    recordStoreUrl: undefined,
    ...overrides,
  };
}
