// #379 — the sandbox-side file service. Every case here is about the file
// system end of the transfer: containment (real paths, symlinks refused),
// digest + temp/rename staging, the one-transfer slot, the download window and
// the content-free log contract (invariant 9).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isSessionFrame,
  SESSION_FILE_CHUNK_BYTES,
  SESSION_FILE_CHUNK_WINDOW,
  SESSION_FILE_LIST_MAX_BYTES,
  SESSION_FRAME_MAX_BYTES,
  type SessionFrame,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import {
  atDirectory,
  descriptorTarget,
  ensureDirectoryAt,
  FILE_TEMP_PREFIX,
  FileService,
  openDirContained,
} from '../files.js';
import { type CapturedLogs, captureLogs, delay } from './helpers.js';

const SESSION = 'console-session-files';
const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');

interface Fixture {
  home: string;
  frames: SessionFrame[];
  emitted: Array<{ sessionId: string; path: string; bytes: number }>;
  logs: CapturedLogs;
  service: FileService;
  cleanup(): void;
}

function createFixture(
  idleMs?: number,
  writeChunk?: (fd: number, buffer: Buffer, offset: number) => number,
): Fixture {
  const home = mkdtempSync(join(tmpdir(), 'jukebox-files-'));
  const frames: SessionFrame[] = [];
  const emitted: Array<{ sessionId: string; path: string; bytes: number }> = [];
  const logs = captureLogs();
  const service = new FileService({
    home,
    send: async (frame) => {
      frames.push(frame);
      return true;
    },
    emitFile: (sessionId, path, bytes) => emitted.push({ sessionId, path, bytes }),
    log: logs.log,
    ...(idleMs === undefined ? {} : { idleMs }),
    ...(writeChunk === undefined ? {} : { writeChunk }),
  });
  return {
    home,
    frames,
    emitted,
    logs,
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
    if (check()) {
      return;
    }
    await delay(5);
  }
  throw new Error('timed out waiting for the condition');
}

function results(frames: SessionFrame[]): Array<Extract<SessionFrame, { type: 'file_result' }>> {
  return frames.filter(
    (frame): frame is Extract<SessionFrame, { type: 'file_result' }> =>
      frame.type === 'file_result',
  );
}

function chunks(frames: SessionFrame[]): Array<Extract<SessionFrame, { type: 'file_chunk' }>> {
  return frames.filter(
    (frame): frame is Extract<SessionFrame, { type: 'file_chunk' }> => frame.type === 'file_chunk',
  );
}

function listResults(
  frames: SessionFrame[],
): Array<Extract<SessionFrame, { type: 'file_list_result' }>> {
  return frames.filter(
    (frame): frame is Extract<SessionFrame, { type: 'file_list_result' }> =>
      frame.type === 'file_list_result',
  );
}

function putBegin(
  fixture: Fixture,
  path: string,
  bytes: number,
  over: { transferId?: string; maxBytes?: number } = {},
): void {
  fixture.service.handleFrame({
    type: 'file_put_begin',
    transferId: over.transferId ?? 't1',
    sessionId: SESSION,
    path,
    bytes,
    limits: { maxBytes: over.maxBytes ?? 1024 * 1024 },
  });
}

function putChunk(
  fixture: Fixture,
  data: Buffer,
  over: { transferId?: string; index?: number } = {},
): void {
  fixture.service.handleFrame({
    type: 'file_chunk',
    transferId: over.transferId ?? 't1',
    chunkIndex: over.index ?? 0,
    data: data.toString('base64'),
  });
}

function putEnd(fixture: Fixture, digest: string, transferId = 't1'): void {
  fixture.service.handleFrame({ type: 'file_put_end', transferId, sha256: digest });
}

describe('FileService — upload', () => {
  it('put: chunks land at uploads/<path>, the digest is verified and one uploaded file event is emitted', async () => {
    const fixture = createFixture();
    try {
      const body = Buffer.from('hello file world');
      putBegin(fixture, 'uploads/notes/a.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body.subarray(0, 5));
      putChunk(fixture, body.subarray(5), { index: 1 });
      putEnd(fixture, sha256(body));
      await until(() => fixture.emitted.length === 1);

      expect(readFileSync(join(fixture.home, 'uploads', 'notes', 'a.txt'))).toEqual(body);
      expect(fixture.emitted).toEqual([
        { sessionId: SESSION, path: 'uploads/notes/a.txt', bytes: body.length },
      ]);
      expect(results(fixture.frames).at(-1)).toMatchObject({ ok: true, bytes: body.length });
      expect(existsSync(join(fixture.home, 'uploads', 'notes', `${FILE_TEMP_PREFIX}t1.part`))).toBe(
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('put: an empty file (0 bytes) commits and emits bytes 0', async () => {
    const fixture = createFixture();
    try {
      putBegin(fixture, 'uploads/empty.txt', 0);
      await until(() => results(fixture.frames).length === 1);
      putEnd(fixture, sha256(''));
      await until(() => fixture.emitted.length === 1);
      expect(readFileSync(join(fixture.home, 'uploads', 'empty.txt'))).toEqual(Buffer.alloc(0));
      expect(fixture.emitted[0]).toMatchObject({ path: 'uploads/empty.txt', bytes: 0 });
    } finally {
      fixture.cleanup();
    }
  });

  it('put refuses ../, an absolute path, a backslash path and a control character before writing anything', async () => {
    const fixture = createFixture();
    try {
      for (const path of [
        'uploads/../escape.txt',
        '/etc/passwd',
        'uploads\\escape.txt',
        'uploads/con\u0000trol.txt',
        '../uploads/x.txt',
      ]) {
        putBegin(fixture, path, 1);
      }
      await until(() => results(fixture.frames).length === 5);
      expect(results(fixture.frames).every((result) => result.ok === false)).toBe(true);
      expect(results(fixture.frames)[0]?.code).toBe('invalid_path');
      expect(existsSync(join(fixture.home, 'uploads'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('put refuses a symlinked uploads/ subdirectory and a symlinked target file', async () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      mkdirSync(join(fixture.home, 'uploads'));
      symlinkSync(outside, join(fixture.home, 'uploads', 'link'));
      writeFileSync(join(outside, 'real.txt'), 'outside');
      putBegin(fixture, 'uploads/link/x.txt', 1);
      await until(() => results(fixture.frames).length === 1);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: false, code: 'invalid_path' });

      symlinkSync(join(outside, 'real.txt'), join(fixture.home, 'uploads', 'target.txt'));
      putBegin(fixture, 'uploads/target.txt', 1, { transferId: 't2' });
      await until(() => results(fixture.frames).length === 2);
      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(readFileSync(join(outside, 'real.txt'), 'utf8')).toBe('outside');
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('put over the carried limits.maxBytes answers too_large and leaves no file', async () => {
    const fixture = createFixture();
    try {
      putBegin(fixture, 'uploads/big.bin', 10, { maxBytes: 4 });
      await until(() => results(fixture.frames).length === 1);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: false, code: 'too_large' });
      expect(existsSync(join(fixture.home, 'uploads', 'big.bin'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('a digest mismatch discards the temp file and answers digest_mismatch', async () => {
    const fixture = createFixture();
    try {
      putBegin(fixture, 'uploads/a.txt', 5);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, Buffer.from('hello'));
      putEnd(fixture, sha256('other'));
      await until(() => results(fixture.frames).length === 2);
      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'digest_mismatch' });
      expect(existsSync(join(fixture.home, 'uploads', 'a.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('an aborted upload (file_abort and close()) leaves no partial file', async () => {
    const fixture = createFixture();
    try {
      putBegin(fixture, 'uploads/a.txt', 5, { transferId: 'abort' });
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, Buffer.from('hel'), { transferId: 'abort' });
      fixture.service.handleFrame({ type: 'file_abort', transferId: 'abort' });
      await until(
        () => !existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}abort.part`)),
      );

      putBegin(fixture, 'uploads/b.txt', 5, { transferId: 'close' });
      await until(() => results(fixture.frames).length === 2);
      putChunk(fixture, Buffer.from('hel'), { transferId: 'close' });
      fixture.service.close();
      await until(
        () => !existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}close.part`)),
      );
      expect(existsSync(join(fixture.home, 'uploads', 'a.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', 'b.txt'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('a short write is looped until every byte lands: the commit verifies the full body', async () => {
    const lengths: number[] = [];
    const fixture = createFixture(undefined, (fd, buffer, offset) => {
      const length = Math.min(3, buffer.length - offset);
      writeSync(fd, buffer, offset, length);
      lengths.push(length);
      return length;
    });
    try {
      const body = Buffer.from('0123456789');
      putBegin(fixture, 'uploads/short.bin', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body.subarray(0, 4));
      putChunk(fixture, body.subarray(4), { index: 1 });
      putEnd(fixture, sha256(body));
      await until(() => fixture.emitted.length === 1);

      expect(readFileSync(join(fixture.home, 'uploads', 'short.bin'))).toEqual(body);
      expect(results(fixture.frames).at(-1)).toMatchObject({ ok: true, bytes: body.length });
      // 4 bytes at <=3 per call + 6 bytes at <=3 per call.
      expect(lengths).toEqual([3, 1, 3, 3]);
    } finally {
      fixture.cleanup();
    }
  });

  it('a write that makes no progress is an io failure, never a verified upload', async () => {
    const fixture = createFixture(undefined, () => 0);
    try {
      putBegin(fixture, 'uploads/stalled.bin', 5);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, Buffer.from('hello'));
      await until(() => results(fixture.frames).length === 2);
      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'io' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'stalled.bin'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('a parent renamed mid-upload fails the publish: no success frame, no event, no bytes in the moved directory', async () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      mkdirSync(join(fixture.home, 'uploads', 'sub'), { recursive: true });
      const body = Buffer.from('anchored commit');
      putBegin(fixture, 'uploads/sub/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      // The harness renames the verified parent after begin and puts an
      // outside symlink at the old pathname: committing through the
      // descriptor would land the bytes in `moved/` while the console's
      // `uploads/sub/x.txt` now denotes the outside directory. Publish must
      // refuse instead of reporting a path that no longer names the bytes.
      renameSync(join(fixture.home, 'uploads', 'sub'), join(fixture.home, 'uploads', 'moved'));
      symlinkSync(outside, join(fixture.home, 'uploads', 'sub'));
      putChunk(fixture, body);
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'moved', 'x.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', 'moved', `${FILE_TEMP_PREFIX}t1.part`))).toBe(
        false,
      );
      expect(existsSync(join(outside, 'x.txt'))).toBe(false);
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a parent renamed away mid-upload fails the publish instead of writing under the old path', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads', 'sub'), { recursive: true });
      const body = Buffer.from('gone parent');
      putBegin(fixture, 'uploads/sub/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      // No replacement at the old pathname: the requested path no longer
      // resolves at all, so the success frame would name nothing.
      renameSync(join(fixture.home, 'uploads', 'sub'), join(fixture.home, 'uploads', 'moved'));
      putChunk(fixture, body);
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'moved', 'x.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', 'moved', `${FILE_TEMP_PREFIX}t1.part`))).toBe(
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('a target that existed at begin and is unchanged publishes over it', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads'), { recursive: true });
      writeFileSync(join(fixture.home, 'uploads', 'x.txt'), 'old body');
      const body = Buffer.from('new body');
      putBegin(fixture, 'uploads/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body);
      putEnd(fixture, sha256(body));
      await until(() => fixture.emitted.length === 1);

      expect(readFileSync(join(fixture.home, 'uploads', 'x.txt'))).toEqual(body);
      expect(fixture.emitted).toEqual([
        { sessionId: SESSION, path: 'uploads/x.txt', bytes: body.length },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it('a target name replaced by another entry mid-transfer fails the publish', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads'), { recursive: true });
      writeFileSync(join(fixture.home, 'uploads', 'x.txt'), 'original');
      const body = Buffer.from('genuine body');
      putBegin(fixture, 'uploads/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body.subarray(0, 4));
      // The target name now denotes a different inode than begin verified: a
      // rename would silently replace an entry the caller never saw.
      unlinkSync(join(fixture.home, 'uploads', 'x.txt'));
      writeFileSync(join(fixture.home, 'uploads', 'x.txt'), 'impostor');
      putChunk(fixture, body.subarray(4), { index: 1 });
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(fixture.emitted).toHaveLength(0);
      expect(readFileSync(join(fixture.home, 'uploads', 'x.txt'), 'utf8')).toBe('impostor');
      expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('a destination created mid-transfer (absent at begin) fails the publish, every time', async () => {
    const body = Buffer.from('genuine body');
    for (let round = 0; round < 20; round += 1) {
      const fixture = createFixture();
      try {
        mkdirSync(join(fixture.home, 'uploads'), { recursive: true });
        putBegin(fixture, 'uploads/x.txt', body.length);
        await until(() => results(fixture.frames).length === 1);
        putChunk(fixture, body.subarray(0, 4));
        // The name was absent at begin; the entry that holds it now is one
        // the caller never saw, so the rename must not replace it.
        writeFileSync(join(fixture.home, 'uploads', 'x.txt'), 'intruder');
        putChunk(fixture, body.subarray(4), { index: 1 });
        putEnd(fixture, sha256(body));
        await until(() => results(fixture.frames).length === 2);

        expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
        expect(fixture.emitted).toHaveLength(0);
        expect(readFileSync(join(fixture.home, 'uploads', 'x.txt'), 'utf8')).toBe('intruder');
        expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('a target deleted mid-transfer fails the publish instead of recreating it', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads'), { recursive: true });
      writeFileSync(join(fixture.home, 'uploads', 'x.txt'), 'original');
      const body = Buffer.from('resurrected');
      putBegin(fixture, 'uploads/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body);
      // Present at begin but gone at publish: publishing would recreate the
      // name with a different entry, so the transfer fails closed.
      unlinkSync(join(fixture.home, 'uploads', 'x.txt'));
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'invalid_path' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'x.txt'))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('a staging name swapped mid-transfer fails the commit: no file, no success frame, no event', async () => {
    const fixture = createFixture();
    try {
      const body = Buffer.from('genuine body');
      putBegin(fixture, 'uploads/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body.subarray(0, 4));
      // The harness replaces the staging NAME after the first chunk: the
      // descriptor still holds the genuine (now unlinked) inode, while the
      // published name denotes a different entry.
      const staging = join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`);
      unlinkSync(staging);
      writeFileSync(staging, 'impostor');
      putChunk(fixture, body.subarray(4), { index: 1 });
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'io' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'x.txt'))).toBe(false);
      expect(existsSync(staging)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('staging bytes rewritten in place after the last chunk fail the publish', async () => {
    const fixture = createFixture();
    try {
      const body = Buffer.from('genuine body');
      const tampered = Buffer.from('tampered bod'); // Same length, same inode.
      putBegin(fixture, 'uploads/x.txt', body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body);
      const staging = join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`);
      // Chunks are written behind the frame chain: wait until the full body
      // landed, then rewrite the same inode through its name (no unlink). The
      // name, inode and size checks all pass; only a read-back bound to the
      // verified descriptor sees the bytes the console never declared.
      await until(() => statSync(staging).size === body.length);
      writeFileSync(staging, tampered);
      putEnd(fixture, sha256(body));
      await until(() => results(fixture.frames).length === 2);

      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'digest_mismatch' });
      expect(fixture.emitted).toHaveLength(0);
      expect(existsSync(join(fixture.home, 'uploads', 'x.txt'))).toBe(false);
      expect(existsSync(staging)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('one transfer at a time: a second put or get answers busy', async () => {
    const fixture = createFixture();
    try {
      writeFileSync(join(fixture.home, 'outputs.txt'), 'x');
      putBegin(fixture, 'uploads/a.txt', 5);
      await until(() => results(fixture.frames).length === 1);
      putBegin(fixture, 'uploads/b.txt', 5, { transferId: 't2' });
      fixture.service.handleFrame({
        type: 'file_get',
        transferId: 't3',
        path: 'outputs.txt',
        limits: { maxBytes: 1024 },
      });
      await until(() => results(fixture.frames).length === 3);
      expect(results(fixture.frames)[1]).toMatchObject({
        transferId: 't2',
        ok: false,
        code: 'busy',
      });
      expect(results(fixture.frames)[2]).toMatchObject({
        transferId: 't3',
        ok: false,
        code: 'busy',
      });
    } finally {
      fixture.cleanup();
    }
  });
});

describe('FileService — download', () => {
  it('get streams a file in <= SESSION_FILE_CHUNK_BYTES chunks and stops at the window until each ack', async () => {
    const fixture = createFixture();
    try {
      const size = SESSION_FILE_CHUNK_BYTES * 6;
      const body = Buffer.alloc(size, 7);
      writeFileSync(join(fixture.home, 'outputs.bin'), body);
      fixture.service.handleFrame({
        type: 'file_get',
        transferId: 'g1',
        path: 'outputs.bin',
        limits: { maxBytes: size },
      });
      await until(() => chunks(fixture.frames).length === SESSION_FILE_CHUNK_WINDOW);
      expect(chunks(fixture.frames).length).toBe(SESSION_FILE_CHUNK_WINDOW);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: true, bytes: size });

      // Each ack releases exactly one more chunk.
      for (let index = 0; index < 6; index += 1) {
        fixture.service.handleFrame({
          type: 'file_chunk_ack',
          transferId: 'g1',
          chunkIndex: index,
        });
        await until(
          () =>
            chunks(fixture.frames).length === Math.min(6, index + 1 + SESSION_FILE_CHUNK_WINDOW),
        );
      }
      expect(chunks(fixture.frames).map((frame) => frame.chunkIndex)).toEqual([0, 1, 2, 3, 4, 5]);
      for (const frame of chunks(fixture.frames)) {
        expect(Buffer.from(frame.data, 'base64').length).toBeLessThanOrEqual(
          SESSION_FILE_CHUNK_BYTES,
        );
      }
      await until(() => fixture.frames.some((frame) => frame.type === 'file_end'));
      const rebuilt = Buffer.concat(
        chunks(fixture.frames).map((frame) => Buffer.from(frame.data, 'base64')),
      );
      expect(rebuilt).toEqual(body);
    } finally {
      fixture.cleanup();
    }
  });

  it('get refuses a symlink resolving outside home (not_found), a directory (not_regular) and a missing path', async () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'nope');
      symlinkSync(join(outside, 'secret.txt'), join(fixture.home, 'link.txt'));
      mkdirSync(join(fixture.home, 'dir'));
      for (const [index, path] of ['link.txt', 'dir', 'missing.txt'].entries()) {
        fixture.service.handleFrame({
          type: 'file_get',
          transferId: `g${index}`,
          path,
          limits: { maxBytes: 1024 },
        });
      }
      await until(() => results(fixture.frames).length === 3);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: false, code: 'not_found' });
      expect(results(fixture.frames)[1]).toMatchObject({ ok: false, code: 'not_regular' });
      expect(results(fixture.frames)[2]).toMatchObject({ ok: false, code: 'not_found' });
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('get refuses an in-home FIFO without a writer promptly instead of blocking the open', async () => {
    const fixture = createFixture();
    try {
      const fifo = join(fixture.home, 'pipe.fifo');
      execFileSync('mkfifo', [fifo]);
      const started = Date.now();
      fixture.service.handleFrame({
        type: 'file_get',
        transferId: 'g1',
        path: 'pipe.fifo',
        limits: { maxBytes: 1024 },
      });
      await until(() => results(fixture.frames).length === 1, 1_000);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: false, code: 'not_regular' });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      fixture.cleanup();
    }
  });

  it('get above the carried limit answers too_large', async () => {
    const fixture = createFixture();
    try {
      writeFileSync(join(fixture.home, 'big.bin'), Buffer.alloc(10));
      fixture.service.handleFrame({
        type: 'file_get',
        transferId: 'g1',
        path: 'big.bin',
        limits: { maxBytes: 4 },
      });
      await until(() => results(fixture.frames).length === 1);
      expect(results(fixture.frames)[0]).toMatchObject({ ok: false, code: 'too_large' });
    } finally {
      fixture.cleanup();
    }
  });
});

describe('FileService — descriptor anchoring (TOCTOU)', () => {
  it('a directory pathname swapped after the check cannot redirect a name opened through the anchor', () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      mkdirSync(join(fixture.home, 'uploads', 'sub'), { recursive: true });
      const realHome = realpathSync(fixture.home);
      const dirFd = openDirContained(join(realHome, 'uploads', 'sub'), realHome);
      expect(dirFd).toBeDefined();
      if (dirFd === undefined) return;

      // The harness swaps the checked pathname after the containment check.
      renameSync(join(fixture.home, 'uploads', 'sub'), join(fixture.home, 'uploads', 'moved'));
      symlinkSync(outside, join(fixture.home, 'uploads', 'sub'));
      writeFileSync(atDirectory(dirFd, 'x.txt'), 'anchored');
      closeSync(dirFd);

      expect(readFileSync(join(fixture.home, 'uploads', 'moved', 'x.txt'), 'utf8')).toBe(
        'anchored',
      );
      expect(existsSync(join(outside, 'x.txt'))).toBe(false);
      // The swapped pathname itself is refused by the descriptor check.
      expect(openDirContained(join(realHome, 'uploads', 'sub'), realHome)).toBeUndefined();
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a directory chain is created through the verified parent descriptor: a swapped parent cannot create outside the home', () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      mkdirSync(join(fixture.home, 'uploads'));
      const realHome = realpathSync(fixture.home);
      const uploadsFd = openDirContained(join(realHome, 'uploads'), realHome);
      expect(uploadsFd).toBeDefined();
      if (uploadsFd === undefined) return;
      // The harness swaps the checked parent pathname for an outside symlink
      // after the parent was verified: creation must stay on the verified
      // inode, never on the pathname that changed underneath.
      renameSync(join(realHome, 'uploads'), join(realHome, 'moved'));
      symlinkSync(outside, join(realHome, 'uploads'));

      const createdFd = ensureDirectoryAt(uploadsFd, 'notes', realHome);
      expect(createdFd).toBeDefined();
      if (createdFd !== undefined) closeSync(createdFd);
      closeSync(uploadsFd);

      expect(statSync(join(realHome, 'moved', 'notes')).isDirectory()).toBe(true);
      expect(existsSync(join(outside, 'notes'))).toBe(false);
      // The swapped pathname is refused by the descriptor check, so a later
      // pathname walk cannot descend into it either.
      expect(openDirContained(join(realHome, 'uploads'), realHome)).toBeUndefined();

      // A component that is itself a symlink — even to an in-home directory —
      // is refused: managed directories are real directories only.
      const movedFd = openDirContained(join(realHome, 'moved'), realHome);
      expect(movedFd).toBeDefined();
      if (movedFd === undefined) return;
      symlinkSync(join(realHome, 'moved', 'notes'), join(realHome, 'moved', 'alias'));
      expect(ensureDirectoryAt(movedFd, 'alias', realHome)).toBeUndefined();
      closeSync(movedFd);
      expect(existsSync(join(outside, 'alias'))).toBe(false);
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a download name swapped for an outside symlink after realpath is caught by the descriptor target', () => {
    const fixture = createFixture();
    const outside = mkdtempSync(join(tmpdir(), 'jukebox-files-outside-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'outside');
      writeFileSync(join(fixture.home, 'out.txt'), 'inside');
      const realHome = realpathSync(fixture.home);
      // The pathname check passes ...
      const checked = realpathSync(join(realHome, 'out.txt'));
      expect(checked.startsWith(`${realHome}/`)).toBe(true);
      // ... the harness swaps the name for an outside link, then the open
      // lands on the outside inode.
      unlinkSync(checked);
      symlinkSync(join(outside, 'secret.txt'), checked);
      const fd = openSync(checked, 'r');
      try {
        // The descriptor target, not the checked pathname, is what the
        // service verifies: it is outside the home, so the transfer is refused.
        expect(descriptorTarget(fd)).toBe(realpathSync(join(outside, 'secret.txt')));
      } finally {
        closeSync(fd);
      }
    } finally {
      fixture.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('FileService — timeouts, listing and logs', () => {
  it('the idle timeout aborts the transfer and unlinks the temp', async () => {
    const fixture = createFixture(40);
    try {
      putBegin(fixture, 'uploads/slow.bin', 10);
      await until(() => results(fixture.frames).some((result) => result.code === 'aborted'));
      expect(existsSync(join(fixture.home, 'uploads', `${FILE_TEMP_PREFIX}t1.part`))).toBe(false);
      expect(existsSync(join(fixture.home, 'uploads', 'slow.bin'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('logs carry codes/ids/sizes only: no path, name or content', async () => {
    const fixture = createFixture();
    try {
      const sentinel = 'sentinel-do-not-log-4f2c9a.txt';
      const content = 'TOPSECRET-CONTENT-4f2c9a';
      const body = Buffer.from(content);
      putBegin(fixture, `uploads/${sentinel}`, body.length);
      await until(() => results(fixture.frames).length === 1);
      putChunk(fixture, body);
      putEnd(fixture, sha256(body));
      await until(() => fixture.emitted.length === 1);
      fixture.service.handleFrame({ type: 'file_list', requestId: 'list-1', dir: 'uploads' });
      await until(() => fixture.frames.some((frame) => frame.type === 'file_list_result'));
      fixture.service.handleFrame({
        type: 'file_get',
        transferId: 'g1',
        path: `uploads/${sentinel}`,
        limits: { maxBytes: 1024 },
      });
      await until(() => chunks(fixture.frames).length === 1);
      fixture.service.handleFrame({ type: 'file_chunk_ack', transferId: 'g1', chunkIndex: 0 });
      await until(() => fixture.frames.some((frame) => frame.type === 'file_end'));

      const text = JSON.stringify(fixture.logs.lines);
      expect(text).not.toContain(sentinel);
      expect(text).not.toContain(content);
      expect(text).not.toContain('uploads/');
    } finally {
      fixture.cleanup();
    }
  });

  it('list returns regular non-dot files only, capped and sorted, and an absent directory is empty', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads'));
      writeFileSync(join(fixture.home, 'uploads', 'b.txt'), 'bb');
      writeFileSync(join(fixture.home, 'uploads', 'a.txt'), 'a');
      writeFileSync(join(fixture.home, 'uploads', '.hidden'), 'x');
      symlinkSync(join(fixture.home, 'uploads', 'a.txt'), join(fixture.home, 'uploads', 'link'));
      fixture.service.handleFrame({ type: 'file_list', requestId: 'l1', dir: 'uploads' });
      fixture.service.handleFrame({ type: 'file_list', requestId: 'l2', dir: 'outputs' });
      await until(
        () => fixture.frames.filter((frame) => frame.type === 'file_list_result').length === 2,
      );
      const listed = fixture.frames.filter(
        (frame): frame is Extract<SessionFrame, { type: 'file_list_result' }> =>
          frame.type === 'file_list_result',
      );
      expect(listed[0]?.requestId).toBe('l1');
      expect(listed[0]?.entries?.map((entry) => entry.name)).toEqual(['a.txt', 'b.txt']);
      expect(listed[0]?.truncated).toBe(false);
      expect(listed[1]).toMatchObject({ requestId: 'l2', ok: true, entries: [], truncated: false });
    } finally {
      fixture.cleanup();
    }
  });

  it('a listing of maximum-length names fits the frame cap, cuts deterministically and says so', async () => {
    const fixture = createFixture();
    try {
      mkdirSync(join(fixture.home, 'uploads'), { recursive: true });
      const total = 600;
      const names: string[] = [];
      for (let index = 0; index < total; index += 1) {
        // 246-byte names: 600 of them blow both the old entry cap's frame
        // and the serialized-byte budget.
        const name = `f${String(index).padStart(4, '0')}-${'x'.repeat(240)}`;
        names.push(name);
        writeFileSync(join(fixture.home, 'uploads', name), '');
      }
      fixture.service.handleFrame({ type: 'file_list', requestId: 'cap-1', dir: 'uploads' });
      await until(() => listResults(fixture.frames).length === 1);
      const first = listResults(fixture.frames)[0];
      expect(first).toBeDefined();
      if (first === undefined) return;

      const serialized = Buffer.byteLength(JSON.stringify(first));
      expect(serialized).toBeLessThanOrEqual(SESSION_FRAME_MAX_BYTES);
      expect(serialized).toBeLessThanOrEqual(SESSION_FILE_LIST_MAX_BYTES);
      // What the host emits is a frame the console's validator accepts.
      expect(isSessionFrame(first)).toBe(true);
      expect(first.truncated).toBe(true);
      const kept = first.entries ?? [];
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(total);
      const sorted = [...names].sort();
      expect(kept.map((entry) => entry.name)).toEqual(sorted.slice(0, kept.length));

      // Same directory and budget: the same prefix, never a different cut.
      fixture.service.handleFrame({ type: 'file_list', requestId: 'cap-2', dir: 'uploads' });
      await until(() => listResults(fixture.frames).length === 2);
      const second = listResults(fixture.frames)[1];
      expect(second?.truncated).toBe(true);
      expect(second?.entries?.map((entry) => entry.name)).toEqual(kept.map((entry) => entry.name));
    } finally {
      fixture.cleanup();
    }
  });
});
