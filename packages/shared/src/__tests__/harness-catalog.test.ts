import { describe, expect, it } from 'vitest';

import { HARNESS_SERVICE_NAME_PATTERN, hasControlChar, isExposureDeclared } from '../index.js';

describe('hasControlChar', () => {
  it('accepts empty and plain ASCII text', () => {
    expect(hasControlChar('')).toBe(false);
    expect(hasControlChar('abc')).toBe(false);
  });

  it('rejects C0 controls and DEL', () => {
    expect(hasControlChar('\x00')).toBe(true);
    expect(hasControlChar('\x1f')).toBe(true);
    expect(hasControlChar('\x7f')).toBe(true);
    expect(hasControlChar('a\tb')).toBe(true);
  });

  it('accepts C1 controls — the presence parser owns that stricter variant', () => {
    // NEL and APC: C1 belongs to agents/presence/parser.ts, not this helper.
    expect(hasControlChar('\u0085')).toBe(false);
    expect(hasControlChar('\u009f')).toBe(false);
  });

  it('accepts non-ASCII text, including astral characters', () => {
    expect(hasControlChar('é')).toBe(false);
    expect(hasControlChar('😀')).toBe(false);
  });
});

// #322 — the gateway routing label caps a sandbox service name at 19
// characters; the console rule is the intersection and must not accept a
// value that fails at the agent's first start.
describe('exposure service name', () => {
  it('accepts a 19-character lowercase DNS label and rejects 20', () => {
    expect(HARNESS_SERVICE_NAME_PATTERN.test('a'.repeat(19))).toBe(true);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('a'.repeat(20))).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('web-2')).toBe(true);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('Web')).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('-web')).toBe(false);
    expect(HARNESS_SERVICE_NAME_PATTERN.test('web-')).toBe(false);
  });

  it('a 20-character legacy name declares no exposure (degrades, never fails at start)', () => {
    expect(isExposureDeclared({ exposedPort: 8080, serviceName: 'a'.repeat(20) })).toBe(false);
    expect(isExposureDeclared({ exposedPort: 8080, serviceName: 'a'.repeat(19) })).toBe(true);
  });
});
