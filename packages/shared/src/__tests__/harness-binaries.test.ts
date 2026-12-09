import { describe, expect, it } from 'vitest';

import { HARNESS_BINARIES, HARNESS_NAMES } from '../index.js';

describe('HARNESS_NAMES', () => {
  it('is exactly the six fixed harnesses in order', () => {
    expect(HARNESS_NAMES).toEqual(['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox']);
  });
});

describe('HARNESS_BINARIES', () => {
  it('has one key per harness, matching the HARNESS_NAMES order', () => {
    expect(Object.keys(HARNESS_BINARIES)).toEqual([
      'ccbox',
      'ocbox',
      'qcbox',
      'cxbox',
      'ompbox',
      'hmbox',
    ]);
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

  it('hmbox names the console-script entry and the real --copies venv interpreter (#378)', () => {
    expect(HARNESS_BINARIES.hmbox).toContain('/usr/local/bin/hermes');
    expect(HARNESS_BINARIES.hmbox).toContain('/usr/local/lib/hermes/venv/bin/python3.12');
  });

  it('cxbox lists the ACP adapter tree — its Rust binary opens the TLS connection (#384)', () => {
    expect(HARNESS_BINARIES.cxbox).toContain('/usr/local/lib/node_modules/@zed-industries/**');
  });
});
