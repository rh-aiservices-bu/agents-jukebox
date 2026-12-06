// #113 — the exposure lifecycle (decision 4): the pure sandbox projection,
// the proxy-path decision map, the cache/ownership rules and the ensure
// adoption matrix. No HTTP, no real gateway: the gateway surface is a pair
// of spies, exactly the facade shape the instance consumes.
import type {
  Agent,
  AgentOfferingRelease,
  Harness,
  HarnessCatalogEntry,
} from '@agents-jukebox/shared';
import { agentSandboxName, parseImagePin } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import { CreateSandboxRequestSchema, SandboxSpecSchema } from '@ai-openshell/sdk/raw';
import { describe, expect, it, vi } from 'vitest';
import { composeAgentCreateRequest } from '../agents/runtime.js';
import { createAppExposure, readSandboxState } from '../apps/exposure.js';
import { DEFAULT_HARNESS_CATALOG } from '../config.js';
import { composeAgentDriverConfig } from '../driver-config.js';
import type { SandboxSummary, ServiceEndpointView } from '../gateway/client.js';
import { SERVICE_AUTHORIZATION_STRIP } from '../gateway/client.js';
import { deferred } from './helpers/deferred.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const SANDBOX = agentSandboxName(AGENT_ID);
const SANDBOX_ID = `sbx-${SANDBOX}`;
const SERVICE = 'web';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? AGENT_ID;
  return {
    id,
    name: 'my-agent',
    description: '',
    ownerSub: 'owner-sub',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    generation: 1,
    sandboxName: agentSandboxName(id),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** #366 — an agent created from an offering: its recorded `web` pair is the
 *  exposure authority and the harness catalog is never consulted for it. */
function offeringAgent(web?: { serviceName: string; port: number } | null): Agent {
  const iface =
    web === undefined
      ? { primary: 'terminal' as const, supported: ['terminal' as const] }
      : web === null
        ? ({
            primary: 'web',
            supported: ['web'],
            web: null,
          } as unknown as AgentOfferingRelease['runtime']['interface'])
        : {
            primary: 'web' as const,
            supported: ['web' as const],
            web: { serviceName: web.serviceName, port: web.port },
          };
  const offering: AgentOfferingRelease = {
    id: 'example-offering',
    version: '1.0.0',
    source: { source: 'unverified', sha256: 'a'.repeat(64) },
    image: `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0@sha256:${'b'.repeat(64)}`,
    imageDigest: `sha256:${'b'.repeat(64)}`,
    skillRevisions: [],
    runtime: { cpu: '1', memory: '2Gi', volumeSize: '5Gi', interface: iface },
    policyBaseline: {
      version: 1,
      filesystem: { readOnly: [], readWrite: ['/sandbox'] },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    },
  };
  return makeAgent({ offering });
}

function makeRow(over: Partial<HarnessCatalogEntry> = {}): HarnessCatalogEntry {
  const seeded = DEFAULT_HARNESS_CATALOG.ccbox;
  const pin = parseImagePin(seeded.image);
  return {
    key: 'ccbox',
    displayName: null,
    image: seeded.image,
    tag: pin?.tag ?? null,
    digest: pin?.digest ?? null,
    defaultCommand: [],
    cpu: seeded.cpu,
    memory: seeded.memory,
    volumeSize: null,
    enabled: true,
    profileTemplate: null,
    exposedPort: 3000,
    serviceName: SERVICE,
    interfaces: seeded.interfaces,
    sessionCommand: seeded.sessionCommand,
    sessionResume: seeded.sessionResume,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function sandbox(over: Partial<SandboxSummary> = {}): SandboxSummary {
  return {
    id: SANDBOX_ID,
    name: SANDBOX,
    workspace: 'default',
    phase: 'ready',
    labels: { 'agents-jukebox.io/agent': AGENT_ID, 'agents-jukebox.io/kind': 'agent' },
    resourceVersion: '1',
    serviceUrls: {},
    restartCount: 0,
    ...over,
  };
}

function endpoint(over: Partial<ServiceEndpointView> = {}): ServiceEndpointView {
  return {
    sandbox: SANDBOX,
    sandboxId: SANDBOX_ID,
    name: SERVICE,
    targetPort: 3000,
    hostname: 'default--agent--web.openshell.localhost',
    port: 8080,
    ...over,
  };
}

function runningState(): { kind: 'running'; sandbox: SandboxSummary } {
  return { kind: 'running', sandbox: sandbox() };
}

function makeExposure(opts?: {
  row?: HarnessCatalogEntry | undefined;
  listServices?: (sandboxName: string) => Promise<ServiceEndpointView[]>;
  exposeService?: (input: {
    sandbox: string;
    name: string;
    targetPort: number;
    requestId: string;
  }) => Promise<ServiceEndpointView>;
  cacheMs?: number;
  now?: () => number;
  /** #366 — replace the catalog read (a throwing fn proves the offering branch
   *  never consults it). */
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
}) {
  const row = 'row' in (opts ?? {}) ? opts?.row : makeRow();
  const listServices = vi.fn(opts?.listServices ?? (async () => [endpoint()]));
  const exposeService = vi.fn(opts?.exposeService ?? (async () => endpoint()));
  const warn = vi.fn();
  const getHarness = vi.fn(opts?.getHarness ?? (async (_harness: Harness) => row));
  const exposure = createAppExposure({
    gateway: { listServices, exposeService },
    getHarness,
    warn,
    cacheMs: opts?.cacheMs ?? 60_000,
    ...(opts?.now !== undefined ? { now: opts.now } : {}),
  });
  return { exposure, listServices, exposeService, getHarness, warn };
}

describe('readSandboxState', () => {
  it('a miss is not_running', () => {
    expect(readSandboxState(new Map(), makeAgent())).toEqual({ kind: 'not_running' });
  });

  it('a label mismatch is unknown and warns with the sandbox name only', () => {
    const foreign = sandbox({ labels: { 'agents-jukebox.io/agent': 'someone-else' } });
    const onForeign = vi.fn();
    const state = readSandboxState(new Map([[SANDBOX, foreign]]), makeAgent(), onForeign);
    expect(state).toEqual({ kind: 'unknown' });
    expect(onForeign).toHaveBeenCalledWith(SANDBOX);
  });

  it.each([
    ['stopped', 'not_running'],
    ['starting', 'not_running'],
    ['stopping', 'not_running'],
    ['ready', 'running'],
  ] as const)('phase %s projects %s', (phase, kind) => {
    const map = new Map([[SANDBOX, sandbox({ phase })]]);
    expect(readSandboxState(map, makeAgent()).kind).toBe(kind);
  });
});

describe('decide', () => {
  it('a harness without the exposure pair is none and the status reader is never called', async () => {
    const { exposure, listServices } = makeExposure({ row: makeRow({ exposedPort: null }) });
    const readSandbox = vi.fn(async () => runningState());
    expect(await exposure.decide(makeAgent(), readSandbox)).toEqual({ kind: 'none' });
    expect(readSandbox).not.toHaveBeenCalled();
    expect(listServices).not.toHaveBeenCalled();
  });

  it('a legacy bad service name declares no exposure (shared predicate)', async () => {
    const { exposure } = makeExposure({ row: makeRow({ serviceName: 'Bad Name!' }) });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'none',
    });
  });

  it('an unknown sandbox is unavailable(status_unknown)', async () => {
    const { exposure, listServices } = makeExposure();
    expect(await exposure.decide(makeAgent(), async () => ({ kind: 'unknown' }))).toEqual({
      kind: 'unavailable',
      reason: 'status_unknown',
    });
    expect(listServices).not.toHaveBeenCalled();
  });

  it('a stopped agent is not_running and never lists', async () => {
    const { exposure, listServices } = makeExposure();
    expect(await exposure.decide(makeAgent(), async () => ({ kind: 'not_running' }))).toEqual({
      kind: 'not_running',
    });
    expect(listServices).not.toHaveBeenCalled();
  });

  it('a matching endpoint with the agent sandbox id is served and cached', async () => {
    const { exposure, listServices } = makeExposure();
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'endpoint',
      endpoint: endpoint(),
    });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'endpoint',
      endpoint: endpoint(),
    });
    expect(listServices).toHaveBeenCalledTimes(1);
  });

  it('a foreign sandbox id is unavailable(foreign_endpoint), never served', async () => {
    const { exposure, warn } = makeExposure({
      listServices: async () => [endpoint({ sandboxId: 'sbx-other' })],
    });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'unavailable',
      reason: 'foreign_endpoint',
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('an endpoint without a usable address is unusable_endpoint', async () => {
    const { exposure, warn } = makeExposure({
      listServices: async () => [endpoint({ hostname: '' })],
    });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'unavailable',
      reason: 'unusable_endpoint',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('recreate the agent');
  });

  it('no matching endpoint is no_endpoint', async () => {
    const { exposure } = makeExposure({ listServices: async () => [] });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'unavailable',
      reason: 'no_endpoint',
    });
  });

  it('a list failure is list_failed with the error code only', async () => {
    const { exposure, warn } = makeExposure({
      listServices: async () => {
        throw new SdkError('rpc', 'GATEWAY SECRET TEXT');
      },
    });
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'unavailable',
      reason: 'list_failed',
    });
    expect(String(warn.mock.calls[0]?.[0])).toContain('rpc');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('GATEWAY SECRET TEXT');
  });

  it('a cached endpoint whose sandbox id no longer matches is rejected on the hit', async () => {
    const { exposure, listServices } = makeExposure();
    expect((await exposure.decide(makeAgent(), async () => runningState())).kind).toBe('endpoint');
    // The generation turned over: a new sandbox id, same name.
    const nextState = {
      kind: 'running' as const,
      sandbox: sandbox({ id: 'sbx-new-generation' }),
    };
    expect(listServices).toHaveBeenCalledTimes(1);
    expect(await exposure.decide(makeAgent(), async () => nextState)).toEqual({
      kind: 'unavailable',
      reason: 'foreign_endpoint',
    });
  });

  it('forget forces a re-read', async () => {
    const { exposure, listServices } = makeExposure();
    await exposure.decide(makeAgent(), async () => runningState());
    exposure.forget(AGENT_ID);
    await exposure.decide(makeAgent(), async () => runningState());
    expect(listServices).toHaveBeenCalledTimes(2);
  });

  it('the TTL expires a cached decision', async () => {
    let now = 1_000;
    const { exposure, listServices } = makeExposure({ cacheMs: 100, now: () => now });
    await exposure.decide(makeAgent(), async () => runningState());
    now += 101;
    await exposure.decide(makeAgent(), async () => runningState());
    expect(listServices).toHaveBeenCalledTimes(2);
  });

  it('the per-agent cache is bounded (insertion-order eviction)', async () => {
    const { exposure, listServices } = makeExposure();
    const first = makeAgent();
    await exposure.decide(first, async () => runningState());
    for (let i = 0; i < 500; i += 1) {
      const id = `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      await exposure.decide(makeAgent({ id }), async () => runningState());
    }
    await exposure.decide(first, async () => runningState());
    expect(listServices).toHaveBeenCalledTimes(502);
  });

  it('concurrent cold misses share one resolution (single-flight)', async () => {
    const listed = deferred<ServiceEndpointView[]>();
    const { exposure, listServices } = makeExposure({
      listServices: () => listed.promise,
    });
    // Ten asset requests arrive before the first answer settles; the catalog
    // read is a microtask, so await the shared resolution reaching the RPC.
    const pending = Array.from({ length: 10 }, () =>
      exposure.decide(makeAgent(), async () => runningState()),
    );
    await vi.waitFor(() => expect(listServices).toHaveBeenCalledTimes(1));
    listed.resolve([endpoint()]);
    const decisions = await Promise.all(pending);
    expect(decisions).toEqual(
      Array.from({ length: 10 }, () => ({ kind: 'endpoint', endpoint: endpoint() })),
    );
    expect(listServices).toHaveBeenCalledTimes(1);
  });

  it('invalidateCatalog makes the next decision re-read the row (admin edit wins immediately)', async () => {
    let row = makeRow();
    const listServices = vi.fn(async () => [endpoint()]);
    const getHarness = vi.fn(async (_harness: Harness) => row);
    const exposure = createAppExposure({
      gateway: { listServices, exposeService: vi.fn() },
      getHarness,
      warn: vi.fn(),
      cacheMs: 60_000,
    });
    expect((await exposure.decide(makeAgent(), async () => runningState())).kind).toBe('endpoint');
    row = makeRow({ exposedPort: null, serviceName: null });
    expect((await exposure.decide(makeAgent(), async () => runningState())).kind).toBe('endpoint');
    exposure.invalidateCatalog('ccbox');
    expect(await exposure.decide(makeAgent(), async () => runningState())).toEqual({
      kind: 'none',
    });
    expect(getHarness).toHaveBeenCalledTimes(2);
  });

  it('invalidateCatalog drops the cached DECISION of that harness too (a rename is not served for a TTL)', async () => {
    let row = makeRow();
    const listServices = vi.fn(async () => [endpoint()]);
    const exposure = createAppExposure({
      gateway: { listServices, exposeService: vi.fn() },
      getHarness: async () => row,
      warn: vi.fn(),
      cacheMs: 60_000,
    });
    const other = makeAgent({
      id: '00000000-0000-4000-8000-000000000002',
      harness: 'qcbox',
    });
    await exposure.decide(makeAgent(), async () => runningState());
    await exposure.decide(other, async () => runningState());
    expect(listServices).toHaveBeenCalledTimes(2);

    // The cached decision embeds the old service name: a catalog edit must
    // drop it, or a rename is served from the cache for a TTL.
    row = makeRow({ serviceName: 'web2' });
    exposure.invalidateCatalog('ccbox');

    await exposure.decide(makeAgent(), async () => runningState());
    await exposure.decide(other, async () => runningState());
    // ccbox re-resolved (its decision was dropped); qcbox kept its cache.
    expect(listServices).toHaveBeenCalledTimes(3);
  });

  // #366 — the recorded offering is the exposure authority; the harness
  // catalog must not even be READ for such an agent (a throwing read proves
  // the offering branch is what answers).
  it('an offering agent decides from its recorded web interface without a catalog read', async () => {
    const { exposure, getHarness, listServices } = makeExposure({
      getHarness: async () => {
        throw new Error('the catalog must not be read for an offering agent');
      },
      listServices: async () => [endpoint({ name: 'app', targetPort: 8080 })],
    });
    expect(
      await exposure.decide(offeringAgent({ serviceName: 'app', port: 8080 }), async () =>
        runningState(),
      ),
    ).toEqual({ kind: 'endpoint', endpoint: endpoint({ name: 'app', targetPort: 8080 }) });
    expect(getHarness).not.toHaveBeenCalled();
    expect(listServices).toHaveBeenCalledTimes(1);
  });

  it('a corrupted recorded web pair (null) is none, never a read-path throw', async () => {
    const { exposure, getHarness, listServices } = makeExposure();
    expect(await exposure.decide(offeringAgent(null), async () => runningState())).toEqual({
      kind: 'none',
    });
    expect(getHarness).not.toHaveBeenCalled();
    expect(listServices).not.toHaveBeenCalled();
  });

  it('an offering without a web interface is none even when the catalog row declares one', async () => {
    const { exposure, getHarness, listServices } = makeExposure(); // the row declares web
    expect(await exposure.decide(offeringAgent(), async () => runningState())).toEqual({
      kind: 'none',
    });
    expect(getHarness).not.toHaveBeenCalled();
    expect(listServices).not.toHaveBeenCalled();
  });
});

describe('ensure', () => {
  it('a harness without the pair makes no RPC', async () => {
    const { exposure, listServices, exposeService } = makeExposure({
      row: makeRow({ serviceName: null }),
    });
    expect(await exposure.ensure(makeAgent())).toBeUndefined();
    expect(listServices).not.toHaveBeenCalled();
    expect(exposeService).not.toHaveBeenCalled();
  });

  it('adopts a listed endpoint without a second RPC, and caches it', async () => {
    const { exposure, listServices, exposeService } = makeExposure();
    expect(await exposure.ensure(makeAgent())).toEqual(endpoint());
    expect(exposeService).not.toHaveBeenCalled();
    // The cached decision avoids the list on the proxy path.
    await exposure.decide(makeAgent(), async () => runningState());
    expect(listServices).toHaveBeenCalledTimes(1);
  });

  it('a miss exposes with the pair and a fresh requestId, then returns the view', async () => {
    const { exposure, exposeService } = makeExposure({ listServices: async () => [] });
    expect(await exposure.ensure(makeAgent())).toEqual(endpoint());
    expect(exposeService).toHaveBeenCalledTimes(1);
    const input = exposeService.mock.calls[0]?.[0] as {
      sandbox: string;
      name: string;
      targetPort: number;
      requestId: string;
    };
    expect(input.sandbox).toBe(SANDBOX);
    expect(input.name).toBe(SERVICE);
    expect(input.targetPort).toBe(3000);
    expect(input.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('an unusable listed match never re-exposes (already_exists would loop)', async () => {
    const { exposure, exposeService, warn } = makeExposure({
      listServices: async () => [endpoint({ hostname: '' })],
    });
    expect(await exposure.ensure(makeAgent())).toBeUndefined();
    expect(exposeService).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain('recreate the agent');
  });

  it('an expose response without a usable id is never returned; a re-list adopts', async () => {
    let lists = 0;
    const { exposure, listServices, exposeService } = makeExposure({
      listServices: async () => {
        lists += 1;
        return lists === 1 ? [] : [endpoint()];
      },
      exposeService: async () => endpoint({ sandboxId: '', hostname: '' }),
    });
    expect(await exposure.ensure(makeAgent())).toEqual(endpoint());
    expect(exposeService).toHaveBeenCalledTimes(1);
    expect(listServices).toHaveBeenCalledTimes(2);
  });

  it('already_exists adopts from one re-list', async () => {
    let lists = 0;
    const { exposure, exposeService } = makeExposure({
      listServices: async () => {
        lists += 1;
        return lists === 1 ? [] : [endpoint()];
      },
      exposeService: async () => {
        throw new SdkError('already_exists', 'endpoint exists');
      },
    });
    expect(await exposure.ensure(makeAgent())).toEqual(endpoint());
    expect(exposeService).toHaveBeenCalledTimes(1);
  });

  it('a failed expose warns once with the error code only and returns undefined', async () => {
    const { exposure, warn } = makeExposure({
      listServices: async () => [],
      exposeService: async () => {
        throw new SdkError('rpc', 'GATEWAY SECRET TEXT');
      },
    });
    expect(await exposure.ensure(makeAgent())).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('rpc');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('GATEWAY SECRET TEXT');
  });

  // #366 — the offering pair, not the catalog pair, is exposed; no catalog
  // read happens for an offering agent.
  it('an offering agent exposes its recorded pair without a catalog read', async () => {
    const { exposure, exposeService, getHarness } = makeExposure({
      getHarness: async () => {
        throw new Error('the catalog must not be read for an offering agent');
      },
      listServices: async () => [],
    });
    await exposure.ensure(offeringAgent({ serviceName: 'app', port: 8080 }));
    expect(getHarness).not.toHaveBeenCalled();
    expect(exposeService).toHaveBeenCalledTimes(1);
    expect(exposeService).toHaveBeenCalledWith(
      expect.objectContaining({ sandbox: SANDBOX, name: 'app', targetPort: 8080 }),
    );
  });

  it('an offering without a web interface makes no RPC even when the catalog declares one', async () => {
    const { exposure, listServices, exposeService, getHarness } = makeExposure();
    expect(await exposure.ensure(offeringAgent())).toBeUndefined();
    expect(getHarness).not.toHaveBeenCalled();
    expect(listServices).not.toHaveBeenCalled();
    expect(exposeService).not.toHaveBeenCalled();
  });
});

describe('#113 composer', () => {
  it('emits the inline exposure at the create request TOP LEVEL with the NUMERIC strip enum', () => {
    const agent = makeAgent();
    const runtime = DEFAULT_HARNESS_CATALOG.ccbox;
    const req = composeAgentCreateRequest({
      agent,
      workspace: 'default',
      runtime,
      environment: {},
      providers: [],
      networkPolicy: [],
      requestId: 'req-1',
      serviceExposure: { service: SERVICE, targetPort: 3000 },
    });
    expect(SERVICE_AUTHORIZATION_STRIP).toBe(1);
    expect(req.serviceExposures).toEqual([
      { service: SERVICE, targetPort: 3000, authorizationMode: 1 },
    ]);
    // proto truth: `service_exposures` is a field of `CreateSandboxRequest`,
    // NOT of `SandboxSpec`; a `spec`-nested value is silently dropped by
    // protobuf-es normalisation before the wire.
    expect(CreateSandboxRequestSchema.fields.map((field) => field.localName)).toContain(
      'serviceExposures',
    );
    expect(SandboxSpecSchema.fields.some((field) => field.localName === 'serviceExposures')).toBe(
      false,
    );
    expect(req.spec).not.toHaveProperty('serviceExposures');
    expect(req.spec.template.driverConfig).toEqual(
      composeAgentDriverConfig({ agentClaim: agent.volumeName }),
    );
  });

  it('omits the field entirely without an exposure (byte-identical otherwise)', () => {
    const agent = makeAgent();
    const req = composeAgentCreateRequest({
      agent,
      workspace: 'default',
      runtime: DEFAULT_HARNESS_CATALOG.ccbox,
      environment: {},
      providers: [],
      networkPolicy: [],
      requestId: 'req-1',
    });
    expect(req).not.toHaveProperty('serviceExposures');
    expect(req.spec).not.toHaveProperty('serviceExposures');
  });
});
