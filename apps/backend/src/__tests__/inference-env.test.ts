import { describe, expect, it } from 'vitest';

import {
  deriveInferenceEnv,
  harnessEnvironment,
  INFERENCE_ANTHROPIC_BASE_URL_KEY,
  INFERENCE_BASE_URL_KEY,
  INFERENCE_MODEL_KEY,
  relayEndpointPath,
} from '../launch/inference-env.js';

const B = 'https://maas.example.invalid/v1';
const M = 'publishers/prelude-maas/models/gemma4';
const SHARED_ENV = { [INFERENCE_BASE_URL_KEY]: B, [INFERENCE_MODEL_KEY]: M };

describe('deriveInferenceEnv', () => {
  it('derives the exact ccbox env', () => {
    expect(deriveInferenceEnv('ccbox', SHARED_ENV)).toStrictEqual({
      ANTHROPIC_BASE_URL: 'https://maas.example.invalid',
      ANTHROPIC_MODEL: M,
      ANTHROPIC_SMALL_FAST_MODEL: M,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: M,
      ANTHROPIC_DEFAULT_SONNET_MODEL: M,
      ANTHROPIC_DEFAULT_OPUS_MODEL: M,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
  });

  it('ccbox ANTHROPIC_BASE_URL has no /v1', () => {
    const env = deriveInferenceEnv('ccbox', SHARED_ENV);
    expect(env.ANTHROPIC_BASE_URL).toBe('https://maas.example.invalid');
    expect(env.ANTHROPIC_BASE_URL?.endsWith('/v1')).toBe(false);
  });

  it('derives the exact qcbox env', () => {
    expect(deriveInferenceEnv('qcbox', SHARED_ENV)).toStrictEqual({
      OPENAI_BASE_URL: B,
      OPENAI_MODEL: M,
    });
  });

  it('derives the exact hmbox env (the config template references them, #378)', () => {
    expect(deriveInferenceEnv('hmbox', SHARED_ENV)).toStrictEqual({
      OPENAI_BASE_URL: B,
      OPENAI_MODEL: M,
    });
  });

  it('derives the exact ompbox env', () => {
    expect(deriveInferenceEnv('ompbox', SHARED_ENV)).toStrictEqual({
      AIAND_BASE_URL: B,
    });
  });

  it('derives no template env for cxbox (wiring is the wrapper shim)', () => {
    expect(deriveInferenceEnv('cxbox', SHARED_ENV)).toStrictEqual({});
  });

  it('derives the exact ocbox env, with OPENCODE_CONFIG_CONTENT as parsed JSON', () => {
    const env = deriveInferenceEnv('ocbox', SHARED_ENV);
    expect(env.OPENCODE_DISABLE_MODELS_FETCH).toBe('true');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT as string)).toStrictEqual({
      $schema: 'https://opencode.ai/config.json',
      provider: {
        maas: {
          npm: '@ai-sdk/openai-compatible',
          name: 'RHOAI MaaS',
          options: {
            baseURL: B,
            apiKey: '{env:OPENCODE_API_KEY}',
          },
          models: {
            [M]: { name: 'gemma4' },
          },
        },
      },
      permission: { edit: 'ask', bash: 'ask' },
      model: `maas/${M}`,
    });
  });

  it('returns {} for every harness when neither key is set', () => {
    for (const harness of ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox'] as const) {
      expect(deriveInferenceEnv(harness, {})).toStrictEqual({});
      expect(harnessEnvironment(harness, {})).toStrictEqual({});
    }
  });

  it('harnessEnvironment merges sharedEnv with the derived env', () => {
    const sharedEnv = { ...SHARED_ENV, TZ: 'UTC' };
    expect(harnessEnvironment('qcbox', sharedEnv)).toStrictEqual({
      ...sharedEnv,
      OPENAI_BASE_URL: B,
      OPENAI_MODEL: M,
    });
  });

  it('throws when only the base URL is set', () => {
    expect(() => deriveInferenceEnv('ccbox', { [INFERENCE_BASE_URL_KEY]: B })).toThrow(
      INFERENCE_MODEL_KEY,
    );
  });

  it('throws when only the model is set', () => {
    expect(() => deriveInferenceEnv('ccbox', { [INFERENCE_MODEL_KEY]: M })).toThrow(
      INFERENCE_BASE_URL_KEY,
    );
  });

  it.each([
    ['missing /v1', 'https://maas.example.invalid'],
    ['http scheme', 'http://maas.example.invalid/v1'],
    ['query string', 'https://maas.example.invalid/v1?x=1'],
    ['embedded quote', 'https://maas.example.invalid/v1"'],
  ])('throws on a bad base URL (%s)', (_label, badUrl) => {
    expect(() =>
      deriveInferenceEnv('ccbox', { [INFERENCE_BASE_URL_KEY]: badUrl, [INFERENCE_MODEL_KEY]: M }),
    ).toThrow(INFERENCE_BASE_URL_KEY);
  });

  it.each([
    ['space', 'publishers/prelude maas/models/gemma4'],
    ['dollar', 'publishers/prelude-maas/models/$(whoami)'],
    ['quote', 'publishers/prelude-maas/models/"gemma4'],
    ['empty', ''],
  ])('throws on a bad model id (%s)', (_label, badModel) => {
    expect(() =>
      deriveInferenceEnv('ccbox', { [INFERENCE_BASE_URL_KEY]: B, [INFERENCE_MODEL_KEY]: badModel }),
    ).toThrow(INFERENCE_MODEL_KEY);
  });

  it('throws on a per-harness key collision, scoped to that harness', () => {
    const collidingSharedEnv = { ...SHARED_ENV, OPENAI_BASE_URL: 'https://evil.invalid' };
    expect(() => deriveInferenceEnv('qcbox', collidingSharedEnv)).toThrow('OPENAI_BASE_URL');
    // #378 — hmbox derives the same key pair, so it collides identically.
    expect(() => deriveInferenceEnv('hmbox', collidingSharedEnv)).toThrow('OPENAI_BASE_URL');
    // ccbox does not derive OPENAI_BASE_URL, so the same shared env is fine for it.
    expect(() => deriveInferenceEnv('ccbox', collidingSharedEnv)).not.toThrow();
  });

  it('never includes the offending value in the error message', () => {
    const secretLookingUrl = 'http://attacker.invalid/sk-should-not-leak';
    try {
      deriveInferenceEnv('ccbox', {
        [INFERENCE_BASE_URL_KEY]: secretLookingUrl,
        [INFERENCE_MODEL_KEY]: M,
      });
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as Error).message).not.toContain(secretLookingUrl);
      expect((err as Error).message).not.toContain('attacker.invalid');
    }
  });

  // --- #230 (M19-b): the optional JUKEBOX_ANTHROPIC_BASE_URL input key ----

  const ANTHROPIC = 'https://proxy.example.invalid/maas/v1';

  it('ccbox uses JUKEBOX_ANTHROPIC_BASE_URL for ANTHROPIC_BASE_URL with /v1 stripped', () => {
    const env = deriveInferenceEnv('ccbox', {
      ...SHARED_ENV,
      [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC,
    });
    expect(env).toStrictEqual({
      ...deriveInferenceEnv('ccbox', SHARED_ENV),
      ANTHROPIC_BASE_URL: 'https://proxy.example.invalid/maas',
    });
  });

  it('every other harness derives byte-identically with and without the key', () => {
    for (const harness of ['ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox'] as const) {
      expect(
        deriveInferenceEnv(harness, {
          ...SHARED_ENV,
          [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC,
        }),
      ).toStrictEqual(deriveInferenceEnv(harness, SHARED_ENV));
    }
  });

  it('the anthropic key alone (no LLM pair) throws naming JUKEBOX_ANTHROPIC_BASE_URL', () => {
    expect(() =>
      deriveInferenceEnv('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC }),
    ).toThrow(INFERENCE_ANTHROPIC_BASE_URL_KEY);
  });

  it.each([
    ['http scheme', 'http://proxy.example.invalid/maas/v1'],
    ['no /v1', 'https://proxy.example.invalid/maas'],
    ['query string', 'https://proxy.example.invalid/maas/v1?x=1'],
  ])('an invalid anthropic base URL (%s) throws naming the key, never the value', (_label, bad) => {
    try {
      deriveInferenceEnv('ccbox', {
        ...SHARED_ENV,
        [INFERENCE_ANTHROPIC_BASE_URL_KEY]: bad,
      });
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as Error).message).toContain(INFERENCE_ANTHROPIC_BASE_URL_KEY);
      expect((err as Error).message).not.toContain(bad);
    }
  });

  it("'' for the anthropic key is the unset state", () => {
    expect(
      deriveInferenceEnv('ccbox', {
        ...SHARED_ENV,
        [INFERENCE_ANTHROPIC_BASE_URL_KEY]: '',
      }),
    ).toStrictEqual(deriveInferenceEnv('ccbox', SHARED_ENV));
  });

  it('harnessEnvironment keeps the shared key itself and applies the derived one', () => {
    const sharedEnv = { ...SHARED_ENV, [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC };
    const env = harnessEnvironment('ccbox', sharedEnv);
    expect(env[INFERENCE_ANTHROPIC_BASE_URL_KEY]).toBe(ANTHROPIC);
    expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.example.invalid/maas');
  });
});

// #302 — the relayed-credential endpoint path follows the same key ccbox's
// `ANTHROPIC_BASE_URL` comes from, so the provider profile grants exactly
// the API the sandbox calls (the profile is connect-time enforcement,
// ADR-012 #177).
describe('relayEndpointPath', () => {
  const ANTHROPIC = 'https://proxy.example.invalid/maas/v1';

  it('ccbox on a proxy-enabled deployment grants the base path (/maas/v1/**)', () => {
    expect(relayEndpointPath('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC })).toBe(
      '/maas/v1/**',
    );
  });

  it('ccbox without the key keeps /v1/** (a non-proxy deployment)', () => {
    expect(relayEndpointPath('ccbox', SHARED_ENV)).toBe('/v1/**');
    expect(relayEndpointPath('ccbox', {})).toBe('/v1/**');
    expect(relayEndpointPath('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: '' })).toBe('/v1/**');
  });

  it('ccbox pointed straight at MaaS (base ends /v1) also yields /v1/**', () => {
    expect(relayEndpointPath('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: B })).toBe('/v1/**');
  });

  it('a nested base path is mirrored, not flattened', () => {
    expect(
      relayEndpointPath('ccbox', {
        [INFERENCE_ANTHROPIC_BASE_URL_KEY]: 'https://proxy.example.invalid/team/a/maas/v1',
      }),
    ).toBe('/team/a/maas/v1/**');
  });

  it('every other harness ignores the key and keeps /v1/**', () => {
    for (const harness of ['ocbox', 'qcbox', 'ompbox', 'hmbox'] as const) {
      expect(relayEndpointPath(harness, { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC })).toBe(
        '/v1/**',
      );
    }
  });

  // #125 — cxbox reaches the same proxy base (codex appends `/responses`),
  // so its relayed-credential grant follows the key exactly as ccbox's does.
  it('cxbox on a proxy-enabled deployment grants /maas/v1/**', () => {
    expect(relayEndpointPath('cxbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: ANTHROPIC })).toBe(
      '/maas/v1/**',
    );
  });

  it('cxbox without the key keeps /v1/**', () => {
    expect(relayEndpointPath('cxbox', SHARED_ENV)).toBe('/v1/**');
    expect(relayEndpointPath('cxbox', {})).toBe('/v1/**');
    expect(relayEndpointPath('cxbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: '' })).toBe('/v1/**');
  });

  // Review r1 (quality M1 / boundary L3): the host class is looser than the
  // WHATWG parser, so a pattern-valid but unparseable host must not throw —
  // a throw at the relay call site would land after the credential row is
  // stored, outside the compensating block.
  it.each([
    ['invalid IPv4-shaped host', 'https://999.999.999.999/v1'],
    ['truncated punycode host', 'https://xn--/v1'],
    ['five-label IPv4', 'https://1.2.3.4.5/v1'],
  ])('a pattern-valid but unparseable base (%s) falls back to /v1/**', (_label, bad) => {
    expect(relayEndpointPath('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: bad })).toBe('/v1/**');
  });

  it('dot segments are collapsed exactly as the sandbox URL parser does', () => {
    expect(
      relayEndpointPath('ccbox', {
        [INFERENCE_ANTHROPIC_BASE_URL_KEY]: 'https://proxy.example.invalid/a/../v1',
      }),
    ).toBe('/v1/**');
  });

  it('a malformed base falls back to /v1/** instead of throwing (total function)', () => {
    expect(
      relayEndpointPath('ccbox', { [INFERENCE_ANTHROPIC_BASE_URL_KEY]: 'http://not-a-base' }),
    ).toBe('/v1/**');
  });
});
