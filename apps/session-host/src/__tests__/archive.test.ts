// #381 — the archive codec and the file service's archive transfers. The
// reader is the security boundary: every link/extension entry, an absolute
// name, `..` and an oversized body are refused, and nothing is written
// outside the target. The exporter's output is a real ustar (GNU tar reads
// it) and a byte-level round-trip proves the pair.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SESSION_FILE_CHUNK_BYTES, type SessionFrame } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { ArchiveError, planArchive, readTar, tarChunks } from '../archive.js';
import { FileService } from '../files.js';
import { captureLogs, delay } from './helpers.js';

const BLOCK = 512;

function tarHeader(name: string, typeflag: string, size: number): Buffer {
  const block = Buffer.alloc(BLOCK, 0);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100, 8, 'ascii');
  block.write('0000000\0', 108, 8, 'ascii');
  block.write('0000000\0', 116, 8, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  block.write('00000000000\0', 136, 12, 'ascii');
  block.fill(0x20, 148, 156);
  block.write(typeflag, 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

function tarWith(entries: Array<{ name: string; type?: string; data?: string }>): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '', 'utf8');
    parts.push(tarHeader(entry.name, entry.type ?? '0', data.length));
    if (data.length > 0) {
      parts.push(data);
      const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
      if (padding > 0) parts.push(Buffer.alloc(padding));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function collect(entries: ReturnType<typeof planArchive>, root: string): Buffer {
  const parts: Buffer[] = [];
  for (const chunk of tarChunks(root, entries.entries, 4096)) {
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function sourceTree(): {
  root: string;
  cleanup(): void;
} {
  const root = mkdtempSync(join(tmpdir(), 'jukebox-archive-src-'));
  mkdirSync(join(root, 'memories'));
  mkdirSync(join(root, 'skills', 'mine'), { recursive: true });
  writeFileSync(join(root, 'SOUL.md'), 'soul');
  writeFileSync(join(root, 'memories', 'note.md'), 'a saved thought');
  writeFileSync(join(root, 'skills', 'mine', 'SKILL.md'), 'skill');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface ImportFixture {
  home: string;
  frames: SessionFrame[];
  service: FileService;
  cleanup(): void;
}

function importFixture(options?: {
  rename?: (oldPath: string, newPath: string) => void;
}): ImportFixture {
  const home = mkdtempSync(join(tmpdir(), 'jukebox-archive-home-'));
  const frames: SessionFrame[] = [];
  const service = new FileService({
    home,
    send: async (frame) => {
      frames.push(frame);
      return true;
    },
    emitFile: () => undefined,
    log: captureLogs().log,
    ...(options?.rename === undefined ? {} : { rename: options.rename }),
  });
  return {
    home,
    frames,
    service,
    cleanup: () => {
      service.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(5);
  }
  throw new Error('timed out waiting for the condition');
}

async function runImport(
  fixture: ImportFixture,
  dir: string,
  body: Buffer,
  limits?: { maxBytes: number },
): Promise<Extract<SessionFrame, { type: 'file_import_result' }>> {
  const transferId = `import-${fixture.frames.length}`;
  fixture.service.handleFrame({
    type: 'file_import_begin',
    transferId,
    dir,
    bytes: body.length,
    limits: limits ?? { maxBytes: 1024 * 1024 },
  });
  await until(() =>
    fixture.frames.some((frame) => frame.type === 'file_result' && frame.transferId === transferId),
  );
  for (let offset = 0, index = 0; offset < body.length; offset += 65_536, index += 1) {
    fixture.service.handleFrame({
      type: 'file_chunk',
      transferId,
      chunkIndex: index,
      data: body.subarray(offset, Math.min(offset + 65_536, body.length)).toString('base64'),
    });
  }
  const digest = createHash('sha256').update(body).digest('hex');
  fixture.service.handleFrame({ type: 'file_put_end', transferId, sha256: digest });
  await until(() =>
    fixture.frames.some(
      (frame) => frame.type === 'file_import_result' && frame.transferId === transferId,
    ),
  );
  const result = fixture.frames.find(
    (frame): frame is Extract<SessionFrame, { type: 'file_import_result' }> =>
      frame.type === 'file_import_result' && frame.transferId === transferId,
  );
  if (result === undefined) throw new Error('no import result');
  return result;
}

describe('archive codec', () => {
  it('exports a nested tree as ustar that GNU tar lists and readTar round-trips', () => {
    const source = sourceTree();
    try {
      const plan = planArchive(source.root, { maxBytes: 1024 * 1024 });
      expect(plan.entries.map((entry) => entry.relPath).sort()).toEqual([
        'SOUL.md',
        'memories',
        'memories/note.md',
        'skills',
        'skills/mine',
        'skills/mine/SKILL.md',
      ]);
      const tar = collect(plan, source.root);
      expect(tar.length).toBe(plan.bytes);
      expect(tar.length % BLOCK).toBe(0);

      const file = join(source.root, '..', `archive-${process.pid}.tar`);
      writeFileSync(file, tar);
      const listed = execFileSync('tar', ['-tf', file], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .sort();
      rmSync(file, { force: true });
      expect(listed).toEqual(plan.entries.map((entry) => entry.relPath).sort());

      const parsed = readTar(tar, { maxBytes: 1024 * 1024 });
      const note = parsed.find((entry) => entry.relPath === 'memories/note.md');
      expect(note?.kind).toBe('file');
      expect(note?.data?.toString('utf8')).toBe('a saved thought');
      expect(parsed.find((entry) => entry.relPath === 'skills')?.kind).toBe('dir');
    } finally {
      source.cleanup();
    }
  });

  it('refuses to export a tree containing a symlink', () => {
    const source = sourceTree();
    try {
      symlinkSync('/etc/passwd', join(source.root, 'leak'));
      expect(() => planArchive(source.root, { maxBytes: 1024 * 1024 })).toThrow(ArchiveError);
    } finally {
      source.cleanup();
    }
  });

  it('refuses a tree larger than the byte cap', () => {
    const source = sourceTree();
    try {
      expect(() => planArchive(source.root, { maxBytes: 600 })).toThrow(ArchiveError);
    } finally {
      source.cleanup();
    }
  });

  it('refuses ../, an absolute name, a symlink entry, a hardlink entry, a GNU longname, a duplicate and an oversized body', () => {
    const limits = { maxBytes: 4096 };
    expect(() => readTar(tarWith([{ name: '../escape', data: 'x' }]), limits)).toThrow(
      ArchiveError,
    );
    expect(() => readTar(tarWith([{ name: '/tmp/escape', data: 'x' }]), limits)).toThrow(
      ArchiveError,
    );
    expect(() => readTar(tarWith([{ name: 'link', type: '2', data: '' }]), limits)).toThrow(
      ArchiveError,
    );
    expect(() => readTar(tarWith([{ name: 'hard', type: '1', data: '' }]), limits)).toThrow(
      ArchiveError,
    );
    expect(() =>
      readTar(tarWith([{ name: '././@LongLink', type: 'L', data: 'x' }]), limits),
    ).toThrow(ArchiveError);
    expect(() =>
      readTar(
        tarWith([
          { name: 'same', data: 'a' },
          { name: 'same', data: 'b' },
        ]),
        limits,
      ),
    ).toThrow(ArchiveError);
    expect(() => readTar(tarWith([{ name: 'big', data: 'x'.repeat(5_000) }]), limits)).toThrow(
      ArchiveError,
    );
  });

  it('refuses a truncated body and a bad checksum', () => {
    const good = tarWith([{ name: 'a', data: 'hello' }]);
    expect(() => readTar(good.subarray(0, BLOCK), { maxBytes: 4096 })).toThrow(ArchiveError);
    const corrupt = Buffer.from(good);
    corrupt[0] = 0x7a;
    expect(() => readTar(corrupt, { maxBytes: 4096 })).toThrow(ArchiveError);
  });
});

describe('FileService archives', () => {
  it('imports a valid archive into the chosen directory and removes the temp tree', async () => {
    const source = sourceTree();
    const fixture = importFixture();
    try {
      const tar = collect(planArchive(source.root, { maxBytes: 1024 * 1024 }), source.root);
      const result = await runImport(fixture, 'restore', tar);
      expect(result.ok).toBe(true);
      expect(result.entries).toBe(6);
      expect(readFileSync(join(fixture.home, 'restore', 'memories', 'note.md'), 'utf8')).toBe(
        'a saved thought',
      );
      expect(existsSync(join(fixture.home, 'restore', '.jukebox-upload-import-'))).toBe(false);
      const leftovers = execFileSync(
        'find',
        [join(fixture.home, 'restore'), '-name', '.jukebox-upload-*'],
        {
          encoding: 'utf8',
        },
      ).trim();
      expect(leftovers).toBe('');
    } finally {
      fixture.cleanup();
      source.cleanup();
    }
  });

  it('refuses ../ and an absolute entry and writes nothing outside the target', async () => {
    const fixture = importFixture();
    const outside = join(process.cwd(), `escaped-${process.pid}.txt`);
    try {
      const traversal = await runImport(
        fixture,
        'restore',
        tarWith([{ name: '../escape.txt', data: 'x' }]),
      );
      expect(traversal).toMatchObject({ ok: false, code: 'invalid_path' });
      const absolute = await runImport(
        fixture,
        'restore',
        tarWith([{ name: `/tmp/absolute-${process.pid}.txt`, data: 'x' }]),
      );
      expect(absolute).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(existsSync(join(fixture.home, 'escape.txt'))).toBe(false);
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(`/tmp/absolute-${process.pid}.txt`)).toBe(false);
    } finally {
      fixture.cleanup();
      rmSync(outside, { force: true });
    }
  });

  it('refuses a symlink entry and leaves the target untouched', async () => {
    const fixture = importFixture();
    try {
      const result = await runImport(
        fixture,
        'restore',
        tarWith([{ name: 'link', type: '2', data: '/etc/passwd' }]),
      );
      expect(result).toMatchObject({ ok: false, code: 'invalid_path' });
      // The tar is validated before anything is created: no target directory.
      expect(existsSync(join(fixture.home, 'restore'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('refuses .git, .gitignore and the managed-skill marker tree, writing nothing', async () => {
    const fixture = importFixture();
    try {
      for (const name of ['.git/config', '.gitignore', 'skills/.jukebox/x']) {
        const result = await runImport(fixture, 'restore', tarWith([{ name, data: 'x' }]));
        expect(result, name).toMatchObject({ ok: false, code: 'invalid_path' });
        expect(existsSync(join(fixture.home, 'restore', ...name.split('/'))), name).toBe(false);
      }
      // Every refusal happened before the destination directory existed.
      expect(existsSync(join(fixture.home, 'restore'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('refuses a late collision before renaming anything and leaves the target byte-identical', async () => {
    const fixture = importFixture();
    try {
      mkdirSync(join(fixture.home, 'restore', 'zzz'), { recursive: true });
      writeFileSync(join(fixture.home, 'restore', 'zzz', 'keep.txt'), 'keep');
      writeFileSync(join(fixture.home, 'restore', 'aaa.txt'), 'original');
      const result = await runImport(
        fixture,
        'restore',
        tarWith([
          // The valid entry plans first; the type collision comes last.
          { name: 'bbb.txt', data: 'new' },
          { name: 'aaa.txt', data: 'replacement' },
          { name: 'zzz', data: 'file-over-directory' },
        ]),
      );
      expect(result).toMatchObject({ ok: false, code: 'invalid_path' });
      // Nothing from the archive was applied: the target is byte-identical.
      expect(readFileSync(join(fixture.home, 'restore', 'aaa.txt'), 'utf8')).toBe('original');
      expect(existsSync(join(fixture.home, 'restore', 'bbb.txt'))).toBe(false);
      expect(readFileSync(join(fixture.home, 'restore', 'zzz', 'keep.txt'), 'utf8')).toBe('keep');
      const leftovers = execFileSync(
        'find',
        [join(fixture.home, 'restore'), '-name', '.jukebox-upload-*'],
        { encoding: 'utf8' },
      ).trim();
      expect(leftovers).toBe('');
    } finally {
      fixture.cleanup();
    }
  });

  it('exports a 1 MiB file in frames at or below the cap whose reassembly hashes the source', async () => {
    const fixture = importFixture();
    try {
      const dir = join(fixture.home, 'work');
      mkdirSync(dir);
      const source = Buffer.alloc(1024 * 1024 + 123);
      for (let index = 0; index < source.length; index += 1) {
        source[index] = (index * 31 + 7) % 256;
      }
      const sourceHash = createHash('sha256').update(source).digest('hex');
      writeFileSync(join(dir, 'big.bin'), source);
      const transferId = 'big-export';
      fixture.service.handleFrame({
        type: 'file_export',
        transferId,
        dir: 'work',
        limits: { maxBytes: 4 * 1024 * 1024 },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_export_begin' && frame.transferId === transferId,
        ),
      );
      const begin = fixture.frames.find(
        (frame): frame is Extract<SessionFrame, { type: 'file_export_begin' }> =>
          frame.type === 'file_export_begin' && frame.transferId === transferId,
      );
      expect(begin?.ok).toBe(true);
      const chunks: Buffer[] = [];
      for (let acked = 0; acked < 200; acked += 1) {
        if (
          fixture.frames.some(
            (frame) => frame.type === 'file_end' && frame.transferId === transferId,
          )
        ) {
          break;
        }
        await until(() =>
          fixture.frames.some((frame) => frame.type === 'file_chunk' && frame.chunkIndex === acked),
        );
        const chunk = fixture.frames.find(
          (frame): frame is Extract<SessionFrame, { type: 'file_chunk' }> =>
            frame.type === 'file_chunk' &&
            frame.transferId === transferId &&
            frame.chunkIndex === acked,
        );
        if (chunk === undefined) throw new Error('missing chunk');
        const data = Buffer.from(chunk.data, 'base64');
        expect(data.length).toBeLessThanOrEqual(SESSION_FILE_CHUNK_BYTES);
        chunks.push(data);
        fixture.service.handleFrame({ type: 'file_chunk_ack', transferId, chunkIndex: acked });
        await delay(5);
      }
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_end' && frame.transferId === transferId,
        ),
      );
      const tar = Buffer.concat(chunks);
      expect(tar.length).toBe(begin?.bytes);
      const parsed = readTar(tar, { maxBytes: 4 * 1024 * 1024 });
      const big = parsed.find((entry) => entry.relPath === 'big.bin');
      expect(big?.bytes).toBe(source.length);
      expect(
        createHash('sha256')
          .update(big?.data ?? Buffer.alloc(0))
          .digest('hex'),
      ).toBe(sourceHash);
    } finally {
      fixture.cleanup();
    }
  });

  it('refuses a planned file replaced by a FIFO promptly instead of blocking the open', () => {
    const root = mkdtempSync(join(tmpdir(), 'jukebox-archive-fifo-'));
    try {
      writeFileSync(join(root, 'pipe'), 'was regular');
      const plan = planArchive(root, { maxBytes: 1024 * 1024 });
      rmSync(join(root, 'pipe'));
      execFileSync('mkfifo', [join(root, 'pipe')]);
      // The walk refuses a FIFO outright; the export must also refuse one that
      // appears after the plan, without a blocking open.
      expect(() => planArchive(root, { maxBytes: 1024 * 1024 })).toThrow(ArchiveError);
      const iterator = tarChunks(root, plan.entries, 4096);
      const started = Date.now();
      expect(() => iterator.next()).toThrow(ArchiveError);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a nested destination parent swapped for a symlink after planning, with no writes', async () => {
    let fixture: ImportFixture | undefined;
    let swapped = false;
    fixture = importFixture({
      rename: (oldPath, newPath) => {
        renameSync(oldPath, newPath);
        if (swapped || fixture === undefined) {
          return;
        }
        swapped = true;
        // After the first write the planned destination directory is moved
        // aside and replaced by a symlink: the next rename must not follow it.
        renameSync(join(fixture.home, 'restore', 'zz'), join(fixture.home, 'moved'));
        symlinkSync(join(fixture.home, 'outside'), join(fixture.home, 'restore', 'zz'));
      },
    });
    try {
      mkdirSync(join(fixture.home, 'restore', 'zz'), { recursive: true });
      mkdirSync(join(fixture.home, 'outside'));
      const result = await runImport(
        fixture,
        'restore',
        tarWith([
          { name: 'a.txt', data: 'A' },
          { name: 'zz/inside.txt', data: 'B' },
        ]),
      );
      expect(result).toMatchObject({ ok: false, code: 'invalid_path' });
      // The first write was rolled back; nothing landed through the symlink.
      expect(existsSync(join(fixture.home, 'restore', 'a.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'outside', 'inside.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'moved', 'inside.txt'))).toBe(false);
      const leftovers = execFileSync(
        'find',
        [join(fixture.home, 'restore'), '-name', '.jukebox-upload-*'],
        { encoding: 'utf8' },
      ).trim();
      expect(leftovers).toBe('');
    } finally {
      fixture.cleanup();
    }
  });

  it('rolls a late rename failure back in reverse: a replaced file is restored and the target is byte-identical', async () => {
    let renames = 0;
    const fixture = importFixture({
      rename: (oldPath, newPath) => {
        renames += 1;
        if (renames === 2) {
          throw new Error('injected rename failure');
        }
        renameSync(oldPath, newPath);
      },
    });
    try {
      mkdirSync(join(fixture.home, 'restore'), { recursive: true });
      writeFileSync(join(fixture.home, 'restore', 'keep.txt'), 'original');
      const result = await runImport(
        fixture,
        'restore',
        tarWith([
          { name: 'keep.txt', data: 'replacement' },
          { name: 'zzz.txt', data: 'new' },
        ]),
      );
      expect(result).toMatchObject({ ok: false, code: 'io' });
      // The first (replacing) rename was undone from its backup; the second
      // never happened. The target is byte-for-byte what it was.
      expect(readFileSync(join(fixture.home, 'restore', 'keep.txt'), 'utf8')).toBe('original');
      expect(existsSync(join(fixture.home, 'restore', 'zzz.txt'))).toBe(false);
      expect(
        execFileSync('ls', ['-A', join(fixture.home, 'restore')], { encoding: 'utf8' }).trim(),
      ).toBe('keep.txt');
      const leftovers = execFileSync(
        'find',
        [join(fixture.home, 'restore'), '-name', '.jukebox-upload-*'],
        { encoding: 'utf8' },
      ).trim();
      expect(leftovers).toBe('');
    } finally {
      fixture.cleanup();
    }
  });

  it('keeps a backup when its parent vanishes before the rollback and reports rollback_incomplete', async () => {
    let fixture: ImportFixture | undefined;
    let renames = 0;
    fixture = importFixture({
      rename: (oldPath, newPath) => {
        renames += 1;
        if (renames === 3) {
          throw new Error('injected rename failure');
        }
        renameSync(oldPath, newPath);
        if (renames === 1 && fixture !== undefined) {
          // The first replaced entry's parent disappears after its write and
          // before the rollback: reopening that name must not find a stand-in
          // directory, and the backup must survive the cleanup.
          renameSync(join(fixture.home, 'restore', 'aa'), join(fixture.home, 'restore', 'aa-gone'));
        }
      },
    });
    try {
      mkdirSync(join(fixture.home, 'restore', 'aa'), { recursive: true });
      mkdirSync(join(fixture.home, 'restore', 'zz'));
      writeFileSync(join(fixture.home, 'restore', 'aa', 'other.txt'), 'other-original');
      writeFileSync(join(fixture.home, 'restore', 'zz', 'keep.txt'), 'original');
      const result = await runImport(
        fixture,
        'restore',
        tarWith([
          { name: 'aa/other.txt', data: 'other-replacement' },
          { name: 'zz/keep.txt', data: 'replacement' },
          { name: 'zz/new.txt', data: 'new' },
        ]),
      );
      expect(result).toMatchObject({ ok: false, code: 'rollback_incomplete' });
      // The second replacement was still rolled back: one unreachable parent
      // does not abandon the remaining undo work.
      expect(readFileSync(join(fixture.home, 'restore', 'zz', 'keep.txt'), 'utf8')).toBe(
        'original',
      );
      expect(existsSync(join(fixture.home, 'restore', 'zz', 'new.txt'))).toBe(false);
      // The first entry's backup was left in place with its original content:
      // never deleted, because it could not be restored or verified.
      const backups = readdirSync(join(fixture.home, 'restore')).filter((name) =>
        name.startsWith('.jukebox-upload-backup-'),
      );
      expect(backups).toHaveLength(1);
      const backupEntries = readdirSync(join(fixture.home, 'restore', backups[0] as string));
      expect(backupEntries).toHaveLength(1);
      expect(
        readFileSync(
          join(fixture.home, 'restore', backups[0] as string, backupEntries[0] as string),
          'utf8',
        ),
      ).toBe('other-original');
      // The staging tree is still removed; only the anchored backup remains.
      expect(
        readdirSync(join(fixture.home, 'restore')).filter((name) =>
          name.startsWith('.jukebox-upload-import-'),
        ),
      ).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it('refuses an archive above the carried byte cap before reading a chunk', async () => {
    const fixture = importFixture();
    try {
      const body = tarWith([{ name: 'big.txt', data: 'x'.repeat(2000) }]);
      fixture.service.handleFrame({
        type: 'file_import_begin',
        transferId: 'import-cap',
        dir: 'restore',
        bytes: body.length,
        limits: { maxBytes: 1024 },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_result' && frame.transferId === 'import-cap',
        ),
      );
      expect(
        fixture.frames.find(
          (frame) => frame.type === 'file_result' && frame.transferId === 'import-cap',
        ),
      ).toMatchObject({ ok: false, code: 'too_large' });
    } finally {
      fixture.cleanup();
    }
  });

  it('exports a directory as the announced byte count and the stream reassembles to a valid tar', async () => {
    const source = sourceTree();
    const fixture = importFixture();
    try {
      const transferId = 'export-1';
      // The archive is rooted at the home: copy the source in first.
      execFileSync('cp', ['-R', `${source.root}/.`, join(fixture.home, 'memories-src')]);
      fixture.service.handleFrame({
        type: 'file_export',
        transferId,
        dir: 'memories-src',
        limits: { maxBytes: 1024 * 1024 },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_export_begin' && frame.transferId === transferId,
        ),
      );
      const begin = fixture.frames.find(
        (frame): frame is Extract<SessionFrame, { type: 'file_export_begin' }> =>
          frame.type === 'file_export_begin' && frame.transferId === transferId,
      );
      expect(begin?.ok).toBe(true);
      for (let acked = 0; acked < 100; acked += 1) {
        if (
          fixture.frames.some(
            (frame) => frame.type === 'file_end' && frame.transferId === transferId,
          )
        ) {
          break;
        }
        fixture.service.handleFrame({ type: 'file_chunk_ack', transferId, chunkIndex: acked });
        await delay(5);
      }
      const chunks = fixture.frames.filter(
        (frame): frame is Extract<SessionFrame, { type: 'file_chunk' }> =>
          frame.type === 'file_chunk' && frame.transferId === transferId,
      );
      expect(chunks.length).toBeGreaterThan(0);
      const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data, 'base64')));
      expect(body.length).toBe(begin?.bytes);
      const parsed = readTar(body, { maxBytes: 1024 * 1024 });
      expect(parsed.some((entry) => entry.relPath === 'memories/note.md')).toBe(true);
    } finally {
      fixture.cleanup();
      source.cleanup();
    }
  });

  it('refuses an export whose directory path crosses a symlink, streaming nothing', async () => {
    const fixture = importFixture();
    try {
      mkdirSync(join(fixture.home, 'real-tree', 'project'), { recursive: true });
      writeFileSync(join(fixture.home, 'real-tree', 'project', 'note.md'), 'behind a link');
      symlinkSync(join(fixture.home, 'real-tree'), join(fixture.home, 'alias'));
      for (const [transferId, dir] of [
        ['export-alias', 'alias'],
        ['export-alias-nested', 'alias/project'],
      ] as const) {
        fixture.service.handleFrame({
          type: 'file_export',
          transferId,
          dir,
          limits: { maxBytes: 1024 * 1024 },
        });
      }
      await until(
        () => fixture.frames.filter((frame) => frame.type === 'file_export_begin').length === 2,
      );
      for (const transferId of ['export-alias', 'export-alias-nested']) {
        expect(
          fixture.frames.find(
            (frame) => frame.type === 'file_export_begin' && frame.transferId === transferId,
          ),
          transferId,
        ).toMatchObject({ ok: false, code: 'invalid_path' });
      }
      // Nothing of the linked subtree was streamed.
      expect(
        fixture.frames.filter((frame) => frame.type === 'file_chunk' || frame.type === 'file_end'),
      ).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it('exports a nested requested directory from its own root', async () => {
    const fixture = importFixture();
    try {
      mkdirSync(join(fixture.home, 'work', 'project'), { recursive: true });
      writeFileSync(join(fixture.home, 'work', 'project', 'note.md'), 'nested');
      const transferId = 'export-nested';
      fixture.service.handleFrame({
        type: 'file_export',
        transferId,
        dir: 'work/project',
        limits: { maxBytes: 1024 * 1024 },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_export_begin' && frame.transferId === transferId,
        ),
      );
      const begin = fixture.frames.find(
        (frame): frame is Extract<SessionFrame, { type: 'file_export_begin' }> =>
          frame.type === 'file_export_begin' && frame.transferId === transferId,
      );
      expect(begin?.ok).toBe(true);
      for (let acked = 0; acked < 20; acked += 1) {
        if (
          fixture.frames.some(
            (frame) => frame.type === 'file_end' && frame.transferId === transferId,
          )
        ) {
          break;
        }
        fixture.service.handleFrame({ type: 'file_chunk_ack', transferId, chunkIndex: acked });
        await delay(5);
      }
      const chunks = fixture.frames.filter(
        (frame): frame is Extract<SessionFrame, { type: 'file_chunk' }> =>
          frame.type === 'file_chunk' && frame.transferId === transferId,
      );
      const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data, 'base64')));
      expect(body.length).toBe(begin?.bytes);
      const parsed = readTar(body, { maxBytes: 1024 * 1024 });
      expect(parsed.map((entry) => entry.relPath)).toEqual(['note.md']);
    } finally {
      fixture.cleanup();
    }
  });
});

describe('FileService archives — export path confinement', () => {
  it('refuses an export of a directory holding a symlink', async () => {
    const fixture = importFixture();
    try {
      mkdirSync(join(fixture.home, 'escape-dir'));
      symlinkSync('/etc/passwd', join(fixture.home, 'escape-dir', 'link'));
      fixture.service.handleFrame({
        type: 'file_export',
        transferId: 'export-2',
        dir: 'escape-dir',
        limits: { maxBytes: 1024 * 1024 },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.type === 'file_export_begin' && frame.transferId === 'export-2',
        ),
      );
      expect(
        fixture.frames.find(
          (frame) => frame.type === 'file_export_begin' && frame.transferId === 'export-2',
        ),
      ).toMatchObject({ ok: false, code: 'invalid_path' });
    } finally {
      fixture.cleanup();
    }
  });
});
