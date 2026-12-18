import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { HARNESS_IMAGE_PATTERN, HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it } from 'vitest';

import {
  APP_PROXY_DEFAULTS,
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
  loadConfig,
  resolveStaticDir,
} from '../config.js';

// Invariant 5 (AGENTS.md): one image per harness, pinned by digest.
describe('DEFAULT_HARNESS_CATALOG images (invariant 5)', () => {
  it.each(HARNESS_NAMES)('pins %s by tag@digest', (harness: Harness) => {
    expect(DEFAULT_HARNESS_CATALOG[harness].image).toMatch(HARNESS_IMAGE_PATTERN);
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

// loadConfig reads the mTLS PEMs from disk, so each case writes temp PEM
// files and points the env at them (the blueprint's assumed side effect).
// Module scope: shared by the loadConfig and AGENT_NETWORK_GLOBAL_ALLOW
// describes below.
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
    ...overrides,
  };
  return loadConfig(env);
}

describe('loadConfig (providers + shared env keys)', () => {
  it('defaults READY_DB_TIMEOUT_MS to 2000 (#182)', async () => {
    expect((await loadWith({})).readyDbTimeoutMs).toBe(2000);
  });

  it('READY_DB_TIMEOUT_MS=0 / abc fails loud with the positive-integer message (#182)', async () => {
    await expect(loadWith({ READY_DB_TIMEOUT_MS: '0' })).rejects.toThrow(
      'not a valid positive integer',
    );
    await expect(loadWith({ READY_DB_TIMEOUT_MS: 'abc' })).rejects.toThrow(
      'not a valid positive integer',
    );
  });

  it('defaults the session stream caps to 3/8 (#355)', async () => {
    const config = await loadWith({});
    expect(config.sessionMaxStreamsPerAgent).toBe(3);
    expect(config.sessionMaxStreamsPerUser).toBe(8);
  });

  it('SESSION_MAX_STREAMS_PER_AGENT / _PER_USER reject 0 and non-integers (#355)', async () => {
    for (const name of ['SESSION_MAX_STREAMS_PER_AGENT', 'SESSION_MAX_STREAMS_PER_USER']) {
      await expect(loadWith({ [name]: '0' })).rejects.toThrow(
        new RegExp(`${name} value 0 is not a valid positive integer`),
      );
      await expect(loadWith({ [name]: 'abc' })).rejects.toThrow('not a valid positive integer');
    }
    const config = await loadWith({ SESSION_MAX_STREAMS_PER_AGENT: '2' });
    expect(config.sessionMaxStreamsPerAgent).toBe(2);
  });

  it('defaults the file transfer limits to 100 MiB / 20 / 60 (#379)', async () => {
    const config = await loadWith({});
    expect(config.sessionFilesMaxBytes).toBe(104_857_600);
    expect(config.sessionFilesMaxPerRequest).toBe(20);
    expect(config.sessionFilesRatePerMinute).toBe(60);
  });

  it('SESSION_FILES_* parse and reject 0, above the ceiling and out of range (#379)', async () => {
    const config = await loadWith({
      SESSION_FILES_MAX_BYTES: '2048',
      SESSION_FILES_MAX_PER_REQUEST: '5',
      SESSION_FILES_RATE_PER_MINUTE: '10',
    });
    expect(config.sessionFilesMaxBytes).toBe(2048);
    expect(config.sessionFilesMaxPerRequest).toBe(5);
    expect(config.sessionFilesRatePerMinute).toBe(10);

    await expect(loadWith({ SESSION_FILES_MAX_BYTES: '0' })).rejects.toThrow(
      'not a valid positive integer',
    );
    await expect(loadWith({ SESSION_FILES_MAX_BYTES: '536870913' })).rejects.toThrow(
      'must be at most 536870912',
    );
    await expect(loadWith({ SESSION_FILES_MAX_PER_REQUEST: '101' })).rejects.toThrow(
      'must be within 1-100',
    );
    await expect(loadWith({ SESSION_FILES_RATE_PER_MINUTE: '601' })).rejects.toThrow(
      'must be within 1-600',
    );
  });

  it('READY_DB_TIMEOUT_MS at or above the 5000 probe-timeout ceiling fails loud (#182, r1)', async () => {
    await expect(loadWith({ READY_DB_TIMEOUT_MS: '5000' })).rejects.toThrow('must stay below 5000');
    await expect(loadWith({ READY_DB_TIMEOUT_MS: '6000' })).rejects.toThrow(
      /READY_DB_TIMEOUT_MS value 6000 must stay below 5000/,
    );
    expect((await loadWith({ READY_DB_TIMEOUT_MS: '4999' })).readyDbTimeoutMs).toBe(4999);
  });

  it('defaults SESSION_RETENTION_DAYS to 90 when unset or empty (#362)', async () => {
    expect((await loadWith({})).sessionRetentionDays).toBe(90);
    expect((await loadWith({ SESSION_RETENTION_DAYS: '' })).sessionRetentionDays).toBe(90);
  });

  it('accepts 0 (keep everything) and the 1-3650 window (#362)', async () => {
    expect((await loadWith({ SESSION_RETENTION_DAYS: '0' })).sessionRetentionDays).toBe(0);
    expect((await loadWith({ SESSION_RETENTION_DAYS: '30' })).sessionRetentionDays).toBe(30);
    expect((await loadWith({ SESSION_RETENTION_DAYS: '3650' })).sessionRetentionDays).toBe(3650);
  });

  it.each(['-1', '1.5', 'abc', '3651', '030'])(
    'SESSION_RETENTION_DAYS=%s fails loud (#362)',
    async (value) => {
      await expect(loadWith({ SESSION_RETENTION_DAYS: value })).rejects.toThrow(
        `SESSION_RETENTION_DAYS value ${value} is not an integer between 0 and 3650`,
      );
    },
  );

  it('enabled retention fails loud when DATABASE_POOL_MAX < 2 (#362 review)', async () => {
    await expect(
      loadWith({ SESSION_RETENTION_DAYS: '30', DATABASE_POOL_MAX: '1' }),
    ).rejects.toThrow(
      'DATABASE_POOL_MAX value 1 is too small: SESSION_RETENTION_DAYS needs at least 2 pool clients',
    );
    // The floor exists because the sweep holds one client for its lock.
    expect(
      (await loadWith({ SESSION_RETENTION_DAYS: '30', DATABASE_POOL_MAX: '2' }))
        .sessionRetentionDays,
    ).toBe(30);
    // Retention off ("keep everything") never locks: one client is fine.
    expect(
      (await loadWith({ SESSION_RETENTION_DAYS: '0', DATABASE_POOL_MAX: '1' }))
        .sessionRetentionDays,
    ).toBe(0);
  });

  it('defaults providers to the six ratified D6 ids', async () => {
    const config = await loadWith({});
    expect(config.providers.ccbox).toBe('m8-ccbox-claude-maas');
    expect(config.providers.ocbox).toBe('m8-ocbox-opencode-maas');
    expect(config.providers.qcbox).toBe('m8-qcbox-qwen-maas');
    expect(config.providers.cxbox).toBe('m8-cxbox-codex-maas');
    expect(config.providers.ompbox).toBe('m8-ompbox-omp-maas');
    expect(config.providers.hmbox).toBe('m8-hmbox-hermes-maas');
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
      expect(config.harnessCatalog[harness].image).toBe(DEFAULT_HARNESS_CATALOG[harness].image);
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

  it('loadConfig no longer requires GIT_PROVIDER_NAME', async () => {
    const dir = await makeTempDir('cfg-');
    const cert = join(dir, 'client.crt');
    const key = join(dir, 'client.key');
    await writeFile(cert, 'CERT\n');
    await writeFile(key, 'KEY\n');
    const env: Record<string, string | undefined> = {
      OPENSHELL_GATEWAY: 'https://127.0.0.1:18080',
      OPENSHELL_CLIENT_CERT: cert,
      OPENSHELL_CLIENT_KEY: key,
    };
    expect(env.GIT_PROVIDER_NAME).toBeUndefined();
    expect(() => loadConfig(env)).not.toThrow();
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

describe('GATEWAY_RPC_* (#181)', () => {
  it('defaults when absent', async () => {
    const config = await loadWith({});
    expect(config.rpcTimeoutMs).toBe(15_000);
    expect(config.rpcCreateTimeoutMs).toBe(30_000);
  });

  it('parses valid values', async () => {
    const config = await loadWith({
      GATEWAY_RPC_TIMEOUT_MS: '2000',
      GATEWAY_RPC_CREATE_TIMEOUT_MS: '4000',
    });
    expect(config.rpcTimeoutMs).toBe(2000);
    expect(config.rpcCreateTimeoutMs).toBe(4000);
  });

  it.each([['GATEWAY_RPC_TIMEOUT_MS'], ['GATEWAY_RPC_CREATE_TIMEOUT_MS']])(
    '%s=0 / abc throws positive-integer message naming the env',
    async (envName) => {
      await expect(loadWith({ [envName]: '0' })).rejects.toThrow(
        `${envName} value 0 is not a valid positive integer`,
      );
      await expect(loadWith({ [envName]: 'abc' })).rejects.toThrow(
        `${envName} value abc is not a valid positive integer`,
      );
    },
  );
});

describe('abuse bounds (#184)', () => {
  it('each knob parses a valid value', async () => {
    const config = await loadWith({
      CREDENTIAL_MAX_PER_AGENT: '25',
      TERM_MAX_SOCKETS_PER_AGENT: '5',
      TERM_MAX_SOCKETS_PER_USER: '12',
    });
    expect(config.credentialMaxPerAgent).toBe(25);
    expect(config.termMaxSocketsPerAgent).toBe(5);
    expect(config.termMaxSocketsPerUser).toBe(12);
  });

  it('defaults apply when absent (20/3/8)', async () => {
    const absent = await loadWith({});
    expect(absent.credentialMaxPerAgent).toBe(20);
    expect(absent.termMaxSocketsPerAgent).toBe(3);
    expect(absent.termMaxSocketsPerUser).toBe(8);
  });

  // #101 — the in-memory ticket map (and its bound) is gone: the tickets are
  // DB-backed with no tunable cap, so the old env var must be inert.
  it('TICKET_MAX_ENTRIES is gone: not parsed, not rejected, not returned (#101)', async () => {
    const config = await loadWith({ TICKET_MAX_ENTRIES: 'abc' });
    expect('ticketMaxEntries' in config).toBe(false);
  });

  it("'' defaults the 0-allowed loader and fails loud on the positiveIntEnv knobs", async () => {
    // loadCredentialMaxPerAgent: absent/'' ⇒ 20 (the loadPresencePollMs contract).
    const empty = await loadWith({ CREDENTIAL_MAX_PER_AGENT: '' });
    expect(empty.credentialMaxPerAgent).toBe(20);
    // positiveIntEnv (UNCHANGED, shared with TERM_MAX_FRAME_BYTES/GATEWAY_RPC_*):
    // '' is Number('') = 0 → not a valid positive integer. Defaults come from
    // the unset case only.
    await expect(loadWith({ TERM_MAX_SOCKETS_PER_AGENT: '' })).rejects.toThrow(
      'TERM_MAX_SOCKETS_PER_AGENT value  is not a valid positive integer',
    );
    await expect(loadWith({ TERM_MAX_SOCKETS_PER_USER: '' })).rejects.toThrow(
      'TERM_MAX_SOCKETS_PER_USER value  is not a valid positive integer',
    );
  });

  it('CREDENTIAL_MAX_PER_AGENT=0 parses to 0 (the disabled value)', async () => {
    const config = await loadWith({ CREDENTIAL_MAX_PER_AGENT: '0' });
    expect(config.credentialMaxPerAgent).toBe(0);
  });

  it('the positive-int knobs reject 0 (a terminal socket bound of 0 is nonsense)', async () => {
    await expect(loadWith({ TERM_MAX_SOCKETS_PER_AGENT: '0' })).rejects.toThrow(
      'TERM_MAX_SOCKETS_PER_AGENT value 0 is not a valid positive integer',
    );
    await expect(loadWith({ TERM_MAX_SOCKETS_PER_USER: '0' })).rejects.toThrow(
      'TERM_MAX_SOCKETS_PER_USER value 0 is not a valid positive integer',
    );
  });

  it('garbage fails loud with the exact message shapes', async () => {
    // The 0-allowed loader (the loadPresencePollMs shape).
    for (const bad of ['-1', 'abc', '1.5']) {
      await expect(loadWith({ CREDENTIAL_MAX_PER_AGENT: bad })).rejects.toThrow(
        `CREDENTIAL_MAX_PER_AGENT value ${bad} is not an integer between 0 and 1000000`,
      );
    }
    // The two positiveIntEnv knobs (the GATEWAY_RPC_* shape).
    for (const bad of ['-1', 'abc', '1.5']) {
      await expect(loadWith({ TERM_MAX_SOCKETS_PER_AGENT: bad })).rejects.toThrow(
        `TERM_MAX_SOCKETS_PER_AGENT value ${bad} is not a valid positive integer`,
      );
      await expect(loadWith({ TERM_MAX_SOCKETS_PER_USER: bad })).rejects.toThrow(
        `TERM_MAX_SOCKETS_PER_USER value ${bad} is not a valid positive integer`,
      );
    }
  });
});

describe('AGENT_NETWORK_GLOBAL_ALLOW (#86)', () => {
  it('defaults to the open ceiling when absent or empty', async () => {
    expect((await loadWith({})).networkGlobalAllow).toEqual(['*']);
    expect((await loadWith({ AGENT_NETWORK_GLOBAL_ALLOW: '' })).networkGlobalAllow).toEqual(['*']);
  });

  it('parses a JSON array of valid hosts and a bare * alone', async () => {
    expect(
      (await loadWith({ AGENT_NETWORK_GLOBAL_ALLOW: '["github.com"]' })).networkGlobalAllow,
    ).toEqual(['github.com']);
    expect((await loadWith({ AGENT_NETWORK_GLOBAL_ALLOW: '["*"]' })).networkGlobalAllow).toEqual([
      '*',
    ]);
  });

  it('normalizes ceiling entries (trim + lowercase) so the exact matcher still admits them', async () => {
    // The composer compares composed hosts (already lowercase) exactly; a
    // mixed-case ceiling entry kept verbatim would silently deny its host.
    expect(
      (await loadWith({ AGENT_NETWORK_GLOBAL_ALLOW: '["GitHub.com", " *.Example.COM "]' }))
        .networkGlobalAllow,
    ).toEqual(['github.com', '*.example.com']);
  });

  it.each(['[]', '["github.com",.x]', '["*","github.com"]', '[1]', '["not a host!"]'])(
    'throws on %s with the offending value in the message',
    async (value) => {
      await expect(loadWith({ AGENT_NETWORK_GLOBAL_ALLOW: value })).rejects.toThrow(
        /AGENT_NETWORK_GLOBAL_ALLOW/,
      );
    },
  );
});

describe('network policy push bounds (#192)', () => {
  it('defaults to 100 agents / 45000 ms when absent or empty', async () => {
    const absent = await loadWith({});
    expect(absent.networkPolicyPushMaxAgents).toBe(100);
    expect(absent.networkPolicyPushBudgetMs).toBe(45_000);
    const empty = await loadWith({
      AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS: '',
      AGENT_NETWORK_POLICY_PUSH_BUDGET_MS: '',
    });
    expect(empty.networkPolicyPushMaxAgents).toBe(100);
    expect(empty.networkPolicyPushBudgetMs).toBe(45_000);
  });

  it('parses values inside the accepted windows', async () => {
    const config = await loadWith({
      AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS: '1',
      AGENT_NETWORK_POLICY_PUSH_BUDGET_MS: '80000',
    });
    expect(config.networkPolicyPushMaxAgents).toBe(1);
    expect(config.networkPolicyPushBudgetMs).toBe(80_000);
  });

  it.each([
    ['AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS', '0', 1, 1000],
    ['AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS', '1001', 1, 1000],
    ['AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS', '10.5', 1, 1000],
    ['AGENT_NETWORK_POLICY_PUSH_BUDGET_MS', '0', 1000, 80_000],
    ['AGENT_NETWORK_POLICY_PUSH_BUDGET_MS', '999', 1000, 80_000],
    ['AGENT_NETWORK_POLICY_PUSH_BUDGET_MS', '80001', 1000, 80_000],
    ['AGENT_NETWORK_POLICY_PUSH_BUDGET_MS', '45000ms', 1000, 80_000],
  ])('%s=%s fails loud naming the env and the window', async (envName, value, min, max) => {
    await expect(loadWith({ [envName]: value })).rejects.toThrow(
      `${envName} value ${value} is not an integer between ${min} and ${max}`,
    );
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

  it('a relative STATIC_DIR resolves against cwd (no absolute-path abort)', () => {
    expect(resolveStaticDir({ STATIC_DIR: 'apps/frontend/dist' })).toBe(
      resolve('apps/frontend/dist'),
    );
  });

  it('loadConfig exposes staticDir: the default and the resolved override', async () => {
    expect((await loadWith({})).staticDir).toBe(DEFAULT_STATIC_DIR);
    expect((await loadWith({ STATIC_DIR: 'srv/spa' })).staticDir).toBe(resolve('srv/spa'));
  });
});

describe('#113 OPENSHELL_GATEWAY must be https', () => {
  it('rejects a plaintext gateway at load with a fixed message', async () => {
    await expect(loadWith({ OPENSHELL_GATEWAY: 'http://127.0.0.1:18080' })).rejects.toThrow(
      'must use https://',
    );
    await expect(loadWith({ OPENSHELL_GATEWAY: 'not a url' })).rejects.toThrow(
      'is not a valid URL',
    );
  });

  it('keeps the operator spelling of an https gateway', async () => {
    expect((await loadWith({})).gateway).toBe('https://127.0.0.1:18080');
  });
});

describe('#113 APP_PROXY_* bounds', () => {
  it('defaults to the compiled production values', async () => {
    expect((await loadWith({})).appProxy).toEqual(APP_PROXY_DEFAULTS);
  });

  it('parses each knob and rejects nonsense', async () => {
    const config = await loadWith({
      APP_PROXY_WS_MAX_PAYLOAD_BYTES: '1024',
      APP_PROXY_UPSTREAM_TIMEOUT_MS: '500',
      APP_PROXY_ENDPOINT_CACHE_MS: '1000',
      APP_PROXY_MAX_INFLIGHT_PER_AGENT: '2',
      APP_PROXY_MAX_SOCKETS_PER_AGENT: '3',
      APP_PROXY_MAX_SOCKETS_PER_USER: '4',
    });
    expect(config.appProxy).toEqual({
      enabled: false,
      wsMaxPayloadBytes: 1024,
      upstreamTimeoutMs: 500,
      endpointCacheMs: 1000,
      maxInflightPerAgent: 2,
      maxSocketsPerAgent: 3,
      maxSocketsPerUser: 4,
    });
    await expect(loadWith({ APP_PROXY_MAX_SOCKETS_PER_USER: '0' })).rejects.toThrow(
      'not a valid positive integer',
    );
  });
});

describe('#365 offerings settings', () => {
  it('defaults to no approved sources and the compiled fetch bounds', async () => {
    const config = await loadWith({});
    expect(config.offerings).toEqual({
      sources: [],
      discovery: undefined,
      tokenPath: undefined,
      approvedRegistries: ['quay.io/rh-aiservices-bu/agents-jukebox-images'],
      fetchTimeoutMs: 10_000,
      maxDocumentBytes: 262_144,
      cacheEntries: 64,
      cacheMaxBytes: 8_388_608,
      skills: {
        maxBytesPerSkill: 5_242_880,
        maxFilesPerSkill: 200,
        maxDepthPerSkill: 8,
        maxSkillsPerOffering: 20,
        maxBytesPerOffering: 26_214_400,
      },
    });
  });

  it('parses sources, discovery and the token PATH through the shared form', async () => {
    const config = await loadWith({
      OFFERING_SOURCES: JSON.stringify([
        { repository: 'https://github.com/rh-aiservices-bu/record-store.git' },
        {
          repository: 'https://github.com/example-org/skills',
          tokenPath: '/etc/offerings/skills-token',
        },
      ]),
      OFFERING_DISCOVERY: JSON.stringify({
        repository: 'https://github.com/rh-aiservices-bu/record-store',
        path: 'examples/catalog.yaml',
      }),
      OFFERING_SOURCE_TOKEN_PATH: '/etc/offerings/default-token',
      OFFERING_FETCH_TIMEOUT_MS: '5000',
      OFFERING_MAX_DOCUMENT_BYTES: '4096',
      OFFERING_CACHE_ENTRIES: '8',
      OFFERING_CACHE_MAX_BYTES: '1048576',
    });
    expect(config.offerings).toEqual({
      sources: [
        { repository: 'https://github.com/rh-aiservices-bu/record-store' },
        {
          repository: 'https://github.com/example-org/skills',
          tokenPath: '/etc/offerings/skills-token',
        },
      ],
      discovery: {
        repository: 'https://github.com/rh-aiservices-bu/record-store',
        path: 'examples/catalog.yaml',
      },
      tokenPath: '/etc/offerings/default-token',
      approvedRegistries: ['quay.io/rh-aiservices-bu/agents-jukebox-images'],
      fetchTimeoutMs: 5000,
      maxDocumentBytes: 4096,
      cacheEntries: 8,
      cacheMaxBytes: 1_048_576,
      skills: {
        maxBytesPerSkill: 5_242_880,
        maxFilesPerSkill: 200,
        maxDepthPerSkill: 8,
        maxSkillsPerOffering: 20,
        maxBytesPerOffering: 26_214_400,
      },
    });
  });

  it('refuses a non-github source, a relative token path and a duplicate source', async () => {
    await expect(
      loadWith({ OFFERING_SOURCES: JSON.stringify([{ repository: 'https://gitlab.com/x/y' }]) }),
    ).rejects.toThrow('must be https://github.com/<owner>/<repo>');
    await expect(loadWith({ OFFERING_SOURCE_TOKEN_PATH: 'relative/token' })).rejects.toThrow(
      'must be an absolute file path',
    );
    await expect(
      loadWith({
        OFFERING_SOURCES: JSON.stringify([
          { repository: 'https://github.com/rh-aiservices-bu/record-store' },
          { repository: 'https://github.com/rh-aiservices-bu/record-store.git/' },
        ]),
      }),
    ).rejects.toThrow('duplicates');
  });

  it('remains fail-loud outside the accepted fetch bounds', async () => {
    await expect(loadWith({ OFFERING_MAX_DOCUMENT_BYTES: '99999999' })).rejects.toThrow(
      'OFFERING_MAX_DOCUMENT_BYTES',
    );
    await expect(loadWith({ OFFERING_FETCH_TIMEOUT_MS: '999' })).rejects.toThrow(
      'OFFERING_FETCH_TIMEOUT_MS',
    );
    await expect(loadWith({ OFFERING_CACHE_ENTRIES: '2048' })).rejects.toThrow(
      'OFFERING_CACHE_ENTRIES',
    );
    await expect(loadWith({ OFFERING_CACHE_MAX_BYTES: '1024' })).rejects.toThrow(
      'OFFERING_CACHE_MAX_BYTES',
    );
    await expect(loadWith({ OFFERING_SOURCES: 'not json' })).rejects.toThrow(
      'OFFERING_SOURCES is not valid JSON',
    );
  });

  // #366 — the approved offering image registries (owner decision
  // 2026-12-03). Absent = the shipped registry; an explicit empty array is a
  // lockdown, never a silent fallback to the default.
  it('parses the approved registries and accepts an explicit empty list', async () => {
    const custom = await loadWith({
      OFFERING_APPROVED_REGISTRIES: JSON.stringify(['Quay.io/mirror/', 'registry.example:5000']),
    });
    expect(custom.offerings?.approvedRegistries).toEqual([
      'quay.io/mirror',
      'registry.example:5000',
    ]);
    const locked = await loadWith({ OFFERING_APPROVED_REGISTRIES: '[]' });
    expect(locked.offerings?.approvedRegistries).toEqual([]);
  });

  it('refuses a non-array, a non-string, an invalid prefix and a duplicate registry', async () => {
    await expect(
      loadWith({ OFFERING_APPROVED_REGISTRIES: JSON.stringify('quay.io') }),
    ).rejects.toThrow('must be a JSON array');
    await expect(loadWith({ OFFERING_APPROVED_REGISTRIES: JSON.stringify([42]) })).rejects.toThrow(
      'must be a string',
    );
    await expect(
      loadWith({ OFFERING_APPROVED_REGISTRIES: JSON.stringify(['quay.io/repo:latest']) }),
    ).rejects.toThrow('must be a registry/repository prefix');
    await expect(
      loadWith({
        OFFERING_APPROVED_REGISTRIES: JSON.stringify(['quay.io', 'QUAY.IO']),
      }),
    ).rejects.toThrow('duplicates');
  });
});

describe('USAGE_INGEST_SECRET_PATH (#388)', () => {
  it('reads the trimmed file content into usageIngestSecret', async () => {
    const dir = await makeTempDir('usage-');
    const path = join(dir, 'ingest-secret');
    await writeFile(path, '  usage-secret-value\n');
    expect((await loadWith({ USAGE_INGEST_SECRET_PATH: path })).usageIngestSecret).toBe(
      'usage-secret-value',
    );
  });

  it('is absent when unset or empty', async () => {
    expect((await loadWith({})).usageIngestSecret).toBeUndefined();
    expect((await loadWith({ USAGE_INGEST_SECRET_PATH: '' })).usageIngestSecret).toBeUndefined();
  });

  it('an unreadable or empty file fails loud naming the key', async () => {
    const dir = await makeTempDir('usage-');
    await expect(loadWith({ USAGE_INGEST_SECRET_PATH: join(dir, 'missing') })).rejects.toThrow(
      'USAGE_INGEST_SECRET_PATH',
    );
    const empty = join(dir, 'empty');
    await writeFile(empty, '   \n');
    await expect(loadWith({ USAGE_INGEST_SECRET_PATH: empty })).rejects.toThrow(
      'USAGE_INGEST_SECRET_PATH',
    );
  });
});
