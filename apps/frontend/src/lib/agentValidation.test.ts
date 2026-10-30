import type { ShareGrantRequest } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import {
  NAME_INVALID,
  NAME_REQUIRED,
  PRINCIPAL_CONTROL,
  PRINCIPAL_TOO_LONG,
  principalDuplicate,
  principalRequired,
  SHARES_FULL,
  validateAgentDescription,
  validateAgentName,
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
  it('rejects a duplicate of the same type, accepts the other type', () => {
    const existing: ShareGrantRequest[] = [{ principalType: 'user', principal: 'u1' }];
    expect(validatePrincipal('user', 'u1', existing)).toBe(principalDuplicate('user'));
    expect(validatePrincipal('group', 'u1', existing)).toBeUndefined();
  });
  it('checks SHARES_FULL first, before any other rule', () => {
    const existing: ShareGrantRequest[] = Array.from({ length: 100 }, (_, i) => ({
      principalType: 'user' as const,
      principal: `u${i}`,
    }));
    expect(validatePrincipal('user', '', existing)).toBe(SHARES_FULL);
  });
});
