// #87 — unit tests for `credentials/profiles.ts`: the pure
// `generateCredentialProfile` per-harness profile shape, the fixed
// endpoint/port/path contract, the `HARNESS_BINARIES` passthrough, and the
// no-value channel (the function takes no `value` by construction).
// Drift guards against `infra/openshell/profiles/*.yaml` live in
// `profiles-consistency.test.ts` (#70) and are not duplicated here.
import type { Harness } from '@agents-jukebox/shared';
import { HARNESS_BINARIES } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import type { CredentialProfileInput } from '../credentials/profiles.js';
import {
  AUTH_STYLE_BY_HARNESS,
  credentialProviderName,
  generateCredentialProfile,
} from '../credentials/profiles.js';
import type { ProfileInit } from '../gateway/client.js';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
} from '../gateway/client.js';

const HARNESS_NAMES: readonly Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'];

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
});
