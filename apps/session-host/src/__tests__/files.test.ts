// #379 — the sandbox-side file service. Every case here is about the file
// system end of the transfer: containment (real paths, symlinks refused),
// digest + temp/rename staging, the one-transfer slot, the download window and
// the content-free log contract (invariant 9).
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

import {
  SESSION_FILE_CHUNK_BYTES,
  SESSION_FILE_CHUNK_WINDOW,
  type SessionFrame,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { FILE_TEMP_PREFIX, FileService } from '../files.js';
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

function createFixture(idleMs?: number): Fixture {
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
      expect(listed[1]).toMatchObject({ requestId: 'l2', ok: true, entries: [] });
    } finally {
      fixture.cleanup();
    }
  });
});
