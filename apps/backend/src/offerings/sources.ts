// Approved offering sources and bounded URL construction (#365, M25 25.2).
//
// The approved repositories are platform configuration (`OFFERING_SOURCES`,
// loaded by `config.ts`), never caller authority. A caller names a repository;
// the console either finds that exact canonical entry or answers
// `source_not_approved`. The fetch URL is then built from the CONFIGURED
// repository — never from the caller's string — plus a 40-character commit and
// a repository-relative path. Only github.com is accepted, and it maps to one
// fixed raw-content host, so the console has a fixed outbound host set.

import {
  isOfferingRevision,
  isOfferingSourcePath,
  normalizeOfferingRepository,
  type OfferingReference,
} from '@agents-jukebox/shared';

import {
  OfferingError,
  type OfferingSourceConfig,
  type OfferingsConfig,
  offeringInvalid,
} from './types.js';

/** The raw-content host the fetcher opens a TCP connection to. */
export const OFFERING_RAW_HOST = 'raw.githubusercontent.com';
/** The fixed Git-tree host (#368): one request lists a pinned directory so a
 *  skill fetches only its own files. Never a caller-supplied URL. */
export const OFFERING_TREE_HOST = 'api.github.com';

const RAW_CONTENT_BASE: Readonly<Record<string, string>> = {
  'github.com': `https://${OFFERING_RAW_HOST}`,
};

/**
 * Refuse a malformed reference before any network call: a branch, tag or short
 * hash (`revision_pin`) and an unsafe or oversized path (`source_path`). The
 * repository is checked separately by `resolveSource`.
 */
export function assertOfferingReference(reference: OfferingReference): void {
  if (typeof reference !== 'object' || reference === null) {
    throw new OfferingError('source_not_approved', 'offering source repository is not approved');
  }
  if (!isOfferingRevision(reference.revision)) {
    throw offeringInvalid(
      ['revision_pin'],
      'offering reference revision must be a full 40-character commit hash',
    );
  }
  if (!isOfferingSourcePath(reference.path)) {
    throw offeringInvalid(
      ['source_path'],
      'offering reference path must be repository-relative, without .. or a leading slash',
    );
  }
}

/** Find the approved source entry for a caller-named repository. */
export function resolveSource(config: OfferingsConfig, repository: unknown): OfferingSourceConfig {
  const canonical = normalizeOfferingRepository(repository);
  if (canonical !== null) {
    for (const source of config.sources) {
      if (source.repository === canonical) {
        return source;
      }
    }
  }
  throw new OfferingError('source_not_approved', 'offering source repository is not approved');
}

/**
 * The raw-content URL for `<repository>/<commit>/<path>` on the fixed host.
 * Only called with a resolved source and an asserted reference; every path
 * segment is percent-encoded so a validated path cannot rewrite the URL.
 */
export function rawContentUrl(
  source: OfferingSourceConfig,
  revision: string,
  path: string,
): string {
  const repository = new URL(source.repository);
  const base = RAW_CONTENT_BASE[repository.hostname];
  if (base === undefined) {
    // Unreachable through `loadOfferingsConfig` (it refuses other hosts); a
    // programming error here must not silently fetch somewhere else.
    throw new Error('offering source host is not supported');
  }
  const encodedPath = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${base}${repository.pathname}/${revision}/${encodedPath}`;
}

/**
 * The Git-tree URL for `<repository>/<commit>` on the fixed API host (#368).
 * The skill fetcher lists one directory with it, then downloads each blob
 * through `rawContentUrl` — the tarball would need a new tar reader, and the
 * lockfile has none (blueprint #368 § Fetch).
 */
export function repositoryTreeUrl(source: OfferingSourceConfig, revision: string): string {
  const repository = new URL(source.repository);
  if (repository.hostname !== 'github.com') {
    throw new Error('offering source host is not supported');
  }
  const [owner, name] = repository.pathname.replace(/^\//, '').split('/');
  return `https://${OFFERING_TREE_HOST}/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(name ?? '')}/git/trees/${encodeURIComponent(revision)}?recursive=1`;
}

/** The token PATH for a source: its own, else the deployment-wide default. */
export function sourceTokenPath(
  config: OfferingsConfig,
  source: OfferingSourceConfig,
): string | undefined {
  return source.tokenPath ?? config.tokenPath;
}
