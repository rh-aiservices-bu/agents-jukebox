// #367 (M25 item 25.4) — POST /api/agents/from-offering and
// GET /api/agents/:id/setup. Route-level: idempotency (replay/conflict),
// validation refusals, the setup names-only read, authorization, the audit
// line, and the ceiling refusing an opening (never a silent grant).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { agentSandboxName, type Offering } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { AgentVolumeError } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { SandboxSummary } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import { createOfferings, type Offerings } from '../offerings/index.js';
import {
  applyTaskInputs,
  type ProvisionRequestStore,
  provisionRequestHash,
  TaskInputError,
} from '../offerings/provision.js';
import { DEFAULT_OFFERINGS_CONFIG } from '../offerings/types.js';
import { createChannelRegistry, createSessionBus } from '../sessions/index.js';
import {
  agentLifecycleStates,
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  type MemoryAgentStore,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
} from './helpers/agents.js';
import { sessionHeaders, TEST_ADMIN, type TestAuthDeps, testAuthDeps } from './helpers/auth.js';
import { createFakeCredentialGateway, createMemoryCredentialStore } from './helpers/credentials.js';
import { deferred } from './helpers/deferred.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';
import { createMemoryQuotasStore } from './helpers/quotas.js';
import { createMemorySessions } from './helpers/sessions.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';

const DOCUMENT = readFileSync(
  new URL('./fixtures/offerings/coding-assistant/agent.yaml', import.meta.url),
  'utf8',
);

// #382 — the shipped in-repository example, validated and provisioned as the
// user's file would be (no fetch, no cluster).
const DATA_ANALYSIS_DOCUMENT = readFileSync(
  new URL('../../../../examples/offerings/data-analysis/agent.yaml', import.meta.url),
  'utf8',
);
const DATA_ANALYSIS_OFFERING = parse(DATA_ANALYSIS_DOCUMENT) as Offering;

function memoryRequests(): ProvisionRequestStore {
  const rows = new Map<
    string,
    {
      requestHash: string;
      state: 'pending' | 'created' | 'failed';
      agentId: string | null;
      intendedAgentId: string | null;
      updatedAt: string;
      insertedAt: string;
      holder: string;
    }
  >();
  const key = (owner: string, id: string): string => `${owner}\u0000${id}`;
  return {
    async get(ownerSub, idempotencyKey) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      return row === undefined
        ? undefined
        : {
            requestHash: row.requestHash,
            state: row.state,
            agentId: row.agentId,
            intendedAgentId: row.intendedAgentId,
            updatedAt: row.updatedAt,
          };
    },
    async insert(ownerSub, idempotencyKey, requestHash, holder) {
      const existing = rows.get(key(ownerSub, idempotencyKey));
      if (existing !== undefined) {
        return {
          row: {
            requestHash: existing.requestHash,
            state: existing.state,
            agentId: existing.agentId,
            intendedAgentId: existing.intendedAgentId,
            updatedAt: existing.updatedAt,
          },
          inserted: false,
        };
      }
      const insertedAt = new Date().toISOString();
      rows.set(key(ownerSub, idempotencyKey), {
        requestHash,
        state: 'pending',
        agentId: null,
        intendedAgentId: null,
        updatedAt: insertedAt,
        insertedAt,
        holder,
      });
      return {
        row: {
          requestHash,
          state: 'pending',
          agentId: null,
          intendedAgentId: null,
          updatedAt: insertedAt,
        },
        inserted: true,
      };
    },
    async recordAgent(ownerSub, idempotencyKey, agentId, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row !== undefined && row.holder === holder) {
        row.agentId = agentId;
        row.state = 'created';
        row.updatedAt = new Date().toISOString();
        return true;
      }
      return false;
    },
    async markFailed(ownerSub, idempotencyKey, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row !== undefined && row.holder === holder && row.agentId === null) {
        row.state = 'failed';
        return true;
      }
      return false;
    },
    async takeOverFailed(ownerSub, idempotencyKey, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row?.state !== 'failed') {
        return false;
      }
      row.state = 'pending';
      row.holder = holder;
      row.updatedAt = new Date().toISOString();
      return true;
    },
    async touch(ownerSub, idempotencyKey, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row !== undefined && row.state === 'pending' && row.holder === holder) {
        row.updatedAt = new Date().toISOString();
      }
    },
    async recordIntendedAgent(ownerSub, idempotencyKey, agentId, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row !== undefined && row.holder === holder) {
        row.intendedAgentId = agentId;
        return true;
      }
      return false;
    },
    async rollbackClaim(ownerSub, idempotencyKey, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (row !== undefined && row.holder === holder && row.state === 'pending') {
        row.state = 'failed';
        row.updatedAt = new Date().toISOString();
        return true;
      }
      return false;
    },
    async holdsAttempt(ownerSub, idempotencyKey, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      return (
        row !== undefined &&
        row.holder === holder &&
        (row.state === 'pending' || row.state === 'failed')
      );
    },
    async takeOverStale(ownerSub, idempotencyKey, staleBefore, holder) {
      const row = rows.get(key(ownerSub, idempotencyKey));
      if (
        row === undefined ||
        row.state !== 'pending' ||
        new Date(row.updatedAt).getTime() >= staleBefore.getTime()
      ) {
        return false;
      }
      row.holder = holder;
      row.updatedAt = new Date().toISOString();
      return true;
    },
  };
}

function provisioningOfferings(): Offerings {
  return createOfferings({
    ...DEFAULT_OFFERINGS_CONFIG,
    approvedRegistries: DEFAULT_OFFERINGS_CONFIG.approvedRegistries,
  });
}

interface Ctx {
  app: FastifyInstance;
  store: MemoryAgentStore;
  volumes: ReturnType<typeof createFakeAgentVolumes>;
  runtime: ReturnType<typeof createFakeAgentRuntime>;
  registry: ReturnType<typeof createMemorySharedRegistryStore>;
  requests: ProvisionRequestStore;
  /** #369 — the stored first tasks, keyed by agent id. */
  firstTasks: Map<string, { text: string; createdBy: string }>;
  log: string[];
}

const OFFERING_DOCKUMENT = DOCUMENT.replace(
  '  defaults:\n    allowedHosts: []',
  '  defaults:\n    allowedHosts:\n      - allowed.example',
);

async function buildApp(deps: {
  store: MemoryAgentStore;
  volumes: ReturnType<typeof createFakeAgentVolumes>;
  runtime: ReturnType<typeof createFakeAgentRuntime>;
  registry: ReturnType<typeof createMemorySharedRegistryStore>;
  requests: ProvisionRequestStore;
  /** #369 — a memory first-task store; absent = one is provided. */
  firstTasks?: Map<string, { text: string; createdBy: string }>;
  networkGlobalAllow?: readonly string[];
  provisionPollMs?: number;
  provisionLeaseMs?: number;
  provisionHeartbeatMs?: number;
  quotas?: ReturnType<typeof createMemoryQuotasStore>;
  auth?: TestAuthDeps;
  credentials?: {
    store: ReturnType<typeof createMemoryCredentialStore>;
    gateway: ReturnType<typeof createFakeCredentialGateway>;
  };
  harnessStore?: ReturnType<typeof createMemoryHarnessStore>;
  /** #368 r4 — confirmations; absent = the fixture offering's skills are
   *  already confirmed (the pre-#368 readiness expectations). */
  skillInstalls?: {
    listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  };
  lines: string[];
}): Promise<FastifyInstance> {
  const firstTaskRows = deps.firstTasks ?? new Map<string, { text: string; createdBy: string }>();
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      deps.lines.push(String(chunk));
      callback();
    },
  });
  return createApp({
    auth: deps.auth ?? (await testAuthDeps()),
    agents: {
      store: deps.store,
      volumes: deps.volumes,
      limits: NO_AGENT_LIMIT,
      runtime: deps.runtime,
      ...(deps.quotas !== undefined ? { quotas: deps.quotas } : {}),
      ...(deps.credentials !== undefined
        ? {
            credentials: {
              store: deps.credentials.store,
              gateway: deps.credentials.gateway,
              credentialMaxPerAgent: 20,
            },
          }
        : {}),
      harnessStore: deps.harnessStore ?? createMemoryHarnessStore(),
      sharedRegistry: deps.registry,
      networkGlobalAllow: deps.networkGlobalAllow ?? ['*'],
      skillInstalls:
        deps.skillInstalls ??
        ({
          async listConfirmed() {
            // The fixture offering's two skills at their pinned revisions.
            return new Map([
              ['code-troubleshooting', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66'],
              ['code-review', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66'],
            ]);
          },
        } satisfies {
          listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
        }),
      provisioning: {
        offerings: provisioningOfferings(),
        requests: deps.requests,
        firstTasks: {
          async record(agentId, text, createdBy) {
            if (!firstTaskRows.has(agentId)) firstTaskRows.set(agentId, { text, createdBy });
          },
        },
        ...(deps.provisionPollMs !== undefined ? { provisionPollMs: deps.provisionPollMs } : {}),
        ...(deps.provisionLeaseMs !== undefined ? { provisionLeaseMs: deps.provisionLeaseMs } : {}),
        ...(deps.provisionHeartbeatMs !== undefined
          ? { provisionHeartbeatMs: deps.provisionHeartbeatMs }
          : {}),
      },
    },
    logger: buildLoggerOptions('info', stream),
  });
}

async function setup(opts?: {
  networkGlobalAllow?: string[];
  modelEnvVar?: string;
  failStart?: 'agent_runtime_failed';
}): Promise<Ctx> {
  const store = createMemoryAgentStore({ knownOwners: [OWNER.sub] });
  const volumes = createFakeAgentVolumes();
  const runtime = createFakeAgentRuntime({
    startStatus: 'running',
    statusOf: 'running',
    ...(opts?.failStart !== undefined ? { failStart: opts.failStart } : {}),
  });
  const registry = createMemorySharedRegistryStore();
  // The fixture's two organization bindings, resolved by registered name.
  for (const [name, envVar] of [
    ['org-model-default', opts?.modelEnvVar ?? 'ORG_MODEL_KEY'],
    ['org-gitlab', 'ORG_GITLAB_TOKEN'],
  ] as const) {
    await registry.insertSharedProvider({
      providerName: name,
      displayName: name,
      harness: null,
      hosts: [],
      envVar,
      createdBy: 'admin',
    });
  }
  const requests = memoryRequests();
  const firstTasks = new Map<string, { text: string; createdBy: string }>();
  const lines: string[] = [];
  const app = await buildApp({
    store,
    volumes,
    runtime,
    registry,
    requests,
    firstTasks,
    ...(opts?.networkGlobalAllow !== undefined
      ? { networkGlobalAllow: opts.networkGlobalAllow }
      : {}),
    lines,
  });
  return { app, store, volumes, runtime, registry, requests, firstTasks, log: lines };
}

async function releaseFromFixture(document = OFFERING_DOCKUMENT) {
  const resolved = await provisioningOfferings().resolveOffering({ document });
  return {
    ...resolved.provenance,
    runtime: {
      cpu: resolved.offering.runtime.cpu,
      memory: resolved.offering.runtime.memory,
      volumeSize: resolved.offering.runtime.volumeSize,
      interface: resolved.offering.runtime.interface,
    },
    policyBaseline: resolved.offering.openshell.policy,
    connections: resolved.offering.configuration.connections,
  };
}

function body(name: string, key: string): Record<string, unknown> {
  return {
    offering: { document: OFFERING_DOCKUMENT },
    name,
    inputs: { repositoryUrl: 'https://github.com/example/repo' },
    idempotencyKey: key,
  };
}

describe('#367 provisioning and setup', () => {
  let ctx: Ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  function post(user = OWNER): Promise<{ statusCode: number; json: () => unknown }> {
    const headers = sessionHeaders(ctx.app, user);
    return ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: body('paul-agent', 'idem-key-0001'),
    });
  }

  it('happy: 201, release recorded, providers attached, started once, one audit line', async () => {
    const res = await post();
    expect(res.statusCode).toBe(201);
    const payload = res.json() as {
      agent: { id: string; name: string; offering: { id: string; version: string } };
      setup: { ready: boolean; missing: unknown[] };
    };
    expect(payload.agent.name).toBe('paul-agent');
    expect(payload.agent.offering).toEqual({ id: 'paul', version: '1.3.1' });
    expect(payload.setup).toEqual({ ready: true, missing: [] });
    const created = await ctx.store.getAgentWithShares(payload.agent.id);
    expect(created?.agent.offering?.image).toContain('@sha256:');
    expect(created?.agent.offering?.source).toMatchObject({ source: 'unverified' });
    // #380 — the home card's recorded labels; the response projection stays
    // identity-only (asserted above).
    expect(created?.agent.offering).toMatchObject({
      id: 'paul',
      version: '1.3.1',
      name: 'Paul',
      role: 'Coding Assistant',
    });
    expect(ctx.registry.agentSharedProviders.get(payload.agent.id)?.sort()).toEqual([
      'org-gitlab',
      'org-model-default',
    ]);
    expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
    expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
    const audits = ctx.log.filter((line) => line.includes('"event":"agent.provision"'));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain('"offeringId":"paul"');
    expect(audits[0]).toContain('"outcome":"provisioned"');
    // No document content or task input reaches the log.
    expect(ctx.log.join('\n')).not.toContain('repositoryUrl');
  });

  it('creates the data-analysis example offering from its file', async () => {
    const confirmations = new Map(
      DATA_ANALYSIS_OFFERING.contents.skills.map(
        (skill) => [skill.id, skill.source.revision] as const,
      ),
    );
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      firstTasks: new Map<string, { text: string; createdBy: string }>(),
      skillInstalls: {
        async listConfirmed() {
          return confirmations;
        },
      },
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: {
          offering: { document: DATA_ANALYSIS_DOCUMENT },
          name: 'data-analysis-demo',
          idempotencyKey: 'example-382-0001',
        },
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as {
        agent: { id: string; offering: { id: string; version: string } };
        setup: unknown;
      };
      expect(payload.agent.offering).toEqual({ id: 'data-analysis', version: '1.0.0' });
      expect(payload.setup).toEqual({ ready: true, missing: [] });
      const created = await ctx.store.getAgentWithShares(payload.agent.id);
      expect(created?.agent.harness).toBe('hmbox');
      expect(created?.agent.offering?.image).toBe(DATA_ANALYSIS_OFFERING.runtime.image);
      expect(created?.agent.offering?.name).toBe('Data Analysis');
      expect(created?.agent.offering?.role).toBe('Data Analysis Assistant');
      expect(created?.agent.offering?.skillRevisions).toEqual(
        DATA_ANALYSIS_OFFERING.contents.skills.map((skill) => ({
          id: skill.id,
          version: skill.version,
          repository: skill.source.repository,
          revision: skill.source.revision,
          directory: skill.source.directory,
        })),
      );
      expect(created?.agent.offering?.policyBaseline).toEqual(
        DATA_ANALYSIS_OFFERING.openshell.policy,
      );
      expect(ctx.volumes.calls.filter((call) => call.op === 'provision')).toHaveLength(1);
      expect(ctx.runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('stores the first task once, never in a log or audit line, and a replay does not duplicate it', async () => {
    const headers = sessionHeaders(ctx.app, OWNER);
    const payload = {
      ...body('paul-agent', 'idem-key-0031'),
      firstTask: 'Summarize the repository readme',
    };
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload,
    });
    expect(first.statusCode).toBe(201);
    const agentId = (first.json() as { agent: { id: string } }).agent.id;
    expect(ctx.firstTasks.get(agentId)).toEqual({
      text: 'Summarize the repository readme',
      createdBy: OWNER.sub,
    });
    expect(ctx.firstTasks.size).toBe(1);
    // Invariant 9 — the task text never reaches a log or the audit line.
    const audit = ctx.log.filter((line) => line.includes('"event":"agent.provision"'));
    expect(audit).toHaveLength(1);
    expect(ctx.log.join('\n')).not.toContain('Summarize the repository readme');

    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(ctx.firstTasks.size).toBe(1);
  });

  it('same key + same body replays the agent without a second create/start', async () => {
    const first = await post();
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { agent: { id: string } }).agent.id;
    const second = await post();
    expect(second.statusCode).toBe(200);
    expect((second.json() as { agent: { id: string } }).agent.id).toBe(firstId);
    expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
    expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
    expect((await ctx.store.listOwnedAgents(OWNER.sub)).length).toBe(1);
  });

  it('same key + a different body answers 409 idempotency_conflict', async () => {
    const headers = sessionHeaders(ctx.app, OWNER);
    await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: body('paul-agent', 'idem-key-0001'),
    });
    const conflict = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: body('other-name', 'idem-key-0001'),
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { code: 'idempotency_conflict' } });
  });

  it('an unresolved required binding answers 422 naming the requirement', async () => {
    const sole = createMemorySharedRegistryStore();
    const requests = memoryRequests();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: ctx.volumes,
        limits: NO_AGENT_LIMIT,
        runtime: ctx.runtime,
        harnessStore: createMemoryHarnessStore(),
        sharedRegistry: sole,
        networkGlobalAllow: ['*'],
        provisioning: { offerings: provisioningOfferings(), requests },
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers: sessionHeaders(app, OWNER),
      payload: body('paul-agent', 'idem-key-0002'),
    });
    expect(res.statusCode).toBe(422);
    const payload = res.json() as { error: { code: string }; requirements: string[] };
    expect(payload.error.code).toBe('binding_unresolved');
    expect(payload.requirements).toEqual(['binding_unresolved']);
    expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
    expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    await app.close();
  });

  it('a registration with explicit bindings is not matched by its instance name (#454)', async () => {
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'shared-model-instance',
      displayName: 'Shared model',
      harness: null,
      hosts: [],
      envVar: 'ORG_MODEL_KEY',
      createdBy: 'admin',
      bindingRefs: ['org-model-default'],
    });
    // The offering requires `org-gitlab`; this registration carries a
    // different logical name but happens to be the instance name `org-gitlab`.
    // The pre-041 fallback must not bind it (#454 acceptance): only a
    // binding-less legacy row may answer a provider-name reference.
    await registry.insertSharedProvider({
      providerName: 'org-gitlab',
      displayName: 'GitLab (bound)',
      harness: null,
      hosts: [],
      envVar: 'ORG_GITLAB_TOKEN',
      createdBy: 'admin',
      bindingRefs: ['gitlab-token'],
    });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry,
      requests: memoryRequests(),
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0454b'),
      });
      expect(res.statusCode).toBe(422);
      const payload = res.json() as { error: { code: string }; requirements: string[] };
      expect(payload.error.code).toBe('binding_unresolved');
      expect(payload.requirements).toEqual(['binding_unresolved']);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('resolves a bindingRef by the registered logical binding name (#454)', async () => {
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'shared-model-instance',
      displayName: 'Shared model',
      harness: null,
      hosts: [],
      envVar: 'ORG_MODEL_KEY',
      createdBy: 'admin',
      bindingRefs: ['org-model-default'],
    });
    await registry.insertSharedProvider({
      providerName: 'org-gitlab',
      displayName: 'GitLab',
      harness: null,
      hosts: [],
      envVar: 'ORG_GITLAB_TOKEN',
      createdBy: 'admin',
    });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry,
      requests: memoryRequests(),
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0454'),
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as { agent: { id: string } };
      const attached = await registry.listAttachedSharedProviders(payload.agent.id);
      expect(attached.map((row) => row.providerName).sort()).toEqual([
        'org-gitlab',
        'shared-model-instance',
      ]);
    } finally {
      await app.close();
    }
  });

  it('both or neither of document/reference answers 400', async () => {
    const headers = sessionHeaders(ctx.app, OWNER);
    const both = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: {
        offering: {
          document: DOCUMENT,
          reference: { repository: 'https://github.com/a/b', revision: 'a'.repeat(40), path: 'x' },
        },
        name: 'paul-agent',
        idempotencyKey: 'idem-key-0003',
      },
    });
    expect(both.statusCode).toBe(400);
    const neither = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: { offering: {}, name: 'paul-agent', idempotencyKey: 'idem-key-0004' },
    });
    expect(neither.statusCode).toBe(400);
  });

  it('a ceiling-refused opening is never written (no silent grant)', async () => {
    const local = await setup({ networkGlobalAllow: ['trusted.example'] });
    try {
      const res = await local.app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(local.app, OWNER),
        payload: body('paul-agent', 'idem-key-0005'),
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as {
        agent: { id: string };
        setup: { ready: boolean; missing: Array<{ kind: string; host?: string }> };
      };
      const id = payload.agent.id;
      const config = await local.store.getConfig(id);
      expect(config.allowedHosts).not.toContain('allowed.example');
      expect(payload.setup.missing).toContainEqual({
        kind: 'network-opening',
        name: 'allowed.example',
        host: 'allowed.example',
      });
      expect(payload.setup.ready).toBe(true);
      const read = await local.app.inject({
        method: 'GET',
        url: `/api/agents/${id}/setup`,
        headers: sessionHeaders(local.app, OWNER),
      });
      expect(read.json()).toMatchObject({
        ready: true,
        missing: [{ kind: 'network-opening', host: 'allowed.example' }],
      });
    } finally {
      await local.app.close();
    }
  });

  it('authorization: unauthenticated 401; setup follows the agent read matrix', async () => {
    const anonymous = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      payload: body('paul-agent', 'idem-key-0006'),
    });
    expect(anonymous.statusCode).toBe(401);
    const created = await post();
    const id = (created.json() as { agent: { id: string } }).agent.id;
    await ctx.store.replaceShares(
      id,
      [
        { principalType: 'user', principal: SHARED_USER.sub },
        { principalType: 'group', principal: '/team-a' },
      ],
      OWNER.sub,
      OWNER.sub,
    );
    const as = (user: typeof OWNER) =>
      ctx.app.inject({
        method: 'GET',
        url: `/api/agents/${id}/setup`,
        headers: sessionHeaders(ctx.app, user),
      });
    expect((await as(SHARED_USER)).statusCode).toBe(200);
    expect((await as(GROUP_MEMBER)).statusCode).toBe(200);
    expect((await as(TEST_ADMIN)).statusCode).toBe(200);
    expect((await as(STRANGER)).statusCode).toBe(404);
    const anonymousGet = await ctx.app.inject({
      method: 'GET',
      url: `/api/agents/${id}/setup`,
    });
    expect(anonymousGet.statusCode).toBe(401);
    const setupBody = (await as(OWNER)).json() as { ready: boolean; missing: unknown[] };
    expect(setupBody).toEqual({ ready: true, missing: [] });
    expect(JSON.stringify(setupBody)).not.toContain('ORG_MODEL_KEY');
  });

  it('a refused provider attach retains the agent (201) and the same key resumes it', async () => {
    const local = await setup({ modelEnvVar: 'OPENCODE_API_KEY' });
    try {
      const res = await local.app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(local.app, OWNER),
        payload: body('paul-agent', 'idem-key-0008'),
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as {
        agent: { id: string };
        setup: {
          ready: boolean;
          missing: Array<{ kind: string; providers?: string[]; code?: string }>;
        };
      };
      expect(payload.setup.ready).toBe(false);
      expect(payload.setup.missing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'provider', code: 'shared_provider_env_var_conflict' }),
          expect.objectContaining({ kind: 'binding' }),
        ]),
      );
      expect(await local.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      const read = await local.app.inject({
        method: 'GET',
        url: `/api/agents/${payload.agent.id}/setup`,
        headers: sessionHeaders(local.app, OWNER),
      });
      expect(read.json()).toMatchObject({
        ready: false,
        missing: expect.arrayContaining([
          expect.objectContaining({ kind: 'provider' }),
          expect.objectContaining({ kind: 'binding' }),
        ]),
      });
      // Fix the registry, retry the SAME key: the attach resumes and the
      // agent becomes ready without a second create.
      await local.registry.deleteSharedProviderGuarded('org-model-default');
      await local.registry.insertSharedProvider({
        providerName: 'org-model-default',
        displayName: 'org-model-default',
        harness: null,
        hosts: [],
        envVar: 'ORG_MODEL_KEY',
        createdBy: 'admin',
      });
      const retry = await local.app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(local.app, OWNER),
        payload: body('paul-agent', 'idem-key-0008'),
      });
      expect(retry.statusCode).toBe(200);
      expect((retry.json() as { setup: { ready: boolean } }).setup.ready).toBe(true);
      expect(await local.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      expect(local.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
    } finally {
      await local.app.close();
    }
  });

  it('a concurrent loser returns the winner agent and never touches its volume', async () => {
    const winner = await post();
    expect(winner.statusCode).toBe(201);
    const winnerId = (winner.json() as { agent: { id: string } }).agent.id;
    let seenHash = '';
    const loserRequests: ProvisionRequestStore = {
      async get() {
        return {
          requestHash: seenHash,
          state: 'created',
          agentId: winnerId,
          intendedAgentId: winnerId,
          updatedAt: new Date().toISOString(),
        };
      },
      async insert(_owner, _key, requestHash) {
        seenHash = requestHash;
        return {
          row: {
            requestHash,
            state: 'pending',
            agentId: null,
            intendedAgentId: null,
            updatedAt: '',
          },
          inserted: false,
        };
      },
      async recordAgent() {
        return true;
      },
      async markFailed() {
        return true;
      },
      async takeOverFailed() {
        return false;
      },
      async touch() {},
      async takeOverStale() {
        return false;
      },
      async rollbackClaim() {
        return true;
      },
      async holdsAttempt() {
        return true;
      },
      async recordIntendedAgent() {
        return true;
      },
    };
    const loserApp = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: loserRequests,
      lines: [],
    });
    try {
      const res = await loserApp.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(loserApp, OWNER),
        payload: body('paul-agent', 'idem-key-0001'),
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { agent: { id: string } }).agent.id).toBe(winnerId);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
    } finally {
      await loserApp.close();
    }
  });

  it('a concurrent winner still provisioning answers 409 provisioning_in_progress', async () => {
    let seenHash = '';
    const inProgressRequests: ProvisionRequestStore = {
      async get() {
        return {
          requestHash: seenHash,
          state: 'pending',
          agentId: null,
          intendedAgentId: null,
          updatedAt: new Date().toISOString(),
        };
      },
      async insert(_owner, _key, requestHash) {
        seenHash = requestHash;
        return {
          row: {
            requestHash,
            state: 'pending',
            agentId: null,
            intendedAgentId: null,
            updatedAt: new Date().toISOString(),
          },
          inserted: false,
        };
      },
      async recordAgent() {
        return true;
      },
      async markFailed() {
        return true;
      },
      async takeOverFailed() {
        return false;
      },
      async touch() {},
      async takeOverStale() {
        return false;
      },
      async rollbackClaim() {
        return true;
      },
      async holdsAttempt() {
        return true;
      },
      async recordIntendedAgent() {
        return true;
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: inProgressRequests,
      provisionPollMs: 0,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0009'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a failed row is taken over once, adopts its agent, ensures the PVC and starts', async () => {
    const resolved = await provisioningOfferings().resolveOffering({
      document: OFFERING_DOCKUMENT,
    });
    const seeded = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: {
        ...resolved.provenance,
        runtime: {
          cpu: resolved.offering.runtime.cpu,
          memory: resolved.offering.runtime.memory,
          volumeSize: resolved.offering.runtime.volumeSize,
          interface: resolved.offering.runtime.interface,
        },
        policyBaseline: resolved.offering.openshell.policy,
        connections: resolved.offering.configuration.connections,
      },
    });
    let seenHash = '';
    let takenOver = 0;
    const seededIntended = seeded.id;
    const state = { value: 'failed' as 'failed' | 'pending' | 'created' };
    const failedRequests: ProvisionRequestStore = {
      async get() {
        return {
          requestHash: seenHash,
          state: state.value,
          agentId: null,
          intendedAgentId: seededIntended,
          updatedAt: new Date().toISOString(),
        };
      },
      async insert(_owner, _key, requestHash) {
        seenHash = requestHash;
        return {
          row: {
            requestHash,
            state: state.value,
            agentId: null,
            intendedAgentId: seededIntended,
            updatedAt: new Date().toISOString(),
          },
          inserted: false,
        };
      },
      async recordAgent(_owner, _key) {
        state.value = 'created';
        return true;
      },
      async markFailed() {
        state.value = 'failed';
        return true;
      },
      async takeOverFailed() {
        takenOver += 1;
        state.value = 'pending';
        return true;
      },
      async touch() {},
      async takeOverStale() {
        return false;
      },
      async rollbackClaim() {
        return true;
      },
      async holdsAttempt() {
        return true;
      },
      async recordIntendedAgent() {
        return true;
      },
    };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: failedRequests,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0010'),
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { agent: { id: string } }).agent.id).toBe(seeded.id);
      expect(takenOver).toBe(1);
      expect(runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      const config = await ctx.store.getConfig(seeded.id);
      expect(config.allowedHosts).toContain('allowed.example');
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
      expect(state.value).toBe('created');
    } finally {
      await app.close();
    }
  });

  it('interleaves a duplicate while the winner is still provisioning', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    const gatedVolumes = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        entered.resolve();
        await releaseGate.promise;
        return base.provision(input);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: gatedVolumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      provisionPollMs: 300,
      lines: [],
    });
    try {
      const winnerP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0012'),
      });
      await entered.promise;
      const loser = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0012'),
      });
      expect(loser.statusCode).toBe(409);
      expect(loser.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      releaseGate.resolve();
      const winner = await winnerP;
      expect(winner.statusCode).toBe(201);
      const id = (winner.json() as { agent: { id: string } }).agent.id;
      const replay = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0012'),
      });
      expect(replay.statusCode).toBe(200);
      expect((replay.json() as { agent: { id: string } }).agent.id).toBe(id);
      expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      expect(base.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a duplicate returns the winner once the claim completes during its poll', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    const gatedVolumes = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        entered.resolve();
        await releaseGate.promise;
        return base.provision(input);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: gatedVolumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      provisionPollMs: 5000,
      lines: [],
    });
    try {
      const winnerP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0013'),
      });
      await entered.promise;
      const loserP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0013'),
      });
      releaseGate.resolve();
      const [winner, loser] = await Promise.all([winnerP, loserP]);
      expect(winner.statusCode).toBe(201);
      expect(loser.statusCode).toBe(200);
      expect((loser.json() as { agent: { id: string } }).agent.id).toBe(
        (winner.json() as { agent: { id: string } }).agent.id,
      );
      expect(base.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('saving the last required credential starts the ready offering agent', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const credentialStore = createMemoryCredentialStore();
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: credentialStore, gateway: createFakeCredentialGateway() },
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      expect((await credentialStore.list(agent.id)).map((row) => row.name)).toEqual(['github']);
    } finally {
      await app.close();
    }
  });

  it('the owned-agent cap refuses before any volume with 409 agent_limit_reached', async () => {
    await ctx.store.createAgent({
      id: randomUUID(),
      name: 'existing-one',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
    });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      quotas: createMemoryQuotasStore({ maxAgentsPerUser: 1 }),
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0014'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'agent_limit_reached' } });
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a delegated bearer provisions and reads setup; only the two routes delegate', async () => {
    const auth = await testAuthDeps({
      config: {
        delegatedAudience: 'agents-jukebox-api',
        delegatedClients: ['record-store-artie'],
      },
    });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      auth,
      lines: [],
    });
    try {
      const token = await auth.idp.signAccessToken({
        sub: OWNER.sub,
        preferred_username: 'owner',
        email: 'owner@example.com',
        groups: [],
        aud: 'agents-jukebox-api',
        azp: 'record-store-artie',
      });
      const headers = { authorization: `Bearer ${token}` };
      const created = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers,
        payload: body('paul-agent', 'idem-key-0015'),
      });
      expect(created.statusCode).toBe(201);
      const id = (created.json() as { agent: { id: string } }).agent.id;
      const setup = await app.inject({
        method: 'GET',
        url: `/api/agents/${id}/setup`,
        headers,
      });
      expect(setup.statusCode).toBe(200);
      // A route outside the allow-list stays non-delegable.
      const notDelegable = await app.inject({
        method: 'PATCH',
        url: `/api/agents/${id}`,
        headers,
        payload: { description: 'changed' },
      });
      expect(notDelegable.statusCode).toBe(403);
      expect(notDelegable.json()).toMatchObject({ error: { code: 'route_not_delegable' } });
    } finally {
      await app.close();
    }
  });

  it('takes over a stale pending claim (crashed winner) and completes it', async () => {
    const release = await releaseFromFixture();
    const seeded = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    let seenHash = '';
    let state: 'pending' | 'created' = 'pending';
    let staleTakeovers = 0;
    const seededIntended = seeded.id;
    const staleAt = new Date(Date.now() - 60_000).toISOString();
    const staleRequests: ProvisionRequestStore = {
      async get() {
        return {
          requestHash: seenHash,
          state,
          agentId: null,
          intendedAgentId: seededIntended,
          updatedAt: staleAt,
        };
      },
      async insert(_owner, _key, requestHash) {
        seenHash = requestHash;
        return {
          row: {
            requestHash,
            state: 'pending',
            agentId: null,
            intendedAgentId: seededIntended,
            updatedAt: staleAt,
          },
          inserted: false,
        };
      },
      async recordAgent() {
        state = 'created';
        return true;
      },
      async markFailed() {
        return true;
      },
      async takeOverFailed() {
        return false;
      },
      async touch() {},
      async takeOverStale() {
        staleTakeovers += 1;
        state = 'pending';
        return true;
      },
      async rollbackClaim() {
        return true;
      },
      async holdsAttempt() {
        return true;
      },
      async recordIntendedAgent() {
        return true;
      },
    };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: staleRequests,
      provisionPollMs: 10,
      provisionLeaseMs: 1000,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0018'),
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { agent: { id: string } }).agent.id).toBe(seeded.id);
      expect(staleTakeovers).toBe(1);
      expect(runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(1);
      expect((await ctx.store.getConfig(seeded.id)).allowedHosts).toContain('allowed.example');
      expect(state).toBe('created');
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a fresh pending claim stays in progress and is not taken over', async () => {
    let seenHash = '';
    let staleAttempts = 0;
    const freshRequests: ProvisionRequestStore = {
      async get() {
        return {
          requestHash: seenHash,
          state: 'pending',
          agentId: null,
          intendedAgentId: null,
          updatedAt: new Date().toISOString(),
        };
      },
      async insert(_owner, _key, requestHash) {
        seenHash = requestHash;
        return {
          row: {
            requestHash,
            state: 'pending',
            agentId: null,
            intendedAgentId: null,
            updatedAt: new Date().toISOString(),
          },
          inserted: false,
        };
      },
      async recordAgent() {
        return true;
      },
      async markFailed() {
        return true;
      },
      async takeOverFailed() {
        return false;
      },
      async touch() {},
      async takeOverStale() {
        staleAttempts += 1;
        return false;
      },
      async rollbackClaim() {
        return true;
      },
      async holdsAttempt() {
        return true;
      },
      async recordIntendedAgent() {
        return true;
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: freshRequests,
      provisionPollMs: 0,
      provisionLeaseMs: 60_000,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0019'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      expect(staleAttempts).toBe(0);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a retry keeps a typed skill error and stays not-ready until confirmation', async () => {
    const confirmed = new Map<string, string>();
    const skillInstalls = {
      async listConfirmed() {
        return new Map(confirmed);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      skillInstalls,
      lines: [],
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0020'),
      });
      expect(first.statusCode).toBe(201);
      const payload = first.json() as {
        agent: { id: string };
        setup: { ready: boolean; missing: Array<{ kind: string; name: string; code?: string }> };
      };
      // The sandbox still starts (its channel installs the skills), but the
      // setup is not ready while the confirmation rows are absent.
      expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      expect(payload.setup.ready).toBe(false);
      expect(payload.setup.missing).toContainEqual({
        kind: 'start',
        name: 'skills',
        code: 'skill_install_pending',
      });

      // The channel's typed failure; the same key retries with no
      // confirmation row.
      await ctx.store.setOfferingStartError(payload.agent.id, 'skill_install_failed');
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0020'),
      });
      expect(retry.statusCode).toBe(200);
      const retrySetup = (retry.json() as { setup: { ready: boolean; missing: unknown[] } }).setup;
      expect(retrySetup.ready).toBe(false);
      expect(retrySetup.missing).toContainEqual({
        kind: 'start',
        name: 'skills',
        code: 'skill_install_pending',
      });
      expect(retrySetup.missing).toContainEqual({
        kind: 'start',
        name: 'start',
        code: 'skill_install_failed',
      });
      // #368 r5 — exactly one failure entry and one distinct pending entry.
      expect(
        retrySetup.missing.filter(
          (entry) => (entry as { code?: string }).code === 'skill_install_failed',
        ),
      ).toHaveLength(1);
      expect(
        retrySetup.missing.filter(
          (entry) => (entry as { code?: string }).code === 'skill_install_pending',
        ),
      ).toHaveLength(1);
      expect((await ctx.store.getAgentWithShares(payload.agent.id))?.agent.offeringStartError).toBe(
        'skill_install_failed',
      );

      // The channel confirms (rows recorded) and clears the typed error.
      confirmed.set('code-troubleshooting', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66');
      confirmed.set('code-review', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66');
      await ctx.store.setOfferingStartError(payload.agent.id, null);
      const setupRead = await app.inject({
        method: 'GET',
        url: `/api/agents/${payload.agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(setupRead.json()).toMatchObject({ ready: true, missing: [] });
    } finally {
      await app.close();
    }
  });

  it('a failed same-key retry keeps exactly one start failure entry', async () => {
    const failing = () =>
      createFakeAgentRuntime({
        startStatus: 'running',
        statusOf: 'off',
        failStart: 'agent_runtime_failed',
      });
    const requests = memoryRequests();
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: failing(),
      registry: ctx.registry,
      requests,
      lines: [],
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0021'),
      });
      expect(first.statusCode).toBe(201);
      expect(
        (first.json() as { setup: { missing: Array<{ code?: string }> } }).setup.missing.filter(
          (entry) => entry.code === 'agent_runtime_failed',
        ),
      ).toHaveLength(1);

      const retryApp = await buildApp({
        store: ctx.store,
        volumes: ctx.volumes,
        runtime: failing(),
        registry: ctx.registry,
        requests,
        lines: [],
      });
      try {
        const retry = await retryApp.inject({
          method: 'POST',
          url: '/api/agents/from-offering',
          headers: sessionHeaders(retryApp, OWNER),
          payload: body('paul-agent', 'idem-key-0021'),
        });
        expect(retry.statusCode).toBe(200);
        const missing = (retry.json() as { setup: { missing: Array<{ code?: string }> } }).setup
          .missing;
        expect(missing.filter((entry) => entry.code === 'agent_runtime_failed')).toHaveLength(1);
      } finally {
        await retryApp.close();
      }
    } finally {
      await app.close();
    }
  });

  it('a post-commit start failure is one audited provision line and a setup entry', async () => {
    const lines: string[] = [];
    const runtime = createFakeAgentRuntime({
      startStatus: 'running',
      statusOf: 'off',
      failStart: 'agent_runtime_failed',
    });
    const ledger = memoryRequests();
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: ledger,
      lines,
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0016'),
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as {
        agent: { id: string };
        setup: { ready: boolean; missing: Array<{ kind: string; code?: string }> };
      };
      expect(payload.setup.missing).toContainEqual({
        kind: 'start',
        name: 'start',
        code: 'agent_runtime_failed',
      });
      const audits = lines.filter((line) => line.includes('"event":"agent.provision"'));
      expect(audits).toHaveLength(1);
      expect(audits[0]).toContain('"outcome":"start-failed"');
      expect(lines.join('\n')).not.toContain('repositoryUrl');
      // The same key retries with a healthy runtime: it resumes the start
      // on the SAME published agent and clears the recorded error.
      const retryRuntime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
      const retryApp = await buildApp({
        store: ctx.store,
        volumes: ctx.volumes,
        runtime: retryRuntime,
        registry: ctx.registry,
        requests: ledger,
        lines: [],
      });
      try {
        const retry = await retryApp.inject({
          method: 'POST',
          url: '/api/agents/from-offering',
          headers: sessionHeaders(retryApp, OWNER),
          payload: body('paul-agent', 'idem-key-0016'),
        });
        expect(retry.statusCode).toBe(200);
        expect((retry.json() as { agent: { id: string } }).agent.id).toBe(payload.agent.id);
        expect(retryRuntime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
        const setupRead = await retryApp.inject({
          method: 'GET',
          url: `/api/agents/${payload.agent.id}/setup`,
          headers: sessionHeaders(retryApp, OWNER),
        });
        expect(setupRead.json()).toMatchObject({ ready: true, missing: [] });
      } finally {
        await retryApp.close();
      }
    } finally {
      await app.close();
    }
  });

  it('an interface the harness catalog does not declare is refused as unsupported', async () => {
    const harnessStore = createMemoryHarnessStore();
    await harnessStore.updateHarness('ocbox', { interfaces: ['terminal'] });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      harnessStore,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0017'),
      });
      expect(res.statusCode).toBe(422);
      const payload = res.json() as { error: { code: string }; requirements: string[] };
      expect(payload.error.code).toBe('offering_unsupported');
      expect(payload.requirements).toContain('runtime.interface.supported');
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('at the running cap the agent stays created and stopped with the start 409', async () => {
    const seeded = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'running-one',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({
      startStatus: 'running',
      statusOf: 'off',
      // #372 — the cap counts the durable projection, not the gateway sweep:
      // the seeded owner agent occupies its slot.
      lifecycleStates: agentLifecycleStates([{ agent: seeded, status: 'running' }]),
    });
    const lines: string[] = [];
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      quotas: createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 }),
      lines,
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0011'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'running_limit_reached' } });
      expect(runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(0);
      const ownedAfter = await ctx.store.listOwnedAgents(OWNER.sub);
      expect(ownedAfter).toHaveLength(2);
      const createdAgent = ownedAfter.find((agent) => agent.name === 'paul-agent');
      expect(createdAgent).toBeDefined();
      const setupRead = await app.inject({
        method: 'GET',
        url: `/api/agents/${createdAgent?.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(setupRead.json()).toMatchObject({
        ready: false,
        missing: [{ kind: 'start', code: 'running_limit_reached' }],
      });
      const audits = lines.filter((line) => line.includes('"event":"agent.provision"'));
      expect(audits).toHaveLength(1);
      expect(audits[0]).toContain('"outcome":"running-cap-refused"');
      expect(audits[0]).not.toContain('repositoryUrl');
    } finally {
      await app.close();
    }
  });

  it('a deleted agent makes the same key answer provisioning_agent_deleted', async () => {
    const created = await post();
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { agent: { id: string } }).agent.id;
    expect(await ctx.store.deleteAgent(id, OWNER.sub)).toBe(true);
    // The production FK is ON DELETE SET NULL; the split memory fakes do
    // not share a database, so mirror that one effect here.
    const fkRequests: ProvisionRequestStore = {
      async get(owner, key) {
        const row = await ctx.requests.get(owner, key);
        return row?.state === 'created' ? { ...row, agentId: null } : row;
      },
      async insert(owner, key, requestHash, holder) {
        const result = await ctx.requests.insert(owner, key, requestHash, holder);
        if (result.inserted) return result;
        return {
          row: {
            ...result.row,
            agentId: result.row.state === 'created' ? null : result.row.agentId,
          },
          inserted: false,
        };
      },
      recordAgent: (owner, key, agentId, holder) =>
        ctx.requests.recordAgent(owner, key, agentId, holder),
      markFailed: (owner, key, holder) => ctx.requests.markFailed(owner, key, holder),
      takeOverFailed: (owner, key, holder) => ctx.requests.takeOverFailed(owner, key, holder),
      touch: (owner, key, holder) => ctx.requests.touch(owner, key, holder),
      takeOverStale: (owner, key, before, holder) =>
        ctx.requests.takeOverStale(owner, key, before, holder),
      rollbackClaim: (owner, key, holder) => ctx.requests.rollbackClaim(owner, key, holder),
      holdsAttempt: (owner, key, holder) => ctx.requests.holdsAttempt(owner, key, holder),
      recordIntendedAgent: (owner, key, agentId, holder) =>
        ctx.requests.recordIntendedAgent(owner, key, agentId, holder),
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: fkRequests,
      lines: [],
    });
    try {
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0001'),
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toMatchObject({ error: { code: 'provisioning_agent_deleted' } });
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a slow PVC bind keeps the lease alive: a fresh retry stays in progress', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    let blocked = false;
    const gated = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        if (!blocked) {
          blocked = true;
          entered.resolve();
          await releaseGate.promise;
        }
        return base.provision(input);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: gated,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      provisionPollMs: 100,
      provisionLeaseMs: 300,
      provisionHeartbeatMs: 50,
      lines: [],
    });
    try {
      const winnerP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0020'),
      });
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0020'),
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      releaseGate.resolve();
      expect((await winnerP).statusCode).toBe(201);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a stalled attempt that lost the lease cannot delete or publish over the takeover', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    let blocked = false;
    const gated = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        if (!blocked) {
          blocked = true;
          entered.resolve();
          await releaseGate.promise;
        }
        return base.provision(input);
      },
    };
    const ledger = memoryRequests();
    // The stalled attempt stops heartbeating (a dead process); the takeover
    // path still uses the same store.
    const stranded = { ...ledger, touch: async () => undefined };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: gated,
      runtime,
      registry: ctx.registry,
      requests: stranded,
      provisionPollMs: 50,
      provisionLeaseMs: 150,
      provisionHeartbeatMs: 50,
      lines: [],
    });
    try {
      const winnerP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0021'),
      });
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const takeover = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0021'),
      });
      expect(takeover.statusCode).toBe(200);
      releaseGate.resolve();
      const winner = await winnerP;
      // The stalled attempt loses the fencing check and aborts without
      // touching the takeover's agent.
      expect(winner.statusCode).toBe(409);
      expect(winner.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      const takeoverId = (takeover.json() as { agent: { id: string } }).agent.id;
      expect(ctx.registry.agentSharedProviders.get(takeoverId)?.sort()).toEqual([
        'org-gitlab',
        'org-model-default',
      ]);
    } finally {
      await app.close();
    }
  });

  it('a raw volume failure is mapped to the shipped 507/502 codes', async () => {
    const volumes = createFakeAgentVolumes({
      failProvision: true,
      failProvisionCode: 'quota_exceeded',
    });
    const app = await buildApp({
      store: ctx.store,
      volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0022'),
      });
      expect(res.statusCode).toBe(507);
      expect(res.json()).toMatchObject({ error: { code: 'storage_quota_exceeded' } });
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('combined unsupported requirements are all named in one 422', async () => {
    const harnessStore = createMemoryHarnessStore();
    await harnessStore.updateHarness('ocbox', { enabled: false });
    const failingBaseline = OFFERING_DOCKUMENT.replace(
      '      readWrite:\n        - /sandbox\n',
      '      readWrite:\n',
    );
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: createMemorySharedRegistryStore(),
      harnessStore,
      requests: memoryRequests(),
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: {
          offering: { document: failingBaseline },
          name: 'paul-agent',
          inputs: { repositoryUrl: 'https://github.com/example/repo' },
          idempotencyKey: 'idem-key-0023',
        },
      });
      expect(res.statusCode).toBe(422);
      const payload = res.json() as { error: { code: string }; requirements: string[] };
      expect(payload.error.code).toBe('offering_unsupported');
      expect(payload.requirements).toEqual(
        expect.arrayContaining([
          'runtime.harness',
          'openshell.policy.filesystem.readWrite',
          'binding_unresolved',
        ]),
      );
      expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(0);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a different key reusing a taken name answers agent_name_taken, never adopts', async () => {
    const first = await post();
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { agent: { id: string } }).agent.id;
    const provisionsBefore = ctx.volumes.calls.filter((c) => c.op === 'provision').length;
    const headers = sessionHeaders(ctx.app, OWNER);
    const second = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers,
      payload: body('paul-agent', 'idem-key-0024'),
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'agent_name_taken' } });
    expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    expect((await ctx.store.listOwnedAgents(OWNER.sub))[0]?.id).toBe(firstId);
    expect(ctx.volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(provisionsBefore);
  });

  it('a cross-key same-name request is 409 both times, never adopted', async () => {
    const first = await post();
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { agent: { id: string } }).agent.id;
    const headers = sessionHeaders(ctx.app, OWNER);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers,
        payload: body('paul-agent', 'idem-key-cross'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'agent_name_taken' } });
    }
    const owned = await ctx.store.listOwnedAgents(OWNER.sub);
    expect(owned).toHaveLength(1);
    expect(owned[0]?.id).toBe(firstId);
  });

  it('a failed attempt rolls back before marking failed (no takeover window)', async () => {
    const base = createFakeAgentVolumes({
      failProvision: true,
      failProvisionCode: 'create_failed',
    });
    const order: string[] = [];
    const volumes = {
      ...base,
      async remove(volumeName: string) {
        order.push('remove');
        return base.remove(volumeName);
      },
    };
    const ledger = memoryRequests();
    const ordered = {
      ...ledger,
      async rollbackClaim(owner: string, key: string, holder: string) {
        order.push('rollbackClaim');
        return ledger.rollbackClaim(owner, key, holder);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: ordered,
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0025'),
      });
      expect(res.statusCode).toBe(502);
      expect(order).toEqual(['rollbackClaim', 'remove']);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a delayed PVC rejection after a takeover never deletes the takeover agent', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    let calls = 0;
    const gated = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        calls += 1;
        if (calls === 1) {
          entered.resolve();
          await releaseGate.promise;
          throw new AgentVolumeError('create_failed', 'delayed provision failure');
        }
        return base.provision(input);
      },
    };
    const ledger = memoryRequests();
    const stranded = { ...ledger, touch: async () => undefined };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: gated,
      runtime,
      registry: ctx.registry,
      requests: stranded,
      provisionPollMs: 50,
      provisionLeaseMs: 150,
      provisionHeartbeatMs: 50,
      lines: [],
    });
    try {
      const winnerP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0026'),
      });
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const takeover = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0026'),
      });
      expect(takeover.statusCode).toBe(200);
      const takeoverId = (takeover.json() as { agent: { id: string } }).agent.id;
      releaseGate.resolve();
      const winner = await winnerP;
      expect(winner.statusCode).toBe(502);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      expect((await ctx.store.listOwnedAgents(OWNER.sub))[0]?.id).toBe(takeoverId);
      expect(ctx.registry.agentSharedProviders.get(takeoverId)?.sort()).toEqual([
        'org-gitlab',
        'org-model-default',
      ]);
      expect(base.calls.filter((c) => c.op === 'remove')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a host-write failure keeps the agent (201) and the same key resumes it', async () => {
    let failHosts = true;
    const store = {
      ...ctx.store,
      async replaceConfig(
        agentId: string,
        input: { allowedHosts: string[]; env: Record<string, string> },
      ) {
        if (failHosts) {
          failHosts = false;
          throw new Error('host write failed');
        }
        return ctx.store.replaceConfig(agentId, input);
      },
    };
    const ledger = memoryRequests();
    const app = await buildApp({
      store: store as MemoryAgentStore,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: ledger,
      networkGlobalAllow: ['trusted.example'],
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0027'),
      });
      expect(res.statusCode).toBe(201);
      const payload = res.json() as {
        agent: { id: string };
        setup: { ready: boolean; missing: Array<{ kind: string; code?: string }> };
      };
      expect(payload.setup.missing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'hosts' }),
          expect.objectContaining({ kind: 'network-opening', host: 'allowed.example' }),
        ]),
      );
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0027'),
      });
      expect(retry.statusCode).toBe(200);
      const retrySetup = (
        retry.json() as {
          setup: { ready: boolean; missing: Array<{ kind: string; host?: string }> };
        }
      ).setup;
      expect(retrySetup.ready).toBe(true);
      expect(retrySetup.missing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'network-opening', host: 'allowed.example' }),
        ]),
      );
      const config = await ctx.store.getConfig(payload.agent.id);
      expect(config.allowedHosts).not.toContain('allowed.example');
      // The resumed host write completed the setup: the agent starts.
      expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('the credential auto-start persists a start failure as a setup entry', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const runtime = createFakeAgentRuntime({
      startStatus: 'running',
      statusOf: 'off',
      failStart: 'agent_runtime_failed',
    });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: createMemoryCredentialStore(), gateway: createFakeCredentialGateway() },
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      const setupRead = await app.inject({
        method: 'GET',
        url: `/api/agents/${agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(setupRead.json()).toMatchObject({
        ready: false,
        missing: [{ kind: 'start', code: 'agent_runtime_failed' }],
      });
    } finally {
      await app.close();
    }
  });

  it('accepts a credential named after a declared connection id that ends in "-"', async () => {
    const document = OFFERING_DOCKUMENT.replace('    - id: github', '    - id: gitlab-');
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: createMemoryCredentialStore(), gateway: createFakeCredentialGateway() },
      lines: [],
    });
    try {
      const declared = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'gitlab-',
          envVar: 'GITLAB_TOKEN',
          hosts: ['gitlab.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(declared.statusCode).toBe(201);
      // A name that is not a declared connection id keeps the regular rules:
      // the trailing punctuation is refused.
      const undeclared = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'other-',
          envVar: 'OTHER_TOKEN',
          hosts: ['example.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(undeclared.statusCode).toBe(400);
      expect((undeclared.json() as { error: { code: string } }).error.code).toBe(
        'invalid_credential_name',
      );
    } finally {
      await app.close();
    }
  });

  it('a credential linked by connectionId satisfies the connection; duplicates and organization links are refused (#455)', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const credentialStore = createMemoryCredentialStore();
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: credentialStore, gateway: createFakeCredentialGateway() },
      lines: [],
    });
    const setupOf = async () => {
      const read = await app.inject({
        method: 'GET',
        url: `/api/agents/${agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      return read.json() as { ready: boolean; missing: Array<{ kind: string; name: string }> };
    };
    const createCredential = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload,
      });
    try {
      // A credential named differently and unlinked does not satisfy the
      // connection (the name convention needs an exact match).
      const unlinked = await createCredential({
        name: 'my-github',
        envVar: 'GITHUB_TOKEN',
        hosts: ['github.com'],
        value: 'sentinel-credential-value',
      });
      expect(unlinked.statusCode).toBe(201);
      expect((await setupOf()).missing).toEqual([{ kind: 'connection', name: 'github' }]);

      // The explicit link satisfies it.
      const linked = await createCredential({
        name: 'github-link',
        envVar: 'OTHER_TOKEN',
        hosts: ['github.com'],
        value: 'sentinel-credential-value',
        connectionId: 'github',
      });
      expect(linked.statusCode).toBe(201);
      expect((linked.json() as { connectionId?: string }).connectionId).toBe('github');
      expect((await setupOf()).ready).toBe(true);

      // One credential per connection.
      const duplicate = await createCredential({
        name: 'github-second',
        envVar: 'THIRD_TOKEN',
        hosts: ['github.com'],
        value: 'sentinel-credential-value',
        connectionId: 'github',
      });
      expect(duplicate.statusCode).toBe(409);
      expect((duplicate.json() as { error: { code: string } }).error.code).toBe(
        'credential_connection_taken',
      );

      // An organization connection is satisfied by a provider, never a
      // credential.
      const organization = await createCredential({
        name: 'model-link',
        envVar: 'FOURTH_TOKEN',
        hosts: ['model.example.com'],
        value: 'sentinel-credential-value',
        connectionId: 'model',
      });
      expect(organization.statusCode).toBe(400);
      expect((organization.json() as { error: { code: string } }).error.code).toBe(
        'invalid_connection_link',
      );
    } finally {
      await app.close();
    }
  });

  it('a start that returns starting delivers nothing without a live channel', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const runtime = createFakeAgentRuntime({ statusOf: 'off', startStatus: 'starting' });
    const memory = createMemorySessions();
    await memory.firstTasks.record(agent.id, 'Wait for the host', OWNER.sub);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: ctx.volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        sharedRegistry: ctx.registry,
        harnessStore: createMemoryHarnessStore(),
        networkGlobalAllow: ['*'],
        credentials: {
          store: createMemoryCredentialStore(),
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
        provisioning: { offerings: provisioningOfferings(), requests: memoryRequests() },
      },
      sessions: {
        ...memory,
        sessionResumeSupported: async () => true,
        drainGuard: async (_agentId, run) => {
          await run();
          return 'ran' as const;
        },
        frameRate: 100,
        permissionTimeoutS: 300,
        upsertSession: async () => undefined,
        clearSession: async () => undefined,
        permissions: memory.permissions,
        bus: createSessionBus(),
        registry: createChannelRegistry(),
        streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      // The start was accepted (`starting`) but no host ever welcomed: the
      // task is neither delivered nor marked.
      expect(runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
      expect(memory.rows.size).toBe(0);
      expect(memory.outbox).toHaveLength(0);
      expect(await memory.firstTasks.deliver(agent.id, { title: 'demo' })).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('delivers when the setup becomes ready on an already connected executable host', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const runtime = createFakeAgentRuntime({ statusOf: 'running', startStatus: 'running' });
    const registry = createChannelRegistry();
    const memory = createMemorySessions();
    // A connected, skill-confirmed host (a sentinel socket: the registry only
    // reads `readyState`/`send` and `send` records the frames). The drain
    // handler is the channel's own ordered outbox walk (#374 r10): the
    // readiness retry delivers through `requestDrain`, never a direct send.
    const sentinel = () => {
      const frames: Array<{ type: string; id?: string; command?: { kind: string } }> = [];
      const socket = {
        readyState: 1,
        send: (data: string) => frames.push(JSON.parse(data)),
        close: () => undefined,
      } as unknown as import('ws').WebSocket;
      const onDrainRequest = () => {
        for (const row of memory.listUndelivered(agent.id)) {
          registry.send(agent.id, { type: 'command', id: row.id, command: row.payload });
        }
      };
      registry.register(agent.id, socket, onDrainRequest);
      // #375 — a command frame waits for the hello drain; a live host that
      // already drained is the state the readiness retry sees.
      registry.markReady(agent.id, socket);
      registry.setExecuteAllowed(agent.id, socket);
      return { socket, frames };
    };
    const { frames } = sentinel();
    await memory.firstTasks.record(agent.id, 'Deliver on readiness', OWNER.sub);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: ctx.volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        sharedRegistry: ctx.registry,
        harnessStore: createMemoryHarnessStore(),
        networkGlobalAllow: ['*'],
        credentials: {
          store: createMemoryCredentialStore(),
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
        skillInstalls: {
          async listConfirmed() {
            // The fixture offering's two skills at their pinned revisions.
            return new Map([
              ['code-troubleshooting', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66'],
              ['code-review', '7ca518781e26ba0f4a2b33d2a83ecc48b267dd66'],
            ]);
          },
        },
        provisioning: { offerings: provisioningOfferings(), requests: memoryRequests() },
      },
      sessions: {
        ...memory,
        sessionResumeSupported: async () => true,
        drainGuard: async (_agentId, run) => {
          await run();
          return 'ran' as const;
        },
        frameRate: 100,
        permissionTimeoutS: 300,
        upsertSession: async () => undefined,
        clearSession: async () => undefined,
        permissions: memory.permissions,
        bus: createSessionBus(),
        registry,
        streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
      },
    });
    try {
      // Saving the last required credential makes the setup ready while the
      // host is already connected: the retry delivers exactly once.
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(memory.rows.size).toBe(1);
      expect(memory.outbox).toHaveLength(2);
      // #369 r7 — the committed commands reached the live socket in replay
      // order without a reconnect, under the same command ids as the rows.
      expect(frames.map((frame) => frame.command?.kind)).toEqual(['session_new', 'prompt']);
      expect(frames.map((frame) => frame.id)).toEqual(memory.outbox.map((row) => row.id));
      // Exactly one user-message event was written.
      expect([...memory.eventsBySession.values()].flat()).toHaveLength(1);

      // A reconnect (a fresh gated socket, re-confirmed) and another trigger
      // never dispatch or deliver a second time.
      const reconnected = sentinel();
      const start = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/start`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(start.statusCode).toBe(200);
      expect(reconnected.frames).toHaveLength(0);
      expect(frames).toHaveLength(2);
      expect(memory.rows.size).toBe(1);
      expect(memory.outbox).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('a cap-refused credential auto-start leaves the first task undelivered', async () => {
    // Stopped, skill-free offering with one missing required tool credential;
    // another owned agent fills the single running slot.
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const other = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'other-agent',
      description: '',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
    });
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const runtime = createFakeAgentRuntime({ statusOf: 'off', startStatus: 'running' });
    const otherSandbox = agentSandboxName(other.id);
    runtime.setStatusMap(
      new Map<string, SandboxSummary>([
        [
          otherSandbox,
          {
            id: 'sbx-other',
            name: otherSandbox,
            workspace: 'default',
            phase: 'ready',
            labels: { 'agents-jukebox.io/agent': other.id },
            resourceVersion: '1',
            serviceUrls: {},
            restartCount: 0,
          },
        ],
      ]),
    );
    const memory = createMemorySessions();
    await memory.firstTasks.record(agent.id, 'Do the thing', OWNER.sub);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: ctx.store,
        volumes: ctx.volumes,
        limits: NO_AGENT_LIMIT,
        runtime,
        quotas,
        sharedRegistry: ctx.registry,
        harnessStore: createMemoryHarnessStore(),
        networkGlobalAllow: ['*'],
        credentials: {
          store: createMemoryCredentialStore(),
          gateway: createFakeCredentialGateway(),
          credentialMaxPerAgent: 20,
        },
        provisioning: { offerings: provisioningOfferings(), requests: memoryRequests() },
      },
      sessions: {
        ...memory,
        sessionResumeSupported: async () => true,
        drainGuard: async (_agentId, run) => {
          await run();
          return 'ran' as const;
        },
        frameRate: 100,
        permissionTimeoutS: 300,
        upsertSession: async () => undefined,
        clearSession: async () => undefined,
        permissions: memory.permissions,
        bus: createSessionBus(),
        registry: createChannelRegistry(),
        streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
      },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      // #372 — the credential save writes the running intent; the cap is the
      // reconciler's (the route never calls the gateway). What this test
      // pins is the delivery half: no session, no command, no marker.
      expect(runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
      expect(memory.rows.size).toBe(0);
      expect(memory.outbox).toHaveLength(0);
      // The setup still reports the not-ready state while the skills are
      // unconfirmed; the cap refusal itself is the projected error.
      const setup = await app.inject({
        method: 'GET',
        url: `/api/agents/${agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(setup.json()).toMatchObject({ ready: false });
    } finally {
      await app.close();
    }
  });

  it('the credential auto-start starts the agent when the last required credential completes setup', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const release = await releaseFromFixture(document);
    const agent = await ctx.store.createAgent({
      id: randomUUID(),
      name: 'paul-agent',
      description: 'Coding Assistant',
      ownerSub: OWNER.sub,
      harness: 'ocbox',
      storageMode: 'private',
      volumeName: `agent-${randomUUID()}`,
      sharedVolumeName: null,
      offering: release,
    });
    await ctx.registry.replaceAgentSharedProviders(agent.id, ['org-model-default', 'org-gitlab']);
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: createMemoryCredentialStore(), gateway: createFakeCredentialGateway() },
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: {
          name: 'github',
          envVar: 'GITHUB_TOKEN',
          hosts: ['github.com'],
          value: 'sentinel-credential-value',
        },
      });
      expect(res.statusCode).toBe(201);
      // The last required connection is satisfied: the hook starts the agent.
      expect(runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
      const setupRead = await app.inject({
        method: 'GET',
        url: `/api/agents/${agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      expect(setupRead.json()).toEqual({ ready: true, missing: [] });
    } finally {
      await app.close();
    }
  });

  it('the ledger hash survives cleanup: a different body during rollback is 409', async () => {
    const base = createFakeAgentVolumes({
      failProvision: true,
      failProvisionCode: 'create_failed',
    });
    const started = deferred();
    const release = deferred();
    const volumes = {
      ...base,
      async remove(volumeName: string) {
        started.resolve();
        await release.promise;
        return base.remove(volumeName);
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      lines: [],
    });
    try {
      const firstP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0028'),
      });
      await started.promise;
      const conflicting = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('other-name', 'idem-key-0028'),
      });
      expect(conflicting.statusCode).toBe(409);
      expect(conflicting.json()).toMatchObject({ error: { code: 'idempotency_conflict' } });
      release.resolve();
      expect((await firstP).statusCode).toBe(502);
      // The row was kept (failed): the same key retries and creates fresh.
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0028'),
      });
      expect([201, 502]).toContain(retry.statusCode);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('a delayed success after a takeover mutates nothing (holder checked per step)', async () => {
    const base = createFakeAgentVolumes();
    const entered = deferred();
    const releaseGate = deferred();
    let blocked = false;
    const gated = {
      ...base,
      async provision(input: { agentId: string; volumeName: string; size?: string }) {
        if (!blocked) {
          blocked = true;
          entered.resolve();
          await releaseGate.promise;
        }
        return base.provision(input);
      },
    };
    let attachCalls = 0;
    const registry = {
      ...ctx.registry,
      async replaceAgentSharedProviders(agentId: string, names: readonly string[]) {
        attachCalls += 1;
        return ctx.registry.replaceAgentSharedProviders(agentId, names);
      },
    };
    const ledger = memoryRequests();
    const stranded = { ...ledger, touch: async () => undefined };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: gated,
      runtime,
      registry,
      requests: stranded,
      provisionPollMs: 50,
      provisionLeaseMs: 150,
      provisionHeartbeatMs: 50,
      lines: [],
    });
    try {
      const loserP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0029'),
      });
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const winner = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0029'),
      });
      expect(winner.statusCode).toBe(200);
      releaseGate.resolve();
      const loser = await loserP;
      expect(loser.statusCode).toBe(409);
      expect(loser.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      // The stalled attempt aborted at its next holder check: only the
      // winner attached and started.
      expect(attachCalls).toBe(1);
      expect(runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(1);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('setup names a missing user connection without any value', async () => {
    const offering = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents/from-offering',
      headers: sessionHeaders(ctx.app, OWNER),
      payload: {
        offering: { document: offering },
        name: 'paul-agent',
        inputs: { repositoryUrl: 'https://github.com/example/repo' },
        idempotencyKey: 'idem-key-0007',
      },
    });
    expect(res.statusCode).toBe(201);
    const payload = res.json() as {
      agent: { id: string };
      setup: { ready: boolean; missing: Array<{ kind: string; name: string }> };
    };
    expect(payload.setup.ready).toBe(false);
    expect(payload.setup.missing).toEqual([{ kind: 'connection', name: 'github' }]);
    expect(ctx.runtime.calls.filter((c) => c.op === 'requestStart')).toHaveLength(0);
    const read = await ctx.app.inject({
      method: 'GET',
      url: `/api/agents/${payload.agent.id}/setup`,
      headers: sessionHeaders(ctx.app, OWNER),
    });
    expect(read.json()).toEqual({
      ready: false,
      missing: [{ kind: 'connection', name: 'github' }],
    });
  });

  it('a crash between the intent write and the agent insert resumes on the intended id (#457)', async () => {
    const ledger = memoryRequests();
    // The first insert attempt simulates a process exit: it proves the
    // ledger already names the id at that moment, then creates nothing.
    let intendedAtInsert: string | null = null;
    let crashed = false;
    const store = {
      ...ctx.store,
      async createAgent(input: Parameters<MemoryAgentStore['createAgent']>[0]) {
        intendedAtInsert = (await ledger.get(OWNER.sub, 'idem-key-0457'))?.intendedAgentId ?? null;
        if (!crashed) {
          crashed = true;
          throw new Error('simulated process exit before the insert');
        }
        return ctx.store.createAgent(input);
      },
    };
    const app = await buildApp({
      store: store as MemoryAgentStore,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests: ledger,
      networkGlobalAllow: ['*'],
      lines: [],
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0457'),
      });
      expect(first.statusCode).toBe(500);
      expect(intendedAtInsert).not.toBeNull();
      const row = await ledger.get(OWNER.sub, 'idem-key-0457');
      expect(row?.intendedAgentId).toBe(intendedAtInsert);
      expect(row?.state).toBe('failed');
      // The durable id from BEFORE the retry: the resumed attempt must reuse
      // it, not mint and record a fresh one (which would also satisfy the
      // wrapper's read below).
      const recordedId = row?.intendedAgentId;
      expect(recordedId).not.toBeNull();
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);

      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0457'),
      });
      // This attempt performed the insert, so the route answers 201 (created).
      expect(retry.statusCode).toBe(201);
      const agents = await ctx.store.listOwnedAgents(OWNER.sub);
      expect(agents).toHaveLength(1);
      expect(agents[0]?.id).toBe(recordedId);
      expect(ctx.volumes.calls.filter((call) => call.op === 'provision')).toHaveLength(1);
      // The resumed attempt completed the provisioning: it started the agent
      // once (the spec's "resumes and completes" row).
      expect(ctx.runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a lost intent fence aborts before creating anything (#457)', async () => {
    const ledger = memoryRequests();
    const requests = {
      ...ledger,
      async recordIntendedAgent() {
        return false;
      },
    };
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime: ctx.runtime,
      registry: ctx.registry,
      requests,
      networkGlobalAllow: ['*'],
      lines: [],
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0458'),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(0);
      expect(ctx.volumes.calls.filter((call) => call.op === 'provision')).toHaveLength(0);
      expect(ctx.runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
  it('a retry that keeps failing the host write stays not-ready and never starts (#458)', async () => {
    const store = {
      ...ctx.store,
      async replaceConfig() {
        throw new Error('host write failed');
      },
    };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'running' });
    const app = await buildApp({
      store: store as MemoryAgentStore,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      networkGlobalAllow: ['trusted.example'],
      lines: [],
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0458h'),
      });
      expect(first.statusCode).toBe(201);
      const retry = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0458h'),
      });
      expect(retry.statusCode).toBe(200);
      const payload = retry.json() as {
        agent: { id: string };
        setup: { ready: boolean; missing: Array<{ kind: string }> };
      };
      expect(payload.setup.ready).toBe(false);
      expect(payload.setup.missing).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'hosts' })]),
      );
      expect(runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(0);
      const read = await app.inject({
        method: 'GET',
        url: `/api/agents/${payload.agent.id}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      const readSetup = read.json() as { ready: boolean; missing: Array<{ kind: string }> };
      expect(readSetup.ready).toBe(false);
      expect(readSetup.missing).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'hosts' })]),
      );
    } finally {
      await app.close();
    }
  });

  it('a lost holder at the host guard records no failure on the winner (#458)', async () => {
    const baseStore = ctx.store;
    const entered = deferred();
    const releaseGate = deferred();
    let paused = false;
    const store = {
      ...baseStore,
      async setOfferingAttachFailure(
        agentId: string,
        failure: { code: string; providers: string[] } | null,
      ) {
        if (failure === null && !paused) {
          paused = true;
          entered.resolve();
          await releaseGate.promise;
        }
        return baseStore.setOfferingAttachFailure(agentId, failure);
      },
    };
    const ledger = memoryRequests();
    const stranded = { ...ledger, touch: async () => undefined };
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: store as MemoryAgentStore,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: stranded,
      provisionPollMs: 50,
      provisionLeaseMs: 150,
      provisionHeartbeatMs: 50,
      lines: [],
    });
    try {
      const loserP = app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0458b'),
      });
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const winner = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload: body('paul-agent', 'idem-key-0458b'),
      });
      expect(winner.statusCode).toBe(200);
      const winnerBody = winner.json() as { agent: { id: string } };
      const winnerId = winnerBody.agent.id;
      releaseGate.resolve();
      const loser = await loserP;
      expect(loser.statusCode).toBe(409);
      expect(loser.json()).toMatchObject({ error: { code: 'provisioning_in_progress' } });
      const row = await ctx.store.getAgentWithShares(winnerId);
      expect(row?.agent.offeringHostsError).toBeUndefined();
      expect(row?.agent.offeringStartError).toBeUndefined();
      expect(runtime.calls.filter((call) => call.op === 'requestStart')).toHaveLength(1);
      expect(await ctx.store.listOwnedAgents(OWNER.sub)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a credential value and placeholder never reach the POST or GET setup surfaces (#458)', async () => {
    const document = OFFERING_DOCKUMENT.replace(
      '    - id: github\n      kind: tool\n      source: user\n      required: false',
      '    - id: github\n      kind: tool\n      source: user\n      required: true',
    );
    const credentialStore = createMemoryCredentialStore();
    const runtime = createFakeAgentRuntime({ startStatus: 'running', statusOf: 'off' });
    const app = await buildApp({
      store: ctx.store,
      volumes: ctx.volumes,
      runtime,
      registry: ctx.registry,
      requests: memoryRequests(),
      credentials: { store: credentialStore, gateway: createFakeCredentialGateway() },
      lines: [],
    });
    const value = 'SENTINEL-VALUE-do-not-emit';
    try {
      const payload = {
        offering: { document },
        name: 'paul-agent',
        inputs: { repositoryUrl: 'https://github.com/example/repo' },
        idempotencyKey: 'idem-key-0458v',
      };
      const created = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload,
      });
      expect(created.statusCode).toBe(201);
      const createdBody = created.json() as { agent: { id: string } };
      const agentId = createdBody.agent.id;
      const credential = await app.inject({
        method: 'POST',
        url: `/api/agents/${agentId}/credentials`,
        headers: sessionHeaders(app, OWNER),
        payload: { name: 'github', envVar: 'GITHUB_TOKEN', hosts: ['github.com'], value },
      });
      expect(credential.statusCode).toBe(201);
      const replay = await app.inject({
        method: 'POST',
        url: '/api/agents/from-offering',
        headers: sessionHeaders(app, OWNER),
        payload,
      });
      expect(replay.statusCode).toBe(200);
      const read = await app.inject({
        method: 'GET',
        url: `/api/agents/${agentId}/setup`,
        headers: sessionHeaders(app, OWNER),
      });
      const readBody = read.json() as { ready: boolean };
      expect(readBody.ready).toBe(true);
      // The two setup surfaces carry ids, names and codes only — never the
      // value, the env-var placeholder or a `value` key.
      for (const bodyText of [
        JSON.stringify(createdBody),
        JSON.stringify(replay.json()),
        JSON.stringify(readBody),
      ]) {
        expect(bodyText).not.toContain(value);
        expect(bodyText).not.toContain('GITHUB_TOKEN');
        expect(bodyText).not.toContain('"value"');
      }
      // The credential response may name the env var, never the value.
      expect(JSON.stringify(credential.json())).not.toContain(value);
    } finally {
      await app.close();
    }
  });
});

describe('#367 request hash and inputs', () => {
  it('the hash excludes the key and ignores input ordering', () => {
    const base = {
      offering: { document: DOCUMENT },
      name: 'paul-agent',
      taskInputs: { repositoryUrl: 'https://github.com/example/repo' },
      idempotencyKey: 'idem-key-0001',
    };
    const same = { ...base, idempotencyKey: 'idem-key-9999' };
    expect(provisionRequestHash(base)).toBe(provisionRequestHash(same));
    const different = { ...base, name: 'other' };
    expect(provisionRequestHash(base)).not.toBe(provisionRequestHash(different));
    expect(provisionRequestHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('applyTaskInputs applies defaults, refuses unknown keys and enum violations', async () => {
    const offerings = provisioningOfferings();
    const resolved = await offerings.resolveOffering({ document: DOCUMENT });
    const effective = applyTaskInputs(resolved.offering as Offering, {
      repositoryUrl: 'https://github.com/example/repo',
    });
    expect(effective.goal).toBe('diagnose');
    expect(() => applyTaskInputs(resolved.offering as Offering, { nope: 'x' })).toThrow(
      TaskInputError,
    );
    expect(() =>
      applyTaskInputs(resolved.offering as Offering, {
        repositoryUrl: 'https://github.com/example/repo',
        goal: 'destroy',
      }),
    ).toThrow(TaskInputError);
  });
});
