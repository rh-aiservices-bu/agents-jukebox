// #80 — unit tests for `agents/runtime.ts`: status projection, the
// per-transition requestId, the inline create shape, and the
// start/stop/recreate state machine over a fake gateway (no cluster).
// Exemplar: `helpers/agents.ts`'s `createFakeAgentRuntime` is the
// route-layer fake this file does NOT use (this file fakes the gateway
// instead, one layer down).
import type {
  Agent,
  AgentConfig,
  AgentOfferingRelease,
  ApprovedNetworkRule,
  Harness,
  HarnessCatalogEntry,
} from '@agents-jukebox/shared';
import {
  agentSandboxName,
  HARNESS_BINARIES,
  HARNESS_NAMES,
  parseImagePin,
  SESSION_ENV_NAMES,
} from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import { describe, expect, it, type Mock, vi } from 'vitest';
import { loadAgentLockConfig, withAgentLock } from '../agents/agent-lock.js';
import type { AgentRuntime, AgentRuntimeGateway } from '../agents/runtime.js';
import {
  AgentRuntimeError,
  type AgentRuntimeErrorCode,
  agentRequestId,
  composeAgentCreateRequest,
  composeAgentEnvironment,
  createAgentRuntime,
  loadAgentRuntimeConfig,
  projectAgentStatus,
  resolveAgentRuntime,
} from '../agents/runtime.js';
import type { HarnessRuntimeConfig } from '../config.js';
import {
  AgentNotFoundError,
  type MarkConfigAppliedResult,
  type PolicyOverrideRow,
} from '../db/index.js';
import { composeAgentDriverConfig } from '../driver-config.js';
import {
  type AgentCreateRequest,
  MUTATING_ABORT_MESSAGE,
  type SandboxSummary,
  SERVICE_AUTHORIZATION_STRIP,
} from '../gateway/client.js';
import {
  assertOfferingHarnessEnabled,
  validateOfferingImage,
  validateOfferingRuntime,
} from '../offerings/accept.js';
import { DEFAULT_APPROVED_OFFERING_REGISTRIES, OfferingError } from '../offerings/types.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import type { CeilingState, NetworkCeilingProvider } from '../policy/network-ceiling.js';
import type { ChannelKeyStore } from '../sessions/index.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const SANDBOX_NAME = agentSandboxName(AGENT_ID);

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

function harnessCatalogFixture(): Record<Harness, HarnessRuntimeConfig> {
  const entry: HarnessRuntimeConfig = {
    image: `quay.io/example/ccbox:2.1.303-1@sha256:${'a'.repeat(64)}`,
    cpu: '2',
    memory: '4Gi',
  };
  return { ccbox: entry, ocbox: entry, qcbox: entry, cxbox: entry, ompbox: entry };
}

/** #366 — the recorded release of a test offering. Its image is on the
 *  shipped approved registry and differs from the catalog fixture on purpose:
 *  a catalog row that moved on must never change an offering agent's runtime. */
const RECORDED_OFFERING_IMAGE = `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0-9@sha256:${'e'.repeat(64)}`;

function offeringRelease(overrides: Partial<AgentOfferingRelease> = {}): AgentOfferingRelease {
  const platform = composeAgentPolicy({});
  return {
    id: 'example-offering',
    version: '1.0.0',
    source: {
      repository: 'https://github.com/rh-aiservices-bu/record-store',
      revision: 'f'.repeat(40),
      path: 'offerings/example.yaml',
    },
    image: RECORDED_OFFERING_IMAGE,
    imageDigest: `sha256:${'e'.repeat(64)}`,
    skillRevisions: [],
    runtime: {
      cpu: '1',
      memory: '2Gi',
      volumeSize: '5Gi',
      interface: { primary: 'terminal', supported: ['terminal'] },
    },
    policyBaseline: {
      version: 1,
      filesystem: {
        readOnly: [...platform.filesystem.readOnly],
        readWrite: [...platform.filesystem.readWrite],
      },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    },
    ...overrides,
  };
}

/** #90 — a catalog row shaped like the boot seed's (pin metadata parsed from
 *  the compiled fixture, every nullable column unset). `over` extends the
 *  row for the #354 session tests (chat declaration). */
function makeCatalogRow(
  harness: Harness,
  over: Partial<HarnessCatalogEntry> = {},
): HarnessCatalogEntry {
  const seeded = harnessCatalogFixture()[harness];
  const pin = parseImagePin(seeded.image);
  return {
    key: harness,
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
    exposedPort: null,
    serviceName: null,
    interfaces: ['terminal'],
    sessionCommand: [],
    sessionResume: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function sandbox(overrides: Partial<SandboxSummary> = {}): SandboxSummary {
  return {
    id: 'sbx-1',
    name: SANDBOX_NAME,
    workspace: 'default',
    phase: 'ready',
    labels: { 'agents-jukebox.io/agent': AGENT_ID, 'agents-jukebox.io/kind': 'agent' },
    resourceVersion: '1',
    serviceUrls: {},
    restartCount: 0,
    ...overrides,
  };
}

describe('projectAgentStatus', () => {
  it('null sandbox -> off', () => {
    expect(projectAgentStatus(null, AGENT_ID)).toBe('off');
  });

  it('a label mismatch -> error regardless of phase', () => {
    expect(
      projectAgentStatus(
        sandbox({ labels: { 'agents-jukebox.io/agent': 'someone-else' } }),
        AGENT_ID,
      ),
    ).toBe('error');
  });

  const cases: Array<[SandboxSummary['phase'], ReturnType<typeof projectAgentStatus>]> = [
    ['stopped', 'off'],
    ['completed', 'off'],
    ['provisioning', 'starting'],
    ['starting', 'starting'],
    ['ready', 'running'],
    ['stopping', 'stopping'],
    ['deleting', 'stopping'],
    ['suspending', 'stopping'],
    ['suspended', 'off'],
    ['error', 'error'],
    ['unknown', 'error'],
    ['unspecified', 'error'],
  ];
  it.each(cases)('phase %s -> %s', (phase, expected) => {
    expect(projectAgentStatus(sandbox({ phase }), AGENT_ID)).toBe(expected);
  });
});

describe('agentRequestId', () => {
  const base = { workspace: 'default', agentId: AGENT_ID, generation: 1 } as const;

  it('produces a hyphenated UUID with version nibble 5', () => {
    const id = agentRequestId({ ...base, op: 'create' });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('is deterministic for the same inputs', () => {
    const a = agentRequestId({ ...base, op: 'create' });
    const b = agentRequestId({ ...base, op: 'create' });
    expect(a).toBe(b);
  });

  it('differs across op, generation, sandboxId and resourceVersion', () => {
    const create = agentRequestId({ ...base, op: 'create' });
    const start = agentRequestId({
      ...base,
      op: 'start',
      sandboxId: 'sbx-1',
      resourceVersion: '1',
    });
    const generation2 = agentRequestId({ ...base, op: 'create', generation: 2 });
    const diffSandbox = agentRequestId({
      ...base,
      op: 'start',
      sandboxId: 'sbx-2',
      resourceVersion: '1',
    });
    const diffVersion = agentRequestId({
      ...base,
      op: 'start',
      sandboxId: 'sbx-1',
      resourceVersion: '2',
    });
    const ids = [create, start, generation2, diffSandbox, diffVersion];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(['start', 'stop'] as const)('%s without sandboxId/resourceVersion throws', (op) => {
    expect(() => agentRequestId({ ...base, op })).toThrow(/requires sandboxId and resourceVersion/);
  });
});

describe('composeAgentEnvironment', () => {
  it('merges shared + derived keys, with HOME forced last', () => {
    const env = composeAgentEnvironment('ccbox', { FOO: 'bar' });
    expect(env.FOO).toBe('bar');
    expect(env.HOME).toBe('/sandbox/home');
  });

  it('a shared-env HOME is dropped and the warn hook gets the key only', () => {
    const warned: string[] = [];
    const env = composeAgentEnvironment('ccbox', { HOME: '/evil' }, {}, (key) => warned.push(key));
    expect(env.HOME).toBe('/sandbox/home');
    expect(warned).toEqual(['HOME']);
  });

  it('an empty shared env still yields { HOME }', () => {
    const env = composeAgentEnvironment('ccbox', {});
    expect(env.HOME).toBe('/sandbox/home');
  });

  it('an agent-only key appears and an agent key equal to a shared key wins', () => {
    const env = composeAgentEnvironment(
      'ccbox',
      { FOO: 'shared' },
      {
        FOO: 'agent',
        M9_ENV_PROBE: '1',
      },
    );
    expect(env.FOO).toBe('agent');
    expect(env.M9_ENV_PROBE).toBe('1');
  });

  it('each reserved family is dropped and reported key-only', () => {
    const warned: string[] = [];
    const env = composeAgentEnvironment(
      'ccbox',
      {},
      { HOME: 'x', PATH: 'y', TMUX_X: 'z', JUKEBOX_LLM_MODEL: 'm', ANTHROPIC_MODEL: 'a' },
      (key) => warned.push(key),
    );
    // HOME is forced last (AGENT_HOME_MOUNT_PATH) — the agent value 'x'
    // is dropped and the mount path wins; the other four keys are absent.
    expect(env.HOME).toBe('/sandbox/home');
    for (const key of ['PATH', 'TMUX_X', 'JUKEBOX_LLM_MODEL', 'ANTHROPIC_MODEL']) {
      expect(Object.hasOwn(env, key)).toBe(false);
    }
    expect([...warned].sort()).toEqual(
      ['ANTHROPIC_MODEL', 'HOME', 'JUKEBOX_LLM_MODEL', 'PATH', 'TMUX_X'].sort(),
    );
  });

  it('a shared-env HOME is still dropped and the value still forced with an agent env present', () => {
    const warned: string[] = [];
    const env = composeAgentEnvironment('ccbox', { HOME: '/shared' }, { A: '1' }, (key) =>
      warned.push(key),
    );
    expect(env.HOME).toBe('/sandbox/home');
    expect(env.A).toBe('1');
    expect(warned).toEqual(['HOME']);
  });

  it('derived keys win over agent and shared env', () => {
    const env = composeAgentEnvironment(
      'qcbox',
      { JUKEBOX_LLM_BASE_URL: 'https://maas.example/v1', JUKEBOX_LLM_MODEL: 'm1' },
      { EXTRA: 'e' },
    );
    expect(env.OPENAI_BASE_URL).toBe('https://maas.example/v1');
    expect(env.OPENAI_MODEL).toBe('m1');
    expect(env.EXTRA).toBe('e');
    expect(env.HOME).toBe('/sandbox/home');
  });

  it("empty agent env reproduces today's output byte-for-byte", () => {
    expect(composeAgentEnvironment('ccbox', { FOO: 'bar' }, {})).toEqual(
      composeAgentEnvironment('ccbox', { FOO: 'bar' }),
    );
    expect(composeAgentEnvironment('ccbox', { FOO: 'bar' }, {})).toEqual({
      FOO: 'bar',
      HOME: '/sandbox/home',
    });
  });

  // #354 — byte identity when the session input is absent: for every
  // harness, the composed environment is exactly today's shape and carries
  // no `JUKEBOX_*` key. Pinned as a literal (not compared against the same
  // post-change call with an explicit `undefined`, which is the same path).
  it.each(HARNESS_NAMES)('off: %s adds no JUKEBOX_* key without a session input', (harness) => {
    const env = composeAgentEnvironment(harness, { FOO: 'bar' }, { EXTRA: 'e' });
    expect(Object.keys(env).filter((key) => key.startsWith('JUKEBOX_'))).toEqual([]);
    expect(env).toEqual({ FOO: 'bar', EXTRA: 'e', HOME: '/sandbox/home' });
  });

  // #354 — on: exactly the four non-secret session keys, the command as a
  // JSON argv array, and no token key.
  it('on: adds exactly the four SESSION_ENV_NAMES keys with the composed values', () => {
    const env = composeAgentEnvironment('ocbox', { FOO: 'bar' }, {}, undefined, {
      agentId: AGENT_ID,
      channelUrl: `wss://console.test/agent-channel/${AGENT_ID}`,
      sessionCommand: ['opencode', 'acp'],
      permissionTimeoutS: 300,
    });
    expect(
      Object.keys(env)
        .filter((key) => key.startsWith('JUKEBOX_'))
        .sort(),
    ).toEqual(Object.values(SESSION_ENV_NAMES).sort());
    expect(env[SESSION_ENV_NAMES.channelUrl]).toBe(`wss://console.test/agent-channel/${AGENT_ID}`);
    expect(env[SESSION_ENV_NAMES.agentId]).toBe(AGENT_ID);
    expect(JSON.parse(env[SESSION_ENV_NAMES.sessionCommand] ?? '')).toEqual(['opencode', 'acp']);
    expect(env[SESSION_ENV_NAMES.permissionTimeout]).toBe('300');
    expect(Object.hasOwn(env, 'JUKEBOX_CHANNEL_TOKEN')).toBe(false);
    expect(env.HOME).toBe('/sandbox/home');
  });

  it('on: overwrites a shared-env session key (the composer is authoritative)', () => {
    const env = composeAgentEnvironment(
      'ocbox',
      { JUKEBOX_CHANNEL_URL: 'wss://evil.example/x' },
      {},
      undefined,
      {
        agentId: AGENT_ID,
        channelUrl: `wss://console.test/agent-channel/${AGENT_ID}`,
        sessionCommand: ['opencode', 'acp'],
        permissionTimeoutS: 90,
      },
    );
    expect(env[SESSION_ENV_NAMES.channelUrl]).toBe(`wss://console.test/agent-channel/${AGENT_ID}`);
    expect(env[SESSION_ENV_NAMES.permissionTimeout]).toBe('90');
  });
});

describe('composeAgentCreateRequest', () => {
  it('builds the exact field-for-field shape, no workloadTemplate', () => {
    const agent = makeAgent();
    const runtime = harnessCatalogFixture().ccbox;
    const req = composeAgentCreateRequest({
      agent,
      workspace: 'default',
      runtime,
      environment: { HOME: '/sandbox/home' },
      providers: [],
      networkPolicy: [],
      requestId: 'req-1',
    });
    expect(req).toEqual({
      name: agent.sandboxName,
      labels: {
        'agents-jukebox.io/agent': agent.id,
        'agents-jukebox.io/kind': 'agent',
      },
      spec: {
        template: {
          image: runtime.image,
          resources: { limits: { cpu: runtime.cpu, memory: runtime.memory } },
          driverConfig: composeAgentDriverConfig({ agentClaim: agent.volumeName }),
        },
        environment: { HOME: '/sandbox/home' },
        policy: { ...composeAgentPolicy({}), networkPolicies: {} },
        providers: [],
        command: [],
        tty: true,
        restartPolicy: expect.anything(),
      },
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      requestId: 'req-1',
    });
    expect(req).not.toHaveProperty('workloadTemplate');
    expect(req.name).toBe(agent.sandboxName);
  });

  it('providers is [] when the configured provider name is empty', () => {
    const agent = makeAgent();
    const req = composeAgentCreateRequest({
      agent,
      workspace: 'default',
      runtime: harnessCatalogFixture().ccbox,
      environment: {},
      providers: [],
      networkPolicy: [],
      requestId: 'req-1',
    });
    expect(req.spec.providers).toEqual([]);
  });

  // #354 — byte identity: the exact same array reference, same order/dupes.
  it('off: providers is the input array itself and command stays []', () => {
    const providers = ['m8-ocbox-opencode-maas', 'dup', 'dup'];
    const req = composeAgentCreateRequest({
      agent: makeAgent({ harness: 'ocbox' }),
      workspace: 'default',
      runtime: harnessCatalogFixture().ocbox,
      environment: {},
      providers,
      networkPolicy: [],
      requestId: 'req-1',
    });
    expect(req.spec.providers).toBe(providers);
    expect(req.spec.command).toEqual([]);
  });

  // #354 — on: the channel provider is appended once (deduped) and the
  // session command never becomes the sandbox command.
  it('on: appends the channel provider exactly once and keeps command []', () => {
    const req = composeAgentCreateRequest({
      agent: makeAgent({ harness: 'ocbox' }),
      workspace: 'default',
      runtime: harnessCatalogFixture().ocbox,
      environment: {},
      providers: ['m8-ocbox-opencode-maas', `aj-channel-${AGENT_ID}`],
      networkPolicy: [],
      requestId: 'req-1',
      session: {
        agentId: AGENT_ID,
        channelUrl: `wss://console.test/agent-channel/${AGENT_ID}`,
        sessionCommand: ['opencode', 'acp'],
        permissionTimeoutS: 300,
        providerName: `aj-channel-${AGENT_ID}`,
      },
    });
    expect(req.spec.providers).toEqual(['m8-ocbox-opencode-maas', `aj-channel-${AGENT_ID}`]);
    expect(req.spec.command).toEqual([]);
  });
});

// #366 — the recorded release is the runtime on every create and recreate.
// The offering acceptance checks and the strict baseline live beside it.
describe('offering-pinned runtime (#366)', () => {
  it('an agent with a recorded release composes that image and those resources', () => {
    const agent = makeAgent({ offering: offeringRelease() });
    const catalog = makeCatalogRow('ccbox', {
      image: `quay.io/example/ccbox:9.9.9@sha256:${'1'.repeat(64)}`,
      cpu: '8',
      memory: '16Gi',
    });
    const runtime = resolveAgentRuntime({
      agent,
      catalog,
      defaults: harnessCatalogFixture(),
      approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
    });
    expect(runtime).toEqual({ image: RECORDED_OFFERING_IMAGE, cpu: '1', memory: '2Gi' });
    const req = composeAgentCreateRequest({
      agent,
      workspace: 'default',
      runtime,
      environment: {},
      providers: [],
      networkPolicy: [],
      requestId: 'req-offering',
    });
    expect(req.spec.template.image).toBe(RECORDED_OFFERING_IMAGE);
    expect(req.spec.template.resources).toEqual({ limits: { cpu: '1', memory: '2Gi' } });
  });

  it('an agent created the old way resolves the catalog row exactly as before', () => {
    const agent = makeAgent();
    const catalog = makeCatalogRow('ccbox', {
      image: `quay.io/example/ccbox:3.0.0@sha256:${'2'.repeat(64)}`,
      cpu: '4',
      memory: '8Gi',
    });
    expect(
      resolveAgentRuntime({
        agent,
        catalog,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toEqual({ image: catalog.image, cpu: '4', memory: '8Gi' });
    expect(
      resolveAgentRuntime({
        agent,
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toEqual(harnessCatalogFixture().ccbox);
  });

  it('recreate keeps the recorded image after the catalog row moved on', async () => {
    const recorded = offeringRelease();
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {}),
        createAgentSandbox: vi.fn(async () => ({ sandboxId: 'sbx-2' })),
      },
      getHarness: vi.fn(async () =>
        makeCatalogRow('ccbox', {
          image: `quay.io/example/ccbox:9.9.9@sha256:${'1'.repeat(64)}`,
          cpu: '8',
          memory: '16Gi',
        }),
      ),
      // Production `bumpGeneration` is `UPDATE … RETURNING *`, so the bumped
      // row keeps the recorded release; mirror that here.
      bumpGeneration: vi.fn(async (id: string) =>
        makeAgent({ id, generation: 2, offering: recorded }),
      ),
    });
    await runtime.recreate(makeAgent({ offering: recorded }));
    const req = gatewayCall(gateway);
    expect(req.spec.template.image).toBe(recorded.image);
    expect(req.spec.template.resources).toEqual({ limits: { cpu: '1', memory: '2Gi' } });
  });

  it('a recorded web interface drives the create service exposure, not the catalog pair', async () => {
    const recorded = offeringRelease({
      runtime: {
        cpu: '1',
        memory: '2Gi',
        volumeSize: '5Gi',
        interface: {
          primary: 'web',
          supported: ['web', 'terminal'],
          web: { serviceName: 'app', port: 8080 },
        },
      },
    });
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {}),
        createAgentSandbox: vi.fn(async () => ({ sandboxId: 'sbx-2' })),
      },
      // The catalog declares a DIFFERENT exposure; the offering must win.
      getHarness: vi.fn(async () =>
        makeCatalogRow('ccbox', { exposedPort: 3000, serviceName: 'web-ui' }),
      ),
      bumpGeneration: vi.fn(async (id: string) =>
        makeAgent({ id, generation: 2, offering: recorded }),
      ),
    });
    await runtime.recreate(makeAgent({ offering: recorded }));
    expect(gatewayCall(gateway).serviceExposures).toEqual([
      { service: 'app', targetPort: 8080, authorizationMode: SERVICE_AUTHORIZATION_STRIP },
    ]);
  });

  it('a corrupted recorded runtime refuses with the typed offering error, never an untyped 500', async () => {
    const corrupted = offeringRelease({
      runtime: { cpu: 'lots' } as unknown as AgentOfferingRelease['runtime'],
    });
    expect(() =>
      resolveAgentRuntime({
        agent: makeAgent({ offering: corrupted }),
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toThrow(OfferingError);

    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {}),
      },
      bumpGeneration: vi.fn(async (id: string) =>
        makeAgent({ id, generation: 2, offering: corrupted }),
      ),
    });
    await expect(runtime.recreate(makeAgent({ offering: corrupted }))).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('the runtime validator refuses a null or incomplete recorded web pair', () => {
    const base = offeringRelease().runtime;
    const corrupted = (web: unknown): AgentOfferingRelease['runtime'] =>
      ({
        ...base,
        interface: { primary: 'web', supported: ['web'], web },
      }) as unknown as AgentOfferingRelease['runtime'];
    for (const web of [null, { port: 8080 }, { serviceName: 'app' }]) {
      expect(() => validateOfferingRuntime(corrupted(web))).toThrow(OfferingError);
      try {
        validateOfferingRuntime(corrupted(web));
      } catch (err) {
        expect((err as OfferingError).requirement).toBe('runtime.interface');
      }
    }
    expect(() =>
      validateOfferingRuntime(null as unknown as AgentOfferingRelease['runtime']),
    ).toThrow(OfferingError);
    expect(() => validateOfferingRuntime(base)).not.toThrow();
    expect(() =>
      validateOfferingRuntime(corrupted({ serviceName: 'app', port: 8080 })),
    ).not.toThrow();
  });

  it('a corrupted recorded baseline refuses with the typed offering error', () => {
    const corrupted = offeringRelease({
      policyBaseline: { version: 1 } as unknown as AgentOfferingRelease['policyBaseline'],
    });
    try {
      resolveAgentRuntime({
        agent: makeAgent({ offering: corrupted }),
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      });
      throw new Error('expected the corrupted baseline to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(OfferingError);
      expect((err as OfferingError).requirement).toBe('openshell.policy');
    }
  });

  it('a recorded release from an unapproved registry refuses the recreate', async () => {
    const recorded = offeringRelease({
      image: `quay.io/not-approved/ccbox:1.0.0@sha256:${'3'.repeat(64)}`,
      imageDigest: `sha256:${'3'.repeat(64)}`,
    });
    expect(() =>
      resolveAgentRuntime({
        agent: makeAgent({ offering: recorded }),
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toThrow(OfferingError);

    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {}),
      },
      bumpGeneration: vi.fn(async (id: string) =>
        makeAgent({ id, generation: 2, offering: recorded }),
      ),
    });
    await expect(runtime.recreate(makeAgent({ offering: recorded }))).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('a recorded baseline that dropped a platform grant refuses the create', () => {
    const baseline = offeringRelease().policyBaseline;
    const dropped = offeringRelease({
      policyBaseline: {
        ...baseline,
        filesystem: {
          readOnly: baseline.filesystem.readOnly.filter((path) => path !== '/etc'),
          readWrite: [...baseline.filesystem.readWrite],
        },
      },
    });
    expect(() =>
      resolveAgentRuntime({
        agent: makeAgent({ offering: dropped }),
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toThrow(OfferingError);
  });

  it('a shared offering agent must keep the shared-mount grant in its baseline', () => {
    const agent = makeAgent({ sharedVolumeName: 'team-a', offering: offeringRelease() });
    expect(() =>
      resolveAgentRuntime({
        agent,
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).toThrow(OfferingError);
    const withMount = makeAgent({
      sharedVolumeName: 'team-a',
      offering: (() => {
        const recorded = offeringRelease();
        recorded.policyBaseline.filesystem.readWrite.push('/sandbox/shared/team-a');
        return recorded;
      })(),
    });
    expect(() =>
      resolveAgentRuntime({
        agent: withMount,
        catalog: undefined,
        defaults: harnessCatalogFixture(),
        approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
      }),
    ).not.toThrow();
  });

  it('the acceptance checks refuse a tag without a digest, an unapproved registry and a disabled harness', () => {
    expect(() =>
      validateOfferingImage(
        'quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0',
        DEFAULT_APPROVED_OFFERING_REGISTRIES,
      ),
    ).toThrow(OfferingError);
    expect(() => validateOfferingImage(RECORDED_OFFERING_IMAGE, ['quay.io/other'])).toThrow(
      OfferingError,
    );
    expect(() =>
      validateOfferingImage(RECORDED_OFFERING_IMAGE, DEFAULT_APPROVED_OFFERING_REGISTRIES),
    ).not.toThrow();
    expect(() => assertOfferingHarnessEnabled(undefined)).toThrow(OfferingError);
    expect(() => assertOfferingHarnessEnabled({ enabled: false })).toThrow(OfferingError);
    expect(() => assertOfferingHarnessEnabled({ enabled: true })).not.toThrow();
    try {
      assertOfferingHarnessEnabled({ enabled: false });
    } catch (err) {
      expect((err as OfferingError).requirement).toBe('runtime.harness');
    }
  });
});

function makeGateway(overrides: Partial<AgentRuntimeGateway> = {}): AgentRuntimeGateway {
  return {
    createAgentSandbox: vi.fn(async () => ({ sandboxId: 'sbx-1' })),
    getSandbox: vi.fn(async () => {
      throw new SdkError('not_found', 'no sandbox');
    }),
    listSandboxes: vi.fn(async () => []),
    startSandbox: vi.fn(async () => {}),
    stopSandbox: vi.fn(async () => {}),
    deleteAndWait: vi.fn(async () => {}),
    updateNetworkPolicy: vi.fn(async () => ({
      version: 1,
      policyHash: 'h',
      settingsRevision: 'r',
      deleted: false,
    })),
    listPlatformProfiles: vi.fn(async () => []),
    importPlatformProfiles: vi.fn(async () => ({
      diagnostics: [],
      profiles: [],
      imported: true,
    })),
    updatePlatformProfile: vi.fn(async () => ({ diagnostics: [], updated: true })),
    createProvider: vi.fn(async () => {}),
    deleteProvider: vi.fn(async () => {}),
    deleteProviderProfile: vi.fn(async () => {}),
    // #354 — the session-host start's one bounded exec.
    execStream: vi.fn(async function* () {
      yield { type: 'exit' as const, exitCode: 0 };
    }),
    ...overrides,
  };
}

function makeRuntimeDeps(opts?: {
  gateway?: Partial<AgentRuntimeGateway>;
  bumpGeneration?: (id: string) => Promise<Agent | undefined>;
  readSharedEnv?: () => Promise<Record<string, string>>;
  // #177 — rows carry the declared hosts (the attach filter reads them);
  listCredentialProviders?: (
    agentId: string,
  ) => Promise<Array<{ providerName: string; hosts: readonly string[] }>>;
  getConfig?: (id: string) => Promise<AgentConfig>;
  markConfigApplied?: (
    id: string,
    generation: number,
    composedVersion: number,
  ) => Promise<MarkConfigAppliedResult | undefined>;
  listApprovedNetworkRules?: (agentId: string) => Promise<ApprovedNetworkRule[]>;
  providers?: Record<Harness, string>;
  // #86: the admin ceiling under test (defaults to the open ceiling).
  networkGlobalAllow?: readonly string[];
  // #90: the catalog row under test; default `undefined` = no row, so every
  // existing test exercises the compiled-defaults fallback.
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  // #91: the live ceiling source; default `undefined` = the static
  // `networkGlobalAllow` fallback.
  networkCeiling?: NetworkCeilingProvider;
  // #92: the attached shared providers (names + hosts); default `undefined`
  // = the dep unwired (DB-free apps) — the pre-#92 behavior.
  listSharedProviders?: (
    agentId: string,
  ) => Promise<Array<{ providerName: string; hosts: readonly string[] }>>;
  // #93: the stored policy override row (raw YAML); default `undefined` =
  // no override (the composer's default policy path).
  getPolicyOverride?: (agentId: string) => Promise<PolicyOverrideRow | undefined>;
  // #179: the in-lock row re-check source; default resolves the fixture
  // agent — override (or throw) to simulate a concurrent delete. Also
  // returned so tests can flip it mid-test (the deferred T2/T5 cases).
  getAgentWithShares?: (id: string) => Promise<{ agent: Agent; shares: never[] } | undefined>;
  // #179: the lock's bounded wait; default 5s keeps contention tests fast
  // while no test relies on a longer queue.
  lockWaitMs?: number;
  // #183 — the statusMap cache's TTL; default (absent) = the compiled-in
  // 3000, so the pre-#183 call-count expectations inside the TTL keep
  // passing unchanged only where they never called statusMap twice.
  statusMapCacheMs?: number;
  // #148 — the injected warn sink; absent = the production `console.warn`
  // default, which the ten console-spy cases in this file prove.
  warn?: (message: string) => void;
  // #113 — the exposure instance seam (index.ts's one shared object).
  appExposure?: { ensure: Mock; forget: Mock };
  // #353/#354 — the session channel wiring. Absent = pre-#354 (no
  // provider, no session env, no host start).
  channel?: {
    keyStore: ChannelKeyStore;
    publicOrigin: string;
    permissionTimeoutS?: number;
  };
}) {
  const gateway = makeGateway(opts?.gateway);
  const bumpGeneration =
    opts?.bumpGeneration ?? vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
  const readSharedEnv = opts?.readSharedEnv ?? vi.fn(async () => ({}));
  const getConfig =
    opts?.getConfig ??
    vi.fn(async () => ({
      allowedHosts: [],
      env: {},
      configVersion: 0,
      appliedGeneration: 0,
      restartRequired: false,
      updatedAt: null,
    }));
  const markConfigApplied =
    opts?.markConfigApplied ??
    vi.fn(
      async (): Promise<MarkConfigAppliedResult> => ({
        applied: true,
        config: {
          allowedHosts: [],
          env: {},
          configVersion: 0,
          appliedGeneration: 0,
          restartRequired: false,
          updatedAt: null,
        },
      }),
    );
  const listCredentialProviders =
    opts?.listCredentialProviders ?? vi.fn(async (_agentId: string) => []);
  // #111 — the approved-rule rows for the create-path compose (defaults to
  // an empty list; tests may override).
  const listApprovedNetworkRules =
    opts?.listApprovedNetworkRules ?? vi.fn(async (_agentId: string) => []);
  const getHarness = opts?.getHarness ?? vi.fn(async (_harness: Harness) => undefined);
  // #179 — the in-lock re-check source. The default mirrors the production
  // store for a single-agent fixture: it returns the agent the runtime was
  // last called with (each public method registers it), so per-test
  // overrides (sharedVolumeName, storageMode, generation) flow through.
  // A test overrides the fn itself to simulate a row deleted between the
  // route's auth read and the lock.
  let lastAgent: Agent | undefined;
  const getAgentWithShares =
    opts?.getAgentWithShares ??
    vi.fn(async (id: string) => ({ agent: lastAgent ?? makeAgent({ id }), shares: [] }));
  const runtime = createAgentRuntime({
    gateway,
    store: {
      bumpGeneration,
      getConfig,
      markConfigApplied,
      listApprovedNetworkRules,
      getPolicyOverride: opts?.getPolicyOverride ?? vi.fn(async (_agentId: string) => undefined),
      getAgentWithShares,
    },
    config: {
      workspace: 'default',
      harnessCatalog: harnessCatalogFixture(),
      providers: opts?.providers ?? { ccbox: '', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      networkGlobalAllow: opts?.networkGlobalAllow ?? ['*'],
    },
    readSharedEnv,
    listCredentialProviders,
    getHarness,
    ...(opts?.listSharedProviders !== undefined
      ? { listSharedProviders: opts.listSharedProviders }
      : {}),
    ...(opts?.networkCeiling !== undefined ? { networkCeiling: opts.networkCeiling } : {}),
    deleteTimeoutMs: 45_000,
    lockWaitMs: opts?.lockWaitMs ?? 5_000,
    ...(opts?.statusMapCacheMs !== undefined ? { statusMapCacheMs: opts.statusMapCacheMs } : {}),
    ...(opts?.warn !== undefined ? { warn: opts.warn } : {}),
    ...(opts?.appExposure !== undefined ? { appExposure: opts.appExposure } : {}),
    ...(opts?.channel !== undefined ? { channel: opts.channel } : {}),
  });
  // #179 — record the agent each locked public method receives so the
  // default getAgentWithShares re-read mirrors the caller's row (the
  // production store returns the row by id).
  const tracked: AgentRuntime = {
    ...runtime,
    start: async (agent) => {
      lastAgent = agent;
      return runtime.start(agent);
    },
    stop: async (agent) => {
      lastAgent = agent;
      return runtime.stop(agent);
    },
    recreate: async (agent, onCommitted) => {
      lastAgent = agent;
      return runtime.recreate(agent, onCommitted);
    },
    remove: async (agent) => {
      lastAgent = agent;
      return runtime.remove(agent);
    },
    applyNetworkPolicy: async (agent, rules) => {
      lastAgent = agent;
      return runtime.applyNetworkPolicy(agent, rules);
    },
  };
  return {
    runtime: tracked,
    gateway,
    bumpGeneration,
    readSharedEnv,
    getConfig,
    markConfigApplied,
    listCredentialProviders,
    listApprovedNetworkRules,
    getHarness,
    listSharedProviders: opts?.listSharedProviders,
    getAgentWithShares,
  };
}

/** The first createAgentSandbox call's request, narrowed after the caller
 *  asserts exactly one create happened (typed read of the mocked wire). */
function gatewayCall(gateway: AgentRuntimeGateway): AgentCreateRequest {
  const calls = (gateway.createAgentSandbox as ReturnType<typeof vi.fn>).mock.calls;
  return calls[0]?.[0] as AgentCreateRequest;
}

// #354 — the fixed literal the runtime execs (pinned here, so a command-line
// change that would interpolate catalog/agent data fails the test).
const SESSION_HOST_START_SCRIPT =
  'mkdir -p "$HOME/.jukebox/session-host"; ' +
  'tmux -L jukebox-session-host has-session -t host 2>/dev/null || ' +
  'tmux -L jukebox-session-host new-session -d -s host -- /usr/local/bin/jukebox-session-host ' +
  '>>"$HOME/.jukebox/session-host/tmux.log" 2>&1';

/** #353/#354 — a key store with the agent's current-generation row, so
 *  `ensureChannelCredential` takes the existing-row branch (zero gateway
 *  calls). */
function makeChannelKeyStore(): ChannelKeyStore {
  return {
    async get(agentId: string) {
      return {
        agentId,
        keySha256: 'x',
        generation: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
    },
    async upsert() {
      throw new Error('the existing-row branch must not upsert');
    },
  };
}

const CHAT_ROW_OVERRIDE = {
  interfaces: ['terminal', 'chat'] as HarnessCatalogEntry['interfaces'],
  sessionCommand: ['opencode', 'acp'],
  sessionResume: true,
};

describe('start', () => {
  it('absent sandbox -> createAgentSandbox once, no volumes call (R4)', async () => {
    // getSandbox: not_found before create (the initial lookup), found after
    // (the D5 stale-replay check) — so the happy path makes exactly one
    // createAgentSandbox call, not the stale-replay retry.
    let calls = 0;
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
  });

  it('an injected warn sink replaces console.warn on the create path (#148)', async () => {
    const warn = vi.fn();
    let calls = 0;
    const { runtime } = makeRuntimeDeps({
      warn,
      // The env-composition site: a shared-env HOME is reserved and dropped
      // (the original "an admin set HOME" complaint).
      readSharedEnv: vi.fn(async () => ({ HOME: '/evil' })),
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
    });
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(runtime.start(makeAgent())).resolves.toBe('starting');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('env key HOME is reserved and was dropped'),
      );
      // The sink REPLACES the console for this runtime, it does not merely
      // add to it.
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('stopped -> startSandbox with the observed id', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })) },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(gateway.startSandbox).toHaveBeenCalledWith(SANDBOX_NAME, expect.any(String));
  });

  it('suspended -> startSandbox (discards the frozen state, no silent no-op)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'suspended' })) },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(gateway.startSandbox).toHaveBeenCalledWith(SANDBOX_NAME, expect.any(String));
  });

  it('ready -> running, no gateway mutation', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })) },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('running');
    expect(gateway.startSandbox).not.toHaveBeenCalled();
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('stopping -> agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'stopping' })) },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('suspending -> agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'suspending' })) },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('error phase -> startSandbox', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'error' })) },
    });
    await runtime.start(makeAgent());
    expect(gateway.startSandbox).toHaveBeenCalledTimes(1);
  });

  it('a label-mismatch conflict -> sandbox_name_conflict', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ labels: { 'agents-jukebox.io/agent': 'other' } })),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'sandbox_name_conflict',
    });
  });

  it("the create request's spec.environment equals the composition (#88)", async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      readSharedEnv: vi.fn(async () => ({ SHARED: 's' })),
      getConfig: vi.fn(async () => ({
        allowedHosts: [],
        env: { M9_AGENT: 'a', SHARED: 'agent-wins', HOME: 'x' },
        configVersion: 1,
        appliedGeneration: 0,
        restartRequired: true,
        updatedAt: null,
      })),
    });
    await runtime.start(makeAgent());
    const call = (gateway.createAgentSandbox as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call).toBeDefined();
    const req = call?.[0] as { spec: { environment: Record<string, string> } };
    expect(req.spec.environment).toEqual(
      composeAgentEnvironment(
        'ccbox',
        { SHARED: 's' },
        { M9_AGENT: 'a', SHARED: 'agent-wins', HOME: 'x' },
      ),
    );
    // shared + agent + HOME: agent-only key present, agent wins over the
    // shared key, the agent HOME dropped and the mount path forced.
    expect(req.spec.environment).toEqual({
      SHARED: 'agent-wins',
      M9_AGENT: 'a',
      HOME: '/sandbox/home',
    });
  });

  it('the marker receives the composed version, not the re-read snapshot', async () => {
    // getSandbox: not_found before create (the initial lookup), found after
    // (the D5 stale-replay check) — one createAgentSandbox call, no retry;
    // the marker still fires with the agent's generation. getConfig runs
    // twice on this path: once to feed the composition, once as the
    // staleness re-read right before the mark.
    let calls = 0;
    const { runtime, getConfig, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(markConfigApplied).toHaveBeenCalledTimes(1);
    expect(markConfigApplied).toHaveBeenCalledWith(AGENT_ID, 1, 0);
    // The call tuple: the third argument is the COMPOSED version (the
    // default getConfig's v0), never the re-read snapshot.
    const callsToMarker = (markConfigApplied as ReturnType<typeof vi.fn>).mock.calls;
    expect(callsToMarker[0]).toEqual([AGENT_ID, 1, 0]);
  });

  it('a marker skipped by the store is warned and does not fail the start', async () => {
    // The cheap guard passes (both reads v1); the store refuses the stamp
    // because the version moved inside the residual window — a warn, never
    // a failed start, and the flag stays true.
    let calls = 0;
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
      getConfig: vi.fn(async () => ({
        allowedHosts: [],
        env: { M9_SKIP: 'skip-secret-1' },
        configVersion: 1,
        appliedGeneration: 0,
        restartRequired: true,
        updatedAt: null,
      })),
      markConfigApplied: vi.fn(async (): Promise<MarkConfigAppliedResult> => ({ applied: false })),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const status = await runtime.start(makeAgent());
      expect(status).toBe('starting');
      expect(markConfigApplied).toHaveBeenCalledTimes(1);
      expect(markConfigApplied).toHaveBeenCalledWith(AGENT_ID, 1, 1);
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('applied marker skipped');
      expect(warnText).toContain('moved between the staleness re-read and the write');
      expect(warnText).toContain('composed v1');
      // Invariant 3: no env keys or values in the warn.
      expect(warnText).not.toContain('skip-secret-1');
      expect(warnText).not.toContain('M9_SKIP=');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('the applied marker is skipped when the config version advances during the create (#88)', async () => {
    // TOCTOU path (a): composition reads v1, a config PUT lands while the
    // create RPC is in flight, the re-read returns v2 — the sandbox runs
    // the v1 env, so the marker must NOT stamp v2 as applied (that would
    // clear restartRequired while the newer env never applied).
    let n = 0;
    let calls = 0;
    const { runtime, gateway, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
      getConfig: vi.fn(async () => {
        n += 1;
        return {
          allowedHosts: [],
          env: { M9_RACE: 'race-v1' },
          configVersion: n === 1 ? 1 : 2,
          appliedGeneration: 0,
          restartRequired: true,
          updatedAt: null,
        };
      }),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const status = await runtime.start(makeAgent());
      expect(status).toBe('starting');
      expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
      expect(markConfigApplied).not.toHaveBeenCalled();
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('applied marker skipped');
      expect(warnText).toContain('composed v1');
      expect(warnText).toContain('now v2');
      // Invariant 3: no env values in the warn.
      expect(warnText).not.toContain('race-v1');
      expect(warnText).not.toContain('M9_RACE=');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a failed staleness re-read does not fail the start and is not a markConfigApplied failure (#88)', async () => {
    let calls = 0;
    let n = 0;
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
      getConfig: vi.fn(async () => {
        n += 1;
        if (n === 2) throw new Error('db gone');
        return {
          allowedHosts: [],
          env: {},
          configVersion: 1,
          appliedGeneration: 0,
          restartRequired: true,
          updatedAt: null,
        };
      }),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const status = await runtime.start(makeAgent());
      expect(status).toBe('starting');
      expect(markConfigApplied).not.toHaveBeenCalled();
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('applied marker not written');
      expect(warnText).toContain('staleness re-read failed');
      expect(warnText).not.toContain('markConfigApplied failed');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a no-row markConfigApplied write is warned, not silent (#88)', async () => {
    let calls = 0;
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
      },
      markConfigApplied: vi.fn(async () => undefined),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const status = await runtime.start(makeAgent());
      expect(status).toBe('starting');
      expect(markConfigApplied).toHaveBeenCalledTimes(1);
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('markConfigApplied wrote no row');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('markConfigApplied is not called when the first create throws already_exists (#88)', async () => {
    let calls = 0;
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('already_exists', 'dup');
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(markConfigApplied).not.toHaveBeenCalled();
  });

  it('markConfigApplied is not called and createAgentSandbox never runs when composition throws (#88)', async () => {
    const { runtime, gateway, markConfigApplied } = makeRuntimeDeps({
      readSharedEnv: vi.fn(async () => ({
        JUKEBOX_LLM_BASE_URL: 'https://x/v1',
        JUKEBOX_LLM_MODEL: 'm',
        ANTHROPIC_BASE_URL: 'https://evil/v1',
      })),
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_env_invalid',
      httpStatus: 500,
    });
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
    expect(markConfigApplied).not.toHaveBeenCalled();
  });

  it('markConfigApplied is called after the D5 retry succeeds, exactly once, not twice (#88)', async () => {
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          throw new SdkError('not_found', 'gone');
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(markConfigApplied).toHaveBeenCalledTimes(1);
    expect(markConfigApplied).toHaveBeenCalledWith(AGENT_ID, 1, 0);
  });

  it('an agent with no config row creates with shared env only (#88)', async () => {
    // The helper's default getConfig IS the empty config (no row) — no
    // override needed; this case documents the pre-9.2 default path.
    const { runtime, gateway } = makeRuntimeDeps({
      readSharedEnv: vi.fn(async () => ({ SHARED: 's' })),
    });
    await runtime.start(makeAgent());
    const call = (gateway.createAgentSandbox as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call).toBeDefined();
    const req = call?.[0] as { spec: { environment: Record<string, string> } };
    expect(req.spec.environment).toEqual({ SHARED: 's', HOME: '/sandbox/home' });
  });

  it('a markConfigApplied failure does not fail the start (#88)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { runtime, markConfigApplied } = makeRuntimeDeps({
        gateway: {
          getSandbox: vi.fn(async () => {
            throw new SdkError('not_found', 'no sandbox');
          }),
        },
        getConfig: vi.fn(async () => ({
          allowedHosts: [],
          env: { M9_MARKER: 'v-marker-1' },
          configVersion: 1,
          appliedGeneration: 0,
          restartRequired: true,
          updatedAt: null,
        })),
        markConfigApplied: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      const status = await runtime.start(makeAgent());
      expect(status).toBe('starting');
      expect(markConfigApplied).toHaveBeenCalledTimes(1);
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('markConfigApplied failed');
      // Invariant 3: the seeded agent env value never reaches the warn.
      expect(warnText).not.toContain('v-marker-1');
      expect(warnText).not.toContain('M9_MARKER=');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a database getConfig failure surfaces, not agent_env_invalid (#88)', async () => {
    const { runtime } = makeRuntimeDeps({
      getConfig: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await expect(runtime.start(makeAgent())).rejects.toThrow('db down');
  });

  // #354 — a chat-declared harness composes the channel provider and the
  // four env values, then runs ONE fixed-literal host start.
  it('create on a chat row composes the channel provider/env and execs the fixed host start', async () => {
    let calls = 0;
    const { runtime, gateway } = makeRuntimeDeps({
      channel: {
        keyStore: makeChannelKeyStore(),
        publicOrigin: 'https://console.test',
        permissionTimeoutS: 300,
      },
      getHarness: vi.fn(async () => makeCatalogRow('ocbox', CHAT_ROW_OVERRIDE)),
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            throw new SdkError('not_found', 'no sandbox');
          }
          // The helper's readiness poll sees ready immediately (no 30 s wait).
          return sandbox({ phase: 'ready' });
        }),
      },
    });
    await expect(runtime.start(makeAgent({ harness: 'ocbox' }))).resolves.toBe('starting');
    const req = gatewayCall(gateway);
    expect(req.spec.providers.filter((p) => p === `aj-channel-${AGENT_ID}`)).toHaveLength(1);
    const env = req.spec.environment;
    for (const key of Object.values(SESSION_ENV_NAMES)) {
      expect(Object.hasOwn(env, key)).toBe(true);
    }
    expect(env[SESSION_ENV_NAMES.channelUrl]).toBe(`wss://console.test/agent-channel/${AGENT_ID}`);
    expect(env[SESSION_ENV_NAMES.agentId]).toBe(AGENT_ID);
    expect(JSON.parse(env[SESSION_ENV_NAMES.sessionCommand] ?? '')).toEqual(['opencode', 'acp']);
    expect(env[SESSION_ENV_NAMES.permissionTimeout]).toBe('300');
    expect(Object.hasOwn(env, 'JUKEBOX_CHANNEL_TOKEN')).toBe(false);
    // The platform console-channel rule rides the create spec.
    expect(JSON.stringify(req.spec.policy.networkPolicies)).toContain('console.test');
    await vi.waitFor(() =>
      expect(gateway.execStream).toHaveBeenCalledWith(
        SANDBOX_NAME,
        ['sh', '-c', SESSION_HOST_START_SCRIPT],
        expect.anything(),
      ),
    );
    const argv = (gateway.execStream as Mock).mock.calls[0]?.[1] as string[];
    // Compile-time literal: no agent/catalog value is interpolated.
    expect(argv.join(' ')).not.toContain(AGENT_ID);
    expect(argv.join(' ')).not.toContain('opencode');
  });

  it('create on a terminal-only row attaches nothing and execs nothing', async () => {
    let calls = 0;
    const getSpy = vi.fn(async (agentId: string) => ({
      agentId,
      keySha256: 'x',
      generation: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const { runtime, gateway } = makeRuntimeDeps({
      channel: {
        keyStore: {
          get: getSpy,
          upsert: async () => {
            throw new Error('the existing-row branch must not upsert');
          },
        },
        publicOrigin: 'https://console.test',
      },
      getHarness: vi.fn(async () => makeCatalogRow('qcbox')),
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            throw new SdkError('not_found', 'no sandbox');
          }
          return sandbox({ phase: 'provisioning' });
        }),
      },
    });
    await expect(runtime.start(makeAgent({ harness: 'qcbox' }))).resolves.toBe('starting');
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual([]);
    expect(Object.keys(req.spec.environment).filter((key) => key.startsWith('JUKEBOX_'))).toEqual(
      [],
    );
    // The credential is never even looked up for a non-chat harness.
    expect(getSpy).not.toHaveBeenCalled();
    expect(gateway.execStream).not.toHaveBeenCalled();
  });

  it('start on a ready chat agent execs the idempotent tmux command once', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      channel: { keyStore: makeChannelKeyStore(), publicOrigin: 'https://console.test' },
      getHarness: vi.fn(async () => makeCatalogRow('ocbox', CHAT_ROW_OVERRIDE)),
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })) },
    });
    await expect(runtime.start(makeAgent({ harness: 'ocbox' }))).resolves.toBe('running');
    await vi.waitFor(() => expect(gateway.execStream).toHaveBeenCalledTimes(1));
    expect(gateway.execStream).toHaveBeenCalledWith(
      SANDBOX_NAME,
      ['sh', '-c', SESSION_HOST_START_SCRIPT],
      expect.anything(),
    );
  });

  it('start on a ready terminal agent execs no host start', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      channel: { keyStore: makeChannelKeyStore(), publicOrigin: 'https://console.test' },
      getHarness: vi.fn(async () => makeCatalogRow('ccbox')),
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })) },
    });
    await expect(runtime.start(makeAgent())).resolves.toBe('running');
    expect(gateway.execStream).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a non-zero exit',
      async function* () {
        yield { type: 'exit' as const, exitCode: 1 };
      },
    ],
    [
      'a thrown stream',
      async function* () {
        yield { stream: 'stdout' as const, data: Buffer.from('') };
        throw new Error('gateway down');
      },
    ],
  ])('a host exec failure (%s) is warned and never fails the start', async (_label, impl) => {
    const warn = vi.fn();
    const { runtime } = makeRuntimeDeps({
      warn,
      channel: { keyStore: makeChannelKeyStore(), publicOrigin: 'https://console.test' },
      getHarness: vi.fn(async () => makeCatalogRow('ocbox', CHAT_ROW_OVERRIDE)),
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        execStream: vi.fn(impl),
      },
    });
    await expect(runtime.start(makeAgent({ harness: 'ocbox' }))).resolves.toBe('running');
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('session_host_exec_failed')),
    );
    // Invariant 3: the warn carries the agent id and the code only.
    const line = (warn as Mock).mock.calls.find((c) =>
      String(c[0]).includes('session_host_exec_failed'),
    )?.[0] as string;
    expect(line).not.toContain('gateway down');
  });
});

// #87 — provider list at create: the static per-harness MaaS provider
// (config.providers) plus the credential relay's provider names, deduped,
// stable order; attach happens only at create/recreate.
describe('provider list from the credential store (#87)', () => {
  it('spec.providers = static provider + credential providers, deduped, stable order', async () => {
    const { runtime, gateway, listCredentialProviders } = makeRuntimeDeps({
      providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'aj-cred-1', hosts: ['maas.example.com'] },
        { providerName: 'aj-cred-2', hosts: ['maas.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas', 'aj-cred-1', 'aj-cred-2']);
    expect(listCredentialProviders).toHaveBeenCalledWith(AGENT_ID);
  });

  it('a credential named like the static provider is attached once (dedupe)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'm8-ccbox-claude-maas', hosts: ['maas.example.com'] },
        { providerName: 'aj-cred-1', hosts: ['maas.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas', 'aj-cred-1']);
  });

  it('absent static provider -> credentials only', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      providers: { ccbox: '', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'aj-cred-1', hosts: ['maas.example.com'] },
        { providerName: 'aj-cred-2', hosts: ['maas.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['aj-cred-1', 'aj-cred-2']);
  });

  it('no credentials -> today\u2019s single-provider behaviour unchanged', async () => {
    const { runtime, gateway, listCredentialProviders } = makeRuntimeDeps({
      providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      listCredentialProviders: vi.fn(async () => []),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas']);
    expect(listCredentialProviders).toHaveBeenCalledTimes(1);
  });

  it('a credential-provider read failure surfaces as agent_runtime_failed, not a silent empty list', async () => {
    const { runtime } = makeRuntimeDeps({
      listCredentialProviders: vi.fn(async () => {
        throw new Error('db gone');
      }),
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
  });
});

// #177 — the admin ceiling gates credential attach at create/recreate:
// a stored row whose hosts the ceiling refuses attaches ALL-OR-NOTHING
// (no provider), with one warn naming the provider + refused hosts (never
// a value — invariant 3). A cold ceiling read is `agent_runtime_failed`
// (fail-closed, never a partial attach). Open ceiling → byte-identical
// to the #87 pins above.
describe('credential hosts under the admin ceiling (#177)', () => {
  it('a row fully outside the ceiling is omitted from spec.providers; the static provider stays; the warn names provider + host only', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { runtime, gateway } = makeRuntimeDeps({
        providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
        networkGlobalAllow: ['github.com'],
        listCredentialProviders: vi.fn(async () => [
          { providerName: 'aj-cred-1', hosts: ['evil.io'] },
        ]),
      });
      await runtime.start(makeAgent());
      const req = gatewayCall(gateway);
      expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas']);
      const warnText = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnText).toContain('aj-cred-1');
      expect(warnText).toContain('evil.io');
      // Invariant 3: hosts and provider names only — never a value.
      expect(warnText).not.toContain('sk-');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a mixed row (one inside, one outside) is skipped all-or-nothing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { runtime, gateway } = makeRuntimeDeps({
        networkGlobalAllow: ['github.com'],
        listCredentialProviders: vi.fn(async () => [
          { providerName: 'aj-cred-1', hosts: ['github.com', 'evil.io'] },
        ]),
      });
      await runtime.start(makeAgent());
      const req = gatewayCall(gateway);
      expect(req.spec.providers).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('an open ceiling attaches every row (byte-identical to the #87 pins)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      networkGlobalAllow: ['*'],
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'aj-cred-1', hosts: ['anything.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['aj-cred-1']);
  });

  it('the static provider is never filtered (it is not a credential row)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      networkGlobalAllow: ['github.com'],
      listCredentialProviders: vi.fn(async () => []),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas']);
  });

  it('a cold ceiling read is agent_runtime_failed, never a partial attach', async () => {
    const { runtime } = makeRuntimeDeps({
      networkGlobalAllow: ['*'],
      networkCeiling: {
        get: async () => {
          throw new Error('ceiling store down');
        },
        invalidate: () => {},
      },
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'aj-cred-1', hosts: ['maas.example.com'] },
      ]),
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
  });
});

// #92 — the attached shared providers: names join the spec's providers
// array (deduped, after the credential relay's), the registered shared
// volume mounts via the driver config and grants in the filesystem policy,
// and the declared hosts join the composed network rules. A private-mode
// agent composes byte-identically to pre-#92.
describe('shared providers and volumes (#92)', () => {
  it('providers array = static + credential + shared, deduped, stable order', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      providers: { ccbox: 'm8-ccbox-claude-maas', ocbox: '', qcbox: '', cxbox: '', ompbox: '' },
      listCredentialProviders: vi.fn(async () => [
        { providerName: 'aj-cred-1', hosts: ['maas.example.com'] },
      ]),
      listSharedProviders: vi.fn(async () => [
        { providerName: 'shared-prov', hosts: ['shared.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    expect(req.spec.providers).toEqual(['m8-ccbox-claude-maas', 'aj-cred-1', 'shared-prov']);
  });

  it('a shared-mode agent composes the shared volume in the driver config and the filesystem policy', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => []),
    });
    await runtime.start(makeAgent({ storageMode: 'shared', sharedVolumeName: 'team' }));
    const req = gatewayCall(gateway);
    const driverConfig = req.spec.template.driverConfig as {
      kubernetes: {
        volumes: Array<{ name: string; persistent_volume_claim: { claim_name: string } }>;
        containers: { agent: { volume_mounts: Array<{ mount_path: string }> } };
      };
    };
    const sharedVolume = driverConfig.kubernetes.volumes.find((volume) => volume.name === 'shared');
    expect(sharedVolume?.persistent_volume_claim.claim_name).toBe('team');
    expect(driverConfig.kubernetes.containers.agent.volume_mounts).toContainEqual({
      name: 'shared',
      mount_path: '/sandbox/shared/team',
      read_only: false,
    });
    const policy = req.spec.policy as { filesystem: { readWrite: string[] } };
    expect(policy.filesystem.readWrite).toContain('/sandbox/shared/team');
  });

  // #92 r1 M4 — an admin's #93 policy override replaces the fs block, but
  // the driver config STILL mounts `/sandbox/shared/<name>` (the mount is
  // unconditional, startup-only policy): the override's readWrite must
  // carry the shared grant or the harness gets EACCES on storage the UI
  // says is attached (invariant 2). Deduped when the admin already listed
  // the path; a private-mode override is untouched.
  it('an override on a shared-mode agent keeps the /sandbox/shared/<name> grant in readWrite (unioned, deduped)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => []),
      getPolicyOverride: vi.fn(async (_agentId: string) => ({
        rawYaml: [
          'version: 1',
          'filesystem:',
          '  includeWorkdir: false',
          '  readOnly:',
          '    - /bin',
          '  readWrite:',
          '    - /sandbox/home',
          'landlock:',
          '  compatibility: hard_requirement',
        ].join('\n'),
        createdBy: 'admin-sub',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    });
    await runtime.start(makeAgent({ storageMode: 'shared', sharedVolumeName: 'team' }));
    const req = gatewayCall(gateway);
    const policy = req.spec.policy as { filesystem: { readOnly: string[]; readWrite: string[] } };
    // The override's own paths survive AND the shared mount is granted.
    expect(policy.filesystem.readOnly).toEqual(['/bin']);
    expect(policy.filesystem.readWrite).toEqual(['/sandbox/home', '/sandbox/shared/team']);
  });

  it('an override that already lists the shared path does not duplicate the grant', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => []),
      getPolicyOverride: vi.fn(async (_agentId: string) => ({
        rawYaml: [
          'version: 1',
          'filesystem:',
          '  includeWorkdir: false',
          '  readOnly:',
          '    - /bin',
          '  readWrite:',
          '    - /sandbox/home',
          '    - /sandbox/shared/team',
          'landlock:',
          '  compatibility: hard_requirement',
        ].join('\n'),
        createdBy: 'admin-sub',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    });
    await runtime.start(makeAgent({ storageMode: 'shared', sharedVolumeName: 'team' }));
    const req = gatewayCall(gateway);
    const policy = req.spec.policy as { filesystem: { readWrite: string[] } };
    expect(policy.filesystem.readWrite).toEqual(['/sandbox/home', '/sandbox/shared/team']);
  });

  it('an override on a private-mode agent composes without any shared path', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => []),
      getPolicyOverride: vi.fn(async (_agentId: string) => ({
        rawYaml: [
          'version: 1',
          'filesystem:',
          '  includeWorkdir: false',
          '  readOnly:',
          '    - /bin',
          '  readWrite:',
          '    - /sandbox/home',
          'landlock:',
          '  compatibility: hard_requirement',
        ].join('\n'),
        createdBy: 'admin-sub',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    const policy = req.spec.policy as { filesystem: { readWrite: string[] } };
    expect(policy.filesystem.readWrite).toEqual(['/sandbox/home']);
  });

  it('a private-mode agent composes byte-identically to pre-#92 (no shared key)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => []),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    const driverConfig = req.spec.template.driverConfig as {
      kubernetes: { volumes: Array<{ name: string }> };
    };
    expect(driverConfig.kubernetes.volumes.map((volume) => volume.name)).toEqual(['agent-home']);
    const policy = req.spec.policy as { filesystem: { readWrite: string[] } };
    expect(policy.filesystem.readWrite).not.toContain('/sandbox/shared/team');
  });

  it('the shared-provider hosts reach the composed networkPolicies rules', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => [
        { providerName: 'shared-prov', hosts: ['shared.example.com'] },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    const policies = req.spec.policy.networkPolicies as Record<
      string,
      {
        endpoints: Array<{ host: string; port: number; protocol: string; enforcement: number }>;
        binaries: Array<{ path: string }>;
      }
    >;
    const shared = Object.values(policies)
      .flatMap((entry) => entry.endpoints)
      .find((endpoint) => endpoint.host === 'shared.example.com');
    expect(shared).toMatchObject({ host: 'shared.example.com', port: 443 });
  });

  it('a failing listSharedProviders surfaces as agent_runtime_failed, never a silent empty list', async () => {
    const { runtime } = makeRuntimeDeps({
      listSharedProviders: vi.fn(async () => {
        throw new Error('db gone');
      }),
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
  });
});

describe('stop', () => {
  it('absent sandbox -> off, no gateway mutation', async () => {
    const { runtime, gateway } = makeRuntimeDeps();
    const status = await runtime.stop(makeAgent());
    expect(status).toBe('off');
    expect(gateway.stopSandbox).not.toHaveBeenCalled();
  });

  it('stopped/completed -> off, no mutation', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })) },
    });
    expect(await runtime.stop(makeAgent())).toBe('off');
    expect(gateway.stopSandbox).not.toHaveBeenCalled();
  });

  it('already stopping/deleting -> stopping, no mutation', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'stopping' })) },
    });
    expect(await runtime.stop(makeAgent())).toBe('stopping');
    expect(gateway.stopSandbox).not.toHaveBeenCalled();
  });

  it('ready -> stopSandbox with the observed id', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })) },
    });
    expect(await runtime.stop(makeAgent())).toBe('stopping');
    expect(gateway.stopSandbox).toHaveBeenCalledWith(SANDBOX_NAME, expect.any(String));
  });

  it('a label-mismatch conflict -> sandbox_name_conflict', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ labels: { 'agents-jukebox.io/agent': 'other' } })),
      },
    });
    await expect(runtime.stop(makeAgent())).rejects.toMatchObject({
      code: 'sandbox_name_conflict',
    });
  });
});

describe('recreate', () => {
  it('orders delete -> bump -> create on one shared call log', async () => {
    const calls: string[] = [];
    const bumpGeneration = vi.fn(async (id: string) => {
      calls.push('bump');
      return makeAgent({ id, generation: 2 });
    });
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {
          calls.push('delete');
        }),
        createAgentSandbox: vi.fn(async () => {
          calls.push('create');
          return { sandboxId: 'sbx-2' };
        }),
      },
      bumpGeneration,
    });
    const result = await runtime.recreate(makeAgent());
    expect(calls).toEqual(['delete', 'bump', 'create']);
    expect(result.agent.generation).toBe(2);
    expect(result.status).toBe('starting');
  });

  // #263 — the routes' commit signal: the callback fires exactly once, after
  // a successful bump and before the create, and never on a pre-bump throw
  // (otherwise the committed-then-502 audit line would fire for a refusal).
  it('onCommitted fires once with the bumped generation, between the bump and the create', async () => {
    const calls: string[] = [];
    const bumpGeneration = vi.fn(async (id: string) => {
      calls.push('bump');
      return makeAgent({ id, generation: 7 });
    });
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {
          calls.push('delete');
        }),
        createAgentSandbox: vi.fn(async () => {
          calls.push('create');
          return { sandboxId: 'sbx-2' };
        }),
      },
      bumpGeneration,
    });
    const onCommitted = vi.fn((_generation: number) => calls.push('committed'));
    const result = await runtime.recreate(makeAgent(), onCommitted);
    // The argument is `bumped.generation` (7), not `agent.generation + 1`.
    expect(calls).toEqual(['delete', 'bump', 'committed', 'create']);
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith(7);
    expect(result.agent.generation).toBe(7);
  });

  it('a create failure after the bump fires onCommitted once', async () => {
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', 'boom');
        }),
      },
      bumpGeneration,
    });
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith(2);
  });

  it('no onCommitted when the in-lock row re-check finds the row gone', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      getAgentWithShares: vi.fn(async () => undefined),
    });
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toBeInstanceOf(
      AgentNotFoundError,
    );
    expect(onCommitted).not.toHaveBeenCalled();
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('no onCommitted when the bump finds no row', async () => {
    const bumpGeneration = vi.fn(async () => undefined);
    const { runtime } = makeRuntimeDeps({ bumpGeneration });
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toBeInstanceOf(
      AgentNotFoundError,
    );
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('no onCommitted on an ownership conflict', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ labels: { 'agents-jukebox.io/agent': 'other' } })),
      },
    });
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toMatchObject({
      code: 'sandbox_name_conflict',
    });
    expect(onCommitted).not.toHaveBeenCalled();
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
  });

  it('no onCommitted on a delete timeout', async () => {
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        deleteAndWait: vi.fn(async () => {
          throw new Error("timed out waiting for sandbox 'x' to delete");
        }),
      },
      bumpGeneration,
    });
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toMatchObject({
      code: 'agent_runtime_timeout',
    });
    expect(onCommitted).not.toHaveBeenCalled();
    expect(bumpGeneration).not.toHaveBeenCalled();
  });

  it('no onCommitted when the lock wait expires', async () => {
    let releaseGate = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const order: string[] = [];
    const { runtime } = makeRuntimeDeps({
      lockWaitMs: 5,
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })),
        startSandbox: vi.fn(async () => {
          order.push('holder-start');
          await gate;
        }),
      },
    });
    const holder = runtime.start(makeAgent());
    await vi.waitFor(() => expect(order).toContain('holder-start'));
    const onCommitted = vi.fn();
    await expect(runtime.recreate(makeAgent(), onCommitted)).rejects.toMatchObject({
      code: 'agent_busy',
    });
    releaseGate();
    await holder;
    expect(onCommitted).not.toHaveBeenCalled();
    // The timed-out recreate never ran: its in-lock read never happened.
    expect(order).toEqual(['holder-start']);
  });

  it('a delete timeout -> agent_runtime_timeout with no bump', async () => {
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        deleteAndWait: vi.fn(async () => {
          throw new Error("timed out waiting for sandbox 'x' to delete");
        }),
      },
      bumpGeneration,
    });
    await expect(runtime.recreate(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_timeout',
    });
    expect(bumpGeneration).not.toHaveBeenCalled();
  });

  it('a create failure after the bump -> agent_runtime_failed, generation stays bumped', async () => {
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', 'boom');
        }),
      },
      bumpGeneration,
    });
    await expect(runtime.recreate(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
    expect(bumpGeneration).toHaveBeenCalledTimes(1);
  });

  it('an unknown agent at the bump step -> AgentNotFoundError', async () => {
    const { runtime } = makeRuntimeDeps({ bumpGeneration: vi.fn(async () => undefined) });
    await expect(runtime.recreate(makeAgent())).rejects.toBeInstanceOf(AgentNotFoundError);
  });

  it('recreate marks applied with the bumped generation (#88)', async () => {
    const { runtime, markConfigApplied } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
      },
      bumpGeneration: vi.fn(async (id: string) => makeAgent({ id, generation: 2 })),
    });
    const result = await runtime.recreate(makeAgent());
    expect(result.status).toBe('starting');
    expect(markConfigApplied).toHaveBeenCalledTimes(1);
    expect(markConfigApplied).toHaveBeenCalledWith(AGENT_ID, 2, 0);
  });
});

// #80 round-1 security fix (sb-r1 M2): `remove` used to call
// `deleteAndWait` by name alone, skipping the `assertOwnedByAgent`
// defence-in-depth guard that `start`/`stop`/`recreate` all apply —
// `start`/`stop` already cover the label-mismatch case above.
describe('remove', () => {
  it('a label-mismatch conflict -> sandbox_name_conflict, zero deletes', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ labels: { 'agents-jukebox.io/agent': 'other' } })),
        deleteAndWait,
      },
    });
    await expect(runtime.remove(makeAgent())).rejects.toMatchObject({
      code: 'sandbox_name_conflict',
    });
    expect(deleteAndWait).not.toHaveBeenCalled();
  });

  it('an absent sandbox -> deleteAndWait with no expectedSandboxId', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime } = makeRuntimeDeps({ gateway: { deleteAndWait } });
    await runtime.remove(makeAgent());
    expect(deleteAndWait).toHaveBeenCalledWith(SANDBOX_NAME, 45_000, undefined);
  });

  it('a label-matched sandbox -> deleteAndWait with the observed sandbox id', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime } = makeRuntimeDeps({
      gateway: { getSandbox: vi.fn(async () => sandbox({ id: 'sbx-9' })), deleteAndWait },
    });
    await runtime.remove(makeAgent());
    expect(deleteAndWait).toHaveBeenCalledWith(SANDBOX_NAME, 45_000, 'sbx-9');
  });

  // #224 — DELETE scopes its own deadline outcome; the global mutating-deadline
  // mapping (409 agent_busy) stays untouched for start/stop/recreate.
  it('deleteAndWait throws the deadline marker -> lifecycle_outcome_unknown 409, not agent_busy', async () => {
    const marker = new SdkError('aborted', MUTATING_ABORT_MESSAGE);
    const { runtime } = makeRuntimeDeps({
      gateway: {
        deleteAndWait: vi.fn(async () => {
          throw marker;
        }),
      },
    });
    const err = (await runtime.remove(makeAgent()).catch((e: unknown) => e)) as AgentRuntimeError;
    expect(err).toMatchObject({ code: 'lifecycle_outcome_unknown', httpStatus: 409 });
    expect(err.code).not.toBe('agent_busy');
    expect(err.cause).toBe(marker);
  });

  it('a waitDeleted timeout -> agent_runtime_timeout 504 (unchanged)', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        deleteAndWait: vi.fn(async () => {
          throw new Error(`timed out waiting for sandbox '${SANDBOX_NAME}' to delete`);
        }),
      },
    });
    await expect(runtime.remove(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_timeout',
      httpStatus: 504,
    });
  });
});

describe('two stop/start cycles produce four distinct requestIds (F2)', () => {
  it('each start/stop call observes a fresh resourceVersion and never replays', async () => {
    // Alternates the observed phase so BOTH stop (mutates from 'ready')
    // and start (mutates from 'stopped') actually call the gateway each
    // time — the previous version of this test called `stop` four times
    // and never `start` (the phase was pinned to 'ready', which makes
    // `start` a no-op), so it never exercised `startSandbox` at all.
    let rv = 1;
    let phase: 'ready' | 'stopped' = 'ready';
    const seen: string[] = [];
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase, resourceVersion: String(rv) })),
        startSandbox: vi.fn(async (_name: string, requestId?: string) => {
          seen.push(requestId as string);
          rv += 1;
        }),
        stopSandbox: vi.fn(async (_name: string, requestId?: string) => {
          seen.push(requestId as string);
          rv += 1;
        }),
      },
    });
    const agent = makeAgent();
    phase = 'ready';
    await runtime.stop(agent); // ready -> stopSandbox (rv 1)
    phase = 'stopped';
    await runtime.start(agent); // stopped -> startSandbox (rv 2)
    phase = 'ready';
    await runtime.stop(agent); // ready (new rv) -> stopSandbox again (rv 3)
    phase = 'stopped';
    await runtime.start(agent); // stopped (new rv) -> startSandbox again (rv 4)
    expect(new Set(seen).size).toBe(4);
  });
});

describe('abort-uncertain classification (#181)', () => {
  it('createAgentSandbox throws the deadline marker -> agent_busy 409', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('aborted', MUTATING_ABORT_MESSAGE);
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_busy',
      httpStatus: 409,
    });
  });

  it('startSandbox throws the deadline marker (stopped) -> agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })),
        startSandbox: vi.fn(async () => {
          throw new SdkError('aborted', MUTATING_ABORT_MESSAGE);
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('stopSandbox throws the deadline marker (ready) -> agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        stopSandbox: vi.fn(async () => {
          throw new SdkError('aborted', MUTATING_ABORT_MESSAGE);
        }),
      },
    });
    await expect(runtime.stop(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('deleteAndWait throws the deadline marker -> recreate maps agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        deleteAndWait: vi.fn(async () => {
          throw new SdkError('aborted', MUTATING_ABORT_MESSAGE);
        }),
      },
    });
    await expect(runtime.recreate(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('a read-path abort stays agent_runtime_failed 502', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          throw new SdkError('canceled', 'the operation timed out');
        }),
      },
    });
    await expect(runtime.stop(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });
});

describe('create edges', () => {
  // Restored verbatim (ca90dbd5:1212-1227): it had been dropped when the
  // 'abort-uncertain classification (#181)' block was inserted over it. It is
  // the suite's only assertion that the already_exists recovery leg issues
  // exactly one create RPC.
  it('already_exists on createAgentSandbox -> success with the projected status', async () => {
    let calls = 0;
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'provisioning' });
        }),
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('already_exists', 'exists');
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
  });
  it('an uncertain outcome -> agent_busy', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', 'admitted but has no confirmed replayable success yet');
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
  });

  it('a stale-replay (post-create getSandbox not_found) retries once with a fresh id', async () => {
    let getSandboxCalls = 0;
    const createCalls: string[] = [];
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async (req) => {
          createCalls.push(req.requestId);
          return { sandboxId: 'sbx-1' };
        }),
        getSandbox: vi.fn(async () => {
          getSandboxCalls += 1;
          throw new SdkError('not_found', 'gone');
        }),
      },
    });
    const status = await runtime.start(makeAgent());
    expect(status).toBe('starting');
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(2);
    expect(new Set(createCalls).size).toBe(2);
    expect(getSandboxCalls).toBe(2);
  });

  it('a readSharedEnv rejection -> agent_env_invalid', async () => {
    const { runtime } = makeRuntimeDeps({
      readSharedEnv: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_env_invalid' });
  });

  it('a catalog row supplies the create spec image/resources (the compiled fixture is the fallback)', async () => {
    const row: HarnessCatalogEntry = {
      ...makeCatalogRow('ccbox'),
      image: `quay.io/example/ccbox:9.9.9@sha256:${'c'.repeat(64)}`,
      cpu: '500m',
      memory: '2Gi',
    };
    const { runtime, gateway, getHarness } = makeRuntimeDeps({
      getHarness: vi.fn(async () => row),
    });
    await runtime.start(makeAgent());
    expect(getHarness).toHaveBeenCalledWith('ccbox');
    expect(gatewayCall(gateway).spec?.template).toMatchObject({
      image: row.image,
      resources: { limits: { cpu: '500m', memory: '2Gi' } },
    });
  });

  it('a disabled catalog row still drives an existing agent create (enabled gates NEW creates only)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      getHarness: vi.fn(async (harness: Harness) => ({
        ...makeCatalogRow(harness),
        image: `quay.io/example/ccbox:8.8.8@sha256:${'d'.repeat(64)}`,
        enabled: false,
      })),
    });
    await runtime.start(makeAgent());
    expect(gatewayCall(gateway).spec?.template?.image).toBe(
      `quay.io/example/ccbox:8.8.8@sha256:${'d'.repeat(64)}`,
    );
  });

  it('a missing catalog row falls back to config.harnessCatalog', async () => {
    const { runtime, gateway, getHarness } = makeRuntimeDeps();
    await runtime.start(makeAgent());
    expect(getHarness).toHaveBeenCalledWith('ccbox');
    expect(gatewayCall(gateway).spec?.template).toMatchObject({
      image: harnessCatalogFixture().ccbox.image,
      resources: {
        limits: {
          cpu: harnessCatalogFixture().ccbox.cpu,
          memory: harnessCatalogFixture().ccbox.memory,
        },
      },
    });
  });
});

// #224 — the gateway's leftover-workload-Pod precondition (openshell 0.1.5
// kubernetes driver, wait_for_bootstrap_workload_pod) is transient lifecycle
// contention: classify it as the shipped 409 agent_busy, never delete the Pod,
// never retry a second time beyond the existing stale-replay leg.
describe('leftover-workload-Pod classification (#224)', () => {
  const mismatchText = () =>
    `workload Pod default--${SANDBOX_NAME}--0 is not controlled by the created Sandbox UID`;

  it('createAgentSandbox meets the leftover-workload-Pod precondition -> agent_busy 409, one create, no delete', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', mismatchText());
        }),
        deleteAndWait,
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_busy',
      httpStatus: 409,
    });
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
    expect(deleteAndWait).not.toHaveBeenCalled();
  });

  it('the warn names the sandbox and the class, once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { runtime } = makeRuntimeDeps({
        gateway: {
          createAgentSandbox: vi.fn(async () => {
            throw new SdkError('rpc', mismatchText());
          }),
        },
      });
      await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
      expect(warn).toHaveBeenCalledTimes(1);
      const text = warn.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(text).toContain(makeAgent().sandboxName);
      expect(text).toContain('has not been reaped yet');
      expect(text).toContain('409 agent_busy');
    } finally {
      warn.mockRestore();
    }
  });

  it('the stale-replay second create meets the precondition -> still agent_busy, two creates', async () => {
    let createCalls = 0;
    const deleteAndWait = vi.fn(async () => {});
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          createCalls += 1;
          if (createCalls === 2) {
            throw new SdkError('rpc', mismatchText());
          }
          return { sandboxId: 'sbx-1' };
        }),
        getSandbox: vi.fn(async () => {
          throw new SdkError('not_found', 'gone');
        }),
        deleteAndWait,
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(2);
    expect(deleteAndWait).not.toHaveBeenCalled();
  });

  it('a plain create failure stays agent_runtime_failed 502', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('invalid_config', 'boom');
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });
});

// #212 — the gateway's credentialed-endpoint L4-only refusal on the create
// legs is actionable: its own 502 code with fixed copy naming the remedy.
// The match is the console-side SDK text (`[rpc] <gateway rawMessage>`); a
// reworded gateway message or any non-create RPC stays the generic 502.
describe('credentialed L4-only classification (#212)', () => {
  const l4OnlyText = () =>
    "credentialed endpoint 'github.com:443' in rule 'agent-allow' uses L4-only; configure L7 inspection or explicitly set allow_uninspected_credentials: true";

  it('createAgentSandbox throws the credentialed-L4-only refusal -> credential_rule_l4_only 502, one create, no delete', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', l4OnlyText());
        }),
        deleteAndWait,
      },
    });
    const err = (await runtime.start(makeAgent()).catch((e: unknown) => e)) as AgentRuntimeError;
    expect(err).toMatchObject({ code: 'credential_rule_l4_only', httpStatus: 502 });
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
    expect(deleteAndWait).not.toHaveBeenCalled();
    // The fixed copy never embeds the gateway's text (invariant 3).
    expect(err.message).not.toContain('github.com');
    expect(err.message).not.toContain('agent-allow');
  });

  it('a recreate whose post-bump create is refused -> the same code and status', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', l4OnlyText());
        }),
        deleteAndWait,
      },
      bumpGeneration,
    });
    await expect(runtime.recreate(makeAgent())).rejects.toMatchObject({
      code: 'credential_rule_l4_only',
      httpStatus: 502,
    });
    expect(deleteAndWait).toHaveBeenCalledTimes(1);
    expect(bumpGeneration).toHaveBeenCalledTimes(1);
  });

  it('startSandbox throwing the same text on the stopped->start path stays agent_runtime_failed 502', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })),
        startSandbox: vi.fn(async () => {
          throw new SdkError('rpc', l4OnlyText());
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });

  it('the same words without the [rpc] code stay agent_runtime_failed', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new Error(l4OnlyText());
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });
});

// #334 — the gateway's duplicate-env refusal on the create legs is
// actionable: its own 502 code with fixed copy naming the remedy, never the
// opaque agent_runtime_failed. Create-legs-only, like #212: stop keeps the
// generic code, and a reworded message degrades to the generic 502.
describe('platform env collision classification (#334)', () => {
  const collisionText = () =>
    "credential env key 'ANTHROPIC_AUTH_TOKEN' is provided by both provider 'm8-ccbox-claude-maas' and provider 'aj-0123'; use provider-specific env names";

  it('createAgentSandbox throws the duplicate-env refusal -> credential_env_var_conflict 502, one create, no delete', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', collisionText());
        }),
        deleteAndWait,
      },
    });
    const err = (await runtime.start(makeAgent()).catch((e: unknown) => e)) as AgentRuntimeError;
    expect(err).toMatchObject({ code: 'credential_env_var_conflict', httpStatus: 502 });
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
    expect(deleteAndWait).not.toHaveBeenCalled();
    // The fixed copy never embeds the gateway's text (invariant 3).
    expect(err.message).not.toContain('ANTHROPIC');
    expect(err.message).not.toContain('m8-ccbox-claude-maas');
  });

  it('a recreate whose post-bump create is refused -> the same code and status', async () => {
    const deleteAndWait = vi.fn(async () => {});
    const bumpGeneration = vi.fn(async (id: string) => makeAgent({ id, generation: 2 }));
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', collisionText());
        }),
        deleteAndWait,
      },
      bumpGeneration,
    });
    await expect(runtime.recreate(makeAgent())).rejects.toMatchObject({
      code: 'credential_env_var_conflict',
      httpStatus: 502,
    });
    expect(deleteAndWait).toHaveBeenCalledTimes(1);
    expect(bumpGeneration).toHaveBeenCalledTimes(1);
  });

  it('stop with the same text stays agent_runtime_failed 502', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
        stopSandbox: vi.fn(async () => {
          throw new SdkError('rpc', collisionText());
        }),
      },
    });
    await expect(runtime.stop(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });

  it('the same words without the [rpc] code stay agent_runtime_failed', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new Error(collisionText());
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });

  it('a message missing one clause stays agent_runtime_failed', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: vi.fn(async () => {
          throw new SdkError('rpc', "credential env key 'ANTHROPIC_AUTH_TOKEN' is duplicated");
        }),
      },
    });
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
      httpStatus: 502,
    });
  });
});

describe('statusMap', () => {
  it('issues a single listSandboxes call with the kind label selector', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: { listSandboxes: vi.fn(async () => [sandbox()]) },
    });
    const map = await runtime.statusMap();
    expect(gateway.listSandboxes).toHaveBeenCalledTimes(1);
    expect(gateway.listSandboxes).toHaveBeenCalledWith({
      labelSelector: 'agents-jukebox.io/kind=agent',
    });
    expect(map.get(SANDBOX_NAME)?.id).toBe('sbx-1');
  });

  // #183 — the single-flight TTL cache over the sweep.
  it('two statusMap calls inside the TTL make one listSandboxes call', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: { listSandboxes: vi.fn(async () => [sandbox()]) },
        statusMapCacheMs: 3000,
      });
      const first = await runtime.statusMap();
      const second = await runtime.statusMap();
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(1);
      expect(second).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('TTL expiry re-reads the gateway', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: { listSandboxes: vi.fn(async () => [sandbox()]) },
        statusMapCacheMs: 3000,
      });
      await runtime.statusMap();
      vi.advanceTimersByTime(3001);
      await runtime.statusMap();
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('concurrent callers share one in-flight sweep', async () => {
    let release: ((value: SandboxSummary[]) => void) | undefined;
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        listSandboxes: vi.fn(
          () =>
            new Promise<SandboxSummary[]>((resolve) => {
              release = resolve;
            }),
        ),
      },
      statusMapCacheMs: 3000,
    });
    const first = runtime.statusMap();
    const second = runtime.statusMap();
    release?.([sandbox()]);
    const [a, b] = await Promise.all([first, second]);
    expect(gateway.listSandboxes).toHaveBeenCalledTimes(1);
    expect(a.get(SANDBOX_NAME)?.id).toBe('sbx-1');
    expect(b).toBe(a);
  });

  it.each(['start', 'stop', 'recreate', 'remove'] as const)(
    'lifecycle mutations invalidate: %s',
    async (op) => {
      const agent = makeAgent();
      const phases: SandboxSummary['phase'][] =
        op === 'start' ? ['stopped', 'ready'] : ['ready', 'stopped'];
      let call = 0;
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: {
          listSandboxes: vi.fn(async () => [sandbox({ phase: phases[call] ?? 'ready' })]),
          getSandbox: vi.fn(async () => sandbox({ phase: phases[call] ?? 'ready' })),
          startSandbox: vi.fn(async () => {}),
          stopSandbox: vi.fn(async () => {}),
          deleteAndWait: vi.fn(async () => {}),
        },
        statusMapCacheMs: 3000,
      });
      const before = await runtime.statusMap();
      call = 1;
      if (op === 'start') await runtime.start(agent);
      else if (op === 'stop') await runtime.stop(agent);
      else if (op === 'recreate') await runtime.recreate(agent);
      else await runtime.remove(agent);
      const after = await runtime.statusMap();
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
      expect(after.get(SANDBOX_NAME)?.phase).not.toBe(before.get(SANDBOX_NAME)?.phase);
    },
  );

  it('a warm refresh failure serves the last-known map, warns once, and does not throw', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let reject = false;
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: {
          listSandboxes: vi.fn(async () => {
            if (reject) throw new SdkError('rpc', 'gateway down');
            return [sandbox()];
          }),
        },
        statusMapCacheMs: 3000,
      });
      const first = await runtime.statusMap();
      vi.advanceTimersByTime(3001);
      reject = true;
      const second = await runtime.statusMap();
      expect(second).toBe(first);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  // #183 r1 MED — the single-flight slot holds the WRAPPED promise, so a
  // JOINER of a failing sweep shares the warm-failure stale-serve instead
  // of receiving the raw rejection (the pre-fix behavior degraded every
  // agent to 'error' on the list route and 500'd /api/quotas joiners).
  it('a joiner of a warm-failing sweep is served the last-known map with one warn, not a rejection', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let gate: ((value: SandboxSummary[]) => void) | undefined;
      let fail = false;
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: {
          listSandboxes: vi.fn(
            () =>
              new Promise<SandboxSummary[]>((resolve, rejectPromise) => {
                if (fail) {
                  rejectPromise(new SdkError('rpc', 'gateway down'));
                  return;
                }
                gate = resolve;
              }),
          ),
        },
        statusMapCacheMs: 3000,
      });
      // The initiator warms the cache (one resolved sweep).
      const warm = runtime.statusMap();
      gate?.([sandbox()]);
      gate = undefined;
      await warm;
      vi.advanceTimersByTime(3001);
      fail = true;
      // The initiator starts the failing sweep; a joiner arrives before
      // it settles and must share its (stale-serve) resolution.
      const initiator = runtime.statusMap();
      const joiner = runtime.statusMap();
      const [a, b] = await Promise.all([initiator, joiner]);
      expect(a).toBe(b); // one resolution shared — and no rejection
      expect(a.get(SANDBOX_NAME)?.id).toBe('sbx-1');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  // #183 r2 — a SUPERSEDED sweep (generation moved under it) must not
  // clear the newer sweep's slot when it settles: sweep A is held open,
  // invalidate() → gen 2, sweep B starts, A settles LAST, and the third
  // statusMap() caller must join B (2 listSandboxes calls, not 3).
  // Coverage pin for the superseded interleave: against an unconditional
  // clear, A's settle would free B's slot and
  // the third caller would start a third concurrent sweep.
  it('a superseded sweep settling after a newer sweep does not clear its slot', async () => {
    const gates: Array<((value: SandboxSummary[]) => void) | undefined> = [];
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        listSandboxes: vi.fn(
          () =>
            new Promise<SandboxSummary[]>((resolve) => {
              gates.push(resolve);
            }),
        ),
      },
      statusMapCacheMs: 3000,
    });
    // Sweep A (gen 1), held open at the gateway.
    const a = runtime.statusMap();
    // A lifecycle mutation bumps the generation; sweep B (gen 2) starts.
    await runtime.stop(makeAgent());
    const b = runtime.statusMap();
    // A settles after B is in the slot — its clear must be a no-op.
    gates[0]?.([sandbox({ id: 'sbx-a' })]);
    await a;
    // A third caller arrives while B is still in flight: joins B.
    const c = runtime.statusMap();
    gates[1]?.([sandbox()]);
    const [bMap, cMap] = await Promise.all([b, c]);
    expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
    expect(cMap).toBe(bMap);
    expect(cMap.get(SANDBOX_NAME)?.id).toBe('sbx-1');
  });

  it('a cold failure throws', async () => {
    const { runtime } = makeRuntimeDeps({
      gateway: {
        listSandboxes: vi.fn(async () => {
          throw new SdkError('rpc', 'gateway down');
        }),
      },
      statusMapCacheMs: 3000,
    });
    await expect(runtime.statusMap()).rejects.toThrow();
  });

  // #183 r1 LOW (boundary) — the lifecycle wrappers invalidate in a
  // finally: start can throw after the gateway created the sandbox and
  // recreate after deleteAndWait+bump, and the stale map must still
  // expire (checkRunningCap / /api/quotas must not count a pre-mutation
  // map for the whole TTL).
  it.each(['start', 'stop', 'recreate', 'remove'] as const)(
    'a FAILED lifecycle mutation still invalidates the cache: %s',
    async (op) => {
      const agent = makeAgent();
      const { runtime, gateway } = makeRuntimeDeps({
        gateway: {
          listSandboxes: vi.fn(async () => [sandbox()]),
          // stop only calls stopSandbox from a ready sandbox (stopped
          // short-circuits to 'off'); everything else reads 'stopped'.
          getSandbox: vi.fn(async () => sandbox({ phase: op === 'stop' ? 'ready' : 'stopped' })),
          startSandbox: vi.fn(async () => {
            throw new SdkError('rpc', 'gateway down');
          }),
          stopSandbox: vi.fn(async () => {
            throw new SdkError('rpc', 'gateway down');
          }),
          deleteAndWait: vi.fn(async () => {
            throw new SdkError('rpc', 'gateway down');
          }),
        },
        statusMapCacheMs: 3000,
      });
      await runtime.statusMap(); // warms the cache
      if (op === 'start') await expect(runtime.start(agent)).rejects.toThrow();
      else if (op === 'stop') await expect(runtime.stop(agent)).rejects.toThrow();
      else if (op === 'recreate') await expect(runtime.recreate(agent)).rejects.toThrow();
      else await expect(runtime.remove(agent)).rejects.toThrow();
      // The invalidation expired the entry: the next read sweeps again.
      await runtime.statusMap();
      expect(gateway.listSandboxes).toHaveBeenCalledTimes(2);
    },
  );
});

describe('loadAgentRuntimeConfig', () => {
  it('defaults to 45000 when unset or empty', () => {
    expect(loadAgentRuntimeConfig({}).deleteTimeoutMs).toBe(45_000);
    expect(loadAgentRuntimeConfig({ AGENT_SANDBOX_DELETE_TIMEOUT_MS: '' }).deleteTimeoutMs).toBe(
      45_000,
    );
  });

  it('accepts a valid value in range', () => {
    expect(
      loadAgentRuntimeConfig({ AGENT_SANDBOX_DELETE_TIMEOUT_MS: '60000' }).deleteTimeoutMs,
    ).toBe(60_000);
  });

  it.each(['0', '999', '80001', 'abc', '1e4'])('throws on %s', (value) => {
    expect(() => loadAgentRuntimeConfig({ AGENT_SANDBOX_DELETE_TIMEOUT_MS: value })).toThrow(
      /AGENT_SANDBOX_DELETE_TIMEOUT_MS/,
    );
  });
});

describe('AgentRuntimeError', () => {
  const codes: AgentRuntimeErrorCode[] = [
    'agent_busy',
    'lifecycle_outcome_unknown',
    'sandbox_name_conflict',
    'agent_runtime_failed',
    'agent_runtime_timeout',
    'agent_env_invalid',
    'credential_rule_l4_only',
    'credential_env_var_conflict',
  ];

  it.each(codes)('%s never embeds the cause message in .message (CWE-209)', (code) => {
    const err = new AgentRuntimeError(code, new Error('sensitive detail: secret-token-xyz'));
    expect(err.message).not.toContain('secret-token-xyz');
  });
});

// #86 — the effective network policy at create: the composed rules ride
// the inline spec's policy.networkPolicies, mapped by the gateway mapper;
// a stored wildcard host (a pre-#86 row) is a sanitized 502 with the
// cause attached, never a silently unenforced host; the PUT live-apply
// wraps a gateway failure in AgentRuntimeError('agent_runtime_failed').
describe('network policy at create (#86)', () => {
  it('the create request carries the composed rule for an allowed agent host', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      getConfig: vi.fn(async () => ({
        allowedHosts: ['pypi.org'],
        env: {},
        configVersion: 1,
        appliedGeneration: 0,
        restartRequired: true,
        updatedAt: null,
      })),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    const entries = Object.entries(req.spec.policy.networkPolicies);
    expect(entries).toHaveLength(1);
    const [name, policy] = entries[0] as [
      string,
      {
        name: string;
        endpoints: Array<{ host: string; port: number; protocol: string; enforcement: number }>;
        binaries: Array<{ path: string }>;
      },
    ];
    expect(name).toBe('agent-allow');
    expect(policy.name).toBe('agent-allow');
    expect(policy.endpoints.length).toBeGreaterThanOrEqual(1);
    const pypi = policy.endpoints.find((e) => e.host === 'pypi.org');
    expect(pypi).toBeDefined();
    expect(pypi).toMatchObject({
      host: 'pypi.org',
      port: 443,
      protocol: '',
      enforcement: 1,
    });
    expect(policy.binaries).toEqual([...HARNESS_BINARIES.ccbox].sort().map((path) => ({ path })));
  });

  it('a stored wildcard host throws agent_runtime_failed before any create', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      getConfig: vi.fn(async () => ({
        allowedHosts: ['*.example.com'],
        env: {},
        configVersion: 1,
        appliedGeneration: 0,
        restartRequired: true,
        updatedAt: null,
      })),
    });
    const caught = await runtime.start(makeAgent()).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(AgentRuntimeError);
    expect((caught as AgentRuntimeError).code).toBe('agent_runtime_failed');
    expect((caught as AgentRuntimeError).cause).toBeInstanceOf(Error);
    expect(((caught as AgentRuntimeError).cause as Error).message).toContain('*.example.com');
    // Fail-closed: the create never ran, so nothing unenforced launched.
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('applyNetworkPolicy calls updateNetworkPolicy and wraps an SdkError', async () => {
    const rule = { host: 'pypi.org', port: 443, binaries: ['/usr/bin/curl'] };
    const { runtime, gateway } = makeRuntimeDeps();
    await runtime.applyNetworkPolicy(makeAgent(), [rule]);
    expect(gateway.updateNetworkPolicy).toHaveBeenCalledWith(SANDBOX_NAME, [rule]);

    const failing = makeRuntimeDeps({
      gateway: {
        updateNetworkPolicy: vi.fn(async () => {
          throw new SdkError('rpc', 'setPolicy denied');
        }),
      },
    });
    const caught = await failing.runtime
      .applyNetworkPolicy(makeAgent(), [rule])
      .catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(AgentRuntimeError);
    expect((caught as AgentRuntimeError).code).toBe('agent_runtime_failed');
    expect((caught as AgentRuntimeError).cause).toBeInstanceOf(SdkError);
  });
});

// #111 — the create path composes the stored approved-rule rows into the
// FULL policy; a failed read surfaces as agent_runtime_failed
// (fail-closed, the create spec carries the whole policy).
describe('network policy at create (#111 approved rows)', () => {
  it('the composed network_policies include an approved row host/port/binaries', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listApprovedNetworkRules: vi.fn(async () => [
        {
          host: 'internal.example.com',
          port: 8443,
          binaries: ['/usr/bin/node-24'],
          origin: 'denial' as const,
        },
      ]),
    });
    await runtime.start(makeAgent());
    const req = gatewayCall(gateway);
    const entries = Object.entries(req.spec.policy.networkPolicies);
    const approvedEntry = entries.find(
      ([, policy]) =>
        'endpoints' in policy &&
        (policy.endpoints as unknown[]).some(
          (e) =>
            typeof e === 'object' && e !== null && 'host' in e && e.host === 'internal.example.com',
        ),
    );
    expect(approvedEntry).toBeDefined();
    const [approvedName, approvedPolicy] = approvedEntry as [
      string,
      {
        name: string;
        endpoints: Array<{ host: string; port: number; protocol: string; enforcement: number }>;
        binaries: Array<{ path: string }>;
      },
    ];
    expect(approvedName).toBe(approvedPolicy.name);
    const endpoint = approvedPolicy.endpoints.find((e) => e.host === 'internal.example.com');
    expect(endpoint).toMatchObject({ host: 'internal.example.com', port: 8443, protocol: '' });
    expect(approvedPolicy.binaries).toEqual([{ path: '/usr/bin/node-24' }]);
  });

  it('a failing approved-rules read -> agent_runtime_failed before any create', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      listApprovedNetworkRules: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    const caught = await runtime.start(makeAgent()).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(AgentRuntimeError);
    expect((caught as AgentRuntimeError).code).toBe('agent_runtime_failed');
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });
});

// #91 site 3 — the create/recreate composition reads the live ceiling through
// the provider: a blocklisted host never rides the inline spec's
// `policy.networkPolicies`, and no provider keeps the static
// `config.networkGlobalAllow` behavior.
describe('network policy at create — admin ceiling (#91)', () => {
  function providerWith(state: CeilingState): NetworkCeilingProvider {
    return { get: async () => state, invalidate: () => {} };
  }

  function endpointHosts(req: AgentCreateRequest): string[] {
    return Object.values(req.spec.policy.networkPolicies).flatMap((policy) =>
      'endpoints' in policy
        ? (policy.endpoints as Array<{ host?: string }>).flatMap((e) =>
            typeof e.host === 'string' ? [e.host] : [],
          )
        : [],
    );
  }

  it('a provider-blocked baseline host is absent from the create request', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      networkCeiling: providerWith({
        globalAllow: ['*'],
        globalBlock: ['pypi.org'],
        source: 'database',
      }),
    });
    await runtime.start(makeAgent());
    const hosts = endpointHosts(gatewayCall(gateway));
    expect(hosts).not.toContain('pypi.org');
    // Unrelated baseline hosts still compose.
    expect(hosts).toContain('github.com');
  });

  it('an allowlist provider narrows the composed rules (no baseline outside it)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      networkCeiling: providerWith({
        globalAllow: ['github.com'],
        globalBlock: [],
        source: 'database',
      }),
    });
    await runtime.start(makeAgent());
    const hosts = endpointHosts(gatewayCall(gateway));
    expect(hosts).toContain('github.com');
    expect(hosts).not.toContain('pypi.org');
  });

  it('a cold provider failure -> agent_runtime_failed before any create', async () => {
    const { runtime, gateway } = makeRuntimeDeps({
      networkCeiling: {
        get: async () => {
          throw new Error('db down');
        },
        invalidate: () => {},
      },
    });
    const caught = await runtime.start(makeAgent()).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(AgentRuntimeError);
    expect((caught as AgentRuntimeError).code).toBe('agent_runtime_failed');
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  it('no provider -> the static networkGlobalAllow fallback (pre-#91 behavior)', async () => {
    const { runtime, gateway } = makeRuntimeDeps({ networkGlobalAllow: ['github.com'] });
    await runtime.start(makeAgent());
    const hosts = endpointHosts(gatewayCall(gateway));
    expect(hosts).toContain('github.com');
    expect(hosts).not.toContain('pypi.org');
  });
});

// #179 — per-agent lifecycle serialization: the keyed mutex orders
// start/stop/recreate per agent, the in-lock row re-check kills the
// orphan direction (a start whose auth read predates a DELETE), and the
// bounded wait answers agent_busy instead of queueing forever. The D5
// stale-replay retry and markConfigApplied share the caller's locked
// scope by construction (createSandbox only runs inside the lock).
describe('per-agent lifecycle serialization (#179)', () => {
  /** A manual promise (the deferred pattern) for interleaving control. */
  function deferred<T = void>(): {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  } {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // T1 (spec case 1): concurrent recreate + start serialize — start's
  // first gateway read happens strictly after recreate's create, and the
  // second op observes the post-state.
  it('concurrent recreate + start serialize with zero gateway interleaving', async () => {
    const order: string[] = [];
    const recreateDone = deferred();
    let recreated = false;
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          order.push(recreated ? 'start-read' : 'recreate-read');
          return recreated ? sandbox({ phase: 'stopped' }) : sandbox({ phase: 'ready' });
        }),
        deleteAndWait: vi.fn(async () => {
          order.push('delete');
          await recreateDone.promise;
          recreated = true;
        }),
        createAgentSandbox: vi.fn(async () => {
          order.push('create');
          return { sandboxId: 'sbx-2' };
        }),
        startSandbox: vi.fn(async () => {
          order.push('start');
        }),
      },
    });
    const recreateCall = runtime.recreate(makeAgent());
    const startCall = runtime.start(makeAgent());
    // Let recreate reach its deleteAndWait gate before resolving it.
    await vi.waitFor(() => expect(order).toContain('delete'));
    recreateDone.resolve();
    const [, startStatus] = await Promise.all([recreateCall, startCall]);
    expect(startStatus).toBe('starting');
    // start's first gateway read strictly follows recreate's create.
    expect(order.indexOf('start-read')).toBeGreaterThan(order.indexOf('create'));
  });

  // T2 (spec case 2): the DELETE route's locked span (remove is a
  // holder-callee — the ROUTE holds the lock) vs a start that queues
  // behind it: the start re-reads the row in-lock and refuses instead of
  // creating the orphan sandbox.
  it('a start queued behind a DELETE span re-reads the row in-lock and refuses (orphan kill)', async () => {
    const removeDone = deferred();
    let rowGone = false;
    const { runtime, gateway, getAgentWithShares } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          if (rowGone) {
            throw new SdkError('not_found', 'no sandbox');
          }
          return sandbox({ phase: 'ready' });
        }),
        deleteAndWait: vi.fn(async () => {
          await removeDone.promise;
          rowGone = true;
        }),
      },
    });
    (getAgentWithShares as ReturnType<typeof vi.fn>).mockImplementation(async () =>
      rowGone ? undefined : { agent: makeAgent(), shares: [] },
    );
    // The DELETE route's shape: loadAgentForUser ran before this point;
    // the lock wraps remove → volume → deleteAgent.
    const deleteSpan = withAgentLock(AGENT_ID, 10_000, () => runtime.remove(makeAgent()));
    const startCall = runtime.start(makeAgent());
    removeDone.resolve();
    await deleteSpan;
    await expect(startCall).rejects.toBeInstanceOf(AgentNotFoundError);
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });
  // T3 (spec case 3): a lock-wait timeout -> agent_busy to op 2; the
  // holder completes (no deadlock). With cancel-on-timeout (fix round 1)
  // op 2's queued fn is CANCELLED — the zombie tail no longer runs, so
  // the read it would have pushed never lands: exactly one read, from
  // the holder.
  it('lock-wait timeout -> agent_busy; the holder completes and the timed-out op is cancelled', async () => {
    const gate = deferred();
    let holderDone = false;
    const order: string[] = [];
    const { runtime } = makeRuntimeDeps({
      lockWaitMs: 5,
      gateway: {
        getSandbox: vi.fn(async () => {
          order.push('read');
          return sandbox({ phase: 'stopped' });
        }),
        startSandbox: vi.fn(async () => {
          await gate.promise;
          order.push('holder-start');
          holderDone = true;
        }),
      },
    });
    const holder = runtime.start(makeAgent());
    await vi.waitFor(() => expect(order).toContain('read'));
    // The second start queues behind the holder's lock and times out.
    await expect(runtime.start(makeAgent())).rejects.toMatchObject({ code: 'agent_busy' });
    gate.resolve();
    await holder;
    expect(holderDone).toBe(true);
    // The cancelled op's fn never ran: its read never happens (the
    // cancel-on-timeout contract, agent-lock.ts).
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(order).toEqual(['read', 'holder-start']);
  });

  // T4 (spec case 4): two concurrent starts on an absent sandbox — the
  // lock serializes them so exactly ONE createAgentSandbox + ONE
  // markConfigApplied run, and the second start's read happens strictly
  // after the first's marker step (the D5 staleness re-read + stamp are
  // the first start's last store writes).
  it('two concurrent starts on an absent sandbox create once and stamp once', async () => {
    let created = false;
    const order: string[] = [];
    const { runtime, gateway, markConfigApplied, getConfig } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          order.push('read');
          if (!created) {
            throw new SdkError('not_found', 'no sandbox');
          }
          return sandbox({ phase: 'stopped' });
        }),
        createAgentSandbox: vi.fn(async () => {
          order.push('create');
          created = true;
          return { sandboxId: 'sbx-1' };
        }),
        startSandbox: vi.fn(async () => {
          order.push('start');
        }),
      },
    });
    // Pin the marker-vs-second-read order: mark the D5 staleness re-read
    // (the marker gate's own getConfig) in the order stream.
    let configReads = 0;
    (getConfig as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      configReads += 1;
      // createSandbox's FIRST getConfig composes the env; the SECOND is
      // the D5 staleness re-read that gates markConfigApplied.
      if (configReads >= 2) {
        order.push('marker-gate-read');
      }
      return {
        allowedHosts: [],
        env: {},
        configVersion: 0,
        appliedGeneration: 0,
        restartRequired: false,
        updatedAt: null,
      };
    });
    const [first, second] = await Promise.all([
      runtime.start(makeAgent()),
      runtime.start(makeAgent()),
    ]);
    expect(first).toBe('starting');
    expect(second).toBe('starting');
    expect(gateway.createAgentSandbox).toHaveBeenCalledTimes(1);
    expect(markConfigApplied).toHaveBeenCalledTimes(1);
    // The first start reads (absent), creates once; the second start's
    // read happens strictly after that create and finds a sandbox (the
    // D5 confirm-read), so it takes the startSandbox path — no second
    // create, no second marker.
    expect(order.indexOf('create')).toBeLessThan(order.indexOf('start'));
    expect(order.filter((entry) => entry === 'create')).toHaveLength(1);
    expect(order[order.length - 1]).toBe('start');
    // The comment-only claims now pinned: the marker's gate read (the D5
    // staleness re-read) happens BEFORE the second start's read, and the
    // marker itself ran exactly once (asserted above).
    expect(order).toContain('marker-gate-read');
    expect(order.indexOf('marker-gate-read')).toBeLessThan(order.lastIndexOf('read'));
  });

  // T5: recreate after a completed remove — the hard re-check fires
  // BEFORE deleteAndWait/createAgentSandbox (route maps to 404).
  it('recreate after a completed remove -> AgentNotFoundError before any gateway write', async () => {
    const { runtime, gateway, getAgentWithShares } = makeRuntimeDeps({
      gateway: {
        deleteAndWait: vi.fn(async () => {}),
      },
    });
    (getAgentWithShares as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    await expect(runtime.recreate(makeAgent())).rejects.toBeInstanceOf(AgentNotFoundError);
    expect(gateway.deleteAndWait).not.toHaveBeenCalled();
    expect(gateway.createAgentSandbox).not.toHaveBeenCalled();
  });

  // T5b: stop's soft re-check — a vanished row does NOT 404; the stop
  // no-ops to 'off' on the (now unowned) leftover sandbox.
  it('stop with a vanished row degrades to the passed-in agent and no-ops on an absent sandbox', async () => {
    const { runtime, getAgentWithShares } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          throw new SdkError('not_found', 'no sandbox');
        }),
      },
    });
    (getAgentWithShares as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    await expect(runtime.stop(makeAgent())).resolves.toBe('off');
  });

  // T6: loadAgentLockConfig — defaults/pattern/clamp, mirroring the
  // loadAgentRuntimeConfig block above.
  it('loadAgentLockConfig defaults, accepts a valid value, throws on junk', () => {
    // (static import — the module specifier is author-time-known)
    expect(loadAgentLockConfig({}).lockWaitMs).toBe(30_000);
    expect(loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: '' }).lockWaitMs).toBe(30_000);
    expect(loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: '40000' }).lockWaitMs).toBe(40_000);
    expect(() => loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: '0' })).toThrow(
      /AGENT_LOCK_WAIT_TIMEOUT_MS/,
    );
    expect(() => loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: '999' })).toThrow(
      /AGENT_LOCK_WAIT_TIMEOUT_MS/,
    );
    expect(() => loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: '80001' })).toThrow(
      /AGENT_LOCK_WAIT_TIMEOUT_MS/,
    );
    expect(() => loadAgentLockConfig({ AGENT_LOCK_WAIT_TIMEOUT_MS: 'abc' })).toThrow(
      /AGENT_LOCK_WAIT_TIMEOUT_MS/,
    );
  });
});

describe('#113 exposure lifecycle wiring', () => {
  function exposureRow(over: Partial<HarnessCatalogEntry> = {}): HarnessCatalogEntry {
    return { ...makeCatalogRow('ccbox'), exposedPort: 3000, serviceName: 'web', ...over };
  }

  function exposureSeam(): { ensure: Mock; forget: Mock } {
    return { ensure: vi.fn(async () => undefined), forget: vi.fn() };
  }

  it('start composes the inline exposure from the catalog row and warms it after the lock', async () => {
    const created = vi.fn(async () => ({ sandboxId: 'sbx-1' }));
    const seam = exposureSeam();
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: created,
        getSandbox: vi.fn(async () => {
          throw new SdkError('not_found', 'no sandbox');
        }),
      },
      getHarness: vi.fn(async () => exposureRow()),
      appExposure: seam,
    });

    await expect(runtime.start(makeAgent())).resolves.toBe('starting');
    expect(gatewayCall(gateway).serviceExposures).toEqual([
      { service: 'web', targetPort: 3000, authorizationMode: 1 },
    ]);
    expect(gatewayCall(gateway).spec).not.toHaveProperty('serviceExposures');
    await vi.waitFor(() => expect(seam.ensure).toHaveBeenCalledTimes(1));
    expect(seam.ensure.mock.calls[0]?.[0]).toMatchObject({ id: AGENT_ID });
  });

  it('a row without the pair composes no serviceExposures (the warm-up no-ops inside the instance)', async () => {
    const seam = exposureSeam();
    const { runtime, gateway } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => {
          throw new SdkError('not_found', 'no sandbox');
        }),
      },
      getHarness: vi.fn(async () => makeCatalogRow('ccbox')),
      appExposure: seam,
    });
    await runtime.start(makeAgent());
    expect(gatewayCall(gateway)).not.toHaveProperty('serviceExposures');
    expect(gatewayCall(gateway).spec).not.toHaveProperty('serviceExposures');
    await vi.waitFor(() => expect(seam.ensure).toHaveBeenCalledTimes(1));
  });

  it('recreate forgets the cached decision BEFORE the delete, keeps the exposure and re-warms', async () => {
    const order: string[] = [];
    const seam = {
      ensure: vi.fn(async () => {
        order.push('ensure');
        return undefined;
      }),
      forget: vi.fn(() => {
        order.push('forget');
      }),
    };
    const { runtime, gateway, bumpGeneration } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'stopped' })),
        deleteAndWait: vi.fn(async () => {
          order.push('delete');
        }),
      },
      getHarness: vi.fn(async () => exposureRow()),
      appExposure: seam,
    });

    const result = await runtime.recreate(makeAgent());
    expect(result.status).toBe('starting');
    expect(bumpGeneration).toHaveBeenCalledWith(AGENT_ID);
    expect(order[0]).toBe('forget');
    expect(order).toContain('delete');
    expect(gatewayCall(gateway).serviceExposures).toEqual([
      { service: 'web', targetPort: 3000, authorizationMode: 1 },
    ]);
    expect(gatewayCall(gateway).spec).not.toHaveProperty('serviceExposures');
    await vi.waitFor(() => expect(seam.ensure).toHaveBeenCalledTimes(1));
  });

  it('stop and remove forget the cached decision', async () => {
    const seam = exposureSeam();
    const { runtime } = makeRuntimeDeps({
      gateway: {
        getSandbox: vi.fn(async () => sandbox({ phase: 'ready' })),
      },
      appExposure: seam,
    });
    await runtime.stop(makeAgent());
    await runtime.remove(makeAgent());
    expect(seam.forget).toHaveBeenCalledWith(AGENT_ID);
    expect(seam.forget).toHaveBeenCalledTimes(2);
  });

  it('M7: a create that fails after the gateway persisted the sandbox is adopted by the next start, never re-created', async () => {
    let exists = false;
    const created = vi.fn(async () => {
      exists = true;
      // The gateway registered the sandbox, then the create RPC failed.
      throw new SdkError('rpc', 'admission failed after persist');
    });
    const seam = exposureSeam();
    const { runtime } = makeRuntimeDeps({
      gateway: {
        createAgentSandbox: created,
        getSandbox: vi.fn(async () => {
          if (!exists) throw new SdkError('not_found', 'no sandbox');
          return sandbox({ phase: 'ready' });
        }),
      },
      getHarness: vi.fn(async () => exposureRow()),
      appExposure: seam,
    });

    await expect(runtime.start(makeAgent())).rejects.toMatchObject({
      code: 'agent_runtime_failed',
    });
    await expect(runtime.start(makeAgent())).resolves.toBe('running');
    expect(created).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(seam.ensure).toHaveBeenCalledTimes(1));
  });
});
