import { describe, expect, it } from 'vitest';

import { HARNESS_BINARIES, HARNESS_NAMES } from '../index.js';

describe('HARNESS_NAMES', () => {
  it('is exactly the five fixed harnesses in order', () => {
    expect(HARNESS_NAMES).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox']);
  });
});

describe('HARNESS_BINARIES', () => {
  it('has one key per harness, matching the HARNESS_NAMES order', () => {
    expect(Object.keys(HARNESS_BINARIES)).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox']);
    for (const harness of HARNESS_NAMES) {
      expect(HARNESS_BINARIES[harness]).toBeDefined();
    }
  });

  it('every list is non-empty, every entry an absolute path, no duplicates within a harness', () => {
    for (const harness of HARNESS_NAMES) {
      const binaries = HARNESS_BINARIES[harness];
      expect(binaries.length).toBeGreaterThan(0);
      for (const entry of binaries) {
        expect(entry).toMatch(/^\//);
      }
      expect(new Set(binaries).size).toBe(binaries.length);
    }
  });

  it('qcbox lists both node paths (qwen is a node script — the interpreter opens the socket, S-C)', () => {
    expect(HARNESS_BINARIES.qcbox).toContain('/usr/bin/node-24');
    expect(HARNESS_BINARIES.qcbox).toContain('/usr/local/bin/node');
  });
});
