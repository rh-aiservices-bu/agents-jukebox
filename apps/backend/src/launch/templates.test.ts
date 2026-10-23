import { HARNESS_NAMES } from '@agents-jukebox/shared';
import { describe, expect, it, type Mock, vi } from 'vitest';

import {
  type BackendConfig,
  DEFAULT_CLONE_TEMPLATE,
  DEFAULT_HARNESS_TEMPLATES,
  DEFAULT_PROVIDERS,
} from '../config.js';
import type { GatewayClient, TemplateDetail } from '../gateway/client.js';
import { INFERENCE_BASE_URL_KEY, INFERENCE_MODEL_KEY } from './inference-env.js';
import {
  checkHarnessTemplates,
  composeHarnessTemplateSpec,
  ensureHarnessTemplates,
} from './templates.js';

// #118 (dev-install ops CLI) — `ensureHarnessTemplates` is the idempotent
// sibling of `seedHarnessTemplates` (covered by
// `../__tests__/templates.test.ts`): these tests cover only the
// get-before-write drift logic that is new here.

function makeConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot: '/sandbox/repos',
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

/** The `TemplateDetail` the fake gateway's `getTemplate` returns for a
 * template that matches `composeHarnessTemplateSpec`'s desired spec
 * exactly — the "equal, no writes" fixture. */
function liveDetailFor(name: string, sharedEnv: Record<string, string> = {}): TemplateDetail {
  const config = makeConfig();
  const entry =
    name === config.cloneTemplate
      ? { ...DEFAULT_CLONE_TEMPLATE, templateName: name }
      : config.harnessTemplates[
          HARNESS_NAMES.find(
            (h) => config.harnessTemplates[h].templateName === name,
          ) as (typeof HARNESS_NAMES)[number]
        ];
  const spec = composeHarnessTemplateSpec(entry, config.reposPvcClaim, sharedEnv);
  return {
    name: spec.metadata.name,
    image: spec.spec.workload.image,
    environment: { ...(spec.spec.workload.environment ?? {}) },
    resources: { ...spec.spec.workload.resources },
    driverConfig: { ...spec.spec.driverConfig },
  };
}

interface TemplateFakes {
  getTemplate: Mock;
  createTemplate: Mock;
  deleteTemplate: Mock;
}

function makeFakes(): TemplateFakes {
  return {
    getTemplate: vi.fn(),
    createTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
  };
}

function makeGateway(fakes: TemplateFakes): GatewayClient {
  return {
    createClone: vi.fn(),
    createLaunch: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    createTemplate: fakes.createTemplate,
    deleteTemplate: fakes.deleteTemplate,
    listTemplates: vi.fn(),
    getTemplate: fakes.getTemplate,
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    stopSandbox: vi.fn(),
    startSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    deleteSandbox: vi.fn(),
    listCloneSweepCandidates: vi.fn(),
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
  };
}

const ALL_SIX_NAMES = [
  ...HARNESS_NAMES.map((h) => DEFAULT_HARNESS_TEMPLATES[h].templateName),
  'repos-clone',
];

describe('ensureHarnessTemplates', () => {
  it('makes no create/delete calls when all six templates already match', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) => Promise.resolve(liveDetailFor(name)));

    const result = await ensureHarnessTemplates(makeGateway(fakes), makeConfig(), {});

    expect(fakes.createTemplate).not.toHaveBeenCalled();
    expect(fakes.deleteTemplate).not.toHaveBeenCalled();
    expect(result.unchanged.sort()).toEqual([...ALL_SIX_NAMES].sort());
    expect(result.created).toEqual([]);
    expect(result.recreated).toEqual([]);
  });

  it('delete+creates only the one drifted template, leaving the other five untouched', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) => {
      if (name === 'ccbox-worker') {
        // Drifted: a stale image on the live template.
        const stale = liveDetailFor(name);
        return Promise.resolve({ ...stale, image: 'quay.io/guimou/ccbox:stale@sha256:deadbeef' });
      }
      return Promise.resolve(liveDetailFor(name));
    });

    const result = await ensureHarnessTemplates(makeGateway(fakes), makeConfig(), {});

    expect(fakes.deleteTemplate).toHaveBeenCalledTimes(1);
    expect(fakes.deleteTemplate).toHaveBeenCalledWith('ccbox-worker', 'default');
    expect(fakes.createTemplate).toHaveBeenCalledTimes(1);
    expect(fakes.createTemplate.mock.calls[0]?.[0]).toEqual(
      composeHarnessTemplateSpec(DEFAULT_HARNESS_TEMPLATES.ccbox, 'repos-pvc', {}),
    );
    expect(result.recreated).toEqual(['ccbox-worker']);
    expect(result.unchanged.sort()).toEqual(
      ALL_SIX_NAMES.filter((n) => n !== 'ccbox-worker').sort(),
    );
    expect(result.created).toEqual([]);
  });

  it('creates (never deletes) a template missing from the gateway', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) => {
      if (name === 'repos-clone') {
        return Promise.reject(new Error('[not_found] sandbox template not found'));
      }
      return Promise.resolve(liveDetailFor(name));
    });

    const result = await ensureHarnessTemplates(makeGateway(fakes), makeConfig(), {});

    expect(fakes.deleteTemplate).not.toHaveBeenCalled();
    expect(fakes.createTemplate).toHaveBeenCalledTimes(1);
    expect(fakes.createTemplate.mock.calls[0]?.[0].metadata.name).toBe('repos-clone');
    expect(result.created).toEqual(['repos-clone']);
    expect(result.unchanged.sort()).toEqual(
      ALL_SIX_NAMES.filter((n) => n !== 'repos-clone').sort(),
    );
  });

  it('propagates a non-not_found error from getTemplate', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockRejectedValue(new Error('[rpc] gateway unreachable'));

    await expect(ensureHarnessTemplates(makeGateway(fakes), makeConfig(), {})).rejects.toThrow(
      'gateway unreachable',
    );
    expect(fakes.createTemplate).not.toHaveBeenCalled();
    expect(fakes.deleteTemplate).not.toHaveBeenCalled();
  });
});

describe('ensureHarnessTemplates — shared env', () => {
  it('treats templates baked with the same shared env as in sync, and an empty env as drift', async () => {
    const sharedEnv = { HTTP_PROXY_HINT: 'none' };
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) =>
      Promise.resolve(liveDetailFor(name, sharedEnv)),
    );

    const same = await ensureHarnessTemplates(makeGateway(fakes), makeConfig(), sharedEnv);
    expect(same.unchanged).toHaveLength(6);
    expect(fakes.createTemplate).not.toHaveBeenCalled();

    // A caller that dropped the shared env would see all six drift.
    const check = await checkHarnessTemplates(makeGateway(fakes), makeConfig(), {});
    expect(check.drifted).toHaveLength(6);
  });
});

describe('ensureHarnessTemplates / checkHarnessTemplates — inference env (#70)', () => {
  const sharedEnv = {
    [INFERENCE_BASE_URL_KEY]: 'https://maas.example.invalid/v1',
    [INFERENCE_MODEL_KEY]: 'publishers/prelude-maas/models/gemma4',
  };

  it('reports drifted for a live harness template baked with the shared env alone, once the inference keys are set', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) =>
      Promise.resolve(liveDetailFor(name, sharedEnv)),
    );

    const check = await checkHarnessTemplates(makeGateway(fakes), makeConfig(), sharedEnv);
    // Four harnesses derive non-empty env and so drift; cxbox derives no
    // template env (its wiring is the term wrapper shim) and so matches,
    // same as the clone template (shared alone).
    expect(check.drifted.sort()).toEqual(
      HARNESS_NAMES.filter((h) => h !== 'cxbox')
        .map((h) => DEFAULT_HARNESS_TEMPLATES[h].templateName)
        .sort(),
    );
    expect(check.inSync.sort()).toEqual(['cxbox-worker', 'repos-clone'].sort());
  });

  it('becomes in sync after ensure recreates the drifted harness templates', async () => {
    const live = new Map<string, ReturnType<typeof liveDetailFor>>();
    for (const name of ALL_SIX_NAMES) {
      live.set(name, liveDetailFor(name, sharedEnv));
    }
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) => Promise.resolve(live.get(name)));
    fakes.createTemplate.mockImplementation((spec) => {
      live.set(spec.metadata.name, {
        name: spec.metadata.name,
        image: spec.spec.workload.image,
        environment: { ...(spec.spec.workload.environment ?? {}) },
        resources: { ...spec.spec.workload.resources },
        driverConfig: { ...spec.spec.driverConfig },
      });
      return Promise.resolve(undefined);
    });

    const first = await ensureHarnessTemplates(makeGateway(fakes), makeConfig(), sharedEnv);
    expect(first.recreated.sort()).toEqual(
      HARNESS_NAMES.filter((h) => h !== 'cxbox')
        .map((h) => DEFAULT_HARNESS_TEMPLATES[h].templateName)
        .sort(),
    );

    const recheck = await checkHarnessTemplates(makeGateway(fakes), makeConfig(), sharedEnv);
    expect(recheck.inSync.sort()).toEqual([...ALL_SIX_NAMES].sort());
    expect(recheck.drifted).toEqual([]);
  });
});

describe('checkHarnessTemplates', () => {
  it('reports missing, drifted and in-sync names without any write', async () => {
    const fakes = makeFakes();
    fakes.getTemplate.mockImplementation((name: string) => {
      if (name === 'repos-clone') {
        return Promise.reject(new Error('[not_found] sandbox template not found'));
      }
      if (name === 'ccbox-worker') {
        return Promise.resolve({ ...liveDetailFor(name), image: 'quay.io/guimou/ccbox:stale' });
      }
      return Promise.resolve(liveDetailFor(name));
    });

    const result = await checkHarnessTemplates(makeGateway(fakes), makeConfig(), {});

    expect(result.missing).toEqual(['repos-clone']);
    expect(result.drifted).toEqual(['ccbox-worker']);
    expect(result.inSync.sort()).toEqual(
      ALL_SIX_NAMES.filter((n) => n !== 'repos-clone' && n !== 'ccbox-worker').sort(),
    );
    expect(fakes.createTemplate).not.toHaveBeenCalled();
    expect(fakes.deleteTemplate).not.toHaveBeenCalled();
  });
});
