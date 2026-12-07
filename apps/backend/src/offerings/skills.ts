// Offering skill delivery (#368, M33 item 25.5).
//
// The console fetches an offering's pinned skill directories BEFORE the
// harness starts; the sandbox never talks to a skill repository. Transport
// (owner decision Q4, 2026-12-06): ONE pinned-commit tarball request
// (`codeload.github.com/<repo>/tar.gz/<40-hex>`), decompressed with
// `node:zlib` and parsed as ustar by `tar.ts` — the workspace has no tar
// package, so the headers are read directly. Only regular files under the
// pinned directory are extracted.
//
// Untrusted input rules (spec 2026-12-03): whole directory, path safety
// (`..`, absolute, backslash, NUL, links/unknown entry types), a bound per
// skill and per offering (error, never truncation), modes normalized to 0644,
// and content never logged (invariant 9). The approved-source check runs
// before any network call; the cache is keyed by repository, revision and
// directory and bounded exactly like the document cache.

import { request } from 'node:https';

import {
  isOfferingRevision,
  isOfferingSourcePath,
  type OfferingSkillRevision,
} from '@agents-jukebox/shared';

import { registerSecret } from '../credentials/scrub.js';
import { readSecretFileAt } from '../db/connection.js';
import { type OfferingFetchDeps, type OfferingTransport, requestBytes } from './fetch.js';
import { repositoryTarballUrl, resolveSource, sourceTokenPath } from './sources.js';
import { extractSkillDirectory, SKILL_TARBALL_MAX_COMPRESSED_BYTES } from './tar.js';
import { OfferingError, type OfferingsConfig, offeringInvalid, type SkillBounds } from './types.js';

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

function invalidPath(detail: string): OfferingError {
  return new OfferingError('skill_path_invalid', `skill path refused (${detail})`);
}

function tooLarge(detail: string): OfferingError {
  return new OfferingError('skill_too_large', `skill exceeds its size bound (${detail})`);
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
      let compressed: Buffer;
      try {
        compressed = await requestBytes(
          transport,
          repositoryTarballUrl(source, reference.revision),
          token,
          config.fetchTimeoutMs,
          SKILL_TARBALL_MAX_COMPRESSED_BYTES,
        );
      } catch (err) {
        // The transport's document cap is the tarball download bound here.
        if (
          err instanceof OfferingError &&
          err.code === 'offering_invalid' &&
          err.rules.includes('document_too_large')
        ) {
          throw tooLarge('archive download bound');
        }
        throw err;
      }
      return await extractSkillDirectory(compressed, reference.directory, {
        maxBytes: bounds.maxBytesPerSkill,
        maxFiles: bounds.maxFilesPerSkill,
        maxDepth: bounds.maxDepthPerSkill,
      });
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
