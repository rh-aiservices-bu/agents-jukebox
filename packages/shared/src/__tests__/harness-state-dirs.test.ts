import { describe, expect, it } from 'vitest';

import { HARNESS_NAMES, HARNESS_STATE_DIRS } from '../index.js';

describe('HARNESS_NAMES', () => {
  it('is exactly the six fixed harnesses in order', () => {
    expect(HARNESS_NAMES).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox']);
  });
});

describe('HARNESS_STATE_DIRS', () => {
  it('has one key per harness, matching the HARNESS_NAMES order', () => {
    expect(Object.keys(HARNESS_STATE_DIRS)).toEqual([
      'ccbox',
      'ocbox',
      'qcbox',
      'cxbox',
      'ompbox',
      'hmbox',
    ]);
    for (const harness of HARNESS_NAMES) {
      expect(HARNESS_STATE_DIRS[harness]).toBeDefined();
    }
  });

  it('every value is a non-empty array of absolute paths under /sandbox', () => {
    for (const harness of HARNESS_NAMES) {
      const dirs = HARNESS_STATE_DIRS[harness];
      expect(dirs.length).toBeGreaterThan(0);
      for (const dir of dirs) {
        expect(dir.startsWith('/sandbox')).toBe(true);
        expect(dir.length).toBeGreaterThan('/sandbox'.length);
      }
    }
  });

  it('matches the #68 ccbox sandbox-state-dirs manifests exactly', () => {
    expect(HARNESS_STATE_DIRS.ccbox).toEqual(['/sandbox/.claude']);
    expect(HARNESS_STATE_DIRS.ocbox).toEqual([
      '/sandbox/.config/opencode',
      '/sandbox/.local/share/opencode',
      '/sandbox/.local/state/opencode',
      '/sandbox/.cache/opencode',
    ]);
    expect(HARNESS_STATE_DIRS.qcbox).toEqual(['/sandbox/.qwen']);
    expect(HARNESS_STATE_DIRS.cxbox).toEqual(['/sandbox/.codex']);
    expect(HARNESS_STATE_DIRS.ompbox).toEqual(['/sandbox/.omp']);
    // #378 — under the agent volume so config/skills/state survive a recreate.
    expect(HARNESS_STATE_DIRS.hmbox).toEqual(['/sandbox/home/.hermes']);
  });

  it('no entry is /sandbox itself, and none lies under /sandbox/repos', () => {
    for (const harness of HARNESS_NAMES) {
      for (const dir of HARNESS_STATE_DIRS[harness]) {
        expect(dir).not.toBe('/sandbox');
        expect(dir === '/sandbox/repos' || dir.startsWith('/sandbox/repos/')).toBe(false);
      }
    }
  });
});
