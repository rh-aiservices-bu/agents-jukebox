// #93 — pure tests for `policy/override.ts`: the PUT boundary's parse/
// validate/serialize (proto camelCase dialect per OQ2, fs/landlock/process
// only per OQ1, the S2 schema constraints). Exemplar: `policy-network.test.ts`
// (flat describe, happy/edge/failure).
import { describe, expect, it } from 'vitest';

import { composeAgentPolicy } from '../policy/filesystem.js';
import {
  MAX_OVERRIDE_PATHS,
  overrideToAgentPolicy,
  type PolicyOverride,
  parsePolicyOverrideYaml,
  serializeComposedPolicyYaml,
  serializeOverrideYaml,
} from '../policy/override.js';

const VALID: PolicyOverride = {
  version: 1,
  filesystem: {
    includeWorkdir: false,
    readOnly: ['/bin', '/etc'],
    readWrite: ['/sandbox', '/tmp'],
  },
  landlock: { compatibility: 'hard_requirement' },
};

describe('parsePolicyOverrideYaml', () => {
  it('happy — a valid fs/landlock YAML parses to the proto shape', () => {
    const text = [
      'version: 1',
      'filesystem:',
      '  includeWorkdir: false',
      '  readOnly:',
      '    - /bin',
      '  readWrite:',
      '    - /sandbox',
      'landlock:',
      '  compatibility: hard_requirement',
    ].join('\n');
    const result = parsePolicyOverrideYaml(text);
    expect(result).toEqual({
      ok: true,
      value: {
        version: 1,
        filesystem: { includeWorkdir: false, readOnly: ['/bin'], readWrite: ['/sandbox'] },
        landlock: { compatibility: 'hard_requirement' },
      },
    });
  });

  it('happy — an optional process block parses', () => {
    const result = parsePolicyOverrideYaml(
      [
        'version: 1',
        'filesystem:',
        '  includeWorkdir: false',
        '  readOnly: []',
        '  readWrite: [/sandbox]',
        'landlock:',
        '  compatibility: hard_requirement',
        'process:',
        '  runAsUser: worker',
        '  runAsGroup: worker',
      ].join('\n'),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.process).toEqual({ runAsUser: 'worker', runAsGroup: 'worker' });
    }
  });

  it('round-trip — parse(serialize(x)) ≡ x (OQ2 losslessness)', () => {
    const parsed = parsePolicyOverrideYaml(serializeOverrideYaml(VALID));
    expect(parsed).toEqual({ ok: true, value: VALID });
  });

  it('failure — a relative path', () => {
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({
        ...VALID,
        filesystem: { ...VALID.filesystem, readWrite: ['sandbox/rel'] },
      }),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'filesystem.readWrite paths must be absolute (S2 schema): got a relative entry',
    });
  });

  it('failure — a .. segment', () => {
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({
        ...VALID,
        filesystem: { ...VALID.filesystem, readOnly: ['/etc/../bin'] },
      }),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'filesystem.readOnly paths must not contain a .. segment (S2 schema)',
    });
  });

  it('failure — read_write contains /', () => {
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({
        ...VALID,
        filesystem: { ...VALID.filesystem, readWrite: ['/'] },
      }),
    );
    expect(result).toEqual({
      ok: false,
      reason:
        'filesystem.readWrite must not contain / (S2 schema forbids granting the filesystem root)',
    });
  });

  it(`failure — more than ${MAX_OVERRIDE_PATHS} paths`, () => {
    const many = Array.from({ length: MAX_OVERRIDE_PATHS + 1 }, (_, i) => `/p${i}`);
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({
        ...VALID,
        filesystem: { includeWorkdir: false, readOnly: many, readWrite: [] },
      }),
    );
    expect(result).toEqual({
      ok: false,
      reason: `the override exceeds ${MAX_OVERRIDE_PATHS} total paths (S2 schema)`,
    });
  });

  it('failure — a duplicate path across both lists', () => {
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({
        ...VALID,
        filesystem: { includeWorkdir: false, readOnly: ['/tmp'], readWrite: ['/tmp'] },
      }),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'the override contains duplicate paths (S2 schema)',
    });
  });

  it('failure — an unknown field', () => {
    const result = parsePolicyOverrideYaml(
      [
        'version: 1',
        'sneaky: true',
        'filesystem: {includeWorkdir: false, readOnly: [], readWrite: []}',
        'landlock: {compatibility: hard_requirement}',
      ].join('\n'),
    );
    expect(result).toEqual({
      ok: false,
      reason:
        'the override accepts only version, filesystem, landlock and process fields (unknown field present)',
    });
  });

  it('failure — a network_policies section is refused by name (OQ1)', () => {
    const result = parsePolicyOverrideYaml(
      [
        'version: 1',
        'filesystem: {includeWorkdir: false, readOnly: [], readWrite: [/sandbox]}',
        'landlock: {compatibility: hard_requirement}',
        'network_policies: {}',
      ].join('\n'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('network_policies');
      expect(result.reason).toContain('ceiling');
    }
  });

  it('failure — malformed YAML returns the fixed reason, never the parser text', () => {
    const result = parsePolicyOverrideYaml('version: 1\nfilesystem: [unclosed');
    expect(result).toEqual({ ok: false, reason: 'the override is not valid YAML' });
  });

  it('failure — a non-object document', () => {
    expect(parsePolicyOverrideYaml('- a\n- b')).toEqual({
      ok: false,
      reason: 'the override must be a YAML mapping',
    });
  });

  it('failure — version must be 1', () => {
    const result = parsePolicyOverrideYaml(serializeOverrideYaml({ ...VALID, version: 2 }));
    expect(result).toEqual({ ok: false, reason: 'version must be 1' });
  });

  it('failure — best_effort compatibility is refused (the fail-closed default)', () => {
    const result = parsePolicyOverrideYaml(
      serializeOverrideYaml({ ...VALID, landlock: { compatibility: 'best_effort' } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('hard_requirement');
    }
  });

  it('failure — a non-boolean includeWorkdir', () => {
    const result = parsePolicyOverrideYaml(
      [
        'version: 1',
        'filesystem: {includeWorkdir: "yes", readOnly: [], readWrite: []}',
        'landlock: {compatibility: hard_requirement}',
      ].join('\n'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'filesystem.includeWorkdir must be a boolean',
    });
  });
});

describe('serializeComposedPolicyYaml / overrideToAgentPolicy', () => {
  it('the composed policy renders the fs block camelCase plus the network map', () => {
    const composed = composeAgentPolicy({});
    const yaml = serializeComposedPolicyYaml({
      ...composed,
      networkPolicies: {
        'agent-allow': {
          name: 'agent-allow',
          endpoints: [{ host: 'github.com', port: 443, protocol: '', enforcement: 1 }],
          binaries: [{ path: '/usr/bin/curl' }],
        },
      },
    });
    expect(yaml).toContain('includeWorkdir: false');
    expect(yaml).toContain('readWrite');
  });

  it('round-trip of the composer default through the override lens keeps fs/landlock', () => {
    const composed = composeAgentPolicy({});
    const lifted = overrideToAgentPolicy({
      version: composed.version,
      filesystem: {
        includeWorkdir: false,
        readOnly: [...composed.filesystem.readOnly],
        readWrite: [...composed.filesystem.readWrite],
      },
      landlock: { compatibility: composed.landlock.compatibility },
    });
    expect(lifted.filesystem).toEqual(composed.filesystem);
    expect(lifted.landlock).toEqual(composed.landlock);
    expect(lifted.networkPolicies).toEqual({});
  });
});
