import { describe, expect, it } from 'vitest';
import { composeAgentPolicy } from '../policy/filesystem.js';

const S2_BASELINE_READONLY = ['/bin', '/usr', '/lib', '/proc', '/dev/urandom', '/etc', '/var/log'];
const S2_BASELINE_READWRITE = ['/tmp', '/dev/null', '/dev/pts'];

describe('composeAgentPolicy', () => {
  it('private — deep-equals the S2 shape with /sandbox read-write', () => {
    const result = composeAgentPolicy({});

    expect(result).toEqual({
      version: 1,
      filesystem: {
        readOnly: S2_BASELINE_READONLY,
        readWrite: ['/sandbox', ...S2_BASELINE_READWRITE],
      },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    });
    expect('includeWorkdir' in result.filesystem).toBe(false);
  });

  it('shared — adds the shared mount to readWrite', () => {
    const result = composeAgentPolicy({ sharedName: 'team-a' });

    expect(result.filesystem.readWrite).toEqual([
      '/sandbox',
      '/sandbox/shared/team-a',
      ...S2_BASELINE_READWRITE,
    ]);
  });

  it('edge — invariants hold on the output', () => {
    const { readOnly, readWrite } = composeAgentPolicy({ sharedName: 'team-a' }).filesystem;

    for (const path of [...readOnly, ...readWrite]) {
      expect(path).toMatch(/^\//);
      expect(path.split('/')).not.toContain('..');
    }
    expect(readWrite).not.toContain('/');
    expect(readOnly.length + readWrite.length).toBeLessThanOrEqual(256);
    const total = [...readOnly, ...readWrite];
    expect(total).toHaveLength(new Set(total).size);
  });

  it('failure — throws on a malformed shared volume name', () => {
    expect(() => composeAgentPolicy({ sharedName: 'Team A' })).toThrow();
    expect(() => composeAgentPolicy({ sharedName: '' })).toThrow();
  });
});
