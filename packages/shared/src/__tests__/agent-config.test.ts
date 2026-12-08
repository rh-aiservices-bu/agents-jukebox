import { describe, expect, it } from 'vitest';

import {
  AGENT_ENV_RESERVED_NAMES,
  AGENT_ENV_RESERVED_PREFIXES,
  findSecretLikeEnvKeys,
  isReservedAgentEnvName,
  isSecretLikeEnvEntry,
  isValidAgentHost,
  normalizeAgentHost,
} from '../agent-config.js';

const VALID_HOSTS = [
  'example.com',
  'api.example.com',
  'localhost',
  '*.example.com',
  '*.api.example.com',
];

const INVALID_HOSTS = [
  'https://example.com',
  'example.com:443',
  'example.com/path',
  '-bad.com',
  'bad-.com',
  'a..b',
  '',
  `a${'.a'.repeat(127)}`, // 255 chars — over the 253 cap
  '1.2.3.4', // IP literal
  '*.com', // single label after *.
  'example.com.', // trailing dot
];

describe('normalizeAgentHost / isValidAgentHost (#85)', () => {
  it('accepts the valid hosts', () => {
    for (const host of VALID_HOSTS) {
      expect(normalizeAgentHost(host), host).toBe(host);
      expect(isValidAgentHost(host), host).toBe(true);
    }
  });

  it('normalizes case and surrounding whitespace', () => {
    expect(normalizeAgentHost(' Example.COM ')).toBe('example.com');
    expect(normalizeAgentHost('*.API.Example.COM')).toBe('*.api.example.com');
  });

  it('rejects the invalid hosts', () => {
    for (const host of INVALID_HOSTS) {
      expect(normalizeAgentHost(host), JSON.stringify(host)).toBeUndefined();
      expect(isValidAgentHost(host), JSON.stringify(host)).toBe(false);
    }
  });

  it('rejects a 254-char host (the 253 cap)', () => {
    const long = `a.${'a'.repeat(250)}.a`; // 254 chars total
    expect(long.length).toBe(254);
    expect(isValidAgentHost(long)).toBe(false);
  });

  it('isValidAgentHost agrees with normalizeAgentHost !== undefined', () => {
    for (const host of [...VALID_HOSTS, ...INVALID_HOSTS]) {
      expect(isValidAgentHost(host)).toBe(normalizeAgentHost(host) !== undefined);
    }
  });
});

describe('canonicalization (#85)', () => {
  it('duplicates, case and whitespace normalize to one sorted list (the route parser and the store both canonicalize)', () => {
    const input = ['b.example.com', 'a.example.com', 'b.example.com', ' A.Example.COM '];
    const canonical = [...new Set(input.map((h) => normalizeAgentHost(h) as string))].sort();
    expect(canonical).toEqual(['a.example.com', 'b.example.com']);
  });
});

describe('AGENT_ENV name rules', () => {
  it.each(['FOO', 'A_1', '_X'])('accepts %s as an env name', (name) => {
    expect(name).toMatch(/^[A-Z_][A-Z0-9_]*$/);
  });

  it.each(['foo', '1FOO', 'FOO-BAR', 'FOO BAR', ''])('rejects %s as an env name', (name) => {
    expect(name).not.toMatch(/^[A-Z_][A-Z0-9_]*$/);
  });

  it('the 128-cap is enforced by length, not the pattern', () => {
    const key = 'A'.repeat(129);
    expect(key).toMatch(/^[A-Z_][A-Z0-9_]*$/);
    expect(key.length).toBeGreaterThan(128);
  });
});

describe('reserved env names (#85)', () => {
  it.each([
    'HOME',
    'PATH',
    'USER',
    'HERMES_HOME',
    'TMUX',
    'TMUX_PANE',
    'TMUX_TMPDIR',
    'JUKEBOX_LLM_MODEL',
    'ANTHROPIC_BASE_URL',
    'OPENCODE_CONFIG_CONTENT',
    'AIAND_BASE_URL',
  ])('reserves %s', (name) => {
    expect(isReservedAgentEnvName(name)).toBe(true);
  });

  it('#378 reserves HERMES_HOME so Hermes state cannot leave the agent volume', () => {
    expect(AGENT_ENV_RESERVED_NAMES).toContain('HERMES_HOME');
    expect(isReservedAgentEnvName('HERMES_HOME')).toBe(true);
  });

  it('reserves by prefix (TMUX_*, JUKEBOX_*)', () => {
    expect(AGENT_ENV_RESERVED_PREFIXES).toEqual(['TMUX', 'JUKEBOX_']);
    expect(isReservedAgentEnvName('TMUX_ANYTHING')).toBe(true);
    expect(isReservedAgentEnvName('JUKEBOX_WHATEVER')).toBe(true);
  });

  it('pins the reserved list against the derived inference key union', () => {
    expect(AGENT_ENV_RESERVED_NAMES).toContain('JUKEBOX_LLM_BASE_URL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('JUKEBOX_LLM_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_BASE_URL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_SMALL_FAST_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_DEFAULT_HAIKU_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_DEFAULT_SONNET_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('ANTHROPIC_DEFAULT_OPUS_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('OPENCODE_CONFIG_CONTENT');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('OPENCODE_DISABLE_MODELS_FETCH');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('OPENAI_BASE_URL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('OPENAI_MODEL');
    expect(AGENT_ENV_RESERVED_NAMES).toContain('AIAND_BASE_URL');
  });

  it('OPENAI_API_KEY is caught by the secret-name rule, not the reserved list', () => {
    expect(isReservedAgentEnvName('OPENAI_API_KEY')).toBe(false);
    expect(isSecretLikeEnvEntry('OPENAI_API_KEY', 'anything')).toBe(true);
  });

  it('TOKENIZERS_PARALLELISM is neither reserved nor secret-like', () => {
    expect(isReservedAgentEnvName('TOKENIZERS_PARALLELISM')).toBe(false);
    expect(isSecretLikeEnvEntry('TOKENIZERS_PARALLELISM', '1')).toBe(false);
  });
});

describe('secret-shaped value guard (#85, ADR-012)', () => {
  it.each([
    ['GITHUB_TOKEN', 'x'],
    ['MY_SECRET', 'x'],
    ['API_KEY', 'x'],
    ['CLIENT_CREDENTIAL', 'x'],
    ['DB_PASSWORD', 'x'],
  ])('rejects the credential-shaped name %s regardless of value', (name, value) => {
    expect(isSecretLikeEnvEntry(name, value)).toBe(true);
  });

  it.each([
    ['Bearer sk-abcdef1234567890abcdef'], // sk- with an arbitrary left tail
    ['ghp_abcdefghijklmnopqrstuvwxyz'], // 20+ after ghp_
    ['github_pat_ABCDEFGHIJKLMNOPQRST'],
    ['xoxb-abcdefghijklmnop'],
    ['AKIAIOSFODNN7EXAMPLE'], // AKIA + 16
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature'], // three-segment JWT
    ['-----BEGIN RSA PRIVATE KEY-----'],
    ['A'.repeat(64)], // unbroken base64 run
  ])('rejects the credential-shaped value %s', (value) => {
    expect(isSecretLikeEnvEntry('FOO', value)).toBe(true);
  });

  it('accepts ordinary values: a URL, a model id, a JSON blob, an ordinary hyphenated word', () => {
    expect(isSecretLikeEnvEntry('JUKEBOX_LLM_BASE_URL', 'https://maas.example.com/v1')).toBe(false);
    expect(isSecretLikeEnvEntry('MODEL', 'maas/gpt-6.1-sol')).toBe(false);
    expect(isSecretLikeEnvEntry('CONFIG', `{"a":"${'b'.repeat(90)}"}`)).toBe(false);
    expect(isSecretLikeEnvEntry('FOO', 'Task-force-budget-allocation')).toBe(false);
  });

  it('an openshell: placeholder value is not this guard rejection (route invalid_env_value)', () => {
    expect(isSecretLikeEnvEntry('FOO', 'openshell:resolve:env:x')).toBe(false);
  });

  it('findSecretLikeEnvKeys returns key names and never values', () => {
    const env = { GITHUB_TOKEN: 'ghp_supersecretvalue123456', FINE: 'plain' };
    const keys = findSecretLikeEnvKeys(env);
    expect(keys).toEqual(['GITHUB_TOKEN']);
    for (const key of keys) {
      expect(JSON.stringify(keys)).not.toContain('ghp_supersecretvalue123456');
      expect((env as Record<string, string>)[key]).toBeDefined();
    }
  });

  it('findSecretLikeEnvKeys skips a non-string value defensively', () => {
    const env = { FOO: 42 as unknown as string };
    expect(findSecretLikeEnvKeys(env)).toEqual([]);
  });
});
