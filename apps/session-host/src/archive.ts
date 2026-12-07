// Archive codec for #381 (M27 item 27.4): a tar of ONE directory under the
// agent home, in both directions. Hand-rolled ustar (no new dependency); the
// reader refuses every entry kind except regular files and directories, so a
// symlink/hardlink/device/GNU-longname entry can never smuggle a path out of
// the target.
//
// Rules:
// - export walks REAL paths under the resolved home; a symlink anywhere in the
//   tree refuses the whole export (`invalid_entry`) instead of being followed;
// - names are archive-relative, validated by `normalizeAgentRelativePath` (no
//   absolute, no `..`, no `.jukebox*`), split into the ustar name/prefix pair
//   (<= 255 bytes total), and the harness-internal names are never exported;
// - import parses into an in-memory buffer bounded by `maxBytes`, validates
//   every header (magic, checksum, typeflag 0/5), the entry count, the total
//   size and duplicate paths; the caller extracts into a temp directory and
//   renames through a verified descriptor;
// - PAX/GNU extension headers and every link type are refused (`invalid_entry`)
//   rather than interpreted: the exporter never emits them, so accepting them
//   would only widen the attack surface.
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { join, sep } from 'node:path';

import {
  isReservedArchivePath,
  normalizeAgentRelativePath,
  SESSION_ARCHIVE_DIR_MAX_DEPTH,
  SESSION_ARCHIVE_MAX_ENTRIES,
  SESSION_FILE_MAX_BYTES_CEILING,
} from '@agents-jukebox/shared';

import { descriptorTarget } from './files.js';

export const ARCHIVE_BLOCK_BYTES = 512;

export type ArchiveErrorCode =
  | 'invalid_entry'
  | 'too_large'
  | 'too_many_entries'
  | 'io'
  | 'rollback_incomplete';

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode;

  constructor(code: ArchiveErrorCode) {
    super(code);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

export interface ArchiveLimits {
  maxBytes: number;
  maxEntries?: number;
}

export interface ArchiveEntry {
  /** Archive-relative name (`a/b.txt`); directories carry no trailing slash. */
  relPath: string;
  kind: 'file' | 'dir';
  /** File size in bytes (`0` for a directory). */
  bytes: number;
}

export interface ArchivePlan {
  entries: ArchiveEntry[];
  /** Total tar bytes (headers + padded data + the two end blocks). */
  bytes: number;
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

function padded(size: number): number {
  return Math.ceil(size / ARCHIVE_BLOCK_BYTES) * ARCHIVE_BLOCK_BYTES;
}

function checkLimits(limits: ArchiveLimits): {
  maxBytes: number;
  maxEntries: number;
} {
  if (
    !Number.isInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    limits.maxBytes > SESSION_FILE_MAX_BYTES_CEILING
  ) {
    throw new ArchiveError('invalid_entry');
  }
  const maxEntries = limits.maxEntries ?? SESSION_ARCHIVE_MAX_ENTRIES;
  return { maxBytes: limits.maxBytes, maxEntries };
}

/** Walk `rootReal` (already a resolved real directory) and build the archive
 *  plan. Every link/device/FIFO entry refuses the whole archive; the total
 *  tar size and the entry count are bounded before a single byte is sent. */
export function planArchive(rootReal: string, limits: ArchiveLimits): ArchivePlan {
  const { maxBytes, maxEntries } = checkLimits(limits);
  const entries: ArchiveEntry[] = [];
  let total = ARCHIVE_BLOCK_BYTES * 2;

  const walk = (relativeDir: string): void => {
    const absoluteDir = relativeDir === '' ? rootReal : join(rootReal, ...relativeDir.split('/'));
    let names: string[];
    try {
      names = readdirSync(absoluteDir);
    } catch {
      throw new ArchiveError('io');
    }
    names.sort();
    for (const name of names) {
      const relPath = relativeDir === '' ? name : `${relativeDir}/${name}`;
      const normalized = normalizeAgentRelativePath(relPath);
      if (normalized === undefined || normalized !== relPath) {
        throw new ArchiveError('invalid_entry');
      }
      if (isReservedArchivePath(normalized)) {
        continue;
      }
      if (normalized.split('/').length > SESSION_ARCHIVE_DIR_MAX_DEPTH) {
        throw new ArchiveError('invalid_entry');
      }
      const absolute = join(absoluteDir, name);
      let stat: Stats;
      try {
        stat = lstatSync(absolute);
      } catch {
        throw new ArchiveError('io');
      }
      if (stat.isSymbolicLink()) {
        throw new ArchiveError('invalid_entry');
      }
      if (stat.isDirectory()) {
        if (entries.length >= maxEntries) {
          throw new ArchiveError('too_many_entries');
        }
        entries.push({ relPath: normalized, kind: 'dir', bytes: 0 });
        total += ARCHIVE_BLOCK_BYTES;
        if (total > maxBytes) {
          throw new ArchiveError('too_large');
        }
        walk(normalized);
        continue;
      }
      if (!stat.isFile()) {
        throw new ArchiveError('invalid_entry');
      }
      if (entries.length >= maxEntries) {
        throw new ArchiveError('too_many_entries');
      }
      total += ARCHIVE_BLOCK_BYTES + padded(stat.size);
      if (total > maxBytes) {
        throw new ArchiveError('too_large');
      }
      entries.push({ relPath: normalized, kind: 'file', bytes: stat.size });
    }
  };

  let real: string;
  try {
    real = realpathSync(rootReal);
  } catch {
    throw new ArchiveError('invalid_entry');
  }
  if (real !== rootReal) {
    throw new ArchiveError('invalid_entry');
  }
  try {
    if (!lstatSync(real).isDirectory()) {
      throw new ArchiveError('invalid_entry');
    }
  } catch (err) {
    throw err instanceof ArchiveError ? err : new ArchiveError('invalid_entry');
  }
  walk('');
  return { entries, bytes: total };
}

/** Split one path into the ustar name/prefix pair, or undefined when the
 *  spelling does not fit (the exporter refuses such an entry; it never emits
 *  PAX/GNU long names). */
function splitName(relPath: string): { name: string; prefix: string } | undefined {
  const length = (value: string): number => Buffer.byteLength(value, 'utf8');
  if (length(relPath) <= 100) {
    return { name: relPath, prefix: '' };
  }
  if (length(relPath) > 255) {
    return undefined;
  }
  const segments = relPath.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const prefix = segments.slice(0, index).join('/');
    const name = segments.slice(index).join('/');
    if (length(prefix) <= 155 && length(name) <= 100 && name !== '') {
      return { name, prefix };
    }
  }
  return undefined;
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0');
  target.write(`${text}\0`, offset, length, 'ascii');
}

function header(entry: ArchiveEntry): Buffer {
  const block = Buffer.alloc(ARCHIVE_BLOCK_BYTES, 0);
  const split = splitName(entry.relPath);
  if (split === undefined) {
    throw new ArchiveError('invalid_entry');
  }
  block.write(split.name, 0, 100, 'utf8');
  writeOctal(block, 100, 8, entry.kind === 'dir' ? 0o755 : 0o644);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  writeOctal(block, 124, 12, entry.bytes);
  writeOctal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  block.write(entry.kind === 'dir' ? '5' : '0', 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of block) {
    checksum += byte;
  }
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

/** The tar stream, re-chunked so every emitted piece is at most `chunkBytes`
 *  (a header or a file's content is split across pieces instead of being
 *  glued to the next one). Every file is opened NON-BLOCKING with `O_NOFOLLOW`
 *  (a FIFO swapped in for a planned file must not stall the host) and verified
 *  through its descriptor, so a path swapped to a symlink or a non-regular
 *  file after the walk refuses the export instead of leaking the target. */
export function* tarChunks(
  rootReal: string,
  entries: ArchiveEntry[],
  chunkBytes: number,
): Generator<Buffer> {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new ArchiveError('io');
  }
  const pieces = function* (): Generator<Buffer> {
    for (const entry of entries) {
      yield header(entry);
      if (entry.kind === 'dir') {
        continue;
      }
      const absolute = join(rootReal, ...entry.relPath.split('/'));
      let fd: number;
      try {
        fd = openSync(
          absolute,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
        );
      } catch {
        throw new ArchiveError('io');
      }
      try {
        const opened = descriptorTarget(fd);
        let size = -1;
        if (opened !== undefined && isUnder(opened, rootReal)) {
          try {
            const stat = fstatSync(fd);
            if (stat.isFile()) {
              size = stat.size;
            }
          } catch {
            size = -1;
          }
        }
        if (size !== entry.bytes) {
          throw new ArchiveError('io');
        }
        let remaining = entry.bytes;
        let offset = 0;
        while (remaining > 0) {
          const want = Math.min(chunkBytes, remaining);
          const buffer = Buffer.allocUnsafe(want);
          let read = 0;
          try {
            read = readSync(fd, buffer, 0, want, offset);
          } catch {
            throw new ArchiveError('io');
          }
          if (read !== want) {
            throw new ArchiveError('io');
          }
          yield buffer;
          offset += read;
          remaining -= read;
        }
      } finally {
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
      }
      const padding = ARCHIVE_BLOCK_BYTES - (entry.bytes % ARCHIVE_BLOCK_BYTES);
      if (padding !== ARCHIVE_BLOCK_BYTES) {
        yield Buffer.alloc(padding, 0);
      }
    }
    yield Buffer.alloc(ARCHIVE_BLOCK_BYTES * 2, 0);
  };

  let chunk: Buffer | undefined;
  let filled = 0;
  for (const piece of pieces()) {
    let offset = 0;
    while (offset < piece.length) {
      chunk ??= Buffer.allocUnsafe(chunkBytes);
      const take = Math.min(chunkBytes - filled, piece.length - offset);
      piece.copy(chunk, filled, offset, offset + take);
      filled += take;
      offset += take;
      if (filled === chunkBytes) {
        yield chunk;
        chunk = undefined;
        filled = 0;
      }
    }
  }
  if (chunk !== undefined && filled > 0) {
    yield chunk.subarray(0, filled);
  }
}

// --- reading ----------------------------------------------------------------

export interface TarEntry {
  relPath: string;
  kind: 'file' | 'dir';
  bytes: number;
  /** The file's bytes (a view into the parsed buffer); absent for a dir. */
  data?: Buffer;
}

function asciiNul(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function octal(block: Buffer, offset: number, length: number): number {
  const text = asciiNul(block, offset, length).trim();
  if (text === '' || !/^[0-7]+$/.test(text)) {
    throw new ArchiveError('invalid_entry');
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArchiveError('invalid_entry');
  }
  return value;
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) {
      return false;
    }
  }
  return true;
}

/** Parse and validate one tar body. Refuses: a bad checksum/magic, any
 *  typeflag other than regular/dir (symlink, hardlink, GNU longname, PAX),
 *  an absolute or `..` path, a reserved name, a duplicate path, a truncated
 *  body, more entries than allowed and more bytes than allowed. */
export function readTar(body: Buffer, limits: ArchiveLimits): TarEntry[] {
  const { maxBytes, maxEntries } = checkLimits(limits);
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let dataBytes = 0;
  let offset = 0;
  let ended = false;
  while (offset + ARCHIVE_BLOCK_BYTES <= body.length) {
    const block = body.subarray(offset, offset + ARCHIVE_BLOCK_BYTES);
    if (isZeroBlock(block)) {
      ended = true;
      offset += ARCHIVE_BLOCK_BYTES;
      break;
    }
    // Checksum: the field itself counts as eight spaces.
    const stored = octal(block, 148, 8);
    let sum = 0;
    for (let index = 0; index < ARCHIVE_BLOCK_BYTES; index += 1) {
      sum += index >= 148 && index < 156 ? 0x20 : (block[index] as number);
    }
    if (sum !== stored) {
      throw new ArchiveError('invalid_entry');
    }
    const magic = block.subarray(257, 263).toString('ascii');
    if (magic !== 'ustar\0') {
      throw new ArchiveError('invalid_entry');
    }
    const typeflag = String.fromCharCode(block[156] ?? 0);
    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '5') {
      throw new ArchiveError('invalid_entry');
    }
    const kind = typeflag === '5' ? 'dir' : 'file';
    const name = asciiNul(block, 0, 100);
    const prefix = asciiNul(block, 345, 155);
    let relPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    if (kind === 'dir') {
      relPath = relPath.replace(/\/+$/, '');
    }
    const normalized = normalizeAgentRelativePath(relPath);
    if (normalized === undefined || normalized !== relPath) {
      throw new ArchiveError('invalid_entry');
    }
    if (isReservedArchivePath(normalized)) {
      throw new ArchiveError('invalid_entry');
    }
    if (normalized.split('/').length > SESSION_ARCHIVE_DIR_MAX_DEPTH) {
      throw new ArchiveError('invalid_entry');
    }
    if (seen.has(normalized)) {
      throw new ArchiveError('invalid_entry');
    }
    seen.add(normalized);
    if (entries.length >= maxEntries) {
      throw new ArchiveError('too_many_entries');
    }
    const size = octal(block, 124, 12);
    if (kind === 'dir' && size !== 0) {
      throw new ArchiveError('invalid_entry');
    }
    const padding = (ARCHIVE_BLOCK_BYTES - (size % ARCHIVE_BLOCK_BYTES)) % ARCHIVE_BLOCK_BYTES;
    const dataStart = offset + ARCHIVE_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > body.length) {
      throw new ArchiveError('invalid_entry');
    }
    dataBytes += size;
    if (dataBytes > maxBytes) {
      throw new ArchiveError('too_large');
    }
    entries.push({
      relPath: normalized,
      kind,
      bytes: size,
      ...(kind === 'file' ? { data: body.subarray(dataStart, dataEnd) } : {}),
    });
    offset = dataEnd + padding;
  }
  if (!ended) {
    // A tar without its two end blocks is truncated; it is never applied.
    throw new ArchiveError('invalid_entry');
  }
  // Everything after the first zero block must be zero too.
  for (let index = offset; index < body.length; index += 1) {
    if (body[index] !== 0) {
      throw new ArchiveError('invalid_entry');
    }
  }
  return entries;
}
