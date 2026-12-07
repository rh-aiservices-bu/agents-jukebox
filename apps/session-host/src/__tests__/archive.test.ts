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
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SessionFrame } from '@agents-jukebox/shared';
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

function importFixture(): ImportFixture {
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
      const targetEntries = execFileSync('ls', ['-A', join(fixture.home, 'restore')], {
        encoding: 'utf8',
      }).trim();
      expect(targetEntries).toBe('');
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
      const targetEntries = execFileSync('ls', ['-A', join(fixture.home, 'restore')], {
        encoding: 'utf8',
      }).trim();
      expect(targetEntries).toBe('');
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
