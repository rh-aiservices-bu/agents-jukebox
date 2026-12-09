import { describe, expect, it, type Mock, vi } from 'vitest';

import {
  type GatewayClient,
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type ProfileImportResult,
  type ProfileInit,
  type ProfileLive,
  type ProfileUpdateResult,
  ProviderProfileCategory,
} from '../gateway/client.js';
import {
  checkPlatformProfiles,
  ensurePlatformProfiles,
  profileContentEquals,
  toProfileInit,
} from './profiles.js';

// Expected init objects below are hand-derived from the live dev-cluster
// capture of 2026-10-22 (#118; the gateway state's platform profiles, kept
// out of the repo), field by field, ignoring server-only fields
// (`resourceVersion`, `annotations`, `source`, `scope`, `files`) — the #118
// blueprint's instruction. One fixture per profile CATEGORY: `github-https`
// (SOURCE_CONTROL, category 4) carries `allow_uninspected_credentials: true`
// on its endpoint, matching the LIVE profile (the captured scratch YAML at
// `gateway/profiles/github-https.yaml` dropped that field — decision #4);
// `m8-ccbox-claude-maas` (INFERENCE, category 2) is the MaaS exemplar. Its
// `binaries` below use `/usr/local/bin/claude`, NOT the live
// gateway-state.json's `/home/coder/.local/bin/claude` — that capture
// predates #68's harness-image rework, which relocated the Claude Code
// binary to `/usr/local/bin/claude` (S8 §3). The repo profile targets the
// pinned post-#68 image, so it follows the image, not the stale capture.

const GITHUB_HTTPS_YAML = {
  id: 'github-https',
  display_name: 'GitHub over HTTPS (clone PAT)',
  description:
    'GitHub HTTPS clone credential — git sends the PAT as the HTTPS basic-auth password; scoped to github.com:443 for git + curl only',
  category: 'source_control',
  credentials: [
    {
      name: 'token',
      description: 'GitHub PAT (classic or fine-grained, repo read scope)',
      env_vars: ['GIT_TOKEN'],
      required: true,
      auth_style: 'basic',
    },
  ],
  discovery: { credentials: ['token'] },
  endpoints: [
    {
      host: 'github.com',
      port: 443,
      path: '/**',
      protocol: 'rest',
      access: 'read-write',
      enforcement: 'enforce',
      allow_uninspected_credentials: true,
    },
  ],
  binaries: ['/usr/bin/git', '/usr/bin/curl'],
};

const GITHUB_HTTPS_EXPECTED = {
  id: 'github-https',
  displayName: 'GitHub over HTTPS (clone PAT)',
  description:
    'GitHub HTTPS clone credential — git sends the PAT as the HTTPS basic-auth password; scoped to github.com:443 for git + curl only',
  category: ProviderProfileCategory.SOURCE_CONTROL,
  credentials: [
    {
      name: 'token',
      description: 'GitHub PAT (classic or fine-grained, repo read scope)',
      envVars: ['GIT_TOKEN'],
      required: true,
      authStyle: 'basic',
      headerName: '',
      queryParam: '',
      pathTemplate: '',
    },
  ],
  endpoints: [
    {
      host: 'github.com',
      port: 443,
      protocol: 'rest',
      tls: NetworkTlsMode.UNSPECIFIED,
      enforcement: NetworkEnforcementMode.ENFORCE,
      access: NetworkAccessPreset.READ_WRITE,
      path: '/**',
      allowUninspectedCredentials: true,
    },
  ],
  binaries: [{ path: '/usr/bin/git' }, { path: '/usr/bin/curl' }],
  inferenceCapable: false,
  discovery: { credentials: ['token'] },
};

const CCBOX_MAAS_YAML = {
  id: 'm8-ccbox-claude-maas',
  display_name: 'ccbox Claude Code via RHOAI MaaS',
  description:
    'Claude Code CLI inside the Jukebox ccbox image calling the RHOAI MaaS OpenAI-compatible gateway',
  category: 'inference',
  inference_capable: true,
  credentials: [
    {
      name: 'api_key',
      description: 'MaaS API key for m8-ccbox-claude-maas (user-supplied)',
      env_vars: ['SAMPLE_API_KEY'],
      required: true,
      auth_style: 'bearer',
      header_name: 'authorization',
    },
  ],
  discovery: { credentials: ['api_key'] },
  endpoints: [
    {
      host: 'maas.apps.ocp.cloud.rhai-tmm.dev',
      port: 443,
      path: '/v1/**',
      protocol: 'rest',
      access: 'read-write',
      enforcement: 'enforce',
    },
  ],
  binaries: [
    '/usr/bin/curl',
    '/usr/local/bin/curl',
    '/usr/local/bin/claude',
    '/usr/bin/sample-bin',
  ],
};

const CCBOX_MAAS_EXPECTED = {
  id: 'm8-ccbox-claude-maas',
  displayName: 'ccbox Claude Code via RHOAI MaaS',
  description:
    'Claude Code CLI inside the Jukebox ccbox image calling the RHOAI MaaS OpenAI-compatible gateway',
  category: ProviderProfileCategory.INFERENCE,
  credentials: [
    {
      name: 'api_key',
      description: 'MaaS API key for m8-ccbox-claude-maas (user-supplied)',
      envVars: ['SAMPLE_API_KEY'],
      required: true,
      authStyle: 'bearer',
      headerName: 'authorization',
      queryParam: '',
      pathTemplate: '',
    },
  ],
  endpoints: [
    {
      host: 'maas.apps.ocp.cloud.rhai-tmm.dev',
      port: 443,
      protocol: 'rest',
      tls: NetworkTlsMode.UNSPECIFIED,
      enforcement: NetworkEnforcementMode.ENFORCE,
      access: NetworkAccessPreset.READ_WRITE,
      path: '/v1/**',
      allowUninspectedCredentials: false,
    },
  ],
  binaries: [
    { path: '/usr/bin/curl' },
    { path: '/usr/local/bin/curl' },
    { path: '/usr/local/bin/claude' },
    { path: '/usr/bin/sample-bin' },
  ],
  inferenceCapable: true,
  discovery: { credentials: ['api_key'] },
};

describe('toProfileInit', () => {
  it('converts the github-https (SOURCE_CONTROL) CLI YAML shape to the init shape', () => {
    expect(toProfileInit(GITHUB_HTTPS_YAML)).toEqual(GITHUB_HTTPS_EXPECTED);
  });

  it('converts the m8-ccbox-claude-maas (INFERENCE) CLI YAML shape to the init shape', () => {
    expect(toProfileInit(CCBOX_MAAS_YAML)).toEqual(CCBOX_MAAS_EXPECTED);
  });

  it('throws on an unknown root-level key', () => {
    const withExtra = { ...GITHUB_HTTPS_YAML, bogus_root_key: 'nope' };
    expect(() => toProfileInit(withExtra)).toThrow('unknown profile key: bogus_root_key');
  });

  it('throws on an unknown nested endpoint key', () => {
    const withExtra = {
      ...GITHUB_HTTPS_YAML,
      endpoints: [{ ...GITHUB_HTTPS_YAML.endpoints[0], bogus: true }],
    };
    expect(() => toProfileInit(withExtra)).toThrow('unknown profile key: endpoints[0].bogus');
  });

  it('throws on an unknown nested credential key', () => {
    const withExtra = {
      ...CCBOX_MAAS_YAML,
      credentials: [{ ...CCBOX_MAAS_YAML.credentials[0], bogus: 'nope' }],
    };
    expect(() => toProfileInit(withExtra)).toThrow('unknown profile key: credentials[0].bogus');
  });
});

interface ProfilesGatewayFakes {
  listPlatformProfiles: Mock;
  importPlatformProfiles: Mock;
  updatePlatformProfile: Mock;
}

function makeFakes(): ProfilesGatewayFakes {
  return {
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
  };
}

function makeGateway(fakes: ProfilesGatewayFakes): GatewayClient {
  // #93 added `getDraftHistory` to the facade; the profiles CLI never calls
  // it, so the fake answers an empty list.
  const getDraftHistory = vi.fn(async () => []);
  return {
    createAgentSandbox: vi.fn(),
    deleteAndWait: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    stopSandbox: vi.fn(),
    startSandbox: vi.fn(),
    // #87 — not exercised by the ops CLI tests; no-op stubs satisfy the
    // widened GatewayClient interface.
    createProvider: vi.fn(),
    deleteProvider: vi.fn(),
    deleteProviderProfile: vi.fn(),
    // #248 — not exercised by the ops CLI tests; the stub satisfies the
    // widened GatewayClient interface.
    detachSandboxProvider: vi.fn(),
    // #92 (review r1 M2 / r2) — not exercised by the ops CLI tests; the
    // stub satisfies the widened GatewayClient interface.
    getProvider: vi.fn(),
    // #389 — not exercised by the ops CLI tests; the stub satisfies the
    // widened GatewayClient interface.
    updateProvider: vi.fn(),
    listProviders: vi.fn(async () => []),
    updateNetworkPolicy: vi.fn(),
    // #111 — not exercised by the ops CLI tests; no-op stubs satisfy the
    // widened GatewayClient interface.
    getDraftPolicy: vi.fn(),
    approveDraftChunk: vi.fn(),
    rejectDraftChunk: vi.fn(),
    // #93 — not exercised by the ops CLI tests; the stub satisfies the
    // widened GatewayClient interface.
    getDraftHistory,
    // #112 — not exercised by the ops CLI tests; no-op stubs satisfy the
    // widened GatewayClient interface.
    getGatewaySettings: vi.fn(async () => ({ settings: {}, settingsRevision: '0' })),
    setGatewaySetting: vi.fn(async () => ({ settingsRevision: '0' })),
    // #113 — not exercised by the ops CLI tests; no-op stubs satisfy the
    // widened GatewayClient interface.
    exposeService: vi.fn(),
    listServices: vi.fn(async () => []),
    listPlatformProfiles: fakes.listPlatformProfiles,
    importPlatformProfiles: fakes.importPlatformProfiles,
    updatePlatformProfile: fakes.updatePlatformProfile,
  };
}

function asLive(id: string, resourceVersion: bigint): ProfileLive {
  return { ...GITHUB_HTTPS_EXPECTED, id, resourceVersion };
}

describe('ensurePlatformProfiles', () => {
  it('batch-imports every profile absent on the gateway', async () => {
    const fakes = makeFakes();
    fakes.listPlatformProfiles.mockResolvedValue([]);
    const importResult: ProfileImportResult = { diagnostics: [], profiles: [], imported: true };
    fakes.importPlatformProfiles.mockResolvedValue(importResult);

    const desired = toProfileInit(GITHUB_HTTPS_YAML);
    const result = await ensurePlatformProfiles(makeGateway(fakes), [desired]);

    expect(fakes.importPlatformProfiles).toHaveBeenCalledTimes(1);
    expect(fakes.importPlatformProfiles).toHaveBeenCalledWith([
      { profile: desired, source: 'dev-install' },
    ]);
    expect(fakes.updatePlatformProfile).not.toHaveBeenCalled();
    expect(result).toEqual({ created: ['github-https'], updated: [], unchanged: [] });
  });

  it('makes no mutating calls when the live profile already matches', async () => {
    const fakes = makeFakes();
    const desired = toProfileInit(GITHUB_HTTPS_YAML);
    fakes.listPlatformProfiles.mockResolvedValue([asLive('github-https', 1n)]);

    const result = await ensurePlatformProfiles(makeGateway(fakes), [desired]);

    expect(fakes.importPlatformProfiles).not.toHaveBeenCalled();
    expect(fakes.updatePlatformProfile).not.toHaveBeenCalled();
    expect(result).toEqual({ created: [], updated: [], unchanged: ['github-https'] });
  });

  it('updates a drifted profile with the live resourceVersion', async () => {
    const fakes = makeFakes();
    const desired = toProfileInit(GITHUB_HTTPS_YAML);
    const live: ProfileLive = { ...asLive('github-https', 7n), displayName: 'stale display name' };
    fakes.listPlatformProfiles.mockResolvedValue([live]);
    const updateResult: ProfileUpdateResult = { diagnostics: [], updated: true };
    fakes.updatePlatformProfile.mockResolvedValue(updateResult);

    const result = await ensurePlatformProfiles(makeGateway(fakes), [desired]);

    expect(fakes.importPlatformProfiles).not.toHaveBeenCalled();
    expect(fakes.updatePlatformProfile).toHaveBeenCalledTimes(1);
    expect(fakes.updatePlatformProfile).toHaveBeenCalledWith('github-https', desired, 7n);
    expect(result).toEqual({ created: [], updated: ['github-https'], unchanged: [] });
  });

  it('throws on an error-severity import diagnostic, listing only the profile id', async () => {
    const fakes = makeFakes();
    fakes.listPlatformProfiles.mockResolvedValue([]);
    const importResult: ProfileImportResult = {
      diagnostics: [
        {
          source: 'dev-install',
          profileId: 'github-https',
          field: 'endpoints[0].host',
          message: 'rejected',
          severity: 'error',
        },
      ],
      profiles: [],
      imported: false,
    };
    fakes.importPlatformProfiles.mockResolvedValue(importResult);

    const desired = toProfileInit(GITHUB_HTTPS_YAML);
    // The thrown message lists only the profile id — never the diagnostic's
    // own `message`/`field` text (never a payload, per the #118 contract).
    await expect(ensurePlatformProfiles(makeGateway(fakes), [desired])).rejects.toThrow(
      'profile import/update failed: github-https',
    );
  });

  it('throws on an error-severity update diagnostic', async () => {
    const fakes = makeFakes();
    const desired = toProfileInit(GITHUB_HTTPS_YAML);
    const live: ProfileLive = { ...asLive('github-https', 3n), displayName: 'stale' };
    fakes.listPlatformProfiles.mockResolvedValue([live]);
    const updateResult: ProfileUpdateResult = {
      diagnostics: [
        {
          source: 'dev-install',
          profileId: 'github-https',
          field: 'category',
          message: 'rejected',
          severity: 'error',
        },
      ],
      updated: false,
    };
    fakes.updatePlatformProfile.mockResolvedValue(updateResult);

    await expect(ensurePlatformProfiles(makeGateway(fakes), [desired])).rejects.toThrow(
      'github-https',
    );
  });
});

describe('checkPlatformProfiles', () => {
  it('reports missing, drifted and in-sync ids by content without any mutating call', async () => {
    const fakes = makeFakes();
    const github = toProfileInit(GITHUB_HTTPS_YAML);
    const ccbox = toProfileInit(CCBOX_MAAS_YAML);
    const other = { ...github, id: 'other-profile' };
    fakes.listPlatformProfiles.mockResolvedValue([
      // Present and equal (resourceVersion is ignored).
      { ...github, resourceVersion: 4n },
      // Present but drifted: one binary path differs.
      { ...ccbox, binaries: [{ path: '/home/coder/.local/bin/claude' }], resourceVersion: 9n },
    ]);

    const result = await checkPlatformProfiles(makeGateway(fakes), [github, ccbox, other]);

    expect(result).toEqual({
      missing: ['other-profile'],
      drifted: ['m8-ccbox-claude-maas'],
      inSync: ['github-https'],
    });
    expect(fakes.importPlatformProfiles).not.toHaveBeenCalled();
    expect(fakes.updatePlatformProfile).not.toHaveBeenCalled();
  });
});

// #191 — the ONE content-equality definition shared by `status`, the
// credential-profile refresh and the credential-list marker: every ProfileInit
// field participates, the server-set resourceVersion never does.
describe('profileContentEquals', () => {
  it('ignores the live resourceVersion', () => {
    const base = toProfileInit(GITHUB_HTTPS_YAML);
    const live: ProfileLive = { ...base, resourceVersion: 7n };
    expect(profileContentEquals(live, base)).toBe(true);
    expect(profileContentEquals(base, live)).toBe(true);
  });

  it.each([
    ['displayName', (p: ProfileInit) => ({ ...p, displayName: 'drifted' })],
    ['description', (p: ProfileInit) => ({ ...p, description: 'drifted' })],
    ['category', (p: ProfileInit) => ({ ...p, category: ProviderProfileCategory.DATA })],
    ['inferenceCapable', (p: ProfileInit) => ({ ...p, inferenceCapable: true })],
    ['credentials', (p: ProfileInit) => ({ ...p, credentials: [] })],
    ['endpoints', (p: ProfileInit) => ({ ...p, endpoints: [] })],
    ['binaries', (p: ProfileInit) => ({ ...p, binaries: [{ path: '/drifted' }] })],
    ['discovery', (p: ProfileInit) => ({ ...p, discovery: { credentials: ['other'] } })],
  ] as Array<[string, (profile: ProfileInit) => ProfileInit]>)(
    'detects a %s difference',
    (_field, mutate) => {
      const base = toProfileInit(GITHUB_HTTPS_YAML);
      expect(profileContentEquals(mutate(base), base)).toBe(false);
    },
  );

  it('detects a credential/env-var value difference', () => {
    const base = toProfileInit(GITHUB_HTTPS_YAML);
    const donor = base.credentials[0];
    if (donor === undefined) {
      throw new Error('fixture must carry one credential');
    }
    const envVar = {
      ...base,
      credentials: [{ ...donor, envVars: ['OTHER_TOKEN'] }],
    };
    const live: ProfileLive = { ...base, resourceVersion: 2n };
    expect(profileContentEquals(envVar, live)).toBe(false);
  });
});
