import { HARNESS_NAMES, HARNESS_STATE_DIRS } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import { composePolicy } from '../policy.js';

// The S2 candidate.yaml (docs/project/spikes/S2-filesystem-policy-viability.md:54-71)
// translated to the proto's camelCase, plus the backend deltas:
// `.config` on readOnly and the per-harness state dirs on readWrite,
// and `/dev/pts` (S3 re-run 2026-10-13: tmux posix_openpt).
const S2_BASELINE_READONLY = [
  '/bin',
  '/usr',
  '/lib',
  '/proc',
  '/dev/urandom',
  '/etc',
  '/var/log',
];
const S2_BASELINE_READWRITE = ['/tmp', '/dev/null', '/dev/pts'];

describe('composePolicy', () => {
  it('happy path — deep-equals the full S2 policy shape', () => {
    const result = composePolicy('myrepo', ['/sandbox/.claude']);

    expect(result).toEqual({
      version: 1,
      filesystem: {
        readOnly: [...S2_BASELINE_READONLY, '/sandbox/repos/.config'],
        readWrite: ['/sandbox/repos/myrepo', '/sandbox/.claude', ...S2_BASELINE_READWRITE],
      },
      landlock: { compatibility: 'hard_requirement' },
    });
    expect('includeWorkdir' in result.filesystem).toBe(false);
    expect(Object.keys(result.filesystem).sort()).toEqual(['readOnly', 'readWrite']);
  });

  it('siblings denied — neither list grants the PVC root or another repo', () => {
    const { readOnly, readWrite } = composePolicy('repo-a', []).filesystem;

    for (const path of [...readOnly, ...readWrite]) {
      expect(path).not.toBe('/sandbox/repos');
      expect(path).not.toBe('/sandbox/repos/repo-b');
    }
  });

  it('.config read-only — present exactly once, never writable', () => {
    const { readOnly, readWrite } = composePolicy('myrepo', []).filesystem;

    expect(readOnly.filter((p) => p === '/sandbox/repos/.config')).toHaveLength(1);
    expect(readWrite).not.toContain('/sandbox/repos/.config');
  });

  it('state dirs — each input once; empty input still yields pinned repo + baseline', () => {
    for (const harness of HARNESS_NAMES) {
      const readWrite = composePolicy('myrepo', HARNESS_STATE_DIRS[harness]).filesystem.readWrite;
      for (const dir of HARNESS_STATE_DIRS[harness]) {
        expect(readWrite.filter((p) => p === dir)).toHaveLength(1);
      }
    }
    expect(composePolicy('myrepo', []).filesystem.readWrite).toEqual([
      '/sandbox/repos/myrepo',
      ...S2_BASELINE_READWRITE,
    ]);
  });

  it('edge — duplicates dedupe, invariants hold on the output', () => {
    const { readOnly, readWrite } = composePolicy(
      'myrepo',
      ['/sandbox/.claude', '/sandbox/.claude', '/tmp'],
    ).filesystem;

    expect(readWrite.filter((p) => p === '/sandbox/.claude')).toHaveLength(1);
    expect(readWrite.filter((p) => p === '/tmp')).toHaveLength(1);

    for (const path of [...readOnly, ...readWrite]) {
      expect(path).toMatch(/^\//);
      expect(path.split('/')).not.toContain('..');
    }
    expect(readWrite).not.toContain('/');
    expect(readOnly.length + readWrite.length).toBeLessThanOrEqual(256);
    const total = [...readOnly, ...readWrite];
    expect(total).toHaveLength(new Set(total).size);
  });

  it('failure — throws on relative state dirs and a malformed repo name', () => {
    expect(() => composePolicy('myrepo', ['.claude'])).toThrow();
    expect(() => composePolicy('myrepo', ['sandbox/.claude'])).toThrow();
    expect(() => composePolicy('../evil', [])).toThrow();
  });
});
