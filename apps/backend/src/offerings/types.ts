// Backend types of the offerings module (#365, M25 item 25.2).
//
// The wire shapes live in `@agents-jukebox/shared` (`offerings.ts`); this file
// holds what only the backend needs: the platform configuration, the typed
// error, and the resolution seams #367 consumes.

import type {
  Offering,
  OfferingErrorCode,
  OfferingIdentity,
  OfferingProvenance,
  OfferingReference,
  OfferingRule,
} from '@agents-jukebox/shared';

/** One approved source repository. `tokenPath` is a mounted-Secret file PATH
 *  (the AUTH_CLIENT_SECRET_PATH pattern), never the material (invariant 3). */
export interface OfferingSourceConfig {
  /** Canonical `https://github.com/<owner>/<repo>`. */
  repository: string;
  tokenPath?: string;
}

/** The trusted discovery location: platform configuration, never a caller's
 *  choice. M25 publishes it; it reads no catalogue (owner decision 2026-12-03). */
export interface OfferingDiscoveryConfig {
  repository: string;
  path: string;
}

export interface OfferingsConfig {
  sources: readonly OfferingSourceConfig[];
  discovery?: OfferingDiscoveryConfig;
  /** Default token PATH for sources that carry none of their own. */
  tokenPath?: string;
  /** #366 — the approved image registry/repository prefixes an offering's
   *  digest-pinned image must extend (the image starts with `<prefix>/`).
   *  Operator setting (owner decision 2026-12-03); the shipped default is the
   *  project the console's own harness images come from. An empty list
   *  refuses every offering image (fail-closed), never all images. */
  approvedRegistries: readonly string[];
  fetchTimeoutMs: number;
  maxDocumentBytes: number;
  cacheEntries: number;
  /** Total retained document bytes across the cache (the byte bound). */
  cacheMaxBytes: number;
  /** #368 — the owner's skill-delivery bounds (decision 2026-12-03):
   *  per skill 5 MB / 200 files / path depth 8; per offering 20 skills /
   *  25 MB. Every one is a deploy setting; over a bound is an error. */
  skills: SkillBounds;
}

export interface SkillBounds {
  maxBytesPerSkill: number;
  maxFilesPerSkill: number;
  maxDepthPerSkill: number;
  maxSkillsPerOffering: number;
  maxBytesPerOffering: number;
}

export const DEFAULT_SKILL_BOUNDS: SkillBounds = {
  maxBytesPerSkill: 5 * 1024 * 1024,
  maxFilesPerSkill: 200,
  maxDepthPerSkill: 8,
  maxSkillsPerOffering: 20,
  maxBytesPerOffering: 25 * 1024 * 1024,
};

export const DEFAULT_OFFERING_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_OFFERING_MAX_DOCUMENT_BYTES = 256 * 1024;
export const MIN_OFFERING_MAX_DOCUMENT_BYTES = 1024;
/** The `kube/request.ts` response cap: nothing bigger is a definition. */
export const MAX_OFFERING_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_OFFERING_CACHE_ENTRIES = 64;
export const MAX_OFFERING_CACHE_ENTRIES = 1024;
export const DEFAULT_OFFERING_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const MIN_OFFERING_CACHE_MAX_BYTES = 64 * 1024;
export const MAX_OFFERING_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** The shipped approved image registry (#366, owner decision 2026-12-03): the
 *  registry `DEFAULT_HARNESS_CATALOG`'s pins come from. Operators may add a
 *  mirror by setting `OFFERING_APPROVED_REGISTRIES`; the digest pin stays the
 *  supply-chain guarantee (invariant 5), the registry is the operator's
 *  choice. */
export const DEFAULT_APPROVED_OFFERING_REGISTRIES: readonly string[] = [
  'quay.io/rh-aiservices-bu/agents-jukebox-images',
];

/** Compiled defaults for test and legacy literal `BackendConfig` objects. */
export const DEFAULT_OFFERINGS_CONFIG: OfferingsConfig = {
  sources: [],
  approvedRegistries: DEFAULT_APPROVED_OFFERING_REGISTRIES,
  fetchTimeoutMs: DEFAULT_OFFERING_FETCH_TIMEOUT_MS,
  maxDocumentBytes: DEFAULT_OFFERING_MAX_DOCUMENT_BYTES,
  cacheEntries: DEFAULT_OFFERING_CACHE_ENTRIES,
  cacheMaxBytes: DEFAULT_OFFERING_CACHE_MAX_BYTES,
  skills: DEFAULT_SKILL_BOUNDS,
};

export interface OfferingErrorOptions {
  rules?: readonly OfferingRule[];
  /** `offering_unsupported`: the unsupported requirement's dotted name. */
  requirement?: string;
  /** `offering_unsupported`: the value the deployment cannot serve. */
  value?: string;
  /** True only for `offering_source_unavailable` (retry the same call). */
  retryable?: boolean;
}

/**
 * The offering path's one error type. Messages are the console's own words —
 * rule names and schema-constrained enum values only, never an upstream
 * response body, a document value or a token (invariant 3). #367 renders it
 * as the unified `{ error: { code, message } }` body.
 */
export class OfferingError extends Error {
  readonly code: OfferingErrorCode;
  readonly rules: readonly OfferingRule[];
  readonly requirement?: string;
  readonly value?: string;
  readonly retryable: boolean;

  constructor(code: OfferingErrorCode, message: string, options: OfferingErrorOptions = {}) {
    super(message);
    this.name = 'OfferingError';
    this.code = code;
    this.rules = options.rules ?? [];
    this.requirement = options.requirement;
    this.value = options.value;
    this.retryable = options.retryable ?? false;
  }
}

/** One `offering_invalid` refusal from the validator. */
export function offeringInvalid(rules: readonly OfferingRule[], message?: string): OfferingError {
  const sorted = [...new Set(rules)].sort();
  return new OfferingError(
    'offering_invalid',
    message ?? `offering document failed validation: ${sorted.join(', ')}`,
    { rules: sorted },
  );
}

/** What #367's route passes to `resolveOffering`. A document arrives as the
 *  caller's YAML/JSON text (size-capped); a reference names a pinned source.
 *  `expected` is the catalogue entry's identity when the caller has one. */
export type OfferingInput =
  | { document: string; expected?: OfferingIdentity }
  | { reference: OfferingReference; expected?: OfferingIdentity };

export interface ResolvedOffering {
  offering: Offering;
  provenance: OfferingProvenance;
}

export interface OfferingValidationOptions {
  maxBytes: number;
  expected?: OfferingIdentity;
}

export interface UnsupportedOfferingRequirement {
  /** Dotted contract path, e.g. `runtime.harness`. */
  requirement: string;
  /** The schema-constrained value the deployment cannot serve. */
  value: string;
}

export interface SupportedOfferingRequirements {
  /** Enabled harness keys (the live catalogue's keys). */
  harnesses: readonly string[];
  /** Interface names this console serves. */
  interfaces: readonly string[];
}

export interface OfferingFetcher {
  /** Fetch (or serve from cache) the pinned document text. Resolves the
   *  source first, so an unapproved repository or a branch pin makes no
   *  network call. `repository` is the configured canonical form. */
  fetchDefinition(reference: OfferingReference): Promise<{
    text: string;
    repository: string;
  }>;
  clearCache(): void;
}
