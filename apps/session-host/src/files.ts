// Sandbox-side file service (#379, M27 item 27.2). The console sends chunked
// frames over the session channel (S18's dial-out verdict: bulk data never
// rides the gRPC exec stream); this module owns the file system end.
//
// Rules this module implements:
// - containment is checked on REAL paths: the agent home is resolved once,
//   every managed directory must be a real directory (never a symlink) whose
//   real path stays under the home, and a download resolves the requested path
//   and refuses anything outside the home (symlinks are followed and then
//   checked);
// - an upload stages into `.jukebox-upload-<id>.part` in the target directory,
//   verifies the console-declared SHA-256, then renames over the target (same
//   directory, atomic, never follows a link);
// - one transfer at a time: a second begin/get answers `busy`;
// - memory is bounded: one 128 KiB chunk is decoded at a time, a download
//   keeps at most `SESSION_FILE_CHUNK_WINDOW` unacked chunks in flight;
// - invariant 9: a path, a file name or file content is never logged. Logs
//   carry transfer ids, directions, sizes and codes only.
import { createHash, type Hash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';

import {
  type FileListEntry,
  type FileTransferCode,
  normalizeAgentRelativePath,
  SESSION_FILE_CHUNK_BYTES,
  SESSION_FILE_CHUNK_WINDOW,
  SESSION_FILE_DIRS,
  SESSION_FILE_LIST_MAX_ENTRIES,
  SESSION_FILE_MAX_BYTES_CEILING,
  type SessionFrame,
} from '@agents-jukebox/shared';

import type { Logger } from './log.js';

/** A transfer with no accepted frame for this long is aborted (the console
 *  bounds its own wait at 30 s; this is the backstop). */
export const FILE_TRANSFER_IDLE_MS = 120_000;
/** Staging prefix in the target directory; renamed over the target on commit. */
export const FILE_TEMP_PREFIX = '.jukebox-upload-';

export interface FileServiceOptions {
  home: string;
  /** ChannelClient.sendAsync; false = channel gone, fail the transfer. */
  send: (frame: SessionFrame) => Promise<boolean>;
  /** Host callback: journal + send the `file` event. */
  emitFile: (sessionId: string, path: string, bytes: number) => void;
  log: Logger;
  /** Test seam. */
  idleMs?: number;
}

interface PutState {
  kind: 'put';
  transferId: string;
  sessionId: string;
  relativePath: string;
  target: string;
  temp: string;
  fd: number;
  closed: boolean;
  expected: number;
  received: number;
  chunkIndex: number;
  hash: Hash;
  timer: NodeJS.Timeout | undefined;
}

interface GetState {
  kind: 'get';
  transferId: string;
  fd: number;
  closed: boolean;
  size: number;
  chunkCount: number;
  sent: number;
  acked: number;
  timer: NodeJS.Timeout | undefined;
}

type TransferState = PutState | GetState;

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/**
 * Create or validate ONE managed directory. Its parent must resolve under the
 * home, and the path itself must be a real directory — never a symlink.
 */
function managedDir(path: string, realHome: string): string | undefined {
  try {
    const parentReal = realpathSync(dirname(path));
    if (!isUnder(parentReal, realHome)) {
      return undefined;
    }
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return undefined;
      }
    } catch {
      mkdirSync(path, { mode: 0o755 });
    }
    const real = realpathSync(path);
    return isUnder(real, realHome) ? real : undefined;
  } catch {
    return undefined;
  }
}

function isSafeTransferId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function isValidLimits(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= SESSION_FILE_MAX_BYTES_CEILING
  );
}

export class FileService {
  private readonly options: FileServiceOptions;
  private readonly idleMs: number;
  private active: TransferState | undefined;
  /** Frames are handled in arrival order, one at a time (the pump awaits the
   *  socket flush, and an ack must never be observed before its chunk). */
  private chain: Promise<void> = Promise.resolve();

  constructor(options: FileServiceOptions) {
    this.options = options;
    this.idleMs = options.idleMs ?? FILE_TRANSFER_IDLE_MS;
  }

  /** Inbound frames from the console; serialises internally (one chain). */
  handleFrame(frame: SessionFrame): void {
    this.chain = this.chain
      .then(() => this.process(frame))
      .catch(() => {
        // Every fs operation is guarded; a throw means the state machine was
        // driven into an impossible place — fail the slot with `io`.
        this.abortActive('io', true);
      });
  }

  /** Host stop / channel loss: abort, unlink the temp, free the slot. */
  close(): void {
    this.abortActive('aborted', false);
  }

  private async process(frame: SessionFrame): Promise<void> {
    switch (frame.type) {
      case 'file_put_begin':
        this.beginPut(frame);
        return;
      case 'file_chunk':
        await this.chunk(frame);
        return;
      case 'file_put_end':
        this.endPut(frame);
        return;
      case 'file_abort':
        if (this.active?.transferId === frame.transferId) {
          this.abortActive('aborted', false);
        }
        return;
      case 'file_get':
        await this.beginGet(frame);
        return;
      case 'file_chunk_ack':
        await this.ack(frame);
        return;
      case 'file_list':
        this.list(frame);
        return;
      default:
        // Not a file frame; the host routes only the file set here.
        return;
    }
  }

  // --- upload ---------------------------------------------------------------

  private beginPut(frame: Extract<SessionFrame, { type: 'file_put_begin' }>): void {
    if (this.active !== undefined) {
      this.replyResult(frame.transferId, false, 'busy');
      this.reject('upload', frame.bytes);
      return;
    }
    const relative = normalizeAgentRelativePath(frame.path);
    const segments = relative?.split('/');
    if (
      !isSafeTransferId(frame.transferId) ||
      typeof frame.sessionId !== 'string' ||
      frame.sessionId.length === 0 ||
      relative === undefined ||
      segments === undefined ||
      segments[0] !== 'uploads' ||
      !Number.isInteger(frame.bytes) ||
      frame.bytes < 0 ||
      !isValidLimits(frame.limits?.maxBytes)
    ) {
      this.replyResult(frame.transferId, false, 'invalid_path');
      this.reject('upload', frame.bytes);
      return;
    }
    if (frame.bytes > frame.limits.maxBytes) {
      this.replyResult(frame.transferId, false, 'too_large');
      this.reject('upload', frame.bytes);
      return;
    }
    try {
      const realHome = realpathSync(this.options.home);
      // Home/uploads and every intermediate directory: absent → created, a
      // symlink or a non-directory → refused.
      let parentReal = managedDir(join(realHome, 'uploads'), realHome);
      if (parentReal === undefined) {
        this.replyResult(frame.transferId, false, 'invalid_path');
        this.reject('upload', frame.bytes);
        return;
      }
      for (let index = 1; index < segments.length - 1; index += 1) {
        parentReal = managedDir(join(parentReal, segments[index] as string), realHome);
        if (parentReal === undefined) {
          this.replyResult(frame.transferId, false, 'invalid_path');
          this.reject('upload', frame.bytes);
          return;
        }
      }
      const target = join(parentReal, segments.at(-1) as string);
      try {
        const existing = lstatSync(target);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          this.replyResult(frame.transferId, false, 'invalid_path');
          this.reject('upload', frame.bytes);
          return;
        }
      } catch {
        // Absent: a new file.
      }
      const temp = join(parentReal, `${FILE_TEMP_PREFIX}${frame.transferId}.part`);
      let fd: number;
      try {
        fd = openSync(temp, 'wx', 0o600);
      } catch {
        this.replyResult(frame.transferId, false, 'io');
        this.reject('upload', frame.bytes);
        return;
      }
      const state: PutState = {
        kind: 'put',
        transferId: frame.transferId,
        sessionId: frame.sessionId,
        relativePath: relative,
        target,
        temp,
        fd,
        closed: false,
        expected: frame.bytes,
        received: 0,
        chunkIndex: 0,
        hash: createHash('sha256'),
        timer: undefined,
      };
      this.active = state;
      this.touch(state);
      this.replyResult(frame.transferId, true);
    } catch {
      this.replyResult(frame.transferId, false, 'io');
      this.reject('upload', frame.bytes);
    }
  }

  private async chunk(frame: Extract<SessionFrame, { type: 'file_chunk' }>): Promise<void> {
    const state = this.active;
    if (
      state?.kind !== 'put' ||
      state.transferId !== frame.transferId ||
      frame.chunkIndex !== state.chunkIndex
    ) {
      this.reject('upload');
      return;
    }
    const bytes = Buffer.from(frame.data, 'base64');
    if (bytes.length > SESSION_FILE_CHUNK_BYTES || state.received + bytes.length > state.expected) {
      this.failPut(state, 'too_large');
      return;
    }
    try {
      writeSync(state.fd, bytes);
    } catch {
      this.failPut(state, 'io');
      return;
    }
    state.hash.update(bytes);
    state.received += bytes.length;
    state.chunkIndex += 1;
    this.touch(state);
  }

  private endPut(frame: Extract<SessionFrame, { type: 'file_put_end' }>): void {
    const state = this.active;
    if (state?.kind !== 'put' || state.transferId !== frame.transferId) {
      this.reject('upload');
      return;
    }
    if (state.received !== state.expected) {
      this.failPut(state, 'invalid_transfer');
      return;
    }
    if (state.hash.digest('hex') !== frame.sha256) {
      this.failPut(state, 'digest_mismatch');
      return;
    }
    try {
      fsyncSync(state.fd);
      closeSync(state.fd);
      state.closed = true;
      renameSync(state.temp, state.target);
    } catch {
      this.cleanupPut(state);
      this.active = undefined;
      this.replyResult(state.transferId, false, 'io');
      this.reject('upload', state.received);
      return;
    }
    this.clearIdle(state);
    this.active = undefined;
    this.replyResult(state.transferId, true, undefined, state.received);
    this.options.emitFile(state.sessionId, state.relativePath, state.received);
  }

  private failPut(state: PutState, code: FileTransferCode): void {
    this.cleanupPut(state);
    this.active = undefined;
    this.replyResult(state.transferId, false, code);
    this.reject('upload', state.received);
  }

  private cleanupPut(state: PutState): void {
    this.clearIdle(state);
    if (!state.closed) {
      try {
        closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.closed = true;
    }
    try {
      unlinkSync(state.temp);
    } catch {
      // Already gone.
    }
  }

  // --- download -------------------------------------------------------------

  private async beginGet(frame: Extract<SessionFrame, { type: 'file_get' }>): Promise<void> {
    if (this.active !== undefined) {
      this.replyResult(frame.transferId, false, 'busy');
      this.reject('download');
      return;
    }
    const relative = normalizeAgentRelativePath(frame.path);
    if (
      !isSafeTransferId(frame.transferId) ||
      relative === undefined ||
      !isValidLimits(frame.limits?.maxBytes)
    ) {
      this.replyResult(frame.transferId, false, 'invalid_path');
      this.reject('download');
      return;
    }
    let real: string;
    let size: number;
    try {
      const realHome = realpathSync(this.options.home);
      real = realpathSync(join(realHome, ...relative.split('/')));
      if (!isUnder(real, realHome)) {
        this.replyResult(frame.transferId, false, 'not_found');
        this.reject('download');
        return;
      }
      const stat = statSync(real);
      if (!stat.isFile()) {
        this.replyResult(frame.transferId, false, 'not_regular');
        this.reject('download');
        return;
      }
      size = stat.size;
    } catch {
      this.replyResult(frame.transferId, false, 'not_found');
      this.reject('download');
      return;
    }
    if (size > frame.limits.maxBytes) {
      this.replyResult(frame.transferId, false, 'too_large');
      this.reject('download', size);
      return;
    }
    let fd: number;
    try {
      fd = openSync(real, 'r');
    } catch {
      this.replyResult(frame.transferId, false, 'io');
      this.reject('download', size);
      return;
    }
    const state: GetState = {
      kind: 'get',
      transferId: frame.transferId,
      fd,
      closed: false,
      size,
      chunkCount: Math.ceil(size / SESSION_FILE_CHUNK_BYTES),
      sent: 0,
      acked: 0,
      timer: undefined,
    };
    this.active = state;
    this.touch(state);
    this.replyResult(frame.transferId, true, undefined, size);
    if (state.chunkCount === 0) {
      this.finishGet(state);
      return;
    }
    await this.pump(state);
  }

  private async pump(state: GetState): Promise<void> {
    while (
      this.active === state &&
      state.sent - state.acked < SESSION_FILE_CHUNK_WINDOW &&
      state.sent < state.chunkCount
    ) {
      const offset = state.sent * SESSION_FILE_CHUNK_BYTES;
      const length = Math.min(SESSION_FILE_CHUNK_BYTES, state.size - offset);
      const buffer = Buffer.allocUnsafe(length);
      let read: number;
      try {
        read = readSync(state.fd, buffer, 0, length, offset);
      } catch {
        this.failGet(state, 'io');
        return;
      }
      if (read !== length) {
        this.failGet(state, 'io');
        return;
      }
      const index = state.sent;
      const sent = await this.options.send({
        type: 'file_chunk',
        transferId: state.transferId,
        chunkIndex: index,
        data: buffer.toString('base64'),
      });
      if (!sent || this.active !== state) {
        if (this.active === state) {
          this.failGet(state, 'io');
        }
        return;
      }
      state.sent += 1;
      this.touch(state);
    }
  }

  private async ack(frame: Extract<SessionFrame, { type: 'file_chunk_ack' }>): Promise<void> {
    const state = this.active;
    if (
      state?.kind !== 'get' ||
      state.transferId !== frame.transferId ||
      frame.chunkIndex !== state.acked
    ) {
      this.reject('download');
      return;
    }
    state.acked += 1;
    this.touch(state);
    if (state.acked === state.chunkCount) {
      this.finishGet(state);
      return;
    }
    await this.pump(state);
  }

  private finishGet(state: GetState): void {
    this.clearIdle(state);
    if (!state.closed) {
      try {
        closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.closed = true;
    }
    this.active = undefined;
    void this.options.send({ type: 'file_end', transferId: state.transferId });
  }

  private failGet(state: GetState, code: FileTransferCode): void {
    this.clearIdle(state);
    if (!state.closed) {
      try {
        closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.closed = true;
    }
    this.active = undefined;
    this.replyResult(state.transferId, false, code);
    this.reject('download', state.size);
  }

  // --- listing --------------------------------------------------------------

  private list(frame: Extract<SessionFrame, { type: 'file_list' }>): void {
    if (
      typeof frame.requestId !== 'string' ||
      frame.requestId.length === 0 ||
      !(SESSION_FILE_DIRS as readonly string[]).includes(frame.dir)
    ) {
      void this.options.send({
        type: 'file_list_result',
        requestId: frame.requestId,
        ok: false,
        code: 'invalid_path',
      });
      return;
    }
    try {
      const realHome = realpathSync(this.options.home);
      let realDir: string;
      try {
        realDir = realpathSync(join(realHome, frame.dir));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          void this.options.send({
            type: 'file_list_result',
            requestId: frame.requestId,
            ok: true,
            entries: [],
          });
          return;
        }
        throw err;
      }
      if (!isUnder(realDir, realHome) || !statSync(realDir).isDirectory()) {
        void this.options.send({
          type: 'file_list_result',
          requestId: frame.requestId,
          ok: false,
          code: 'not_found',
        });
        return;
      }
      const entries: FileListEntry[] = [];
      for (const entry of readdirSync(realDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) {
          continue;
        }
        const stat = statSync(join(realDir, entry.name));
        entries.push({
          name: entry.name,
          bytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      void this.options.send({
        type: 'file_list_result',
        requestId: frame.requestId,
        ok: true,
        entries: entries.slice(0, SESSION_FILE_LIST_MAX_ENTRIES),
      });
    } catch {
      void this.options.send({
        type: 'file_list_result',
        requestId: frame.requestId,
        ok: false,
        code: 'io',
      });
    }
  }

  // --- shared ---------------------------------------------------------------

  private replyResult(
    transferId: string,
    ok: boolean,
    code?: FileTransferCode,
    bytes?: number,
  ): void {
    void this.options.send({
      type: 'file_result',
      transferId,
      ok,
      ...(code === undefined ? {} : { code }),
      ...(bytes === undefined ? {} : { bytes }),
    });
  }

  /** Codes and sizes only: never a path, a name or content (invariant 9). */
  private reject(direction: 'upload' | 'download', bytes?: number): void {
    this.options.log({
      level: 'warn',
      code: 'file_rejected',
      direction,
      ...(bytes === undefined ? {} : { bytes }),
    });
  }

  private touch(state: TransferState): void {
    this.clearIdle(state);
    const timer = setTimeout(() => {
      if (this.active === state) {
        this.abortActive('aborted', true);
      }
    }, this.idleMs);
    timer.unref?.();
    state.timer = timer;
  }

  private clearIdle(state: TransferState | undefined): void {
    if (state?.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  /** Fail the current transfer (optionally telling the console), then free
   *  the slot and its temporary file. */
  private abortActive(code: FileTransferCode, notify: boolean): void {
    const state = this.active;
    if (state === undefined) {
      return;
    }
    this.active = undefined;
    this.clearIdle(state);
    if (state.kind === 'put') {
      this.cleanupPut(state);
    } else if (!state.closed) {
      try {
        closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.closed = true;
    }
    if (notify) {
      this.replyResult(
        state.transferId,
        false,
        code,
        state.kind === 'put' ? state.received : state.size,
      );
    }
    this.reject(state.kind === 'put' ? 'upload' : 'download');
  }
}
