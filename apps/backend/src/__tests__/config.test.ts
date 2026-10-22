import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it } from 'vitest';

import {
  type BackendConfig,
  DEFAULT_CLONE_TEMPLATE,
  DEFAULT_HARNESS_TEMPLATES,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
  loadConfig,
  resolveStaticDir,
} from '../config.js';

// Invariant 5 (AGENTS.md): one image per harness, pinned by digest.
const PINNED_IMAGE_PATTERN = /^quay\.io\/guimou\/(cc|oc|qc|cx|omp)box:[\w.-]+@sha256:[0-9a-f]{64}$/;

describe('DEFAULT_HARNESS_TEMPLATES / DEFAULT_CLONE_TEMPLATE images (invariant 5)', () => {
  it.each(HARNESS_NAMES)('pins %s by tag@digest', (harness: Harness) => {
    expect(DEFAULT_HARNESS_TEMPLATES[harness].image).toMatch(PINNED_IMAGE_PATTERN);
  });

  it('pins the clone template by tag@digest, reusing the ccbox row', () => {
    expect(DEFAULT_CLONE_TEMPLATE.image).toMatch(PINNED_IMAGE_PATTERN);
    expect(DEFAULT_CLONE_TEMPLATE.image).toBe(DEFAULT_HARNESS_TEMPLATES.ccbox.image);
  });
});

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

describe('loadConfig (providers + shared env keys)', () => {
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

  it('defaults providers to the five ratified D6 ids', async () => {
    const config = await loadWith({});
    expect(config.providers.ccbox).toBe('m8-ccbox-claude-maas');
    expect(config.providers.ocbox).toBe('m8-ocbox-opencode-maas');
    expect(config.providers.qcbox).toBe('m8-qcbox-qwen-maas');
    expect(config.providers.cxbox).toBe('m8-cxbox-codex-maas');
    expect(config.providers.ompbox).toBe('m8-ompbox-omp-maas');
    expect(config.sharedEnvConfigMap).toBe('agents-jukebox-shared-env');
    expect(config.sharedEnvNamespace).toBeUndefined();
  });

  it('LAUNCH_PROVIDER_<HARNESS> overrides only the named harness', async () => {
    const config = await loadWith({ LAUNCH_PROVIDER_QCBOX: 'custom-qwen' });
    expect(config.providers.qcbox).toBe('custom-qwen');
    // No other harness is touched by the override.
    for (const harness of HARNESS_NAMES) {
      if (harness === 'qcbox') {
        continue;
      }
      expect(config.providers[harness]).toBe(DEFAULT_PROVIDERS[harness]);
      expect(config.harnessTemplates[harness].templateName).toBe(
        DEFAULT_HARNESS_TEMPLATES[harness].templateName,
      );
    }
  });

  it('an empty or whitespace-only override stores "" (opt-out)', async () => {
    const empty = await loadWith({ LAUNCH_PROVIDER_CCBOX: '' });
    expect(empty.providers.ccbox).toBe('');
    const whitespace = await loadWith({ LAUNCH_PROVIDER_CCBOX: ' ' });
    expect(whitespace.providers.ccbox).toBe('');
  });

  it('SHARED_ENV_CONFIGMAP / SHARED_ENV_NAMESPACE override', async () => {
    const config = await loadWith({
      SHARED_ENV_CONFIGMAP: 'my-env',
      SHARED_ENV_NAMESPACE: 'openshell',
    });
    expect(config.sharedEnvConfigMap).toBe('my-env');
    expect(config.sharedEnvNamespace).toBe('openshell');
  });

  it('a provider name failing the pattern throws at load', async () => {
    await expect(loadWith({ LAUNCH_PROVIDER_CCBOX: 'Bad Name' })).rejects.toThrow(
      'LAUNCH_PROVIDER_CCBOX',
    );
    const tooLong = 'a'.repeat(129);
    await expect(loadWith({ LAUNCH_PROVIDER_CCBOX: tooLong })).rejects.toThrow(
      'LAUNCH_PROVIDER_CCBOX',
    );
  });

  it('an unknown LAUNCH_PROVIDER_* key is ignored', async () => {
    const config = await loadWith({ LAUNCH_PROVIDER_FOOBOX: 'foo-provider' });
    for (const harness of HARNESS_NAMES) {
      expect(config.providers[harness]).toBe(DEFAULT_PROVIDERS[harness]);
    }
  });

  it('defaults the #31 orphan-sweeper knobs to the ratified values', async () => {
    const config = await loadWith({});
    expect(config.cloneSweepIntervalMs).toBe(60_000);
    expect(config.cloneOrphanAgeMs).toBe(600_000);
  });

  it('CLONE_SWEEP_INTERVAL_MS / CLONE_ORPHAN_AGE_MS overrides are honored', async () => {
    const config = await loadWith({
      CLONE_SWEEP_INTERVAL_MS: '5000',
      CLONE_ORPHAN_AGE_MS: '120000',
    });
    expect(config.cloneSweepIntervalMs).toBe(5000);
    expect(config.cloneOrphanAgeMs).toBe(120000);
  });

  it('CLONE_SWEEP_INTERVAL_MS / CLONE_ORPHAN_AGE_MS fail loud on non-positive-integer values', async () => {
    await expect(loadWith({ CLONE_SWEEP_INTERVAL_MS: 'abc' })).rejects.toThrow(
      'CLONE_SWEEP_INTERVAL_MS',
    );
    await expect(loadWith({ CLONE_SWEEP_INTERVAL_MS: '0' })).rejects.toThrow(
      'CLONE_SWEEP_INTERVAL_MS',
    );
    await expect(loadWith({ CLONE_SWEEP_INTERVAL_MS: '-1' })).rejects.toThrow(
      'CLONE_SWEEP_INTERVAL_MS',
    );
    await expect(loadWith({ CLONE_SWEEP_INTERVAL_MS: '1.5' })).rejects.toThrow(
      'CLONE_SWEEP_INTERVAL_MS',
    );
    await expect(loadWith({ CLONE_ORPHAN_AGE_MS: '0' })).rejects.toThrow('CLONE_ORPHAN_AGE_MS');
  });

  it('leaves the oidc fields unset by default', async () => {
    const config = await loadWith({});
    expect(config.oidcIssuer).toBeUndefined();
    expect(config.oidcClientId).toBeUndefined();
    expect(config.oidcClientSecretPath).toBeUndefined();
    expect(config.oidcAudience).toBeUndefined();
  });

  it('parses the four OIDC_* keys when set together', async () => {
    const dir = await makeTempDir('oidc-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    const config = await loadWith({
      OIDC_ISSUER: 'https://sso.example.test/realms/agents-jukebox',
      OIDC_CLIENT_ID: 'agents-jukebox-gateway',
      OIDC_CLIENT_SECRET_PATH: secretPath,
      OIDC_AUDIENCE: 'agents-jukebox-gateway',
    });
    expect(config.oidcIssuer).toBe('https://sso.example.test/realms/agents-jukebox');
    expect(config.oidcClientId).toBe('agents-jukebox-gateway');
    expect(config.oidcClientSecretPath).toBe(secretPath);
    expect(config.oidcAudience).toBe('agents-jukebox-gateway');
  });

  it('fails loud when only some of issuer/clientId/secretPath are set', async () => {
    const dir = await makeTempDir('oidc-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    await expect(
      loadWith({
        OIDC_ISSUER: 'https://sso.example.test/realms/agents-jukebox',
      }),
    ).rejects.toThrow('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET_PATH');
    await expect(
      loadWith({
        OIDC_CLIENT_ID: 'agents-jukebox-gateway',
      }),
    ).rejects.toThrow('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET_PATH');
    await expect(
      loadWith({
        OIDC_CLIENT_SECRET_PATH: secretPath,
      }),
    ).rejects.toThrow('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET_PATH');
  });

  it('treats empty OIDC_* env values as unset', async () => {
    const config = await loadWith({
      OIDC_ISSUER: '',
      OIDC_CLIENT_ID: '',
      OIDC_CLIENT_SECRET_PATH: '',
    });
    expect(config.oidcIssuer).toBeUndefined();
    expect(config.oidcClientId).toBeUndefined();
    expect(config.oidcClientSecretPath).toBeUndefined();
    expect(config.oidcAudience).toBeUndefined();
  });
});

describe('resolveStaticDir', () => {
  it('defaults to DEFAULT_STATIC_DIR, which resolves to apps/frontend/dist', () => {
    expect(resolveStaticDir({})).toBe(DEFAULT_STATIC_DIR);
    expect(DEFAULT_STATIC_DIR.endsWith(join('apps', 'frontend', 'dist'))).toBe(true);
  });

  it('STATIC_DIR overrides the default', () => {
    expect(resolveStaticDir({ STATIC_DIR: '/srv/spa' })).toBe('/srv/spa');
  });

  it('an empty or whitespace-only STATIC_DIR falls back to the default', () => {
    expect(resolveStaticDir({ STATIC_DIR: '  ' })).toBe(DEFAULT_STATIC_DIR);
  });
});
