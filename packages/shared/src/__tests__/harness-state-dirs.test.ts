import { describe, expect, it } from 'vitest';

import { HARNESS_NAMES, HARNESS_STATE_DIRS } from '../index.js';

describe('HARNESS_NAMES', () => {
  it('is exactly the five fixed harnesses in order', () => {
    expect(HARNESS_NAMES).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox']);
  });
});

describe('HARNESS_STATE_DIRS', () => {
  it('has one key per harness, matching the HARNESS_NAMES order', () => {
    expect(Object.keys(HARNESS_STATE_DIRS)).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox']);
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

  it('matches the S8-quoted paths exactly', () => {
    expect(HARNESS_STATE_DIRS.ccbox).toEqual(['/sandbox/.claude']);
    expect(HARNESS_STATE_DIRS.ocbox).toEqual(['/sandbox/.local/share/opencode']);
    expect(HARNESS_STATE_DIRS.qcbox).toEqual(['/sandbox/.qwen']);
    expect(HARNESS_STATE_DIRS.ompbox).toEqual(['/sandbox/.omp/agent']);
  });
});
