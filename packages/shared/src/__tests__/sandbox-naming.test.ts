import { describe, expect, it } from 'vitest';

import { HARNESS_CLI, HARNESS_NAMES, NAME_MAX_LENGTH, NAME_PATTERN } from '../index.js';

describe('NAME_PATTERN', () => {
  it('accepts a single character', () => {
    expect(NAME_PATTERN.test('a')).toBe(true);
  });

  it('accepts inner punctuation and dashes', () => {
    expect(NAME_PATTERN.test('repo.a-b_c')).toBe(true);
  });

  it('accepts a 63-char name (NAME_MAX_LENGTH boundary)', () => {
    expect(NAME_PATTERN.test('a'.repeat(63))).toBe(true);
  });

  it('rejects empty, leading, and trailing punctuation', () => {
    for (const name of ['', '-repo', 'repo-', '.repo', 'repo.']) {
      expect(NAME_PATTERN.test(name)).toBe(false);
    }
  });

  it('rejects uppercase and whitespace', () => {
    expect(NAME_PATTERN.test('Repo')).toBe(false);
    expect(NAME_PATTERN.test('repo a')).toBe(false);
  });

  it("length is NAME_MAX_LENGTH's job, not the pattern's", () => {
    expect(NAME_PATTERN.test('a'.repeat(64))).toBe(true);
    expect('a'.repeat(64).length > NAME_MAX_LENGTH).toBe(true);
  });
});

describe('HARNESS_CLI', () => {
  it('has exactly the HARNESS_NAMES keys', () => {
    expect(Object.keys(HARNESS_CLI).sort()).toEqual([...HARNESS_NAMES].sort());
  });

  it('every value is a bare lowercase command name', () => {
    for (const cli of Object.values(HARNESS_CLI)) {
      expect(/^[a-z]+$/.test(cli)).toBe(true);
    }
  });
});
