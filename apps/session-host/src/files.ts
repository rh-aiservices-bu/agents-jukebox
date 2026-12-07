// Sandbox-side file service (#379, M27 item 27.2). The console sends chunked
// frames over the session channel (S18's dial-out verdict: bulk data never
// rides the gRPC exec stream); this module owns the file system end.
//
// Rules this module implements:
// - containment is checked on REAL paths: the agent home is resolved once,
//   every managed directory is created or validated component-by-component
//   through its parent DESCRIPTOR (never through a pathname a swap could
//   redirect) and must be a real directory (never a symlink) whose
//   kernel-resolved path stays under the home; a download resolves the
//   requested path, opens it NON-BLOCKING (a FIFO without a writer must not
//   hang the host) and refuses anything outside the home or not a regular file
//   (symlinks are followed and then checked);
// - an upload stages into `.jukebox-upload-<id>.part` in the target directory,
//   verifies the console-declared SHA-256 on the chunk stream, and at publish
//   re-reads the bytes from the verified staging descriptor (a writer sharing
//   the sandbox can alter the staging inode after the last chunk) requiring the
//   declared digest and length, verifies that the staging NAME still
//   denotes the inode the descriptor wrote (dev/ino/size), re-checks at publish
//   that the requested parent pathname still resolves to the verified parent
//   inode and the target name still denotes the entry begin saw (the target is
//   pinned with an O_PATH descriptor at begin so the kernel cannot recycle its
//   inode and forge the dev/ino; a target created mid-transfer fails, and a
//   directory renamed mid-transfer fails instead of reporting a path that no
//   longer denotes the written entry), then renames over the target (same
//   directory, atomic, never follows a link);
// - one transfer at a time: a second begin/get answers `busy`;
// - memory is bounded: one 128 KiB chunk is decoded at a time, a download
//   keeps at most `SESSION_FILE_CHUNK_WINDOW` unacked chunks in flight;
// - invariant 9: a path, a file name or file content is never logged. Logs
//   carry transfer ids, directions, sizes and codes only.
import { createHash, type Hash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, sep } from 'node:path';

import {
  type FileListEntry,
  type FileTransferCode,
  normalizeAgentRelativePath,
  parseArchiveDir,
  SESSION_ARCHIVE_MAX_ENTRIES,
  SESSION_FILE_CHUNK_BYTES,
  SESSION_FILE_CHUNK_WINDOW,
  SESSION_FILE_DIRS,
  SESSION_FILE_LIST_MAX_BYTES,
  SESSION_FILE_LIST_MAX_ENTRIES,
  SESSION_FILE_MAX_BYTES_CEILING,
  type SessionFrame,
} from '@agents-jukebox/shared';

import {
  ArchiveError,
  type ArchiveErrorCode,
  type ArchivePlan,
  planArchive,
  readTar,
  tarChunks,
} from './archive.js';
import type { Logger } from './log.js';

/** A transfer with no accepted frame for this long is aborted (the console
 *  bounds its own wait at 30 s; this is the backstop). */
export const FILE_TRANSFER_IDLE_MS = 120_000;
/** Staging prefix in the target directory; renamed over the target on commit. */
export const FILE_TEMP_PREFIX = '.jukebox-upload-';
/** Linux `O_PATH` (asm-generic/fcntl.h): a bare reference to an entry that
 *  needs no read permission. Node does not export it. Holding one keeps the
 *  entry's inode from being freed, so its dev/ino cannot be recycled while the
 *  transfer runs (ext4 reuses a just-unlinked inode number immediately). */
const O_PATH = 0o10000000;

export interface FileServiceOptions {
  home: string;
  /** ChannelClient.sendAsync; false = channel gone, fail the transfer. */
  send: (frame: SessionFrame) => Promise<boolean>;
  /** Host callback: journal + send the `file` event. */
  emitFile: (sessionId: string, path: string, bytes: number) => void;
  log: Logger;
  /** Test seam. */
  idleMs?: number;
  /** Test seam: the chunk write syscall; must return the bytes written. */
  writeChunk?: (fd: number, buffer: Buffer, offset: number) => number;
  /** Test seam: the archive-merge rename; a throw exercises the rollback. */
  rename?: (oldPath: string, newPath: string) => void;
}

interface PutState {
  kind: 'put';
  transferId: string;
  sessionId: string;
  relativePath: string;
  /** The verified parent directory: the temp and the rename are named through
   *  this descriptor, so a swapped parent pathname cannot redirect the write. */
  dirFd: number;
  /** The requested parent pathname, resolved against the real home at begin.
   *  Publish re-checks it against `dirFd`'s inode: a parent renamed during the
   *  transfer would receive the bytes while the console reported a path that
   *  no longer denotes them. */
  parentPath: string;
  tempName: string;
  targetName: string;
  /** The entry the target name held at begin (dev/ino), when it existed. A
   *  different entry at publish time fails the transfer. */
  targetEntry: { dev: number; ino: number } | undefined;
  /** O_PATH reference pinning the entry `targetEntry` describes until publish:
   *  while it is open the kernel cannot free or recycle that inode, so an
   *  unlink/recreate mid-transfer always presents a different dev/ino. */
  targetFd: number | undefined;
  fd: number;
  closed: boolean;
  expected: number;
  received: number;
  chunkIndex: number;
  hash: Hash;
  timer: NodeJS.Timeout | undefined;
}

interface ExportState {
  kind: 'export';
  transferId: string;
  bytes: number;
  entries: number;
  chunkCount: number;
  sent: number;
  acked: number;
  iterator: Iterator<Buffer>;
  timer: NodeJS.Timeout | undefined;
}

interface ImportState {
  kind: 'import';
  transferId: string;
  dir: string;
  expected: number;
  received: number;
  chunkIndex: number;
  chunks: Buffer[];
  hash: Hash;
  limits: number;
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

type TransferState = PutState | GetState | ExportState | ImportState;

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function isSafeTransferId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

/** The inode an open descriptor actually holds. `/proc/self/fd/<fd>` is
 *  resolved by the kernel, so a pathname swapped between the containment
 *  check and the open cannot hide what was opened (the sandbox is Linux). */
export function descriptorTarget(fd: number): string | undefined {
  try {
    return realpathSync(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

/** Open a directory and anchor every later operation to its DESCRIPTOR: the
 *  opened inode must be a real directory under `realHome`, not the pathname
 *  that was checked a moment earlier. `O_NOFOLLOW` makes a final component
 *  that is a symlink fail the open instead of being followed. */
export function openDirContained(path: string, realHome: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  const target = descriptorTarget(fd);
  let ok = target !== undefined && isUnder(target, realHome);
  if (ok) {
    try {
      ok = fstatSync(fd).isDirectory();
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    try {
      closeSync(fd);
    } catch {
      // Nothing to close.
    }
    return undefined;
  }
  return fd;
}

/** Name one entry through a verified directory descriptor: the kernel resolves
 *  the name in that inode, never through a pathname the harness could swap. */
export function atDirectory(fd: number, name: string): string {
  return `/proc/self/fd/${fd}/${name}`;
}

/** Walk a multi-segment relative directory from an anchor descriptor one
 *  verified level at a time: no slash-bearing pathname is ever handed to the
 *  kernel, so a component swapped for a symlink between two opens cannot
 *  redirect the walk. Zero segments yields the anchor itself (`owned: false`;
 *  every other result is the caller's to close). */
function openDirChain(
  anchorFd: number,
  segments: string[],
  realHome: string,
): { fd: number; owned: boolean } | undefined {
  if (segments.length === 0) {
    return { fd: anchorFd, owned: false };
  }
  let fd = anchorFd;
  let owned = false;
  for (const segment of segments) {
    const next = openDirContained(atDirectory(fd, segment), realHome);
    if (owned) {
      closeSync(fd);
    }
    if (next === undefined) {
      return undefined;
    }
    fd = next;
    owned = true;
  }
  return { fd, owned };
}

/** Split an archive-relative path into its parent segments and final name. */
function splitLastSegment(relPath: string): { parentSegs: string[]; name: string } {
  const segments = relPath.split('/');
  const name = segments.pop() ?? '';
  return { parentSegs: segments, name };
}

/**
 * Resolve an archive-export directory from its REQUESTED relative components
 * through the anchored walk: every component is opened `O_DIRECTORY |
 * O_NOFOLLOW` from the previous descriptor, so a symlink (even one pointing
 * inside the home) or a non-directory component can never select another
 * subtree. The returned path is the kernel-resolved target of the verified
 * final descriptor; a present component that is not a real in-home directory
 * is `invalid_path`, a missing one `not_found`.
 */
function resolveExportDir(
  realHome: string,
  relative: string,
): { dir: string } | { code: 'not_found' | 'invalid_path' } {
  const anchor = openDirContained(realHome, realHome);
  if (anchor === undefined) {
    return { code: 'not_found' };
  }
  let fd = anchor;
  let owned = false;
  for (const segment of relative.split('/')) {
    const next = openDirContained(atDirectory(fd, segment), realHome);
    if (next === undefined) {
      let present = false;
      try {
        lstatSync(atDirectory(fd, segment));
        present = true;
      } catch {
        // A missing component is a plain not-found.
      }
      if (owned) {
        closeSync(fd);
      }
      return { code: present ? 'invalid_path' : 'not_found' };
    }
    if (owned) {
      closeSync(fd);
    }
    fd = next;
    owned = true;
  }
  const dir = descriptorTarget(fd);
  if (owned) {
    closeSync(fd);
  }
  return dir !== undefined && isUnder(dir, realHome) ? { dir } : { code: 'not_found' };
}

/**
 * Create or validate ONE managed directory component anchored to a verified
 * parent descriptor. The entry is created (or adopted) through
 * `/proc/self/fd/<parentFd>/<name>`, so a parent pathname swapped for a
 * symlink after the parent was checked cannot redirect the mkdir outside the
 * home. The result must be a real directory (never a symlink, `O_NOFOLLOW`)
 * whose kernel-resolved path stays under `realHome`.
 */
export function ensureDirectoryAt(
  parentFd: number,
  name: string,
  realHome: string,
): number | undefined {
  try {
    mkdirSync(atDirectory(parentFd, name), { mode: 0o755 });
  } catch (err) {
    // Existing entry: refused below unless it is a real directory in-home.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return undefined;
    }
  }
  return openDirContained(atDirectory(parentFd, name), realHome);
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
  private readonly writeChunk: (fd: number, buffer: Buffer, offset: number) => number;
  private readonly rename: (oldPath: string, newPath: string) => void;
  private active: TransferState | undefined;
  /** Frames are handled in arrival order, one at a time (the pump awaits the
   *  socket flush, and an ack must never be observed before its chunk). */
  private chain: Promise<void> = Promise.resolve();

  constructor(options: FileServiceOptions) {
    this.options = options;
    this.idleMs = options.idleMs ?? FILE_TRANSFER_IDLE_MS;
    this.writeChunk = options.writeChunk ?? ((fd, buffer, offset) => writeSync(fd, buffer, offset));
    this.rename = options.rename ?? renameSync;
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
        if (this.active?.kind === 'import') {
          this.chunkImport(frame);
        } else {
          await this.chunk(frame);
        }
        return;
      case 'file_put_end':
        if (this.active?.kind === 'import') {
          this.endImport(frame);
        } else {
          this.endPut(frame);
        }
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
        if (this.active?.kind === 'export') {
          await this.ackExport(frame);
        } else {
          await this.ack(frame);
        }
        return;
      case 'file_export':
        await this.beginExport(frame);
        return;
      case 'file_import_begin':
        this.beginImport(frame);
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
      // Anchor the chain at the verified home DESCRIPTOR: `uploads` and every
      // intermediate directory are created or validated through their parent
      // descriptor, so a pathname swapped between two components cannot
      // redirect a mkdir outside the home.
      let dirFd = openDirContained(realHome, realHome);
      if (dirFd === undefined) {
        this.replyResult(frame.transferId, false, 'invalid_path');
        this.reject('upload', frame.bytes);
        return;
      }
      for (let index = 0; index < segments.length - 1; index += 1) {
        const next = ensureDirectoryAt(dirFd, segments[index] as string, realHome);
        if (next === undefined) {
          closeSync(dirFd);
          this.replyResult(frame.transferId, false, 'invalid_path');
          this.reject('upload', frame.bytes);
          return;
        }
        closeSync(dirFd);
        dirFd = next;
      }
      const targetName = segments.at(-1) as string;
      const parentPath = join(realHome, ...segments.slice(0, -1));
      const tempName = `${FILE_TEMP_PREFIX}${frame.transferId}.part`;
      // Every name below resolves in the verified parent inode, so the
      // harness swapping the directory pathname after the checks cannot
      // redirect the temp create, the rename or the cleanup.
      let fd: number | undefined;
      let targetFd: number | undefined;
      const refuse = (code: FileTransferCode): void => {
        if (targetFd !== undefined) {
          try {
            closeSync(targetFd);
          } catch {
            // Already closed.
          }
          targetFd = undefined;
        }
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
          fd = undefined;
        }
        try {
          unlinkSync(atDirectory(dirFd, tempName));
        } catch {
          // Absent: never created.
        }
        try {
          closeSync(dirFd);
        } catch {
          // Already closed.
        }
        this.replyResult(frame.transferId, false, code);
        this.reject('upload', frame.bytes);
      };
      let targetEntry: { dev: number; ino: number } | undefined;
      let existing: Stats | undefined;
      try {
        existing = lstatSync(atDirectory(dirFd, targetName));
      } catch {
        // Absent: a new file. `wx` below never follows a link either.
      }
      if (existing !== undefined) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          refuse('invalid_path');
          return;
        }
        try {
          // Pin the entry the name holds: while this descriptor is open the
          // kernel cannot reuse the inode, so an unlink/recreate on a
          // filesystem that recycles inode numbers (ext4) cannot hand the
          // replacement the same dev/ino and slip past the publish check.
          targetFd = openSync(atDirectory(dirFd, targetName), O_PATH | fsConstants.O_NOFOLLOW);
          const pinned = fstatSync(targetFd);
          if (!pinned.isFile() || pinned.dev !== existing.dev || pinned.ino !== existing.ino) {
            refuse('invalid_path');
            return;
          }
          targetEntry = { dev: pinned.dev, ino: pinned.ino };
        } catch {
          refuse('invalid_path');
          return;
        }
      }
      try {
        // Read-write so publish can re-read the bytes through this descriptor.
        fd = openSync(atDirectory(dirFd, tempName), 'wx+', 0o600);
      } catch {
        refuse('io');
        return;
      }
      const opened = descriptorTarget(fd);
      let regular = false;
      if (opened !== undefined && isUnder(opened, realHome)) {
        try {
          regular = fstatSync(fd).isFile();
        } catch {
          regular = false;
        }
      }
      if (!regular) {
        refuse('invalid_path');
        return;
      }
      const state: PutState = {
        kind: 'put',
        transferId: frame.transferId,
        sessionId: frame.sessionId,
        relativePath: relative,
        dirFd,
        parentPath,
        tempName,
        targetName,
        targetEntry,
        targetFd,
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
    // A short write (storage pressure, a signal) is not success: loop until
    // every byte landed and hash only what actually reached the file.
    let offset = 0;
    try {
      while (offset < bytes.length) {
        const written = this.writeChunk(state.fd, bytes, offset);
        if (!Number.isInteger(written) || written <= 0 || written > bytes.length - offset) {
          throw new Error('short write');
        }
        state.hash.update(bytes.subarray(offset, offset + written));
        offset += written;
      }
    } catch {
      this.failPut(state, 'io');
      return;
    }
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
      // Flush the chunk writes, then bind publication to the bytes the
      // descriptor actually holds: the declared digest was checked against
      // the chunk stream before it was written, but a writer that shares the
      // sandbox can alter the staging inode in place after the last chunk.
      // Read the file back through `state.fd` (never through the name) and
      // require the declared digest and length immediately before the rename,
      // with no await in between, so the verify→rename window is the runtime's
      // minimum.
      fsyncSync(state.fd);
      const published = createHash('sha256');
      const scratch = Buffer.allocUnsafe(
        Math.min(SESSION_FILE_CHUNK_BYTES, Math.max(state.expected, 1)),
      );
      let verified = 0;
      while (verified < state.expected) {
        const read = readSync(
          state.fd,
          scratch,
          0,
          Math.min(scratch.length, state.expected - verified),
          verified,
        );
        if (read <= 0) {
          break;
        }
        published.update(scratch.subarray(0, read));
        verified += read;
      }
      if (
        verified !== state.expected ||
        fstatSync(state.fd).size !== state.expected ||
        published.digest('hex') !== frame.sha256
      ) {
        this.failPut(state, 'digest_mismatch');
        return;
      }
      // The success frame reports the path the console asked for, so publish
      // must still be able to name the written entry by that path. Require the
      // requested parent PATHNAME to resolve to the verified parent inode (a
      // directory renamed during the transfer would receive the bytes while
      // the console reported a path that no longer denotes them) and the
      // target name not to have become a different entry than begin saw.
      const parent = fstatSync(state.dirFd);
      let parentNow: Stats;
      try {
        parentNow = lstatSync(state.parentPath);
      } catch {
        this.failPut(state, 'invalid_path');
        return;
      }
      let targetNow: Stats | undefined;
      try {
        targetNow = lstatSync(atDirectory(state.dirFd, state.targetName));
      } catch {
        targetNow = undefined;
      }
      // The destination must still be what begin saw. `targetFd` pins the
      // begin-time inode for the whole transfer, so a delete/recreate cannot
      // present the same dev/ino: any other entry is a mid-transfer
      // replacement and the rename would silently drop it.
      const targetChanged =
        state.targetEntry === undefined
          ? targetNow !== undefined // absent at begin: any entry now is new
          : targetNow === undefined || // present at begin: it must still exist
            targetNow.isSymbolicLink() ||
            !targetNow.isFile() ||
            targetNow.dev !== state.targetEntry.dev ||
            targetNow.ino !== state.targetEntry.ino;
      if (
        parentNow.isSymbolicLink() ||
        !parentNow.isDirectory() ||
        parentNow.dev !== parent.dev ||
        parentNow.ino !== parent.ino ||
        targetChanged
      ) {
        this.failPut(state, 'invalid_path');
        return;
      }
      // Bind publication to the inode that was actually written. Node exposes
      // no renameat2/linkat, so immediately before the rename the staging NAME
      // must still denote the very inode `state.fd` holds (dev/ino/size, and a
      // regular file, not a symlink): a staging entry swapped mid-transfer
      // fails the transfer instead of being published under a successful
      // digest. This compare-then-rename is the strongest primitive the
      // runtime offers — the remaining race is narrowed to the syscall gap
      // between the check and the rename, not eliminated.
      const opened = fstatSync(state.fd);
      let staged: Stats;
      try {
        staged = lstatSync(atDirectory(state.dirFd, state.tempName));
      } catch {
        this.failPut(state, 'io');
        return;
      }
      if (
        !opened.isFile() ||
        !staged.isFile() ||
        staged.isSymbolicLink() ||
        staged.dev !== opened.dev ||
        staged.ino !== opened.ino ||
        staged.size !== opened.size
      ) {
        this.failPut(state, 'io');
        return;
      }
      closeSync(state.fd);
      state.closed = true;
      // Rename through the verified descriptor: the target name resolves in
      // the same inode the temp was created in, so a swapped parent pathname
      // cannot redirect the commit.
      renameSync(
        atDirectory(state.dirFd, state.tempName),
        atDirectory(state.dirFd, state.targetName),
      );
    } catch {
      this.cleanupPut(state);
      this.active = undefined;
      this.replyResult(state.transferId, false, 'io');
      this.reject('upload', state.received);
      return;
    }
    try {
      closeSync(state.dirFd);
    } catch {
      // The file is committed; a leaked directory descriptor must not turn
      // the upload into a reported failure.
    }
    if (state.targetFd !== undefined) {
      try {
        closeSync(state.targetFd);
      } catch {
        // The file is committed; releasing the pin must not fail the upload.
      }
      state.targetFd = undefined;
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
    if (state.targetFd !== undefined) {
      try {
        closeSync(state.targetFd);
      } catch {
        // Already closed.
      }
      state.targetFd = undefined;
    }
    try {
      unlinkSync(atDirectory(state.dirFd, state.tempName));
    } catch {
      // Already gone (or renamed over the target).
    }
    try {
      closeSync(state.dirFd);
    } catch {
      // Already closed.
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
    let fd: number;
    let size: number;
    try {
      const realHome = realpathSync(this.options.home);
      const real = realpathSync(join(realHome, ...relative.split('/')));
      if (!isUnder(real, realHome)) {
        this.replyResult(frame.transferId, false, 'not_found');
        this.reject('download');
        return;
      }
      try {
        // O_NONBLOCK: a FIFO without a writer would otherwise block this
        // synchronous open forever, hanging the whole session host. For a
        // regular file the flag is a no-op; the fd check below rejects every
        // non-regular type (FIFO, socket, device).
        fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      } catch {
        this.replyResult(frame.transferId, false, 'io');
        this.reject('download');
        return;
      }
      // Verify the DESCRIPTOR, never the pathname: the harness may replace
      // `real` between the check above and the open. The size announced to the
      // console is the one this descriptor serves, so a later swap cannot make
      // the byte count lie either.
      try {
        const opened = descriptorTarget(fd);
        if (opened === undefined || !isUnder(opened, realHome)) {
          closeSync(fd);
          this.replyResult(frame.transferId, false, 'not_found');
          this.reject('download');
          return;
        }
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
          closeSync(fd);
          this.replyResult(frame.transferId, false, 'not_regular');
          this.reject('download');
          return;
        }
        size = stat.size;
      } catch {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
        this.replyResult(frame.transferId, false, 'io');
        this.reject('download');
        return;
      }
    } catch {
      this.replyResult(frame.transferId, false, 'not_found');
      this.reject('download');
      return;
    }
    if (size > frame.limits.maxBytes) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
      this.replyResult(frame.transferId, false, 'too_large');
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
            truncated: false,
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
      const candidates: FileListEntry[] = [];
      for (const entry of readdirSync(realDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) {
          continue;
        }
        const stat = statSync(join(realDir, entry.name));
        candidates.push({
          name: entry.name,
          bytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
      candidates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      // A listing must fit ONE channel frame (the console closes the channel
      // on a larger frame, taking the chat with it): the sorted prefix is cut
      // by the serialized-byte budget, exactly, and the cut is reported.
      // `[]` is two bytes of the envelope; each further entry adds its JSON
      // plus one comma.
      const envelope =
        Buffer.byteLength(
          JSON.stringify({
            type: 'file_list_result',
            requestId: frame.requestId,
            ok: true,
            entries: [],
            truncated: true,
          }),
        ) - 2;
      const entries: FileListEntry[] = [];
      let used = 0;
      let truncated = false;
      for (const candidate of candidates) {
        if (entries.length >= SESSION_FILE_LIST_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        const size = Buffer.byteLength(JSON.stringify(candidate));
        const next = used === 0 ? size : used + 1 + size;
        if (envelope + next > SESSION_FILE_LIST_MAX_BYTES) {
          truncated = true;
          break;
        }
        used = next;
        entries.push(candidate);
      }
      void this.options.send({
        type: 'file_list_result',
        requestId: frame.requestId,
        ok: true,
        entries,
        truncated,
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

  // --- archive export -------------------------------------------------------

  private async beginExport(frame: Extract<SessionFrame, { type: 'file_export' }>): Promise<void> {
    if (this.active !== undefined) {
      this.replyExportBegin(frame.transferId, false, undefined, undefined, 'busy');
      this.reject('download');
      return;
    }
    const relative = parseArchiveDir(frame.dir);
    if (
      !isSafeTransferId(frame.transferId) ||
      relative === undefined ||
      !isValidLimits(frame.limits?.maxBytes)
    ) {
      this.replyExportBegin(frame.transferId, false, undefined, undefined, 'invalid_path');
      this.reject('download');
      return;
    }
    let realDir: string;
    try {
      const realHome = realpathSync(this.options.home);
      const resolved = resolveExportDir(realHome, relative);
      if ('code' in resolved) {
        this.replyExportBegin(frame.transferId, false, undefined, undefined, resolved.code);
        this.reject('download');
        return;
      }
      realDir = resolved.dir;
    } catch {
      this.replyExportBegin(frame.transferId, false, undefined, undefined, 'not_found');
      this.reject('download');
      return;
    }
    let plan: ArchivePlan;
    try {
      plan = planArchive(realDir, { maxBytes: frame.limits.maxBytes });
    } catch (err) {
      this.replyExportBegin(
        frame.transferId,
        false,
        undefined,
        undefined,
        archiveTransferCode(err),
      );
      this.reject('download');
      return;
    }
    const state: ExportState = {
      kind: 'export',
      transferId: frame.transferId,
      bytes: plan.bytes,
      entries: plan.entries.length,
      chunkCount: Math.ceil(plan.bytes / SESSION_FILE_CHUNK_BYTES),
      sent: 0,
      acked: 0,
      iterator: tarChunks(realDir, plan.entries, SESSION_FILE_CHUNK_BYTES),
      timer: undefined,
    };
    this.active = state;
    this.touch(state);
    this.replyExportBegin(frame.transferId, true, plan.bytes, plan.entries.length);
    if (state.chunkCount === 0) {
      this.finishExport(state);
      return;
    }
    await this.pumpExport(state);
  }

  private async pumpExport(state: ExportState): Promise<void> {
    while (
      this.active === state &&
      state.sent - state.acked < SESSION_FILE_CHUNK_WINDOW &&
      state.sent < state.chunkCount
    ) {
      const wanted = Math.min(
        SESSION_FILE_CHUNK_BYTES,
        state.bytes - state.sent * SESSION_FILE_CHUNK_BYTES,
      );
      const pieces: Buffer[] = [];
      let length = 0;
      while (length < wanted) {
        let next: IteratorResult<Buffer>;
        try {
          next = state.iterator.next();
        } catch {
          this.failExport(state, 'io');
          return;
        }
        if (next.done === true) {
          break;
        }
        pieces.push(next.value);
        length += next.value.length;
      }
      if (length === 0 || length > SESSION_FILE_CHUNK_BYTES) {
        this.failExport(state, 'io');
        return;
      }
      const data = pieces.length === 1 ? (pieces[0] as Buffer) : Buffer.concat(pieces, length);
      const sent = await this.options.send({
        type: 'file_chunk',
        transferId: state.transferId,
        chunkIndex: state.sent,
        data: data.toString('base64'),
      });
      if (!sent || this.active !== state) {
        if (this.active === state) {
          this.failExport(state, 'io');
        }
        return;
      }
      state.sent += 1;
      this.touch(state);
    }
  }

  private async ackExport(frame: Extract<SessionFrame, { type: 'file_chunk_ack' }>): Promise<void> {
    const state = this.active;
    if (
      state?.kind !== 'export' ||
      state.transferId !== frame.transferId ||
      frame.chunkIndex !== state.acked
    ) {
      this.reject('download');
      return;
    }
    state.acked += 1;
    this.touch(state);
    if (state.acked === state.chunkCount) {
      this.finishExport(state);
      return;
    }
    await this.pumpExport(state);
  }

  private finishExport(state: ExportState): void {
    this.clearIdle(state);
    state.iterator.return?.(undefined);
    this.active = undefined;
    void this.options.send({ type: 'file_end', transferId: state.transferId });
  }

  private failExport(state: ExportState, code: FileTransferCode): void {
    this.clearIdle(state);
    state.iterator.return?.(undefined);
    this.active = undefined;
    this.replyExportBegin(state.transferId, false, state.bytes, state.entries, code);
    this.reject('download');
  }

  // --- archive import -------------------------------------------------------

  private beginImport(frame: Extract<SessionFrame, { type: 'file_import_begin' }>): void {
    if (this.active !== undefined) {
      this.replyResult(frame.transferId, false, 'busy');
      this.reject('upload');
      return;
    }
    const relative = parseArchiveDir(frame.dir);
    if (
      !isSafeTransferId(frame.transferId) ||
      relative === undefined ||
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
    const state: ImportState = {
      kind: 'import',
      transferId: frame.transferId,
      dir: relative,
      expected: frame.bytes,
      received: 0,
      chunkIndex: 0,
      chunks: [],
      hash: createHash('sha256'),
      limits: frame.limits.maxBytes,
      timer: undefined,
    };
    this.active = state;
    this.touch(state);
    this.replyResult(frame.transferId, true);
  }

  private chunkImport(frame: Extract<SessionFrame, { type: 'file_chunk' }>): void {
    const state = this.active;
    if (
      state?.kind !== 'import' ||
      state.transferId !== frame.transferId ||
      frame.chunkIndex !== state.chunkIndex
    ) {
      this.reject('upload');
      return;
    }
    const bytes = Buffer.from(frame.data, 'base64');
    if (bytes.length > SESSION_FILE_CHUNK_BYTES || state.received + bytes.length > state.expected) {
      this.failImport(state, 'too_large');
      return;
    }
    state.chunks.push(bytes);
    state.hash.update(bytes);
    state.received += bytes.length;
    state.chunkIndex += 1;
    this.touch(state);
  }

  private endImport(frame: Extract<SessionFrame, { type: 'file_put_end' }>): void {
    const state = this.active;
    if (state?.kind !== 'import' || state.transferId !== frame.transferId) {
      this.reject('upload');
      return;
    }
    if (state.received !== state.expected) {
      this.failImport(state, 'invalid_transfer');
      return;
    }
    if (state.hash.digest('hex') !== frame.sha256) {
      this.failImport(state, 'digest_mismatch');
      return;
    }
    const body = Buffer.concat(state.chunks, state.received);
    state.chunks = [];
    try {
      const result = this.extractArchiveBody(state.dir, body, state.limits, state.transferId);
      this.clearIdle(state);
      this.active = undefined;
      void this.options.send({
        type: 'file_import_result',
        transferId: state.transferId,
        ok: true,
        bytes: result.bytes,
        entries: result.entries,
      });
    } catch (err) {
      this.failImport(state, archiveTransferCode(err));
    }
  }

  private failImport(state: ImportState, code: FileTransferCode): void {
    this.clearIdle(state);
    state.chunks = [];
    this.active = undefined;
    void this.options.send({
      type: 'file_import_result',
      transferId: state.transferId,
      ok: false,
      code,
    });
    this.reject('upload', state.received);
  }

  /** Parse the tar before touching the home, extract it into a fresh temp
   *  directory inside the target, plan the complete merge (nested parents,
   *  collisions, symlinks) before applying anything, then execute each rename
   *  through per-level verified descriptors. Any failure rolls the applied
   *  operations back in reverse: the target is left as it was. */
  private extractArchiveBody(
    dir: string,
    body: Buffer,
    maxBytes: number,
    transferId: string,
  ): { bytes: number; entries: number } {
    // Parse and validate the whole body FIRST: a traversal, link, duplicate or
    // oversized entry is refused before the destination is even created.
    const entries = readTar(body, {
      maxBytes,
      maxEntries: SESSION_ARCHIVE_MAX_ENTRIES,
    });
    const realHome = realpathSync(this.options.home);
    // Anchor at the verified home DESCRIPTOR and create/validate every target
    // component through its parent descriptor (#379 r2): a pathname swapped
    // between two components cannot redirect the import outside the home.
    let dirFd = openDirContained(realHome, realHome);
    if (dirFd === undefined) {
      throw new ArchiveError('io');
    }
    for (const segment of dir.split('/')) {
      const next = ensureDirectoryAt(dirFd, segment, realHome);
      closeSync(dirFd);
      if (next === undefined) {
        throw new ArchiveError('invalid_entry');
      }
      dirFd = next;
    }
    const targetFd = dirFd;
    const tempName = `${FILE_TEMP_PREFIX}import-${transferId}`;
    // Replaced entries wait here until the import commits (or a rollback
    // proves each one restored). Anchored directly under the target, next to
    // the staging tree, so a failed rollback can preserve it while the
    // staging tree is still removed.
    const backupName = `${FILE_TEMP_PREFIX}backup-${transferId}`;
    const root = (rel: string): string =>
      atDirectory(targetFd, rel === '' ? tempName : `${tempName}/${rel}`);
    let stagingFd: number | undefined;
    let backupFd: number | undefined;
    let backupCreated = false;
    let rollbackIncomplete = false;
    try {
      mkdirSync(root(''), { mode: 0o700 });
      stagingFd = openDirContained(root(''), realHome);
      if (stagingFd === undefined) {
        throw new ArchiveError('io');
      }
      const ensureDir = (relDir: string): void => {
        if (relDir === '') {
          return;
        }
        let partial = '';
        for (const segment of relDir.split('/')) {
          partial = partial === '' ? segment : `${partial}/${segment}`;
          const path = root(partial);
          try {
            const stat = lstatSync(path);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
              throw new ArchiveError('invalid_entry');
            }
          } catch (err) {
            if (err instanceof ArchiveError) {
              throw err;
            }
            mkdirSync(path, { mode: 0o700 });
          }
        }
      };
      for (const entry of entries) {
        if (entry.kind !== 'dir') {
          continue;
        }
        ensureDir(entry.relPath);
        try {
          const stat = lstatSync(root(entry.relPath));
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new ArchiveError('invalid_entry');
          }
        } catch (err) {
          if (err instanceof ArchiveError) {
            throw err;
          }
          mkdirSync(root(entry.relPath), { mode: 0o700 });
        }
      }
      let bytes = 0;
      for (const entry of entries) {
        if (entry.kind !== 'file') {
          continue;
        }
        const slash = entry.relPath.lastIndexOf('/');
        ensureDir(slash === -1 ? '' : entry.relPath.slice(0, slash));
        const data = entry.data ?? Buffer.alloc(0);
        let fd: number;
        try {
          fd = openSync(root(entry.relPath), 'wx', 0o600);
        } catch {
          throw new ArchiveError('io');
        }
        try {
          let offset = 0;
          while (offset < data.length) {
            const written = writeSync(fd, data, offset, data.length - offset);
            if (!Number.isInteger(written) || written <= 0) {
              throw new ArchiveError('io');
            }
            offset += written;
          }
          fsyncSync(fd);
        } catch (err) {
          throw err instanceof ArchiveError ? err : new ArchiveError('io');
        } finally {
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
        }
        bytes += data.length;
      }
      const verify = (relDir: string): void => {
        for (const name of readdirSync(root(relDir))) {
          const rel = relDir === '' ? name : `${relDir}/${name}`;
          const stat = lstatSync(root(rel));
          if (stat.isSymbolicLink()) {
            throw new ArchiveError('invalid_entry');
          }
          if (stat.isDirectory()) {
            verify(rel);
          } else if (!stat.isFile()) {
            throw new ArchiveError('invalid_entry');
          }
        }
      };
      verify('');
      // Plan the complete merge BEFORE touching the target: every nested
      // parent, collision, type mismatch and symlink is resolved through the
      // target's verified descriptors while the target is still byte-for-byte
      // what it was. New parents become explicit mkdir operations, so the
      // apply phase never infers structure it did not plan.
      const mkdirs: string[] = [];
      const files: Array<{ srcRel: string; dstRel: string; replace: boolean }> = [];
      const plan = (srcRel: string, dstRel: string, destFd: number | undefined): void => {
        for (const name of readdirSync(root(srcRel)).sort()) {
          const src = srcRel === '' ? name : `${srcRel}/${name}`;
          const dst = dstRel === '' ? name : `${dstRel}/${name}`;
          const srcStat = lstatSync(root(src));
          let dstStat: Stats | undefined;
          if (destFd !== undefined) {
            try {
              dstStat = lstatSync(atDirectory(destFd, name));
            } catch {
              dstStat = undefined;
            }
          }
          if (srcStat.isDirectory()) {
            if (dstStat !== undefined && destFd !== undefined) {
              if (dstStat.isSymbolicLink() || !dstStat.isDirectory()) {
                throw new ArchiveError('invalid_entry');
              }
              const child = openDirContained(atDirectory(destFd, name), realHome);
              if (child === undefined) {
                throw new ArchiveError('invalid_entry');
              }
              try {
                plan(src, dst, child);
              } finally {
                closeSync(child);
              }
              continue;
            }
            mkdirs.push(dst);
            plan(src, dst, undefined);
            continue;
          }
          if (dstStat !== undefined && (dstStat.isSymbolicLink() || !dstStat.isFile())) {
            throw new ArchiveError('invalid_entry');
          }
          files.push({ srcRel: src, dstRel: dst, replace: dstStat !== undefined });
        }
      };
      plan('', '', targetFd);

      // Apply through per-level verified descriptors: no slash-bearing target
      // pathname, so an intermediate directory swapped after the plan is
      // refused by the next open instead of being followed. A replaced file is
      // first moved into a backup directory anchored by its own verified
      // descriptor; every operation records the inode identity it must see
      // again at rollback time (its parent directory and the backup entry), so
      // a directory renamed or swapped before the rollback can never redirect
      // a restore or make an unverified backup eligible for deletion.
      try {
        mkdirSync(atDirectory(targetFd, backupName), { mode: 0o700 });
      } catch {
        // A leftover from an earlier incomplete rollback is never adopted or
        // overwritten: it is the operator's evidence.
        throw new ArchiveError('io');
      }
      backupCreated = true;
      backupFd = openDirContained(atDirectory(targetFd, backupName), realHome);
      if (backupFd === undefined) {
        throw new ArchiveError('io');
      }
      const backupDir = backupFd;
      const backupDirStat = fstatSync(backupDir);
      const backupDirDev = backupDirStat.dev;
      const backupDirIno = backupDirStat.ino;
      const stagingDir = stagingFd;
      type BackupRef = { entry: string; dev: number; ino: number };
      type Applied =
        | { kind: 'mkdir'; rel: string; created: boolean; parentDev: number; parentIno: number }
        | {
            kind: 'file';
            parentSegs: string[];
            parentDev: number;
            parentIno: number;
            name: string;
            backup: BackupRef | undefined;
            renamed: boolean;
          };
      const applied: Applied[] = [];
      let backupSeq = 0;
      /** Reverse-order undo. Returns false when a replaced entry could not be
       *  restored and verified: its backup is left in the backup directory
       *  (never deleted), the remaining operations still roll back. */
      const rollback = (): boolean => {
        let complete = true;
        for (let index = applied.length - 1; index >= 0; index -= 1) {
          const op = applied[index] as Applied;
          try {
            if (op.kind === 'mkdir') {
              if (!op.created) {
                continue;
              }
              const { parentSegs, name } = splitLastSegment(op.rel);
              const parent = openDirChain(targetFd, parentSegs, realHome);
              if (parent === undefined) {
                continue;
              }
              try {
                const stat = fstatSync(parent.fd);
                if (stat.dev !== op.parentDev || stat.ino !== op.parentIno) {
                  continue;
                }
                // Only an empty directory is removed: one that took restored
                // content back stays.
                rmdirSync(atDirectory(parent.fd, name));
              } finally {
                if (parent.owned) {
                  closeSync(parent.fd);
                }
              }
              continue;
            }
            const parent = openDirChain(targetFd, op.parentSegs, realHome);
            if (parent === undefined) {
              if (op.backup !== undefined || op.renamed) {
                complete = false;
              }
              continue;
            }
            try {
              const stat = fstatSync(parent.fd);
              if (stat.dev !== op.parentDev || stat.ino !== op.parentIno) {
                if (op.backup !== undefined || op.renamed) {
                  complete = false;
                }
                continue;
              }
              if (op.backup === undefined) {
                if (op.renamed) {
                  try {
                    unlinkSync(atDirectory(parent.fd, op.name));
                  } catch (err) {
                    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                      complete = false;
                    }
                  }
                }
                continue;
              }
              // The backup directory and the backup entry must still be the
              // exact inodes recorded at apply time: an unverified backup is
              // never consumed by the restore.
              const dirStat = fstatSync(backupDir);
              if (dirStat.dev !== backupDirDev || dirStat.ino !== backupDirIno) {
                complete = false;
                continue;
              }
              let backupEntry: Stats;
              try {
                backupEntry = lstatSync(atDirectory(backupDir, op.backup.entry));
              } catch {
                complete = false;
                continue;
              }
              if (
                !backupEntry.isFile() ||
                backupEntry.dev !== op.backup.dev ||
                backupEntry.ino !== op.backup.ino
              ) {
                complete = false;
                continue;
              }
              // One anchored rename puts the original back over the applied
              // file (atomically replacing it) and consumes the backup name.
              renameSync(atDirectory(backupDir, op.backup.entry), atDirectory(parent.fd, op.name));
              // Prove the restored name is the backup's inode through the
              // SAME anchored parent (fstat of the opened entry vs the lstat
              // identity recorded at apply) before the cleanup may remove the
              // backup directory.
              const restored = openSync(
                atDirectory(parent.fd, op.name),
                O_PATH | fsConstants.O_NOFOLLOW,
              );
              try {
                const restoredStat = fstatSync(restored);
                if (
                  !restoredStat.isFile() ||
                  restoredStat.dev !== op.backup.dev ||
                  restoredStat.ino !== op.backup.ino
                ) {
                  complete = false;
                }
              } finally {
                closeSync(restored);
              }
            } finally {
              if (parent.owned) {
                closeSync(parent.fd);
              }
            }
          } catch {
            if (op.kind === 'file' && (op.backup !== undefined || op.renamed)) {
              complete = false;
            }
          }
        }
        return complete;
      };
      try {
        for (const rel of mkdirs) {
          const { parentSegs, name } = splitLastSegment(rel);
          const parent = openDirChain(targetFd, parentSegs, realHome);
          if (parent === undefined) {
            throw new ArchiveError('invalid_entry');
          }
          try {
            const parentStat = fstatSync(parent.fd);
            let created = true;
            try {
              mkdirSync(atDirectory(parent.fd, name), { mode: 0o700 });
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw new ArchiveError('io');
              }
              created = false;
            }
            if (!created) {
              // A concurrent creation is adopted only if it is a real in-home
              // directory; a symlink or a file refutes the plan.
              const existing = openDirContained(atDirectory(parent.fd, name), realHome);
              if (existing === undefined) {
                throw new ArchiveError('invalid_entry');
              }
              closeSync(existing);
            }
            applied.push({
              kind: 'mkdir',
              rel,
              created,
              parentDev: parentStat.dev,
              parentIno: parentStat.ino,
            });
          } finally {
            if (parent.owned) {
              closeSync(parent.fd);
            }
          }
        }
        for (const file of files) {
          const src = splitLastSegment(file.srcRel);
          const dst = splitLastSegment(file.dstRel);
          const srcParent = openDirChain(stagingDir, src.parentSegs, realHome);
          if (srcParent === undefined) {
            throw new ArchiveError('io');
          }
          const dstParent = openDirChain(targetFd, dst.parentSegs, realHome);
          try {
            if (dstParent === undefined) {
              throw new ArchiveError('invalid_entry');
            }
            const parentStat = fstatSync(dstParent.fd);
            const op = {
              kind: 'file' as const,
              parentSegs: dst.parentSegs,
              parentDev: parentStat.dev,
              parentIno: parentStat.ino,
              name: dst.name,
              backup: undefined as BackupRef | undefined,
              renamed: false,
            };
            // Record the operation BEFORE its first mutation: the backup move
            // is the point of no return, and a failure there must still be
            // seen by the rollback.
            applied.push(op);
            if (file.replace) {
              // Recheck the entry the plan called a regular file immediately
              // before moving it; its inode identity is what the rollback must
              // see restored.
              const original = lstatSync(atDirectory(dstParent.fd, dst.name));
              if (original.isSymbolicLink() || !original.isFile()) {
                throw new ArchiveError('invalid_entry');
              }
              const entry = `b${backupSeq}`;
              backupSeq += 1;
              renameSync(atDirectory(dstParent.fd, dst.name), atDirectory(backupDir, entry));
              op.backup = { entry, dev: original.dev, ino: original.ino };
            }
            this.rename(atDirectory(srcParent.fd, src.name), atDirectory(dstParent.fd, dst.name));
            op.renamed = true;
          } catch (err) {
            throw err instanceof ArchiveError ? err : new ArchiveError('io');
          } finally {
            if (dstParent?.owned) {
              closeSync(dstParent.fd);
            }
            if (srcParent.owned) {
              closeSync(srcParent.fd);
            }
          }
        }
      } catch (err) {
        const rolledBack = rollback();
        if (!rolledBack) {
          // A replaced entry could not be restored and verified: its backup
          // stays in the backup directory for inspection, and the distinct
          // code tells the console the target is not guaranteed to be intact.
          rollbackIncomplete = true;
          throw new ArchiveError('rollback_incomplete');
        }
        throw err instanceof ArchiveError ? err : new ArchiveError('io');
      }
      return { bytes, entries: entries.length };
    } finally {
      if (backupCreated && !rollbackIncomplete) {
        try {
          rmSync(atDirectory(targetFd, backupName), { recursive: true, force: true });
        } catch {
          // Absent or already removed.
        }
      }
      try {
        rmSync(atDirectory(targetFd, tempName), { recursive: true, force: true });
      } catch {
        // Absent or already removed.
      }
      for (const fd of [backupFd, stagingFd]) {
        if (fd === undefined) {
          continue;
        }
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
      }
      try {
        closeSync(targetFd);
      } catch {
        // Already closed.
      }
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

  private replyExportBegin(
    transferId: string,
    ok: boolean,
    bytes?: number,
    entries?: number,
    code?: FileTransferCode,
  ): void {
    void this.options.send({
      type: 'file_export_begin',
      transferId,
      ok,
      ...(code === undefined ? {} : { code }),
      ...(bytes === undefined ? {} : { bytes }),
      ...(entries === undefined ? {} : { entries }),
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
    } else if (state.kind === 'export') {
      state.iterator.return?.(undefined);
    } else if (state.kind === 'import') {
      state.chunks = [];
    } else if (!state.closed) {
      try {
        closeSync(state.fd);
      } catch {
        // Already closed.
      }
      state.closed = true;
    }
    if (notify) {
      if (state.kind === 'export') {
        this.replyExportBegin(state.transferId, false, undefined, undefined, code);
      } else if (state.kind === 'import') {
        void this.options.send({
          type: 'file_import_result',
          transferId: state.transferId,
          ok: false,
          code,
        });
      } else {
        this.replyResult(
          state.transferId,
          false,
          code,
          state.kind === 'put' ? state.received : state.size,
        );
      }
    }
    this.reject(state.kind === 'put' || state.kind === 'import' ? 'upload' : 'download');
  }
}

/** One archive failure → the file-transfer vocabulary the console maps to an
 *  HTTP status (`invalid_entry`/`too_many_entries` → 400, `too_large` → 413). */
export function archiveTransferCode(err: unknown): FileTransferCode {
  if (err instanceof ArchiveError) {
    return archiveCodeToTransfer(err.code);
  }
  return 'io';
}

function archiveCodeToTransfer(code: ArchiveErrorCode): FileTransferCode {
  switch (code) {
    case 'too_large':
      return 'too_large';
    case 'invalid_entry':
    case 'too_many_entries':
      return 'invalid_path';
    case 'rollback_incomplete':
      return 'rollback_incomplete';
    default:
      return 'io';
  }
}
