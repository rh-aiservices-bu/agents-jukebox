import { describe, expect, it } from 'vitest';

import { hasControlChar } from '../index.js';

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
