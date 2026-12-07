import { describe, expect, it } from 'vitest';
import { isAbsoluteHttpUrl, isHttpUrl } from './externalUrl';

describe('externalUrl', () => {
  it('isAbsoluteHttpUrl accepts absolute https and loopback http', () => {
    expect(isAbsoluteHttpUrl('https://record-store.example.com/store')).toBe(true);
    expect(isAbsoluteHttpUrl('http://localhost:8080')).toBe(true);
  });

  it('isAbsoluteHttpUrl rejects javascript:, data:, protocol-relative and relative values', () => {
    for (const value of [
      'javascript:alert(1)',
      'data:text/html,hi',
      '//record-store.example.com',
      '/store',
      'record-store',
    ]) {
      expect(isAbsoluteHttpUrl(value), value).toBe(false);
    }
  });

  it('isHttpUrl keeps resolving relative logout URLs', () => {
    expect(isHttpUrl('/logout')).toBe(true);
    expect(isHttpUrl('https://idp.example.com/logout')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
  });
});
