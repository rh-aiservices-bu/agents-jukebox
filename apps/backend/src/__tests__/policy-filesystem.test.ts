import type { OfferingOpenShellPolicy } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import { OfferingError } from '../offerings/types.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import { validateOfferingBaseline } from '../policy/offering-baseline.js';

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

// #366 — the offering baseline is a checked declaration, never a replacement:
// it must keep every mandatory platform grant, add no write path and carry no
// network rules. Each refusal is the offering path's typed
// `offering_unsupported` naming the dotted contract requirement.
describe('validateOfferingBaseline (#366)', () => {
  function baseline(sharedName?: string): OfferingOpenShellPolicy {
    const platform = composeAgentPolicy(sharedName === undefined ? {} : { sharedName });
    return {
      version: 1,
      filesystem: {
        readOnly: [...platform.filesystem.readOnly],
        readWrite: [...platform.filesystem.readWrite],
      },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    };
  }

  function refusal(baselineValue: OfferingOpenShellPolicy, sharedName?: string): OfferingError {
    try {
      validateOfferingBaseline(
        baselineValue,
        composeAgentPolicy(sharedName === undefined ? {} : { sharedName }),
      );
    } catch (err) {
      expect(err).toBeInstanceOf(OfferingError);
      return err as OfferingError;
    }
    throw new Error('expected the baseline to be refused');
  }

  it('accepts a baseline equal to the platform default (private and shared)', () => {
    expect(() => validateOfferingBaseline(baseline(), composeAgentPolicy({}))).not.toThrow();
    expect(() =>
      validateOfferingBaseline(baseline('team-a'), composeAgentPolicy({ sharedName: 'team-a' })),
    ).not.toThrow();
  });

  it('refuses a dropped mandatory read-only grant', () => {
    const value = baseline();
    value.filesystem.readOnly = value.filesystem.readOnly.filter((path) => path !== '/etc');
    const err = refusal(value);
    expect(err.code).toBe('offering_unsupported');
    expect(err.requirement).toBe('openshell.policy.filesystem.readOnly');
  });

  it('refuses a dropped mandatory read-write grant (the shared mount included)', () => {
    const value = baseline('team-a');
    value.filesystem.readWrite = value.filesystem.readWrite.filter(
      (path) => path !== '/sandbox/shared/team-a',
    );
    const err = refusal(value, 'team-a');
    expect(err.code).toBe('offering_unsupported');
    expect(err.requirement).toBe('openshell.policy.filesystem.readWrite');
  });

  it('refuses landlock compatibility other than hard_requirement', () => {
    const value = baseline();
    (value.landlock as { compatibility: string }).compatibility = 'best_effort';
    const err = refusal(value);
    expect(err.requirement).toBe('openshell.policy.landlock.compatibility');
  });

  it('refuses a read-write path the platform does not grant', () => {
    const value = baseline();
    value.filesystem.readWrite.push('/etc');
    const err = refusal(value);
    expect(err.requirement).toBe('openshell.policy.filesystem.readWrite');
    expect(err.message).toContain('may not add');
  });

  it('refuses a non-empty networkPolicies map', () => {
    const value = baseline();
    value.networkPolicies = {
      'example-rule': {},
    } as unknown as OfferingOpenShellPolicy['networkPolicies'];
    const err = refusal(value);
    expect(err.requirement).toBe('openshell.policy.networkPolicies');
  });
});
