import { describe, expect, it } from 'vitest';

import {
  HARNESS_NAMES,
  HARNESS_NETWORK_BASELINE,
  HARNESS_NETWORK_BASELINE_COMMON,
  harnessNetworkBaseline,
} from '../index.js';

// A bare hostname (lowercase labels, dots) or a `*.`-prefixed wildcard
// hostname pattern — no scheme, no path, no port.
const HOSTNAME_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function expectNoSecrets(entry: string) {
  expect(entry).not.toMatch(/[=@:]/);
}

function expectValidHostnameList(list: readonly string[]) {
  for (const entry of list) {
    expect(entry).toMatch(HOSTNAME_PATTERN);
    expect(entry).toBe(entry.toLowerCase());
    expectNoSecrets(entry);
  }
  expect(new Set(list).size).toBe(list.length);
}

describe('HARNESS_NETWORK_BASELINE_COMMON', () => {
  it('is non-empty and contains only valid hostnames/wildcards, no duplicates, no secrets', () => {
    expect(HARNESS_NETWORK_BASELINE_COMMON.length).toBeGreaterThan(0);
    expectValidHostnameList(HARNESS_NETWORK_BASELINE_COMMON);
  });
});

describe('HARNESS_NETWORK_BASELINE', () => {
  it('has one key per harness, matching the HARNESS_NAMES order', () => {
    expect(Object.keys(HARNESS_NETWORK_BASELINE)).toEqual([
      'ccbox',
      'ocbox',
      'qcbox',
      'cxbox',
      'ompbox',
      'hmbox',
    ]);
    for (const harness of HARNESS_NAMES) {
      expect(HARNESS_NETWORK_BASELINE[harness]).toBeDefined();
    }
  });

  it('every per-harness list is non-empty, valid, deduped and secret-free', () => {
    for (const harness of HARNESS_NAMES) {
      const list = HARNESS_NETWORK_BASELINE[harness];
      expect(list.length).toBeGreaterThan(0);
      expectValidHostnameList(list);
    }
  });
});

describe('harnessNetworkBaseline', () => {
  it('returns the deduped union of the common list and the harness-specific list', () => {
    for (const harness of HARNESS_NAMES) {
      const effective = harnessNetworkBaseline(harness);
      const expectedSet = new Set([
        ...HARNESS_NETWORK_BASELINE_COMMON,
        ...HARNESS_NETWORK_BASELINE[harness],
      ]);
      expect(new Set(effective)).toEqual(expectedSet);
      expect(new Set(effective).size).toBe(effective.length);
    }
  });

  it('deduplicates when a harness list happens to repeat a common entry', () => {
    const effective = harnessNetworkBaseline('ccbox');
    const occurrences = effective.filter((d) => d === 'api.anthropic.com');
    expect(occurrences.length).toBeLessThanOrEqual(1);
  });
});
