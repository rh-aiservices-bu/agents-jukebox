// #368 (M33 25.5) — the session host's skill installer.
//
// Exercises the installer directly (no harness): atomic landing under the
// adapter's skill directory, read-only modes, no-overwrite of an unmarked
// directory, a repeated install as a no-op, and an entry that tries to escape
// its skill directory refused.

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  SKILL_CEILING_LIMITS,
  SKILL_DEFAULT_LIMITS,
  SKILL_MARKER,
  SkillInstaller,
} from '../skills.js';

const INSTALL = 'install-1';
const SKILL = 'demo';
const REVISION = 'b60085d2d3c5455499b1a3462e0bac480f6479b6';

function command(
  overrides: Partial<{
    path: string;
    data: string;
    chunkIndex: number;
    chunks: number;
    done: boolean;
    installId: string;
    skillId: string;
    revision: string;
    limits: { maxBytes: number; maxFiles: number; maxDepth: number };
  }> = {},
) {
  return {
    kind: 'install_skills' as const,
    installId: overrides.installId ?? INSTALL,
    skillId: overrides.skillId ?? SKILL,
    revision: overrides.revision ?? REVISION,
    chunkIndex: overrides.chunkIndex ?? 0,
    chunks: overrides.chunks ?? 1,
    done: overrides.done ?? true,
    ...(overrides.limits === undefined ? {} : { limits: overrides.limits }),
    entry: {
      path: overrides.path ?? 'SKILL.md',
      mode: 0o644,
      bytesBase64: Buffer.from(overrides.data ?? '---\nname: demo\n').toString('base64'),
    },
  };
}

const roots: string[] = [];
function root(): string {
  const directory = mkdtempSync(join(tmpdir(), 'jukebox-skills-'));
  roots.push(directory);
  return directory;
}

function makeWritable(directory: string): void {
  chmodSync(directory, 0o755);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      makeWritable(join(directory, entry.name));
    }
  }
}

afterEach(() => {
  for (const directory of roots.splice(0)) {
    makeWritable(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('SkillInstaller (#368)', () => {
  it('lands files under the skill directory, read-only, with a revision marker', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });

    const result = await installer.handle(command());

    expect(result).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
    const marker = JSON.parse(readFileSync(join(directory, SKILL, SKILL_MARKER), 'utf8')) as {
      id: string;
      revision: string;
    };
    expect(marker).toEqual({ id: SKILL, revision: REVISION });
    expect(statSync(join(directory, SKILL, 'SKILL.md')).mode & 0o777).toBe(0o444);
    expect(statSync(join(directory, SKILL)).mode & 0o777).toBe(0o555);
  });

  it('assembles a chunked file in order', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });

    expect(
      await installer.handle(command({ data: 'first', chunks: 2, chunkIndex: 0, done: false })),
    ).toEqual({ status: 'pending' });
    expect(
      await installer.handle(command({ data: 'second', chunks: 2, chunkIndex: 1, done: true })),
    ).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('firstsecond');
  });

  it('is a no-op for the same revision and never re-sends the body', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    await installer.handle(command());

    const repeated = await new SkillInstaller(directory, { home: tmpdir() }).handle(
      command({ installId: 'install-2', data: 'different' }),
    );

    expect(repeated).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
    // The discovery path is a symlink into the versioned store.
    expect(lstatSync(join(directory, SKILL)).isSymbolicLink()).toBe(true);
  });

  it('refuses to overwrite a directory it did not install', async () => {
    const directory = root();
    mkdirSync(join(directory, SKILL), { recursive: true });
    writeFileSync(join(directory, SKILL, 'SKILL.md'), 'agent-owned');
    const installer = new SkillInstaller(directory, { home: tmpdir() });

    const result = await installer.handle(command());

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('agent-owned');
  });

  it('leaves nothing behind when an entry escapes the skill directory', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    const result = await installer.handle(command({ path: '../escape.md' }));

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readdirSync(directory)).toEqual([]);
  });

  it('leaves nothing behind when a chunk is missing', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    await installer.handle(command({ chunks: 3, chunkIndex: 0, done: false }));

    const result = await installer.handle(command({ chunks: 3, chunkIndex: 2, done: true }));

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readdirSync(directory)).toEqual([]);
  });

  it('replaces a marked directory whose revision differs', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    await installer.handle(command());

    const nextRevision = 'c'.repeat(40);
    const result = await installer.handle(
      command({
        installId: 'install-2',
        revision: nextRevision,
        data: '---\nname: demo\nversion: 2\n',
      }),
    );

    expect(result).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: demo\nversion: 2\n',
    );
    const marker = JSON.parse(readFileSync(join(directory, SKILL, SKILL_MARKER), 'utf8')) as {
      revision: string;
    };
    expect(marker.revision).toBe(nextRevision);
    // One atomic symlink swap: the discovery path resolves to the new version
    // and the old version directory is gone.
    expect(lstatSync(join(directory, SKILL)).isSymbolicLink()).toBe(true);
    const resolved = realpathSync(join(directory, SKILL));
    expect(resolved.endsWith(`${SKILL}/${nextRevision}`)).toBe(true);
    expect(readdirSync(join(directory, '.jukebox', SKILL))).toEqual([nextRevision]);
    // The matching old leaf was cleaned up.
    expect(() => lstatSync(join(directory, '.jukebox', SKILL, REVISION))).toThrow();
    expect(readdirSync(directory).filter((name) => name.startsWith('.link-'))).toEqual([]);
  });

  it('keeps the discovery path present at the swap instant (one atomic rename)', async () => {
    const directory = root();
    await new SkillInstaller(directory, { home: tmpdir() }).handle(command());
    const final = join(directory, SKILL);
    const nextRevision = 'c'.repeat(40);
    let presentAtSwap = false;
    const swapping = new SkillInstaller(directory, {
      home: tmpdir(),
      hooks: {
        beforeSwap: () => {
          // Called immediately before the ONE rename that swaps the symlink:
          // the discovery path and the old content are still there.
          presentAtSwap = lstatSync(final).isSymbolicLink();
          expect(readFileSync(join(final, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
        },
      },
    });

    const result = await swapping.handle(
      command({ installId: 'install-swap', revision: nextRevision, data: '---\nv: 2\n' }),
    );

    expect(presentAtSwap).toBe(true);
    expect(result).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(final, 'SKILL.md'), 'utf8')).toBe('---\nv: 2\n');
  });

  it('refuses a foreign symlink at the managed `.jukebox/<id>` path', async () => {
    const home = root();
    const skillRoot = join(home, 'skills');
    mkdirSync(skillRoot);
    const outside = root();
    mkdirSync(join(skillRoot, '.jukebox'));
    symlinkSync(outside, join(skillRoot, '.jukebox', SKILL));
    const installer = new SkillInstaller(skillRoot, { home });

    const result = await installer.handle(command());

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(skillRoot, '.jukebox', SKILL)).isSymbolicLink()).toBe(true);
  });

  it('refuses an ordinary file at a version leaf and leaves it untouched', async () => {
    const home = root();
    const skillRoot = join(home, 'skills');
    mkdirSync(join(skillRoot, '.jukebox', SKILL), { recursive: true });
    const leaf = join(skillRoot, '.jukebox', SKILL, REVISION);
    writeFileSync(leaf, 'not ours');
    const installer = new SkillInstaller(skillRoot, { home });

    expect(await installer.handle(command())).toEqual({
      status: 'installed',
      ok: false,
      code: 'invalid_entry',
    });
    expect(readFileSync(leaf, 'utf8')).toBe('not ours');
  });

  it('refuses an unmarked directory at a version leaf and leaves it untouched', async () => {
    const home = root();
    const skillRoot = join(home, 'skills');
    mkdirSync(join(skillRoot, '.jukebox', SKILL, REVISION), { recursive: true });
    const leaf = join(skillRoot, '.jukebox', SKILL, REVISION);
    writeFileSync(join(leaf, 'keep.txt'), 'keep');
    const installer = new SkillInstaller(skillRoot, { home });

    expect(await installer.handle(command())).toEqual({
      status: 'installed',
      ok: false,
      code: 'invalid_entry',
    });
    expect(readFileSync(join(leaf, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('no-ops the same revision through a root link inside the home', async () => {
    const home = root();
    const real = join(home, 'real-skills');
    mkdirSync(real);
    symlinkSync(real, join(home, 'skills'));
    const rootPath = join(home, 'skills');
    await new SkillInstaller(rootPath, { home }).handle(command());

    const repeated = await new SkillInstaller(rootPath, { home }).handle(
      command({ installId: 'install-link-2' }),
    );

    expect(repeated).toEqual({ status: 'installed', ok: true });
  });

  it('refuses the same-revision no-op when the root link now escapes the home', async () => {
    const installedHome = root();
    const real = join(installedHome, 'real-skills');
    mkdirSync(real);
    await new SkillInstaller(real, { home: installedHome }).handle(command());

    const agentHome = root();
    symlinkSync(real, join(agentHome, 'skills'));
    const escaped = await new SkillInstaller(join(agentHome, 'skills'), {
      home: agentHome,
    }).handle(command({ installId: 'install-escaped' }));

    expect(escaped).toEqual({ status: 'installed', ok: false, code: 'unsupported' });
  });

  it('refuses a skill root that is a link outside the agent home', async () => {
    const home = root();
    const outside = root();
    symlinkSync(outside, join(home, 'skills'));
    const installer = new SkillInstaller(join(home, 'skills'), { home });

    expect(await installer.handle(command())).toEqual({
      status: 'installed',
      ok: false,
      code: 'unsupported',
    });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('accepts a skill root that is a link inside the agent home', async () => {
    const home = root();
    const real = join(home, 'real-skills');
    mkdirSync(real);
    symlinkSync(real, join(home, 'skills'));
    const installer = new SkillInstaller(join(home, 'skills'), { home });

    expect(await installer.handle(command())).toEqual({ status: 'installed', ok: true });
    expect(readFileSync(join(real, SKILL, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
  });

  it('leaves a leaf untouched when its marker names another revision', async () => {
    const directory = root();
    await new SkillInstaller(directory, { home: tmpdir() }).handle(command());
    const leaf = realpathSync(join(directory, SKILL));
    const otherRevision = 'f'.repeat(40);
    const markerPath = join(leaf, SKILL_MARKER);
    chmodSync(markerPath, 0o644);
    writeFileSync(markerPath, JSON.stringify({ id: SKILL, revision: otherRevision }));
    const installer = new SkillInstaller(directory, { home: tmpdir() });

    // The discovery link's target marker disagrees with the leaf's own name.
    expect(await installer.handle(command({ installId: 'install-mismatch-1' }))).toEqual({
      status: 'installed',
      ok: false,
      code: 'invalid_entry',
    });
    // Nor may the pin alone rebuild a path: installing the marker's revision
    // is refused as well, and the leaf is never deleted or rewritten.
    expect(
      await installer.handle(
        command({ installId: 'install-mismatch-2', revision: otherRevision, data: 'next' }),
      ),
    ).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });

    expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({
      id: SKILL,
      revision: otherRevision,
    });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
    expect(realpathSync(join(directory, SKILL))).toBe(leaf);
  });

  it('refuses a pre-existing symlink it does not own, leaving its target untouched', async () => {
    const directory = root();
    const outside = root();
    writeFileSync(join(outside, 'SKILL.md'), 'outside');
    symlinkSync(outside, join(directory, SKILL));
    const installer = new SkillInstaller(directory, { home: tmpdir() });

    const result = await installer.handle(command());

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readFileSync(join(outside, 'SKILL.md'), 'utf8')).toBe('outside');
    expect(lstatSync(join(directory, SKILL)).isSymbolicLink()).toBe(true);
  });

  it("enforces the console's sent limits and names the bound", async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    const result = await installer.handle(
      command({ data: '12345', limits: { ...SKILL_DEFAULT_LIMITS, maxBytes: 4 } }),
    );

    expect(result).toEqual({
      status: 'installed',
      ok: false,
      code: 'limit_exceeded',
      bound: 'bytes',
    });

    const files = await new SkillInstaller(root(), { home: tmpdir() }).handle(
      command({
        data: 'x',
        limits: { ...SKILL_DEFAULT_LIMITS, maxFiles: 0 },
      }),
    );
    expect(files).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
  });

  it('refuses a sent limit above the compiled ceiling, naming the bound', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    const result = await installer.handle(
      command({
        limits: { ...SKILL_DEFAULT_LIMITS, maxBytes: SKILL_CEILING_LIMITS.maxBytes + 1 },
      }),
    );

    expect(result).toEqual({
      status: 'installed',
      ok: false,
      code: 'limit_exceeded',
      bound: 'bytes',
    });
    expect(readdirSync(directory)).toEqual([]);
  });

  it('refuses a skill id or revision that the catalog patterns do not allow', async () => {
    for (const overrides of [{ skillId: '../escape' }, { skillId: 'Upper' }, { revision: 'abc' }]) {
      const directory = root();
      const installer = new SkillInstaller(directory, { home: tmpdir() });
      expect(await installer.handle(command(overrides))).toEqual({
        status: 'installed',
        ok: false,
        code: 'invalid_entry',
      });
    }
  });

  it('refuses a skill directory that escapes the agent home', async () => {
    const home = root();
    const outside = root();
    const installer = new SkillInstaller(outside, { home });

    expect(await installer.handle(command())).toEqual({
      status: 'installed',
      ok: false,
      code: 'unsupported',
    });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a marker whose revision is not the pinned 40-hex shape', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    await installer.handle(command());
    const versionDir = realpathSync(join(directory, SKILL));
    const markerPath = join(versionDir, SKILL_MARKER);
    chmodSync(markerPath, 0o644);
    writeFileSync(markerPath, JSON.stringify({ id: SKILL, revision: '../../escape' }));

    const result = await new SkillInstaller(directory, { home: tmpdir() }).handle(
      command({ installId: 'install-2', revision: 'e'.repeat(40), data: 'next' }),
    );

    expect(result).toEqual({ status: 'installed', ok: false, code: 'invalid_entry' });
    expect(readFileSync(join(directory, SKILL, 'SKILL.md'), 'utf8')).toBe('---\nname: demo\n');
  });

  it('requires string identities (numbers and arrays are refused)', async () => {
    const directory = root();
    const installer = new SkillInstaller(directory, { home: tmpdir() });
    for (const overrides of [
      { skillId: ['demo'] as unknown as string },
      { revision: 42 as unknown as string },
      { installId: {} as unknown as string },
    ]) {
      expect(await installer.handle(command(overrides))).toEqual({
        status: 'installed',
        ok: false,
        code: 'invalid_entry',
      });
    }
  });

  it('refuses an absolute path and a backslash path', async () => {
    for (const path of ['/etc/passwd', 'a\\b.md', 'a/../../b.md']) {
      const directory = root();
      const installer = new SkillInstaller(directory, { home: tmpdir() });
      expect(await installer.handle(command({ path }))).toEqual({
        status: 'installed',
        ok: false,
        code: 'invalid_entry',
      });
    }
  });
});
