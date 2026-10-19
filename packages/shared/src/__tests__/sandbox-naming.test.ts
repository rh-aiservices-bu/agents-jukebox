import { describe, expect, it } from 'vitest';

import {
  CLONE_LABEL_KEY,
  cloneSandboxName,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  WORKER_LABEL_KEY,
  workerSandboxName,
} from '../index.js';

describe('workerSandboxName', () => {
  it('composes <harness>-<repo> from a fixed harness and repo', () => {
    expect(workerSandboxName('ccbox', 'myrepo')).toBe('ccbox-myrepo');
  });

  it('is unambiguous for repo names containing dashes', () => {
    expect(workerSandboxName('ompbox', 'repo-a')).toBe('ompbox-repo-a');
  });
});

describe('cloneSandboxName', () => {
  it('prefixes clone- onto the bare repo name', () => {
    expect(cloneSandboxName('myrepo')).toBe('clone-myrepo');
  });

  it('keeps the clone label value the bare name (asymmetry)', () => {
    expect(cloneSandboxName('repo-a')).toBe('clone-repo-a');
    expect('repo-a').not.toBe(cloneSandboxName('repo-a'));
  });
});

describe('label keys', () => {
  it('WORKER_LABEL_KEY is agents-jukebox.io/launch', () => {
    expect(WORKER_LABEL_KEY).toBe('agents-jukebox.io/launch');
  });

  it('CLONE_LABEL_KEY is agents-jukebox.io/clone', () => {
    expect(CLONE_LABEL_KEY).toBe('agents-jukebox.io/clone');
  });

  it('the two keys differ', () => {
    expect(WORKER_LABEL_KEY).not.toBe(CLONE_LABEL_KEY);
  });
});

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
