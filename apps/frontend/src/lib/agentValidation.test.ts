import type { ShareGrantRequest } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import {
  CRED_HOSTS_REQUIRED,
  CRED_VALUE_REQUIRED,
  ENV_NAME_DUPLICATE,
  ENV_NAME_INVALID,
  ENV_NAME_REQUIRED,
  ENV_NAME_RESERVED,
  ENV_VALUE_CONTROL,
  ENV_VALUE_PLACEHOLDER,
  ENV_VALUE_TOO_LONG,
  GROUP_PATH_INVALID,
  HOST_DUPLICATE,
  HOST_INVALID,
  HOST_REQUIRED,
  NAME_INVALID,
  NAME_REQUIRED,
  PRINCIPAL_CONTROL,
  PRINCIPAL_TOO_LONG,
  principalDuplicate,
  principalRequired,
  SHARES_FULL,
  validateAgentDescription,
  validateAgentName,
  validateConfigHost,
  validateCredentialEnvVar,
  validateCredentialHosts,
  validateCredentialName,
  validateCredentialValue,
  validateEnvName,
  validateEnvValue,
  validatePrincipal,
} from './agentValidation';

describe('validateAgentName', () => {
  it('requires a name', () => {
    expect(validateAgentName('')).toBe(NAME_REQUIRED);
  });
  it('accepts a single char and a 63-char valid name', () => {
    expect(validateAgentName('a')).toBeUndefined();
    expect(validateAgentName('a'.repeat(63))).toBeUndefined();
  });
  it('rejects a 64-char name and invalid patterns', () => {
    expect(validateAgentName('a'.repeat(64))).toBe(NAME_INVALID);
    expect(validateAgentName('Bad')).toBe(NAME_INVALID);
    expect(validateAgentName('-x')).toBe(NAME_INVALID);
    expect(validateAgentName('x-')).toBe(NAME_INVALID);
    expect(validateAgentName('a b')).toBe(NAME_INVALID);
  });
  it('accepts a name using all allowed separators', () => {
    expect(validateAgentName('a.b_c-d')).toBeUndefined();
  });
});

describe('validateAgentDescription', () => {
  it('accepts empty and 500 chars', () => {
    expect(validateAgentDescription('')).toBeUndefined();
    expect(validateAgentDescription('a'.repeat(500))).toBeUndefined();
  });
  it('rejects 501 chars as too long', () => {
    expect(validateAgentDescription('a'.repeat(501))).toBeDefined();
  });
  it('rejects control characters', () => {
    expect(validateAgentDescription('a\nb')).toBeDefined();
    expect(validateAgentDescription('a\tb')).toBeDefined();
    expect(validateAgentDescription('\u007f')).toBeDefined();
  });
});

describe('validatePrincipal', () => {
  it('requires a value, by type', () => {
    expect(validatePrincipal('user', '', [])).toBe(principalRequired('user'));
    expect(validatePrincipal('group', '', [])).toBe(principalRequired('group'));
  });
  it('accepts 255 chars, rejects 256', () => {
    expect(validatePrincipal('user', 'a'.repeat(255), [])).toBeUndefined();
    expect(validatePrincipal('user', 'a'.repeat(256), [])).toBe(PRINCIPAL_TOO_LONG);
  });
  it('rejects a control character', () => {
    expect(validatePrincipal('user', 'a\nb', [])).toBe(PRINCIPAL_CONTROL);
  });
  // #196 — the group branch requires a full Keycloak path; the user branch
  // stays unrestricted (a sub never starts with '/').
  it('rejects a pathless group principal', () => {
    expect(validatePrincipal('group', 'devs', [])).toBe(GROUP_PATH_INVALID);
  });
  it('accepts a full group path', () => {
    expect(validatePrincipal('group', '/team-a', [])).toBeUndefined();
  });
  it('rejects a trailing slash and "/"', () => {
    expect(validatePrincipal('group', '/team-a/', [])).toBe(GROUP_PATH_INVALID);
    expect(validatePrincipal('group', '/', [])).toBe(GROUP_PATH_INVALID);
  });
  it('leaves user principals unrestricted', () => {
    expect(validatePrincipal('user', 'devs', [])).toBeUndefined();
  });
  it('names the group path in the required message', () => {
    expect(principalRequired('group')).toBe('Enter a group path.');
  });
  it('rejects a duplicate of the same type, accepts the other type', () => {
    const existing: ShareGrantRequest[] = [{ principalType: 'user', principal: 'u1' }];
    expect(validatePrincipal('user', 'u1', existing)).toBe(principalDuplicate('user'));
    // #196 — the group branch still needs a full path to pass the shape rule.
    expect(validatePrincipal('group', '/u1', existing)).toBeUndefined();
  });
  it('checks SHARES_FULL first, before any other rule', () => {
    const existing: ShareGrantRequest[] = Array.from({ length: 100 }, (_, i) => ({
      principalType: 'user' as const,
      principal: `u${i}`,
    }));
    expect(validatePrincipal('user', '', existing)).toBe(SHARES_FULL);
  });
});

describe('#89 config and credential validators', () => {
  it('validateConfigHost requires a value, rejects wildcards/IPs/schemes and duplicates', () => {
    expect(validateConfigHost('', [])).toBe(HOST_REQUIRED);
    expect(validateConfigHost('*.example.com', [])).toBe(HOST_INVALID);
    expect(validateConfigHost('https://example.com', [])).toBe(HOST_INVALID);
    expect(validateConfigHost('10.0.0.1', [])).toBe(HOST_INVALID);
    expect(validateConfigHost('pypi.org', ['pypi.org'])).toBe(HOST_DUPLICATE);
    expect(validateConfigHost('PyPI.org', [])).toBeUndefined();
  });

  it('validateEnvName covers required, pattern, duplicates and reserved names', () => {
    const rows = [{ name: 'FOO' }, { name: 'BAR' }];
    expect(validateEnvName('', rows, 0)).toBe(ENV_NAME_REQUIRED);
    expect(validateEnvName('foo', rows, 0)).toBe(ENV_NAME_INVALID);
    expect(validateEnvName('FOO', rows, 1)).toBe(ENV_NAME_DUPLICATE);
    expect(validateEnvName('HOME', rows, 0)).toBe(ENV_NAME_RESERVED('HOME'));
    expect(validateEnvName('HERMES_HOME', rows, 0)).toBe(ENV_NAME_RESERVED('HERMES_HOME'));
    expect(validateEnvName('TMUX_PANE', rows, 0)).toBe(ENV_NAME_RESERVED('TMUX_PANE'));
    expect(validateEnvName('SAFE_NAME', rows, 0)).toBeUndefined();
  });

  it('validateEnvValue allows empty, then checks bounds, control chars and the placeholder prefix', () => {
    expect(validateEnvValue('')).toBeUndefined();
    expect(validateEnvValue('a'.repeat(4097))).toBe(ENV_VALUE_TOO_LONG);
    expect(validateEnvValue('a\tb')).toBe(ENV_VALUE_CONTROL);
    expect(validateEnvValue('openshell:cred')).toBe(ENV_VALUE_PLACEHOLDER);
    expect(validateEnvValue('plain')).toBeUndefined();
  });

  it('the credential validators mirror the credential channel, not the agent-env reservation', () => {
    expect(validateCredentialName('')).toBe(NAME_REQUIRED);
    expect(validateCredentialName('Bad Name')).toBe(NAME_INVALID);
    expect(validateCredentialName('github-token')).toBeUndefined();
    expect(validateCredentialEnvVar('')).toBe(ENV_NAME_REQUIRED);
    expect(validateCredentialEnvVar('lower')).toBe(ENV_NAME_INVALID);
    // The five native CLI names are accepted here (ADR-012 amendment).
    for (const name of [
      'ANTHROPIC_AUTH_TOKEN',
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
      'OPENCODE_API_KEY',
      'AIAND_API_KEY',
    ]) {
      expect(validateCredentialEnvVar(name)).toBeUndefined();
    }
    // The credential-reserved names still fail the pattern-independent rules.
    expect(validateCredentialEnvVar('TMUX_PANE')).toBeUndefined();
    expect(validateCredentialHosts([])).toBe(CRED_HOSTS_REQUIRED);
    expect(validateCredentialHosts(['pypi.org'])).toBeUndefined();
    expect(validateCredentialValue('')).toBe(CRED_VALUE_REQUIRED);
    expect(validateCredentialValue('a'.repeat(4097))).toBe(ENV_VALUE_TOO_LONG);
    expect(validateCredentialValue('a\tb')).toBe(ENV_VALUE_CONTROL);
    expect(validateCredentialValue('secret')).toBeUndefined();
  });
});
