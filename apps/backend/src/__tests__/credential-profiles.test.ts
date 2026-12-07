// #87 — unit tests for `credentials/profiles.ts`: the pure
// `generateCredentialProfile` per-harness profile shape, the fixed
// endpoint/port/path contract, the `HARNESS_BINARIES` passthrough, and the
// no-value channel (the function takes no `value` by construction).
// Drift guards against `infra/openshell/profiles/*.yaml` live in
// `profiles-consistency.test.ts` (#70) and are not duplicated here.
import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';
import { HARNESS_BINARIES } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import type { CredentialProfileInput, RegenerationInput } from '../credentials/profiles.js';
import {
  AUTH_STYLE_BY_HARNESS,
  credentialProviderName,
  generateCredentialProfile,
  regenerateCredentialProfile,
} from '../credentials/profiles.js';
import type { ProfileInit } from '../gateway/client.js';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
} from '../gateway/client.js';

const HARNESS_NAMES: readonly Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox'];

function input(overrides: Partial<CredentialProfileInput> = {}): CredentialProfileInput {
  return {
    harness: 'qcbox',
    providerName: 'aj-01234567-89ab-cdef-8000-000000000001',
    credentialName: 'maas-key',
    envVar: 'OPENAI_API_KEY',
    hosts: ['maas.example.com'],
    ...overrides,
  };
}

describe('credentialProviderName', () => {
  it('prefixes aj- to the credential uuid', () => {
    const id = '01234567-89ab-cdef-8000-000000000001';
    expect(credentialProviderName(id)).toBe(`aj-${id}`);
  });

  it('stays PROVIDER_PATTERN-clean and <= 128 chars for a canonical uuid', () => {
    const id = '01234567-89ab-cdef-8000-000000000001';
    const name = credentialProviderName(id);
    expect(name).toMatch(/^[a-z0-9._-]{1,128}$/);
    expect(name).toHaveLength(39);
  });

  it('is injective (distinct ids -> distinct names)', () => {
    expect(credentialProviderName('00000000-0000-0000-0000-000000000000')).not.toBe(
      credentialProviderName('00000000-0000-0000-0000-000000000001'),
    );
  });
});

describe('AUTH_STYLE_BY_HARNESS', () => {
  it('covers every harness with bearer + authorization', () => {
    for (const harness of HARNESS_NAMES) {
      expect(AUTH_STYLE_BY_HARNESS[harness]).toEqual({
        authStyle: 'bearer',
        headerName: 'authorization',
      });
    }
  });
});

describe('generateCredentialProfile', () => {
  it('builds the exact field-for-field shape for a single host', () => {
    const profile: ProfileInit = generateCredentialProfile(input());
    expect(profile).toEqual({
      id: 'aj-01234567-89ab-cdef-8000-000000000001',
      displayName: 'agent credential maas-key',
      description: 'qcbox OPENAI_API_KEY credential, 1 authorized host(s)',
      category: ProviderProfileCategory.INFERENCE,
      credentials: [
        {
          name: 'api_key',
          description: '',
          envVars: ['OPENAI_API_KEY'],
          required: true,
          authStyle: 'bearer',
          headerName: 'authorization',
          queryParam: '',
          pathTemplate: '',
        },
      ],
      endpoints: [
        {
          host: 'maas.example.com',
          port: 443,
          protocol: 'rest',
          path: '/v1/**',
          access: NetworkAccessPreset.READ_WRITE,
          enforcement: NetworkEnforcementMode.ENFORCE,
          tls: NetworkTlsMode.UNSPECIFIED,
          allowUninspectedCredentials: false,
        },
      ],
      binaries: HARNESS_BINARIES.qcbox.map((path) => ({ path })),
      inferenceCapable: true,
      discovery: { credentials: ['api_key'] },
    });
  });

  it('carries no server-only fields (resourceVersion/annotations/source/scope/files)', () => {
    const profile = generateCredentialProfile(input());
    expect(profile).not.toHaveProperty('resourceVersion');
    expect(profile).not.toHaveProperty('annotations');
    expect(profile).not.toHaveProperty('source');
    expect(profile).not.toHaveProperty('scope');
    expect(profile).not.toHaveProperty('files');
  });

  it('one endpoint per host, in request order', () => {
    const profile = generateCredentialProfile(input({ hosts: ['a.example.com', 'b.example.com'] }));
    expect(profile.endpoints.map((e) => e.host)).toEqual(['a.example.com', 'b.example.com']);
    expect(profile.description).toBe('qcbox OPENAI_API_KEY credential, 2 authorized host(s)');
  });

  it('every endpoint is 443 /v1/** rest read-write enforce, credentials not uninspected-allowed', () => {
    const profile = generateCredentialProfile(input({ hosts: ['a.example.com', 'b.example.com'] }));
    for (const endpoint of profile.endpoints) {
      expect(endpoint).toEqual({
        host: endpoint.host,
        port: 443,
        protocol: 'rest',
        path: '/v1/**',
        access: NetworkAccessPreset.READ_WRITE,
        enforcement: NetworkEnforcementMode.ENFORCE,
        tls: NetworkTlsMode.UNSPECIFIED,
        allowUninspectedCredentials: false,
      });
    }
  });

  it('keeps host case as given (validation normalizes; the profile mirrors the input)', () => {
    const profile = generateCredentialProfile(input({ hosts: ['Maas.Example.COM'] }));
    expect(profile.endpoints[0]?.host).toBe('Maas.Example.COM');
  });

  describe('per harness', () => {
    for (const harness of HARNESS_NAMES) {
      it(`${harness}: id/displayName/category/binaries from the shared table`, () => {
        const profile = generateCredentialProfile(input({ harness }));
        expect(profile.id).toBe('aj-01234567-89ab-cdef-8000-000000000001');
        expect(profile.category).toBe(ProviderProfileCategory.INFERENCE);
        expect(profile.inferenceCapable).toBe(true);
        expect(profile.binaries).toEqual(HARNESS_BINARIES[harness].map((path) => ({ path })));
        expect(profile.binaries.length).toBeGreaterThan(0);
        expect(profile.credentials[0]?.authStyle).toBe('bearer');
        expect(profile.credentials[0]?.headerName).toBe('authorization');
      });
    }
  });

  it('credential block is exactly one required api_key env-var placeholder', () => {
    const profile = generateCredentialProfile(input({ envVar: 'ANTHROPIC_AUTH_TOKEN' }));
    expect(profile.credentials).toHaveLength(1);
    expect(profile.credentials[0]).toEqual({
      name: 'api_key',
      description: '',
      envVars: ['ANTHROPIC_AUTH_TOKEN'],
      required: true,
      authStyle: 'bearer',
      headerName: 'authorization',
      queryParam: '',
      pathTemplate: '',
    });
    expect(profile.discovery).toEqual({ credentials: ['api_key'] });
  });

  it('no value channel: a test-only sentinel never appears anywhere in the profile', () => {
    const sentinel = 'sk-sentinel-value-known-only-to-this-test';
    const profile = generateCredentialProfile(input());
    expect(JSON.stringify(profile)).not.toContain(sentinel);
  });

  // #302 — the deployed MaaS Anthropic base moves ccbox's API path; the
  // caller passes the derived value and the endpoints must carry exactly it.
  it('an endpointPath override replaces the default /v1/** on every endpoint', () => {
    const profile = generateCredentialProfile(
      input({
        harness: 'ccbox',
        hosts: ['proxy.example.com', 'b.example.com'],
        endpointPath: '/maas/v1/**',
      }),
    );
    expect(profile.endpoints.map((endpoint) => endpoint.path)).toEqual([
      '/maas/v1/**',
      '/maas/v1/**',
    ]);
    // Nothing else about the endpoint moves.
    for (const endpoint of profile.endpoints) {
      expect(endpoint).toMatchObject({
        port: 443,
        protocol: 'rest',
        access: NetworkAccessPreset.READ_WRITE,
        enforcement: NetworkEnforcementMode.ENFORCE,
        tls: NetworkTlsMode.UNSPECIFIED,
        allowUninspectedCredentials: false,
      });
    }
  });

  it('an absent endpointPath is the /v1/** default (pre-#302 byte-identical)', () => {
    const profile = generateCredentialProfile(input({ harness: 'ccbox' }));
    expect(profile.endpoints[0]?.path).toBe('/v1/**');
  });
});

// #191 — the ONE composition used by the create route, the refresh and the
// needs-re-entry marker. Pure: takes no `value`; the template is re-validated
// here and an invalid stored template degrades to the generated base.
describe('regenerateCredentialProfile', () => {
  function regenInput(overrides: Partial<RegenerationInput> = {}): RegenerationInput {
    return {
      harness: 'qcbox',
      providerName: 'aj-01234567-89ab-cdef-8000-000000000001',
      credentialName: 'maas-key',
      envVar: 'OPENAI_API_KEY',
      hosts: ['maas.example.com'],
      profileTemplate: null,
      ...overrides,
    };
  }

  const TEMPLATE: HarnessProfileTemplate = {
    displayName: 'Claude Code profile',
    description: 'catalog-supplied',
    category: 'agent',
    inferenceCapable: false,
    binaries: [{ path: '/usr/local/bin/claude' }],
    credentials: [
      { name: 'api_key', authStyle: 'bearer', headerName: 'authorization', required: true },
    ],
    endpoints: [{ port: 8443, path: '/api/**', access: 'read-only' }],
  };

  it('without a template returns the exact generateCredentialProfile object', () => {
    const result = regenerateCredentialProfile(regenInput({ profileTemplate: null }));
    expect(result).toEqual({
      profile: generateCredentialProfile({
        harness: 'qcbox',
        providerName: 'aj-01234567-89ab-cdef-8000-000000000001',
        credentialName: 'maas-key',
        envVar: 'OPENAI_API_KEY',
        hosts: ['maas.example.com'],
      }),
      templateIgnored: false,
    });
  });

  it('profileTemplate undefined is the same no-template path', () => {
    const result = regenerateCredentialProfile(regenInput({ profileTemplate: undefined }));
    expect(result.templateIgnored).toBe(false);
    expect(result.profile.displayName).toBe('agent credential maas-key');
    expect(result.profile.binaries).toEqual(HARNESS_BINARIES.qcbox.map((path) => ({ path })));
  });

  it('a valid template is the base: its fields win, the env var and hosts stay request-driven', () => {
    const result = regenerateCredentialProfile(
      regenInput({
        profileTemplate: TEMPLATE,
        hosts: ['a.example.com', 'b.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
      }),
    );
    expect(result.templateIgnored).toBe(false);
    expect(result.profile).toMatchObject({
      id: 'aj-01234567-89ab-cdef-8000-000000000001',
      displayName: 'Claude Code profile',
      description: 'catalog-supplied',
      category: ProviderProfileCategory.AGENT,
      inferenceCapable: false,
      binaries: [{ path: '/usr/local/bin/claude' }],
    });
    expect(result.profile.credentials).toEqual([
      expect.objectContaining({ envVars: ['ANTHROPIC_AUTH_TOKEN'] }),
    ]);
    expect(result.profile.endpoints.map((endpoint) => endpoint.host)).toEqual([
      'a.example.com',
      'b.example.com',
    ]);
    expect(result.profile.endpoints[0]).toMatchObject({ port: 8443, path: '/api/**' });
  });

  it('a template cannot add hosts: one endpoint per stored host, in order', () => {
    const result = regenerateCredentialProfile(
      regenInput({
        hosts: ['first.example.com', 'second.example.com'],
        profileTemplate: TEMPLATE,
      }),
    );
    expect(result.profile.endpoints).toHaveLength(2);
    expect(result.profile.endpoints.map((endpoint) => endpoint.host)).toEqual([
      'first.example.com',
      'second.example.com',
    ]);
  });

  it('an invalid stored template returns the base with a field-path reason', () => {
    const result = regenerateCredentialProfile(
      regenInput({ profileTemplate: { credentials: [{ envVars: ['X'] }] } }),
    );
    expect(result.templateIgnored).toBe(true);
    expect(result.reason).toMatch(/profileTemplate\./);
    expect(result.profile).toEqual(
      generateCredentialProfile({
        harness: 'qcbox',
        providerName: 'aj-01234567-89ab-cdef-8000-000000000001',
        credentialName: 'maas-key',
        envVar: 'OPENAI_API_KEY',
        hosts: ['maas.example.com'],
      }),
    );
  });

  // #302 — the deployed MaaS Anthropic base moves ccbox's endpoint path;
  // the template stays the base and its own `path` still wins.
  it('an endpointPath flows to the endpoints when no template path overrides it', () => {
    const result = regenerateCredentialProfile(
      regenInput({ harness: 'ccbox', endpointPath: '/maas/v1/**' }),
    );
    expect(result.profile.endpoints.map((endpoint) => endpoint.path)).toEqual(['/maas/v1/**']);
  });

  it('a template endpoint path still wins over the derived endpointPath', () => {
    const result = regenerateCredentialProfile(
      regenInput({ harness: 'ccbox', endpointPath: '/maas/v1/**', profileTemplate: TEMPLATE }),
    );
    expect(result.profile.endpoints[0]?.path).toBe('/api/**');
  });

  it('a template without a path keeps the derived endpointPath', () => {
    const result = regenerateCredentialProfile(
      regenInput({
        harness: 'ccbox',
        endpointPath: '/maas/v1/**',
        profileTemplate: { endpoints: [{ port: 8443 }] },
      }),
    );
    expect(result.templateIgnored).toBe(false);
    expect(result.profile.endpoints[0]).toMatchObject({ port: 8443, path: '/maas/v1/**' });
  });

  it('the input type carries exactly the seven no-value keys', () => {
    const input = regenInput({ profileTemplate: TEMPLATE, endpointPath: '/v1/**' });
    expect(Object.keys(input).sort()).toEqual([
      'credentialName',
      'endpointPath',
      'envVar',
      'harness',
      'hosts',
      'profileTemplate',
      'providerName',
    ]);
    expect(input).not.toHaveProperty('value');
  });

  it('every produced credential entry carries only the env-var name, never a value', () => {
    const sentinel = 'sk-sentinel-value-known-only-to-this-test';
    for (const template of [null, TEMPLATE]) {
      const result = regenerateCredentialProfile(
        regenInput({ envVar: 'ANTHROPIC_AUTH_TOKEN', profileTemplate: template }),
      );
      expect(result.profile.credentials).not.toHaveLength(0);
      for (const credential of result.profile.credentials) {
        expect(credential.envVars).toEqual(['ANTHROPIC_AUTH_TOKEN']);
      }
      expect(JSON.stringify(result.profile)).not.toContain(sentinel);
    }
  });
});
