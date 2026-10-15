import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  type BackendConfig,
  DEFAULT_HARNESS_TEMPLATES,
  DEFAULT_PROVIDERS,
  type HarnessTemplateConfig,
  loadConfig,
} from '../config.js';
import { composeReposMount } from '../driver-config.js';
import type { GatewayClient } from '../gateway/client.js';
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

// D8 (ratified 2026-10-13) — image tags in config, digests in status.md.
const D8_IMAGES: Record<Harness, string> = {
  ccbox: 'quay.io/guimou/ccbox:2.1.296',
  ocbox: 'quay.io/guimou/ocbox:1.19.0',
  qcbox: 'quay.io/guimou/qcbox:0.25.1',
  cxbox: 'quay.io/guimou/cxbox:0.162.1',
  ompbox: 'quay.io/guimou/ompbox:18.10.1',
};

function makeSeedConfig(reposRoot: string): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    gitProviderName: 'git-provider',
    reposRoot,
    harnessTemplates: { ...DEFAULT_HARNESS_TEMPLATES },
    providers: { ...DEFAULT_PROVIDERS },
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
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
    const spec = composeHarnessTemplateSpec(entry, 'repos-pvc');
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
    const spec = composeHarnessTemplateSpec(entry, 'spike-s4-repos');
    expect(spec.spec.driverConfig).toEqual(composeReposMount('spike-s4-repos'));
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
    execInteractive: fakes.execInteractive,
    execStream: fakes.execStream,
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
  };
}

describe('seedHarnessTemplates', () => {
  it('deletes then creates each template in HARNESS_NAMES order', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    await seedHarnessTemplates(makeGateway(fakes), makeSeedConfig(await makeTempDir('seed-')));

    // Five deletes and five creates, one pair per harness.
    expect(fakes.deleteTemplate).toHaveBeenCalledTimes(5);
    expect(fakes.createTemplate).toHaveBeenCalledTimes(5);

    // Per-harness name pairs, in HARNESS_NAMES order — the loop deletes
    // then creates, so the i-th delete and i-th create share a template name.
    const deleteNames = fakes.deleteTemplate.mock.calls.map((c) => c[0] as string);
    const createNames = fakes.createTemplate.mock.calls.map((c) => c[0].metadata.name);
    const workspaceArgs = fakes.createTemplate.mock.calls.map((c) => c[1]);
    const expectedNames = HARNESS_NAMES.map((h) => `${h}-worker`);
    expect(deleteNames).toEqual(expectedNames);
    expect(createNames).toEqual(expectedNames);
    expect(workspaceArgs.every((w) => w === 'default')).toBe(true);

    // The create carries the full composed spec (D8 image + repos-clone
    // driverConfig shape) for that harness.
    const firstCreate = fakes.createTemplate.mock.calls[0]?.[0];
    expect(firstCreate).toEqual(
      composeHarnessTemplateSpec(DEFAULT_HARNESS_TEMPLATES.ccbox, 'repos-pvc'),
    );
    const lastCreate = fakes.createTemplate.mock.calls[4]?.[0];
    expect(lastCreate).toEqual(
      composeHarnessTemplateSpec(DEFAULT_HARNESS_TEMPLATES.ompbox, 'repos-pvc'),
    );
  });

  it('tolerates a missing template on delete (facade allowMissing)', async () => {
    const fakes = makeTemplateFakes();
    // delete resolves (the facade's allowMissing turns not_found into
    // already_absent) — seeding proceeds to create for every harness.
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockResolvedValue(undefined);

    await expect(
      seedHarnessTemplates(makeGateway(fakes), makeSeedConfig(await makeTempDir('seed-'))),
    ).resolves.toBeUndefined();
    expect(fakes.createTemplate).toHaveBeenCalledTimes(5);
  });

  it('surfaces a rejected create', async () => {
    const fakes = makeTemplateFakes();
    fakes.deleteTemplate.mockResolvedValue(undefined);
    fakes.createTemplate.mockRejectedValueOnce(new Error('template create failed'));

    await expect(
      seedHarnessTemplates(makeGateway(fakes), makeSeedConfig(await makeTempDir('seed-'))),
    ).rejects.toThrow('template create failed');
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
});
