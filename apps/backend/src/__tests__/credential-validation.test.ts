// #87 — unit tests for `credentials/validation.ts`:
// `parseCreateCredentialBody` — the S8/ADR-012 amendment table (the five
// native credential env vars are ACCEPTED), the credential-reserved set
// (≠ #85's agent-env reserved list), exact-hosts-only, and the byte-exact
// value. Every failure is a `Validated` left with the unified
// `{ error: { code, message } }` body.
import type { OfferingConnection } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import type { CreateCredentialFields, Validated } from '../credentials/validation.js';
import { parseCreateCredentialBody } from '../credentials/validation.js';

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'maas-key',
    envVar: 'OPENAI_API_KEY',
    hosts: ['maas.example.com'],
    value: 'sentinel-key-value-0123456789',
    ...overrides,
  };
}

function expectFail(result: Validated<CreateCredentialFields>, code: string) {
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.body.error.code).toBe(code);
  expect(typeof result.body.error.message).toBe('string');
  expect(result.body.error.message.length).toBeGreaterThan(0);
}

describe('parseCreateCredentialBody: valid bodies', () => {
  it('accepts a well-formed body', () => {
    const result = parseCreateCredentialBody(body());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const fields: CreateCredentialFields = result.value;
    expect(fields).toEqual({
      name: 'maas-key',
      envVar: 'OPENAI_API_KEY',
      hosts: ['maas.example.com'],
      value: 'sentinel-key-value-0123456789',
    });
  });

  it('lowercases, trims, dedupes and sorts hosts', () => {
    const result = parseCreateCredentialBody(
      body({ hosts: ['Example.COM ', ' b.example.com', 'example.com'] }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.hosts).toEqual(['b.example.com', 'example.com']);
  });

  it('relays the value byte-exact: not trimmed, +/= and spaces kept', () => {
    const rawValue = '  ab+/=1a2B3c  ';
    const result = parseCreateCredentialBody(body({ value: rawValue }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.value).toBe(rawValue);
  });

  it('accepts 63-char names but rejects 64 (NAME_MAX_LENGTH)', () => {
    expect(parseCreateCredentialBody(body({ name: 'a'.repeat(63) })).ok).toBe(true);
    const long = parseCreateCredentialBody(body({ name: `a${'a'.repeat(63)}` }));
    expectFail(long, 'invalid_credential_name');
  });

  it('accepts 128-char envVar names, rejects 129', () => {
    expect(parseCreateCredentialBody(body({ envVar: 'A'.repeat(128) })).ok).toBe(true);
    expectFail(
      parseCreateCredentialBody(body({ envVar: `A${'A'.repeat(128)}` })),
      'invalid_env_var',
    );
  });

  it('accepts 100 hosts, rejects 101 (AGENT_HOSTS_MAX)', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => `h${i}.example.com`);
    expect(parseCreateCredentialBody(body({ hosts: hundred })).ok).toBe(true);
    expectFail(
      parseCreateCredentialBody(body({ hosts: [...hundred, 'extra.example.com'] })),
      'invalid_hosts',
    );
  });

  it('accepts a 4096-char value, rejects 4097 (AGENT_ENV_VALUE_MAX_LENGTH)', () => {
    expect(parseCreateCredentialBody(body({ value: 'a'.repeat(4096) })).ok).toBe(true);
    expectFail(parseCreateCredentialBody(body({ value: 'a'.repeat(4097) })), 'invalid_value');
  });
});

describe('parseCreateCredentialBody: the five native credential env vars are accepted', () => {
  // ADR-012 § Amendment 2026-10-23 — the amendment's whole point: those
  // five names are the ones the CLIs read natively, even though #85
  // reserves some of them for the non-secret agent-env channel.
  for (const envVar of [
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'OPENCODE_API_KEY',
    'AIAND_API_KEY',
  ]) {
    it(`accepts ${envVar}`, () => {
      const result = parseCreateCredentialBody(body({ envVar }));
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.value.envVar).toBe(envVar);
    });
  }
});

describe('parseCreateCredentialBody: reserved_env_var', () => {
  for (const envVar of [
    'HOME',
    'PATH',
    'USER',
    'TMUX_PANE',
    'JUKEBOX_LLM_MODEL',
    'OPENAI_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_BASE_URL',
    'OPENCODE_CONFIG_CONTENT',
    'AIAND_BASE_URL',
    'JUKEBOX_ANYTHING',
  ]) {
    it(`rejects ${envVar}`, () => {
      expectFail(parseCreateCredentialBody(body({ envVar })), 'reserved_env_var');
    });
  }

  it('the rejection message names the env var, never a value', () => {
    const result = parseCreateCredentialBody(body({ envVar: 'HOME' }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.body.error.message).toBe('envVar is reserved: HOME');
  });
});

describe('parseCreateCredentialBody: invalid_env_var', () => {
  for (const envVar of ['foo', '1ABC', 'A-B', 'lower_case', 'A B', '']) {
    it(`rejects ${JSON.stringify(envVar)}`, () => {
      expectFail(parseCreateCredentialBody(body({ envVar })), 'invalid_env_var');
    });
  }
});

describe('parseCreateCredentialBody: invalid_credential_name', () => {
  for (const name of ['-ab', 'ab-', '.ab', 'ab.', 'a b', 'UpperCase', '']) {
    it(`rejects ${JSON.stringify(name)}`, () => {
      expectFail(parseCreateCredentialBody(body({ name })), 'invalid_credential_name');
    });
  }

  it('the rejection message carries the rule, never the name', () => {
    const result = parseCreateCredentialBody(body({ name: '-bad' }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.body.error.message).toBe(
      'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
    );
  });
});

describe('parseCreateCredentialBody: hosts', () => {
  it('accepts an exact hostname', () => {
    const result = parseCreateCredentialBody(body({ hosts: ['maas.example.com'] }));
    expect(result.ok).toBe(true);
  });

  it('rejects a wildcard host per the profiles amendment', () => {
    expectFail(parseCreateCredentialBody(body({ hosts: ['*.example.com'] })), 'invalid_host');
  });

  it("rejects an IP literal via #85's normalizer", () => {
    expectFail(parseCreateCredentialBody(body({ hosts: ['1.2.3.4'] })), 'invalid_host');
  });

  it('rejects a non-string entry, message carries the index', () => {
    const result = parseCreateCredentialBody(body({ hosts: ['a.example.com', 42] }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.body.error.code).toBe('invalid_host');
    expect(result.body.error.message).toContain('index 1');
  });

  it('rejects an empty hosts array', () => {
    expectFail(parseCreateCredentialBody(body({ hosts: [] })), 'invalid_hosts');
  });

  it('rejects a non-array hosts', () => {
    expectFail(parseCreateCredentialBody(body({ hosts: 'maas.example.com' })), 'invalid_hosts');
  });

  it('rejects an all-whitespace entry (normalizes to empty)', () => {
    expectFail(parseCreateCredentialBody(body({ hosts: ['   '] })), 'invalid_host');
  });
});

describe('parseCreateCredentialBody: invalid_value', () => {
  it('rejects an empty value', () => {
    expectFail(parseCreateCredentialBody(body({ value: '' })), 'invalid_value');
  });

  it('rejects a non-string value', () => {
    expectFail(parseCreateCredentialBody(body({ value: 12345 })), 'invalid_value');
  });

  it('rejects C0 control characters', () => {
    expectFail(parseCreateCredentialBody(body({ value: 'ab\nc' })), 'invalid_value');
    expectFail(parseCreateCredentialBody(body({ value: 'ab\tc' })), 'invalid_value');
  });

  it('rejects DEL (0x7f)', () => {
    expectFail(parseCreateCredentialBody(body({ value: 'ab\u007fc' })), 'invalid_value');
  });

  it('the rejection message carries only the bounds, never the value or a prefix', () => {
    const secret = 'sk-super-secret-sentinel-abc123';
    const result = parseCreateCredentialBody(body({ value: `${secret}\n` }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.body.error.message).toBe(
      'value must be a string of at most 4096 characters without control characters',
    );
    expect(result.body.error.message).not.toContain('sk-super-secret');
  });
});

describe('parseCreateCredentialBody: invalid_body', () => {
  it('rejects a non-object body', () => {
    expectFail(parseCreateCredentialBody(null), 'invalid_body');
    expectFail(parseCreateCredentialBody(undefined), 'invalid_body');
    expectFail(parseCreateCredentialBody('string'), 'invalid_body');
    expectFail(parseCreateCredentialBody(42), 'invalid_body');
    expectFail(parseCreateCredentialBody(['array']), 'invalid_body');
  });

  it('rejects an unknown key', () => {
    expectFail(parseCreateCredentialBody(body({ extra: 1 })), 'invalid_body');
  });

  it("a missing key fails at that key's own check (hosts)", () => {
    const { hosts: _hosts, ...rest } = body();
    expectFail(parseCreateCredentialBody(rest), 'invalid_hosts');
  });

  it('a missing name fails at the name check', () => {
    const { name: _name, ...rest } = body();
    expectFail(parseCreateCredentialBody(rest), 'invalid_credential_name');
  });

  it('the invalid_body message names the four fields', () => {
    const result = parseCreateCredentialBody(null);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.body.error.message).toBe(
      'request body must be a JSON object with name, envVar, hosts and value',
    );
  });
});

describe('parseCreateCredentialBody: #455 connection link', () => {
  const connections: OfferingConnection[] = [
    {
      id: 'model',
      kind: 'model',
      source: 'organization',
      bindingRef: 'org-model-default',
      required: true,
      description: 'Organization model',
    },
    {
      id: 'github',
      kind: 'tool',
      source: 'user',
      required: true,
      description: 'GitHub token',
    },
  ];
  const withConnections = (overrides: Record<string, unknown> = {}) =>
    parseCreateCredentialBody(body(overrides), { connections });

  it('accepts a link to a declared user connection', () => {
    const result = withConnections({ name: 'my-github', connectionId: 'github' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.connectionId).toBe('github');
  });

  it('an unknown connection id is refused', () => {
    expectFail(
      withConnections({ name: 'my-github', connectionId: 'gitlab' }),
      'invalid_connection_link',
    );
  });

  it('an organization connection cannot be satisfied by a credential', () => {
    expectFail(
      withConnections({ name: 'my-model', connectionId: 'model' }),
      'invalid_connection_link',
    );
  });

  it('a non-string connection id is refused', () => {
    expectFail(withConnections({ name: 'my-github', connectionId: 42 }), 'invalid_connection_link');
  });

  it('with no declared connection the link is refused', () => {
    expectFail(
      parseCreateCredentialBody(body({ connectionId: 'github' })),
      'invalid_connection_link',
    );
  });
});
