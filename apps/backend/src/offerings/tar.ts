// Pinned-commit tarball extraction (#368, M33 item 25.5; owner decision Q4).
//
// The console fetches ONE `codeload.github.com/<repo>/tar.gz/<commit>` archive
// and extracts only the pinned skill directory under the caps. No tar package
// exists in the workspace, so the ustar headers are parsed here against
// `node:zlib`'s gunzip: regular files only, links and unknown entry types
// refused inside the pinned directory, every path checked, each file copied
// out of the archive buffer so nothing pins the whole archive.
//
// The decompressed archive is bounded (a decompression bomb is
// `skill_too_large`) and every entry's declared size, the collected bytes and
// the file count are checked while scanning; over a bound is a typed error,
// never a truncation. Content is never logged (invariant 9).

import { gunzip } from 'node:zlib';

import { OfferingError, offeringInvalid } from './types.js';

/** Compressed download bound (the transport cap for one tarball request). */
export const SKILL_TARBALL_MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
/** Decompressed bound: a bomb or an enormous repository fails typed. */
export const SKILL_TARBALL_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
/** One tar block and the ustar header field offsets. */
const BLOCK = 512;

export interface TarSkillFile {
  /** Path relative to the pinned directory, `/`-separated and validated. */
  path: string;
  mode: number;
  bytes: Buffer;
}

export interface TarBounds {
  maxBytes: number;
  maxFiles: number;
  maxDepth: number;
}

function invalidPath(detail: string): OfferingError {
  return new OfferingError('skill_path_invalid', `skill archive refused (${detail})`);
}

function tooLarge(detail: string): OfferingError {
  return new OfferingError('skill_too_large', `skill exceeds its size bound (${detail})`);
}

function tooManyFiles(): OfferingError {
  return new OfferingError('skill_too_many_files', 'skill exceeds its file-count bound');
}

function tooDeep(): OfferingError {
  return new OfferingError('skill_path_too_deep', 'skill path exceeds its depth bound');
}

/** NUL-terminated ASCII field. */
function cstring(header: Buffer, offset: number, length: number): string {
  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

/** Octal numeric field; malformed values are a refused archive. */
function octal(header: Buffer, offset: number, length: number): number {
  const text = cstring(header, offset, length).trim();
  if (text.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(text)) {
    throw invalidPath('malformed archive header');
  }
  return Number.parseInt(text, 8);
}

function headerChecksum(header: Buffer): number {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    // The checksum field itself counts as eight spaces.
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  }
  return sum;
}

/** The path relative to the skill directory, or undefined when the entry is
 *  outside it; every path is validated before the prefix decision. */
function relativeSkillPath(path: string, directory: string, maxDepth: number): string | undefined {
  if (path.length === 0 || path.startsWith('/') || path.includes('\0') || path.includes('\\')) {
    throw invalidPath('unsafe entry');
  }
  // Strip the archive's own top-level `<repo>-<sha>/` directory.
  const slash = path.indexOf('/');
  if (slash === -1) {
    return undefined;
  }
  let stripped = path.slice(slash + 1);
  if (stripped.length === 0) {
    return undefined;
  }
  // Directory entries end with '/'; the segment checks run on the trimmed
  // form, while the prefix test keeps the canonical directory path.
  const isDirectoryEntry = stripped.endsWith('/');
  if (isDirectoryEntry) {
    stripped = stripped.slice(0, -1);
  }
  const segments = stripped.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw invalidPath('unsafe entry');
  }
  if (stripped !== directory && !stripped.startsWith(`${directory}/`)) {
    return undefined;
  }
  if (stripped === directory) {
    return undefined;
  }
  const relative = stripped.slice(directory.length + 1);
  if (relative.length === 0) {
    return undefined;
  }
  if (relative.split('/').length > maxDepth) {
    throw tooDeep();
  }
  return relative;
}

/** Parse one pax extended header ('x'): `path=` overrides the next entry. */
function parsePaxPath(data: Buffer): string | undefined {
  let offset = 0;
  let path: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) {
      break;
    }
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) {
      throw invalidPath('malformed pax header');
    }
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    if (record.startsWith('path=')) {
      path = record.slice('path='.length);
    }
    offset += length;
  }
  return path;
}

function gunzipBounded(archive: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    gunzip(archive, { maxOutputLength: SKILL_TARBALL_MAX_EXPANDED_BYTES }, (err, out) => {
      if (err === null) {
        resolve(out);
        return;
      }
      const code = (err as NodeJS.ErrnoException).code;
      reject(
        code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_OUT_OF_RANGE'
          ? tooLarge('decompressed archive bound')
          : offeringInvalid(['schema'], 'skill archive is not a gzip stream'),
      );
    });
  });
}

/**
 * Extract `<directory>/` from a pinned-commit tarball. Only regular files are
 * returned; a link or unknown entry type inside the pinned directory, an
 * unsafe path, or a bound breach refuses the whole archive (typed).
 */
export async function extractSkillDirectory(
  archive: Buffer,
  directory: string,
  bounds: TarBounds,
): Promise<TarSkillFile[]> {
  const buffer = await gunzipBounded(archive);
  const files: Map<string, TarSkillFile> = new Map();
  let total = 0;
  let offset = 0;
  let paxPath: string | undefined;
  let globalPath: string | undefined;

  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const stored = octal(header, 148, 8);
    if (stored !== headerChecksum(header)) {
      throw invalidPath('archive checksum mismatch');
    }
    const size = octal(header, 124, 12);
    const type = header[156] ?? 0;
    const name = cstring(header, 0, 100);
    const prefix = cstring(header, 345, 155);
    const full = prefix.length > 0 ? `${prefix}/${name}` : name;
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) {
      throw invalidPath('truncated archive entry');
    }
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    // A pax header ('x'/'g') carries the real path (Git uses it for long
    // names); it applies to the entries that follow.
    const effective = paxPath ?? globalPath ?? full;
    switch (type) {
      case 0x78: // 'x' — per-file pax metadata
        paxPath = parsePaxPath(data) ?? paxPath;
        continue;
      case 0x67: // 'g' — global pax metadata
        globalPath = parsePaxPath(data) ?? globalPath;
        continue;
      case 0x35: // '5' — directory
        // A directory entry inside the pinned tree is expected; its own path
        // still has to be safe. Nothing is written for it.
        relativeSkillPath(effective, directory, bounds.maxDepth);
        paxPath = undefined;
        continue;
      case 0x30: // '0' — regular file
      case 0x00: {
        const relative = relativeSkillPath(effective, directory, bounds.maxDepth);
        paxPath = undefined;
        if (relative === undefined) {
          continue;
        }
        if (files.has(relative)) {
          throw invalidPath('duplicate archive entry');
        }
        if (files.size >= bounds.maxFiles) {
          throw tooManyFiles();
        }
        if (total + data.length > bounds.maxBytes) {
          throw tooLarge('per-skill byte bound');
        }
        total += data.length;
        files.set(relative, { path: relative, mode: 0o644, bytes: Buffer.from(data) });
        continue;
      }
      case 0x31: // '1' — hard link
      case 0x32: // '2' — symbolic link
        if (relativeSkillPath(effective, directory, bounds.maxDepth) !== undefined) {
          throw invalidPath('link entry');
        }
        paxPath = undefined;
        continue;
      default:
        if (relativeSkillPath(effective, directory, bounds.maxDepth) !== undefined) {
          throw invalidPath('unknown archive entry type');
        }
        paxPath = undefined;
        continue;
    }
  }

  if (files.size === 0) {
    throw invalidPath('skill directory has no files');
  }
  // The harness discovers a skill from its entry point: an auxiliary-only
  // directory is a missing skill, never an installed one.
  if (!files.has('SKILL.md')) {
    throw invalidPath('skill directory has no SKILL.md');
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
