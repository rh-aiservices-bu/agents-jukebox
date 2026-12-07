// The offerings module's public surface (#365, M25 25.2).
//
// #367 (POST /api/agents/from-offering, setup status) is the first route
// caller: it builds one `Offerings` from `config.offerings`, calls
// `resolveOffering` with the parsed request's document-or-reference form, then
// `unsupportedRequirements` against the live catalogue. #366 records the
// returned provenance. Nothing here is a route and nothing here trusts a
// caller-named source.

import { createHash } from 'node:crypto';

import {
  type Offering,
  type OfferingCatalog,
  type OfferingIdentity,
  type OfferingRecordedSource,
  offeringProvenance,
} from '@agents-jukebox/shared';

import { createOfferingFetcher, type OfferingFetchDeps } from './fetch.js';
import { createSkillFetcher, type SkillDelivery } from './skills.js';
import type {
  OfferingInput,
  OfferingsConfig,
  ResolvedOffering,
  UnsupportedOfferingRequirement,
} from './types.js';
import {
  unsupportedOfferingRequirements,
  validateCatalogDocument,
  validateOfferingDocument,
  validateSupportedRequirements,
} from './validate.js';

export interface Offerings {
  readonly config: OfferingsConfig;
  /** Parse, validate, and (for a reference) fetch one definition. The
   *  returned provenance is what #366 records: verified source for a fetched
   *  document, `{ source: 'unverified', sha256 }` for a supplied one. */
  resolveOffering(input: OfferingInput): Promise<ResolvedOffering>;
  /** Validate caller-supplied YAML/JSON text without recording a source. */
  validateOffering(text: string, options?: { expected?: OfferingIdentity }): Offering;
  /** Validate a catalogue; `mode: example` is always refused. */
  validateCatalog(text: string): OfferingCatalog;
  /** Every requirement this deployment cannot serve (never a substitute). */
  unsupportedRequirements(
    offering: Offering,
    supported: { harnesses: readonly string[]; interfaces: readonly string[] },
  ): UnsupportedOfferingRequirement[];
  /** Throw `offering_unsupported` naming every missing requirement. */
  assertSupported(
    offering: Offering,
    supported: { harnesses: readonly string[]; interfaces: readonly string[] },
  ): void;
  /** #368 — offering skill delivery to the session channel. */
  readonly skills: SkillDelivery;
  /** Drop the pinned-document cache (tests and operator tooling only). */
  clearCache(): void;
}

function documentSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createOfferings(config: OfferingsConfig, deps: OfferingFetchDeps = {}): Offerings {
  const fetcher = createOfferingFetcher(config, deps);
  const skillFetcher = createSkillFetcher(config, deps);
  const maxBytes = config.maxDocumentBytes;

  return {
    config,
    skills: skillFetcher,
    async resolveOffering(input: OfferingInput): Promise<ResolvedOffering> {
      if ('document' in input) {
        const offering = validateOfferingDocument(input.document, {
          maxBytes,
          expected: input.expected,
        });
        const source: OfferingRecordedSource = {
          source: 'unverified',
          sha256: documentSha256(input.document),
        };
        return { offering, provenance: offeringProvenance(offering, source) };
      }

      const { text, repository } = await fetcher.fetchDefinition(input.reference);
      const offering = validateOfferingDocument(text, {
        maxBytes,
        expected: input.expected,
      });
      const source: OfferingRecordedSource = {
        repository,
        revision: input.reference.revision,
        path: input.reference.path,
      };
      return { offering, provenance: offeringProvenance(offering, source) };
    },
    validateOffering(text: string, options: { expected?: OfferingIdentity } = {}): Offering {
      return validateOfferingDocument(text, { maxBytes, expected: options.expected });
    },
    validateCatalog(text: string): OfferingCatalog {
      return validateCatalogDocument(text, { maxBytes });
    },
    unsupportedRequirements: unsupportedOfferingRequirements,
    assertSupported: validateSupportedRequirements,
    clearCache: () => {
      fetcher.clearCache();
      skillFetcher.clearCache();
    },
  };
}

// The pieces #367/#366 also consume directly: the typed error and its codes,
// the reference guards, the resolution input types and the schema loader
// (a startup self-check).
export {
  assertOfferingHarnessEnabled,
  validateOfferingImage,
  validateOfferingRuntime,
} from './accept.js';
export type { OfferingFetchDeps, OfferingTransport } from './fetch.js';
export { createOfferingFetcher } from './fetch.js';
export { loadOfferingSchemas } from './schemas.js';
export {
  createSkillFetcher,
  type PreparedSkill,
  type SkillDelivery,
  type SkillFile,
} from './skills.js';
export {
  assertOfferingReference,
  rawContentUrl,
  resolveSource,
  sourceTokenPath,
} from './sources.js';
export type {
  OfferingDiscoveryConfig,
  OfferingErrorOptions,
  OfferingFetcher,
  OfferingInput,
  OfferingSourceConfig,
  OfferingsConfig,
  OfferingValidationOptions,
  ResolvedOffering,
  SupportedOfferingRequirements,
  UnsupportedOfferingRequirement,
} from './types.js';
export {
  DEFAULT_APPROVED_OFFERING_REGISTRIES,
  DEFAULT_OFFERINGS_CONFIG,
  OfferingError,
  offeringInvalid,
} from './types.js';
export {
  unsupportedOfferingRequirements,
  validateCatalogDocument,
  validateOfferingDocument,
  validateSupportedRequirements,
} from './validate.js';
