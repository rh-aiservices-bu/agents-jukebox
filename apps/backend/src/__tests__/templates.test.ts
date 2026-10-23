import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  type BackendConfig,
  DEFAULT_CLONE_TEMPLATE,
  DEFAULT_HARNESS_TEMPLATES,
  DEFAULT_PROVIDERS,
  type HarnessTemplateConfig,
  loadConfig,
} from '../config.js';
import { composeReposMount } from '../driver-config.js';
import type { GatewayClient } from '../gateway/client.js';
import {
  harnessTemplateEnv,
  INFERENCE_BASE_URL_KEY,
  INFERENCE_MODEL_KEY,
} from '../launch/inference-env.js';
import { composeHarnessTemplateSpec, seedHarnessTemplates } from '../launch/templates.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
  vi.restoreAllMocks();
});

// D8 (ratified 2026-10-13), pins updated for #68 — image refs are
// `tag@sha256` (invariant 5), matching DEFAULT_HARNESS_TEMPLATES in config.ts.
const D8_IMAGES: Record<Harness, string> = {
  ccbox:
    'quay.io/guimou/ccbox:2.1.303-1@sha256:ece8da7e84dac5c2a91941633ae2c78de56d2a03a5f86c6602b054c56fa51b34',
  ocbox:
    'quay.io/guimou/ocbox:1.19.3-1@sha256:da104761057380af557dd4c36b8bac52045b07486e8adf012d1cfe1a01583e95',
  qcbox:
    'quay.io/guimou/qcbox:0.25.3-1@sha256:fd20e896b2b4e2904bc190825670b68cbfff58652f4a6f0611956fe191762319',
  cxbox:
    'quay.io/guimou/cxbox:0.163.0-1@sha256:ccb605df68cc76f0edfb6fe2e28ff33e81f7083ba32aab9e824eabb4c7c3101b',
  ompbox:
    'quay.io/guimou/ompbox:18.12.2-1@sha256:d7b245c93a57ae67a9415e83f47a4a99c5be991e999387fc22d8f327a7692f60',
};

// #39 (M3-c) — the shared non-secret env (ADR-006 channel 1) every seeded
// template carries when non-empty.
const SHARED_ENV = { TZ: 'UTC', HTTPS_PROXY: 'http://127.0.0.1:3128' };

function makeSeedConfig(reposRoot: string): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot,
    harnessTemplates: { ...DEFAULT_HARNESS_TEMPLATES },
    providers: { ...DEFAULT_PROVIDERS },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

describe('DEFAULT_HARNESS_TEMPLATES (D8 table)', () => {
  it.each(HARNESS_NAMES)('carries the D8 row for %s', (harness: Harness) => {
    const entry = DEFAULT_HARNESS_TEMPLATES[harness];
    expect(entry.templateName).toBe(`${harness}-worker`);
    expect(entry.image).toBe(D8_IMAGES[harness]);
    expect(entry.cpu).toBe('2');
    expect(entry.memory).toBe('4Gi');
  });
});

describe('composeHarnessTemplateSpec', () => {
  it.each(HARNESS_NAMES)('deep-equals the repos-clone shape for %s', (harness: Harness) => {
    const entry = DEFAULT_HARNESS_TEMPLATES[harness];
    const spec = composeHarnessTemplateSpec(entry, 'repos-pvc', {});
    expect(spec).toEqual({
      metadata: { name: `${harness}-worker` },
      spec: {
        workload: {
          image: D8_IMAGES[harness],
          resources: { cpu: '2', memory: '4Gi' },
        },
        driverConfig: composeReposMount('repos-pvc'),
      },
    });
  });

  it('substitutes the claim name verbatim in the driverConfig', () => {
    const entry = DEFAULT_HARNESS_TEMPLATES.ccbox;
    const spec = composeHarnessTemplateSpec(entry, 'spike-s4-repos', {});
    expect(spec.spec.driverConfig).toEqual(composeReposMount('spike-s4-repos'));
  });

  it.each(HARNESS_NAMES)(
    'bakes the shared env into spec.workload.environment for %s',
    (harness: Harness) => {
      const entry = DEFAULT_HARNESS_TEMPLATES[harness];
      const spec = composeHarnessTemplateSpec(entry, 'repos-pvc', SHARED_ENV);
      expect(spec.spec.workload.environment).toEqual(SHARED_ENV);
      // image/resources/driverConfig are untouched by the env.
      expect(spec.spec.workload.image).toBe(D8_IMAGES[harness]);
      expect(spec.spec.workload.resources).toEqual({ cpu: '2', memory: '4Gi' });
      expect(spec.spec.driverConfig).toEqual(composeReposMount('repos-pvc'));
    },
  );

  it('omits the environment key entirely for an empty shared env map', () => {
    const entry = DEFAULT_HARNESS_TEMPLATES.ccbox;
    const spec = composeHarnessTemplateSpec(entry, 'repos-pvc', {});
    expect('environment' in spec.spec.workload).toBe(false);
  });

  it('copies the shared env — mutating the returned map never aliases the caller', () => {
    const entry = DEFAULT_HARNESS_TEMPLATES.ccbox;
    const spec = composeHarnessTemplateSpec(entry, 'repos-pvc', SHARED_ENV);
    const env = spec.spec.workload.environment;
    expect(env).toBeDefined();
    (env as Record<string, string>).TZ = 'MUTATED';
    expect(SHARED_ENV.TZ).toBe('UTC');
  });
});

interface TemplateGatewayFakes {
  createTemplate: Mock;
  deleteTemplate: Mock;
  listTemplates: Mock;
  createClone: Mock;
  getStatus: Mock;
  deleteAndWait: Mock;
  createLaunch: Mock;
  execInteractive: Mock;
  execStream: Mock;
}

function makeTemplateFakes(): TemplateGatewayFakes {
  return {
    createTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    listTemplates: vi.fn(),
    createClone: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    createLaunch: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
  };
}

function makeGateway(fakes: TemplateGatewayFakes): GatewayClient {
  return {
    createClone: fakes.createClone,
    getStatus: fakes.getStatus,
    deleteAndWait: fakes.deleteAndWait,
    createLaunch: fakes.createLaunch,
    createTemplate: fakes.createTemplate,
    deleteTemplate: fakes.deleteTemplate,
    listTemplates: fakes.listTemplates,
    getTemplate: vi.fn(),
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
    execInteractive: fakes.execInteractive,
    execStream: fakes.execStream,
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    startSandbox: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
    listCloneSweepCandidates: vi.fn(),
  };
}

describe('seedHarnessTemplates', () => {
  it('deletes then creates each of the SIX templates in order', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    await seedHarnessTemplates(
      makeGateway(fakes),
      makeSeedConfig(await makeTempDir('seed-')),
      SHARED_ENV,
    );

    // Six deletes and six creates: one pair per harness in HARNESS_NAMES
    // order, then the clone flow's sixth (config.cloneTemplate).
    expect(fakes.deleteTemplate).toHaveBeenCalledTimes(6);
    expect(fakes.createTemplate).toHaveBeenCalledTimes(6);

    // Per-template name pairs in order — the loop deletes then creates,
    // so the i-th delete and i-th create share a template name.
    const deleteNames = fakes.deleteTemplate.mock.calls.map((c) => c[0] as string);
    const createNames = fakes.createTemplate.mock.calls.map((c) => c[0].metadata.name);
    const workspaceArgs = fakes.createTemplate.mock.calls.map((c) => c[1]);
    const expectedNames = [...HARNESS_NAMES.map((h) => `${h}-worker`), 'repos-clone'];
    expect(deleteNames).toEqual(expectedNames);
    expect(createNames).toEqual(expectedNames);
    expect(workspaceArgs.every((w) => w === 'default')).toBe(true);

    // Every create bakes the shared env into spec.workload.environment.
    for (const call of fakes.createTemplate.mock.calls) {
      expect(call[0].spec.workload.environment).toEqual(SHARED_ENV);
    }

    // The create carries the full composed spec (D8 image + repos-clone
    // driverConfig shape) for that harness.
    const firstCreate = fakes.createTemplate.mock.calls[0]?.[0];
    expect(firstCreate).toEqual(
      composeHarnessTemplateSpec(DEFAULT_HARNESS_TEMPLATES.ccbox, 'repos-pvc', SHARED_ENV),
    );
    // The sixth (index 5) is the clone flow's template: DEFAULT_CLONE_TEMPLATE
    // (ccbox D8 image + resources) under config.cloneTemplate's name.
    const lastCreate = fakes.createTemplate.mock.calls[5]?.[0];
    expect(lastCreate).toEqual(
      composeHarnessTemplateSpec(
        { ...DEFAULT_CLONE_TEMPLATE, templateName: 'repos-clone' },
        'repos-pvc',
        SHARED_ENV,
      ),
    );
  });

  it('honours the cloneTemplate override for the sixth pair', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    const config = makeSeedConfig(await makeTempDir('seed-'));
    config.cloneTemplate = 'custom-clone';
    await seedHarnessTemplates(makeGateway(fakes), config, SHARED_ENV);

    const deleteNames = fakes.deleteTemplate.mock.calls.map((c) => c[0] as string);
    const createNames = fakes.createTemplate.mock.calls.map((c) => c[0].metadata.name);
    expect(deleteNames[5]).toBe('custom-clone');
    expect(createNames[5]).toBe('custom-clone');
  });

  it('tolerates a missing template on delete (facade allowMissing)', async () => {
    const fakes = makeTemplateFakes();
    // delete resolves (the facade's allowMissing turns not_found into
    // already_absent) — seeding proceeds to create for all six templates.
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    await expect(
      seedHarnessTemplates(
        makeGateway(fakes),
        makeSeedConfig(await makeTempDir('seed-')),
        SHARED_ENV,
      ),
    ).resolves.toBeUndefined();
    expect(fakes.createTemplate).toHaveBeenCalledTimes(6);
  });

  it('surfaces a rejected create', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockRejectedValueOnce(new Error('template create failed'));

    await expect(
      seedHarnessTemplates(
        makeGateway(fakes),
        makeSeedConfig(await makeTempDir('seed-')),
        SHARED_ENV,
      ),
    ).rejects.toThrow('template create failed');
  });
});

// #70 — the two inference shared-env keys, read through seedHarnessTemplates.
const INFERENCE_SHARED_ENV = {
  ...SHARED_ENV,
  [INFERENCE_BASE_URL_KEY]: 'https://maas.example.invalid/v1',
  [INFERENCE_MODEL_KEY]: 'publishers/prelude-maas/models/gemma4',
};

describe('seedHarnessTemplates — inference env (#70)', () => {
  it('bakes shared ∪ derived env into each harness template, and shared alone into the clone template', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    await seedHarnessTemplates(
      makeGateway(fakes),
      makeSeedConfig(await makeTempDir('seed-')),
      INFERENCE_SHARED_ENV,
    );

    const createsByName = new Map(
      fakes.createTemplate.mock.calls.map((c) => [c[0].metadata.name as string, c[0]]),
    );
    for (const harness of HARNESS_NAMES) {
      const spec = createsByName.get(`${harness}-worker`);
      expect(spec?.spec.workload.environment).toEqual(
        harnessTemplateEnv(harness, INFERENCE_SHARED_ENV),
      );
    }
    // The clone template carries the shared env alone, no derived keys.
    const cloneSpec = createsByName.get('repos-clone');
    expect(cloneSpec?.spec.workload.environment).toEqual(INFERENCE_SHARED_ENV);
  });
});

describe('loadConfig (env overrides)', () => {
  // loadConfig reads the mTLS PEMs from disk, so each case writes temp PEM
  // files and points the env at them (the blueprint's assumed side effect).
  async function loadWith(overrides: Record<string, string>): Promise<BackendConfig> {
    const dir = await makeTempDir('cfg-');
    const cert = join(dir, 'client.crt');
    const key = join(dir, 'client.key');
    await writeFile(cert, 'CERT\n');
    await writeFile(key, 'KEY\n');
    const env: Record<string, string | undefined> = {
      OPENSHELL_GATEWAY: 'https://127.0.0.1:18080',
      OPENSHELL_CLIENT_CERT: cert,
      OPENSHELL_CLIENT_KEY: key,
      GIT_PROVIDER_NAME: 'git-provider',
      ...overrides,
    };
    return loadConfig(env);
  }

  it('overrides only the named harness template via LAUNCH_TEMPLATE_<HARNESS>', async () => {
    const config = await loadWith({ LAUNCH_TEMPLATE_CCBOX: 'custom-ccbox' });
    const ccbox: HarnessTemplateConfig = config.harnessTemplates.ccbox;
    expect(ccbox.templateName).toBe('custom-ccbox');
    // image/cpu/memory ride on the D8 defaults — only the name is overridden.
    expect(ccbox.image).toBe(DEFAULT_HARNESS_TEMPLATES.ccbox.image);
    expect(ccbox.cpu).toBe('2');
    expect(ccbox.memory).toBe('4Gi');
    // No other harness is touched by the override.
    for (const harness of HARNESS_NAMES) {
      if (harness === 'ccbox') {
        continue;
      }
      expect(config.harnessTemplates[harness].templateName).toBe(
        DEFAULT_HARNESS_TEMPLATES[harness].templateName,
      );
    }
  });

  it('ignores an unknown LAUNCH_TEMPLATE_* key', async () => {
    const config = await loadWith({ LAUNCH_TEMPLATE_FOOBOX: 'foo-worker' });
    for (const harness of HARNESS_NAMES) {
      expect(config.harnessTemplates[harness].templateName).toBe(
        DEFAULT_HARNESS_TEMPLATES[harness].templateName,
      );
    }
  });

  it('defaults reposPvcClaim to repos-pvc and honours the REPOS_PVC_CLAIM override', async () => {
    const def = await loadWith({});
    expect(def.reposPvcClaim).toBe('repos-pvc');
    const overridden = await loadWith({ REPOS_PVC_CLAIM: 'my-repos-pvc' });
    expect(overridden.reposPvcClaim).toBe('my-repos-pvc');
  });

  it('defaults the shared env ConfigMap name and honours both SHARED_ENV_* keys', async () => {
    const def = await loadWith({});
    expect(def.sharedEnvConfigMap).toBe('agents-jukebox-shared-env');
    expect(def.sharedEnvNamespace).toBeUndefined();
    const overridden = await loadWith({
      SHARED_ENV_CONFIGMAP: 'my-shared-env',
      SHARED_ENV_NAMESPACE: 'other-ns',
    });
    expect(overridden.sharedEnvConfigMap).toBe('my-shared-env');
    expect(overridden.sharedEnvNamespace).toBe('other-ns');
    // Empty string = unset (fix round 1) — the SA-namespace fallback still fires.
    const emptyNs = await loadWith({ SHARED_ENV_NAMESPACE: '' });
    expect(emptyNs.sharedEnvNamespace).toBeUndefined();
  });
});
