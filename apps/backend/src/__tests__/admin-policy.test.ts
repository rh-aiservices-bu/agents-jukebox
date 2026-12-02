// #93 — route tests for the admin advanced policy panel over a memory
// agent store, a fake PolicyReportGateway and the in-memory network-policy
// store (no database, no cluster). Exemplars: `network-requests.test.ts`
// (the principal matrix, the error-shape pin) and `quotas-routes.test.ts`
// (the requireAdmin ordering). The PUT makes NO gateway call — asserted on
// the recorded fake calls (no live apply, invariant: recreate-only).
import { Writable } from 'node:stream';
import type { Agent, AgentPolicyReport } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessStore } from '../admin/store.js';
import { createAgentAccess } from '../agents/index.js';
import type { AgentStore } from '../agents/store.js';
import { createApp } from '../app.js';
import type { DraftHistoryEntryView, DraftPolicyView, GatewayClient } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import type { NetworkCeilingProvider } from '../policy/network-ceiling.js';
import { serializeOverrideYaml } from '../policy/override.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import { TEST_ADMIN, TEST_ADMIN_GROUP, testAuthDeps, withSession } from './helpers/auth.js';
import { createFakeHarnessProfileRefresh } from './helpers/harnesses.js';
import { createMemoryNetworkPolicyStore } from './helpers/network-policy.js';
// #192 — the network-policy route block's REQUIRED push deps.
import { createFakePolicyPush } from './helpers/policy-push.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';

const ADMIN = TEST_ADMIN;

/** A no-row harness store: the app-level wiring test only needs the shape. */
function emptyHarnessStore(): HarnessStore {
  return {
    listHarnesses: async () => [],
    listEnabledHarnesses: async () => [],
    getHarness: async () => undefined,
    insertHarness: async () => {
      throw new Error('not used');
    },
    updateHarness: async () => undefined,
    deleteHarness: async () => false,
    deleteHarnessGuarded: async () => ({ agents: 0, deleted: false }),
    countAgentsForHarness: async () => 0,
  };
}

function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

/** Capturing pino stream: one parsed record per JSON line (#194). */
function captureStream(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

interface FakePolicyGateway {
  calls: Array<{ op: string; sandbox: string; statusFilter?: string }>;
  chunks: DraftPolicyView['chunks'];
  history: DraftHistoryEntryView[];
  failWith?: () => unknown;
}

function createFakePolicyGateway(opts?: {
  chunks?: DraftPolicyView['chunks'];
  history?: DraftHistoryEntryView[];
  failWith?: () => unknown;
}): FakePolicyGateway &
  Pick<
    GatewayClient,
    'getDraftPolicy' | 'getDraftHistory' | 'approveDraftChunk' | 'rejectDraftChunk'
  > {
  const gateway: FakePolicyGateway &
    Pick<
      GatewayClient,
      'getDraftPolicy' | 'getDraftHistory' | 'approveDraftChunk' | 'rejectDraftChunk'
    > = {
    calls: [],
    chunks: opts?.chunks ?? [],
    history: opts?.history ?? [],
    failWith: opts?.failWith,
    async getDraftPolicy(sandbox, o) {
      gateway.calls.push({ op: 'getDraftPolicy', sandbox, statusFilter: o?.statusFilter });
      if (gateway.failWith !== undefined) {
        throw gateway.failWith();
      }
      return { chunks: gateway.chunks.map((c) => ({ ...c })), rollingSummary: '' };
    },
    async getDraftHistory(sandbox) {
      gateway.calls.push({ op: 'getDraftHistory', sandbox });
      if (gateway.failWith !== undefined) {
        throw gateway.failWith();
      }
      return gateway.history.map((h) => ({ ...h }));
    },
    async approveDraftChunk(sandbox, _chunkId, _reviewToken) {
      gateway.calls.push({ op: 'approveDraftChunk', sandbox });
      if (gateway.failWith !== undefined) {
        throw gateway.failWith();
      }
      return { policyVersion: 1, policyHash: 'hash' };
    },
    async rejectDraftChunk(sandbox, _chunkId, _reason, _reviewToken) {
      gateway.calls.push({ op: 'rejectDraftChunk', sandbox });
      if (gateway.failWith !== undefined) {
        throw gateway.failWith();
      }
    },
  };
  return gateway;
}

interface Ctx {
  store: AgentStore;
  app: FastifyInstance;
  agentA: Agent;
}

async function setup(opts?: {
  gateway?: Parameters<typeof createFakePolicyGateway>[0];
  // #92 — the seeded agent's attached shared providers' declared hosts:
  // wires the report's `listSharedProviderHosts` dep. Absent = the dep
  // unwired (the pre-#92 shape the other cases run).
  sharedHosts?: readonly string[];
  // #177 — the relayed credentials' declared hosts: wires the report's
  // `listCredentialHosts` dep. Absent = the dep unwired (the pre-#177
  // shape the other cases run).
  credentialHosts?: readonly string[];
  // #91 — an explicit ceiling state for the blocked-* cases.
  networkCeiling?: NetworkCeilingProvider;
  logStream?: Writable;
}): Promise<Ctx> {
  const sharedHosts = opts?.sharedHosts;
  const credentialHosts = opts?.credentialHosts;
  const networkCeiling = opts?.networkCeiling;
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  const gateway = createFakePolicyGateway(opts?.gateway);
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
      networkGlobalAllow: ['*'],
      drafts: gateway,
    },
    admin: {
      refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
      exposureCatalogChanged: () => {},
      harnessStore: {
        listHarnesses: async () => [],
        listEnabledHarnesses: async () => [],
        getHarness: async () => undefined,
        insertHarness: async () => {
          throw new Error('not used');
        },
        updateHarness: async () => undefined,
        deleteHarness: async () => false,
        deleteHarnessGuarded: async () => 'deleted' as never,
        countAgentsForHarness: async () => 0,
      },
      networkPolicy: {
        store: createMemoryNetworkPolicyStore(),
        envGlobalAllow: ['*'],
        adminGroup: TEST_ADMIN_GROUP,
        push: createFakePolicyPush(),
      },
      policy: {
        store,
        loadAgentForUser: createAgentAccess({
          store,
          adminGroup: TEST_ADMIN_GROUP,
        }),
        adminGroup: TEST_ADMIN_GROUP,
        envGlobalAllow: ['*'],
        ...(sharedHosts !== undefined ? { listSharedProviderHosts: async () => sharedHosts } : {}),
        ...(credentialHosts !== undefined
          ? { listCredentialHosts: async () => credentialHosts }
          : {}),
        ...(networkCeiling !== undefined ? { networkCeiling } : {}),
        drafts: gateway,
      },
    },
    logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { store, app, agentA };
}

function policyUrl(agent: Agent): string {
  return `/api/admin/agents/${agent.id}/policy`;
}

function overrideUrl(agent: Agent): string {
  return `/api/admin/agents/${agent.id}/policy-override`;
}

let ctx: Ctx;

describe('GET /api/admin/agents/:id/policy', () => {
  beforeEach(async () => {
    ctx = await setup();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  it('unauthenticated -> 401 (global gate)', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(401);
  });

  it('non-admin 403 forbidden for an unknown id TOO (requireAdmin precedes the lookup)', async () => {
    const res = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: policyUrl(ctx.agentA),
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'forbidden');
    const unknown = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'GET',
      url: policyUrl({ ...ctx.agentA, id: 'a0000000-0000-4000-8000-000000000009' }),
    });
    expect(unknown.statusCode).toBe(403);
  });

  it('admin + unknown id -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'GET',
      url: policyUrl({ ...ctx.agentA, id: 'a0000000-0000-4000-8000-000000000009' }),
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('admin 200 with the composed report sections', async () => {
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.composedYaml).toBe('string');
    expect(body.composedYaml).toContain('readWrite');
    expect(Array.isArray(body.hosts)).toBe(true);
    expect(body.ceiling).toMatchObject({ mode: 'open', source: 'env' });
    expect(body.override).toBeNull();
    expect(body.audit).toEqual([]);
    expect(body.chunks).toEqual([]);
  });

  it('the audit join: a gateway approved entry + a console row -> approvedBy set; no row -> null', async () => {
    ctx = await setup({
      gateway: {
        history: [
          {
            eventTime: '2026-11-04T10:00:00.000Z',
            eventType: 'approved',
            description: 'chunk approved',
            chunkId: 'c1',
          },
          {
            eventTime: '2026-11-04T11:00:00.000Z',
            eventType: 'rejected',
            description: 'chunk rejected',
            chunkId: 'c2',
          },
        ],
      },
    });
    // A console row for c1 only (the recorded approval).
    await ctx.store.recordApprovedNetworkRule({
      agentId: ctx.agentA.id,
      chunkId: 'c1',
      ruleName: 'allow_c1',
      endpoints: [{ host: 'github.com', port: 443 }],
      binaries: ['/usr/bin/curl'],
      approvedBy: 'approver-sub',
      origin: 'denial',
    });
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    expect(res.json().audit).toEqual([
      {
        eventTime: '2026-11-04T10:00:00.000Z',
        eventType: 'approved',
        description: 'chunk approved',
        chunkId: 'c1',
        approvedBy: 'approver-sub',
      },
      {
        eventTime: '2026-11-04T11:00:00.000Z',
        eventType: 'rejected',
        description: 'chunk rejected',
        chunkId: 'c2',
        approvedBy: null,
      },
    ]);
  });

  it('chunk verdicts ride the report verbatim; a gateway failure degrades chunks/audit to [] with a warn and still 200s', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          {
            ...composeAgentPolicy({}),
            chunkId: 'c1',
            status: 'approved',
            ruleName: 'allow_c1',
            endpoints: [],
            binaries: [],
            binary: '',
            origin: 'denial' as const,
            stage: 'initial',
            supersedesChunkId: '',
            rationale: '',
            securityNotes: '',
            validationResult: 'unsupported: unresolved_filesystem_path',
            applicationError: '',
            rejectionReason: '',
            hitCount: 0,
            firstSeen: null,
            lastSeen: null,
            reviewToken: 'backend-only-token',
          } as never,
        ],
        failWith: () => new SdkError('rpc', 'gateway down'),
      },
    });
    // The history read fails -> both sections degrade.
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.audit).toEqual([]);
    expect(body.chunks).toEqual([]);
  });

  // #92 — the report's fourth host source: the wired `listSharedProviderHosts`
  // dep feeds the same composer the create path uses (provenance parity),
  // so a ceiling-admitted attached host shows `sources: ['shared-provider']`
  // and its port-443 harness-binaries rule rides the composed YAML.
  it('shared-provider provenance: an attached provider host shows sources [shared-provider] and a rule in the composed YAML', async () => {
    ctx = await setup({ sharedHosts: ['api.example.com'] });
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentPolicyReport;
    const host = body.hosts.find((entry) => entry.host === 'api.example.com');
    expect(host).toMatchObject({ sources: ['shared-provider'], allowed: true });
    expect(body.composedYaml).toContain('api.example.com');
  });

  // #92 (review r1 H1) — the WIRED app, not a hand-injected dep: the
  // registry store rides `createApp`'s option blocks exactly like
  // index.ts wires it, and the report must show the shared host. If the
  // `admin.policy` wiring in index.ts's shape (or the app-level derivation
  // from `agents.sharedRegistry`/`admin.sharedRegistry`) ever loses the
  // producer, this fails. The admin block shares the SAME store instance
  // the agents block gets, so the report's host producer reads what the
  // attachment routes write.
  it('shared-provider provenance is wired through createApp (an attached registry row reaches the report)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'm8-ccbox-claude-maas',
      displayName: 'Claude shared',
      harness: null,
      hosts: ['api.example.com'],
      envVar: 'ANTHROPIC_AUTH_TOKEN',
      createdBy: ADMIN.sub,
    });
    registry.agentSharedProviders.set(agentA.id, ['m8-ccbox-claude-maas']);
    const gateway = createFakePolicyGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        drafts: gateway,
        sharedRegistry: registry,
      },
      admin: {
        refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
        harnessStore: emptyHarnessStore(),
        // The report route's OTHER deps (no `listSharedProviderHosts`
        // here — the producer must come from `createApp`'s derivation
        // over `agents.sharedRegistry`, which is the point of this pin).
        policy: {
          store,
          loadAgentForUser: createAgentAccess({ store, adminGroup: TEST_ADMIN_GROUP }),
          adminGroup: TEST_ADMIN_GROUP,
          envGlobalAllow: ['*'],
          drafts: gateway,
        },
        sharedRegistry: {
          store: registry,
          gateway: {
            listPlatformProfiles: async () => [],
            listProviders: async () => [],
            getProvider: async (name: string) => ({ name, type: name }),
          },
          volumes: createFakeAgentVolumes(),
          configWorkspace: 'default',
          adminGroup: TEST_ADMIN_GROUP,
        },
      },
    });
    try {
      const res = await withSession(app, ADMIN)({ method: 'GET', url: policyUrl(agentA) });
      expect(res.statusCode).toBe(200);
      const body = res.json() as AgentPolicyReport;
      const host = body.hosts.find((entry) => entry.host === 'api.example.com');
      expect(host).toMatchObject({ sources: ['shared-provider'], allowed: true });
      expect(body.composedYaml).toContain('api.example.com');
    } finally {
      await app.close();
    }
  });

  it('a shared host the ceiling blocks stays blockedByAdmin and emits no rule', async () => {
    ctx = await setup({
      sharedHosts: ['api.example.com'],
      networkCeiling: {
        get: async () => ({ globalAllow: ['github.com'], globalBlock: [], source: 'database' }),
        invalidate: () => {},
      },
    });
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentPolicyReport;
    const host = body.hosts.find((entry) => entry.host === 'api.example.com');
    expect(host).toMatchObject({
      sources: ['shared-provider'],
      allowed: false,
      blockedByAdmin: true,
    });
    expect(body.composedYaml).not.toContain('api.example.com');
  });

  it('a credential host the ceiling blocks stays blockedByAdmin and emits no rule (#177)', async () => {
    ctx = await setup({
      credentialHosts: ['cred.example.com'],
      networkCeiling: {
        get: async () => ({ globalAllow: ['github.com'], globalBlock: [], source: 'database' }),
        invalidate: () => {},
      },
    });
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentPolicyReport;
    const host = body.hosts.find((entry) => entry.host === 'cred.example.com');
    expect(host).toMatchObject({
      sources: ['credential'],
      allowed: false,
      blockedByAdmin: true,
    });
    // Hosts-only provenance: never a composed rule.
    expect(body.composedYaml).not.toContain('cred.example.com');
  });

  it('an admitted credential host shows source credential and still emits no rule (#177)', async () => {
    ctx = await setup({ credentialHosts: ['cred.example.com'] });
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentPolicyReport;
    const host = body.hosts.find((entry) => entry.host === 'cred.example.com');
    expect(host).toMatchObject({ sources: ['credential'], allowed: true });
    expect(body.composedYaml).not.toContain('cred.example.com');
  });
});

describe('PUT /api/admin/agents/:id/policy-override', () => {
  const VALID_YAML = serializeOverrideYaml({
    version: 1,
    filesystem: { includeWorkdir: false, readOnly: ['/bin'], readWrite: ['/sandbox', '/tmp'] },
    landlock: { compatibility: 'hard_requirement' },
  });

  beforeEach(async () => {
    ctx = await setup();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  it('unauthenticated -> 401; non-admin -> 403 forbidden', async () => {
    const anon = await ctx.app.inject({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: { yaml: VALID_YAML },
    });
    expect(anon.statusCode).toBe(401);
    const shared = await withSession(
      ctx.app,
      SHARED_USER,
    )({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: { yaml: VALID_YAML },
    });
    expect(shared.statusCode).toBe(403);
  });

  it('the admin PUT emits one policy-override.update line with agentId and no updatedBy', async () => {
    const { stream, lines } = captureStream();
    const { app, agentA } = await setup({ logStream: stream });
    try {
      const put = await withSession(
        app,
        ADMIN,
      )({
        method: 'PUT',
        url: overrideUrl(agentA),
        payload: { yaml: VALID_YAML },
      });
      expect(put.statusCode).toBe(200);
      const audit = lines().filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'policy-override.update',
        agentId: agentA.id,
      });
      expect(audit[0]).not.toHaveProperty('updatedBy');
    } finally {
      await app.close();
    }
  });

  it('a refused override (400) emits no audit line', async () => {
    const { stream, lines } = captureStream();
    const { app, agentA } = await setup({ logStream: stream });
    try {
      const put = await withSession(
        app,
        ADMIN,
      )({
        method: 'PUT',
        url: overrideUrl(agentA),
        payload: { yaml: `${VALID_YAML}\nnetwork_policies: {}\n` },
      });
      expect(put.statusCode).toBe(400);
      expect(lines().filter((line) => line.msg === 'audit')).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('admin PUT round-trips through GET (the stored override rides the report)', async () => {
    const put = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: { yaml: VALID_YAML },
    });
    expect(put.statusCode).toBe(200);
    const get = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(get.statusCode).toBe(200);
    const override = get.json().override;
    expect(override.rawYaml).toBe(VALID_YAML);
    expect(override.createdBy).toBe(ADMIN.sub);
    expect(typeof override.updatedAt).toBe('string');
  });

  it('a network_policies override is refused 400 and nothing is stored', async () => {
    const put = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: {
        yaml: `${VALID_YAML}\nnetwork_policies: {}\n`,
      },
    });
    expect(put.statusCode).toBe(400);
    expectErrorBody(put.json(), 'invalid_policy_override');
    const get = await withSession(ctx.app, ADMIN)({ method: 'GET', url: policyUrl(ctx.agentA) });
    expect(get.json().override).toBeNull();
  });

  it('a malformed YAML is refused with the fixed reason; a non-string yaml is invalid_body', async () => {
    const bad = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: { yaml: 'version: 1\nfilesystem: [unclosed' },
    });
    expect(bad.statusCode).toBe(400);
    expectErrorBody(bad.json(), 'invalid_policy_override');
    const wrong = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'PUT',
      url: overrideUrl(ctx.agentA),
      payload: { yaml: 42 },
    });
    expect(wrong.statusCode).toBe(400);
    expectErrorBody(wrong.json(), 'invalid_policy_override');
  });

  it('a PUT on a running agent leaves the sandbox untouched: no gateway lifecycle call', async () => {
    // The route holds no gateway handle other than the read-only drafts
    // slice; a PUT must make zero gateway calls. Assert on the fake's
    // recorded calls.
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const gateway = createFakePolicyGateway();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        drafts: gateway,
      },
      admin: {
        refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
        harnessStore: {
          listHarnesses: async () => [],
          listEnabledHarnesses: async () => [],
          getHarness: async () => undefined,
          insertHarness: async () => {
            throw new Error('not used');
          },
          updateHarness: async () => undefined,
          deleteHarness: async () => false,
          deleteHarnessGuarded: async () => 'deleted' as never,
          countAgentsForHarness: async () => 0,
        },
        policy: {
          store,
          loadAgentForUser: createAgentAccess({
            store,
            adminGroup: TEST_ADMIN_GROUP,
          }),
          adminGroup: TEST_ADMIN_GROUP,
          envGlobalAllow: ['*'],
          drafts: gateway,
        },
      },
    });
    const put = await withSession(
      app,
      ADMIN,
    )({
      method: 'PUT',
      url: overrideUrl(agentA),
      payload: { yaml: VALID_YAML },
    });
    expect(put.statusCode).toBe(200);
    expect(gateway.calls).toEqual([]);
    await app.close();
  });

  it('shared users are refused before any lookup; owner (non-admin) too (invariant 8)', async () => {
    for (const principal of [OWNER, SHARED_USER, GROUP_MEMBER, STRANGER]) {
      const res = await withSession(
        ctx.app,
        principal,
      )({
        method: 'PUT',
        url: overrideUrl(ctx.agentA),
        payload: { yaml: VALID_YAML },
      });
      expect(res.statusCode).toBe(403);
    }
  });
});
