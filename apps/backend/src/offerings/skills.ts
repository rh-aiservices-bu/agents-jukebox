// Offering skill delivery (#368, M33 item 25.5).
//
// The console fetches an offering's pinned skill directories BEFORE the
// harness starts; the sandbox never talks to a skill repository. Transport:
// the Git-tree API at the pinned 40-hex commit (one request lists the whole
// tree) plus one raw fetch per regular-file blob. The tarball alternative
// (one `codeload.github.com` request) would need a tar reader and the
// lockfile has none; per-file raw fetches keep every path checked and every
// byte capped before it is buffered.
//
// Untrusted input rules (spec 2026-12-03): whole directory, path safety
// (`..`, absolute, backslash, NUL, symlinks/executables), a bound per skill
// and per offering (error, never truncation), modes normalized to 0644, and
// content never logged (invariant 9). The approved-source check runs before
// any network call; the cache is keyed by repository, revision and directory
// and bounded exactly like the document cache.

import { request } from 'node:https';

import {
  isOfferingRevision,
  isOfferingSourcePath,
  type OfferingSkillRevision,
} from '@agents-jukebox/shared';

import { registerSecret } from '../credentials/scrub.js';
import { readSecretFileAt } from '../db/connection.js';
import { type OfferingFetchDeps, type OfferingTransport, requestBytes } from './fetch.js';
import { rawContentUrl, repositoryTreeUrl, resolveSource, sourceTokenPath } from './sources.js';
import { OfferingError, type OfferingsConfig, offeringInvalid, type SkillBounds } from './types.js';

/** One Git tree listing is metadata; 4 MiB bounds a hostile response. */
export const SKILL_TREE_MAX_BYTES = 4 * 1024 * 1024;

/** The compiled ceiling on in-flight skill blob fetches (the document cap). */
export const MAX_CONCURRENT_SKILL_FETCHES = 4;

export interface SkillFile {
  /** Path relative to the skill directory; `/`-separated, validated. */
  path: string;
  /** Normalized 0644: nothing the installer installs is executable. */
  mode: number;
  bytes: Buffer;
}

export interface PreparedSkill {
  id: string;
  revision: string;
  files: SkillFile[];
}

/** The channel's one seam into the fetcher: fetch every declared skill for an
 *  offering, enforcing the per-offering bounds while collecting. */
export interface SkillDelivery {
  /** The effective per-skill bounds the host enforces (first install frame). */
  readonly bounds: { maxBytesPerSkill: number; maxFilesPerSkill: number; maxDepthPerSkill: number };
  prepare(revisions: readonly OfferingSkillRevision[]): Promise<PreparedSkill[]>;
}

export interface SkillFetcher extends SkillDelivery {
  clearCache(): void;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  size?: number;
}

function invalidPath(detail: string): OfferingError {
  return new OfferingError('skill_path_invalid', `skill path refused (${detail})`);
}

function tooLarge(detail: string): OfferingError {
  return new OfferingError('skill_too_large', `skill exceeds its size bound (${detail})`);
}

function tooManyFiles(): OfferingError {
  return new OfferingError(
    'skill_too_many_files',
    'skill exceeds its file-count bound or its repository tree cannot be enumerated',
  );
}

function tooDeep(): OfferingError {
  return new OfferingError('skill_path_too_deep', 'skill path exceeds its depth bound');
}

/** Reject a relative path that could leave its directory, on any platform. */
function assertSafeRelativePath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw invalidPath('unsafe entry');
  }
}

function skillDirectoryPrefix(directory: string): string {
  assertSafeRelativePath(directory);
  return `${directory}/`;
}

/** The path relative to the skill directory, depth-bounded. */
function relativeSkillPath(directory: string, path: string, maxDepth: number): string {
  assertSafeRelativePath(path);
  const prefix = skillDirectoryPrefix(directory);
  if (!path.startsWith(prefix)) {
    throw invalidPath('entry outside the skill directory');
  }
  const relative = path.slice(prefix.length);
  assertSafeRelativePath(relative);
  if (relative.split('/').length > maxDepth) {
    throw tooDeep();
  }
  return relative;
}

function parseTree(text: string): { entries: TreeEntry[]; truncated: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw offeringInvalid(['schema'], 'skill repository tree is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw offeringInvalid(['schema'], 'skill repository tree has an unexpected shape');
  }
  const record = parsed as Record<string, unknown>;
  const tree = record.tree;
  if (!Array.isArray(tree)) {
    throw offeringInvalid(['schema'], 'skill repository tree has no entries');
  }
  const entries: TreeEntry[] = [];
  for (const entry of tree) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw invalidPath('malformed tree entry');
    }
    const item = entry as Record<string, unknown>;
    if (
      typeof item.path !== 'string' ||
      typeof item.mode !== 'string' ||
      typeof item.type !== 'string'
    ) {
      throw invalidPath('malformed tree entry');
    }
    entries.push({
      path: item.path,
      mode: item.mode,
      type: item.type,
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
    });
  }
  return { entries, truncated: record.truncated === true };
}

/**
 * One fetcher per process (or per test), caching whole skill directories by
 * repository, revision and directory: a pinned commit is immutable. Entries
 * are bounded by the offering cache settings and evicted coldest-first.
 */
export function createSkillFetcher(
  config: OfferingsConfig,
  deps: OfferingFetchDeps = {},
): SkillFetcher {
  const transport: OfferingTransport = deps.transport ?? (request as unknown as OfferingTransport);
  const readFile =
    deps.readFile ?? ((path: string) => readSecretFileAt(path, 'OFFERING_SOURCE_TOKEN'));
  const maxConcurrent = deps.maxConcurrentFetches ?? MAX_CONCURRENT_SKILL_FETCHES;
  const cache = new Map<string, { files: SkillFile[]; bytes: number }>();
  let cacheBytes = 0;
  // A queued semaphore, not a refusal (#368 r1): an offering may declare up
  // to 200 skills and every one must fetch; the bound is memory/sockets, and
  // a fifth concurrent start queues behind the four in flight.
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(() => {
        resolve();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    const next = waiters.shift();
    if (next !== undefined) {
      active += 1;
      next();
    }
  };

  const evictColdest = (): void => {
    while (cache.size > config.cacheEntries || cacheBytes > config.cacheMaxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done === true) {
        break;
      }
      const evicted = cache.get(oldest.value);
      cache.delete(oldest.value);
      if (evicted !== undefined) {
        cacheBytes -= evicted.bytes;
      }
    }
  };

  const readToken = (path: string): string => {
    let token: string;
    try {
      token = readFile(path).trim();
    } catch {
      throw new OfferingError(
        'offering_source_unavailable',
        'offering source is unavailable (credential file is not readable); retry later',
        { retryable: true },
      );
    }
    if (token.length === 0) {
      throw new OfferingError(
        'offering_source_unavailable',
        'offering source is unavailable (credential file is empty); retry later',
        { retryable: true },
      );
    }
    return token;
  };

  const fetchOne = async (reference: OfferingSkillRevision): Promise<SkillFile[]> => {
    if (typeof reference !== 'object' || reference === null) {
      throw invalidPath('malformed skill reference');
    }
    if (!isOfferingRevision(reference.revision)) {
      throw offeringInvalid(
        ['revision_pin'],
        'skill reference revision must be a full 40-character commit hash',
      );
    }
    if (typeof reference.directory !== 'string' || !isOfferingSourcePath(reference.directory)) {
      throw invalidPath(
        'skill directory must be repository-relative without .. or a leading slash',
      );
    }
    // The approved-source check runs before any network call.
    const source = resolveSource(config, reference.repository);
    const bounds = config.skills;

    const tokenPath = sourceTokenPath(config, source);
    const token = tokenPath === undefined ? undefined : readToken(tokenPath);
    const releaseSecret = token === undefined ? undefined : registerSecret(token);
    await acquire();
    try {
      const treeText = await requestBytes(
        transport,
        repositoryTreeUrl(source, reference.revision),
        token,
        config.fetchTimeoutMs,
        SKILL_TREE_MAX_BYTES,
      ).then((bytes) => bytes.toString('utf8'));
      const tree = parseTree(treeText);
      if (tree.truncated) {
        throw tooManyFiles();
      }
      const prefix = skillDirectoryPrefix(reference.directory);
      const files: TreeEntry[] = [];
      for (const entry of tree.entries) {
        if (entry.type === 'tree') {
          continue;
        }
        // Every listed path must be safe, even one outside the pinned
        // directory: a hostile tree is refused, never silently skimmed.
        assertSafeRelativePath(entry.path);
        if (!entry.path.startsWith(prefix)) {
          continue;
        }
        relativeSkillPath(reference.directory, entry.path, bounds.maxDepthPerSkill);
        if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
          // A symlink, submodule or special entry never enters the sandbox.
          throw invalidPath('non-regular entry');
        }
        files.push(entry);
        if (files.length > bounds.maxFilesPerSkill) {
          throw tooManyFiles();
        }
      }
      if (files.length === 0) {
        throw invalidPath('skill directory has no files');
      }
      const declaredBytes = files.reduce((total, entry) => total + (entry.size ?? 0), 0);
      if (declaredBytes > bounds.maxBytesPerSkill) {
        throw tooLarge('per-skill byte bound');
      }
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      const collected: SkillFile[] = [];
      let total = 0;
      for (const entry of files) {
        const relative = relativeSkillPath(
          reference.directory,
          entry.path,
          bounds.maxDepthPerSkill,
        );
        let bytes: Buffer;
        try {
          bytes = await requestBytes(
            transport,
            rawContentUrl(source, reference.revision, entry.path),
            token,
            config.fetchTimeoutMs,
            bounds.maxBytesPerSkill - total + 1,
          );
        } catch (err) {
          // A tree that lied about its sizes trips the stream cap: that is a
          // skill-size refusal (#368 r1 low), never the document error code.
          if (
            err instanceof OfferingError &&
            err.code === 'offering_invalid' &&
            err.rules.includes('document_too_large')
          ) {
            throw tooLarge('per-skill byte bound');
          }
          throw err;
        }
        total += bytes.length;
        if (total > bounds.maxBytesPerSkill) {
          throw tooLarge('per-skill byte bound');
        }
        collected.push({ path: relative, mode: 0o644, bytes });
      }
      return collected;
    } finally {
      releaseSecret?.();
      release();
    }
  };

  const prepare = async (revisions: readonly OfferingSkillRevision[]): Promise<PreparedSkill[]> => {
    const bounds: SkillBounds = config.skills;
    if (revisions.length > bounds.maxSkillsPerOffering) {
      throw new OfferingError(
        'skill_limit_exceeded',
        'offering declares more skills than the deployment allows',
      );
    }
    const prepared: PreparedSkill[] = [];
    let total = 0;
    for (const reference of revisions) {
      const key = `${reference.repository}\n${reference.revision}\n${reference.directory}`;
      const cached = cache.get(key);
      let files: SkillFile[];
      if (cached !== undefined) {
        cache.delete(key);
        cache.set(key, cached);
        files = cached.files;
      } else {
        files = await fetchOne(reference);
        const bytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
        if (bytes <= config.cacheMaxBytes) {
          cache.set(key, { files, bytes });
          cacheBytes += bytes;
          evictColdest();
        }
      }
      for (const file of files) {
        total += file.bytes.length;
        if (total > bounds.maxBytesPerOffering) {
          throw new OfferingError('skill_too_large', 'offering skills exceed the total size bound');
        }
      }
      prepared.push({
        id: reference.id,
        revision: reference.revision,
        files,
      });
    }
    return prepared;
  };

  return {
    bounds: {
      maxBytesPerSkill: config.skills.maxBytesPerSkill,
      maxFilesPerSkill: config.skills.maxFilesPerSkill,
      maxDepthPerSkill: config.skills.maxDepthPerSkill,
    },
    prepare,
    clearCache(): void {
      cache.clear();
      cacheBytes = 0;
    },
  };
}
