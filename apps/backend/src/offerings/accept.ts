// The offering acceptance checks (#366, M25 item 25.3): the parts of an
// already-validated definition that depend on THIS deployment — an image pin
// from an approved registry, and a harness key the catalogue has enabled.
//
// The baseline half lives in `policy/offering-baseline.ts` (it is a policy
// check against the platform composer). Every refusal is the offering path's
// one typed error (`OfferingError`, code `offering_unsupported`) with a fixed
// message and the dotted contract requirement — never an offending value and
// never upstream text (invariant 3 hygiene).

import {
  type AgentOfferingRuntime,
  HARNESS_CPU_PATTERN,
  HARNESS_IMAGE_PATTERN,
  HARNESS_SERVICE_NAME_PATTERN,
  HARNESS_VOLUME_SIZE_PATTERN,
} from '@agents-jukebox/shared';

import { OfferingError } from './types.js';

// The repo's per-module guard shape (policy/override.ts, admin/validation.ts):
// the offering path has no shared type-guard module to import.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * An approved registry is a registry/repository prefix (`host[:port]` plus
 * path segments), matching the setting's shipped default
 * (`quay.io/rh-aiservices-bu/agents-jukebox-images`). The image must extend
 * the prefix with `/<repository>:<tag>@sha256:<digest>`; comparing with the
 * trailing slash keeps `quay.io/team-a` from approving `quay.io/team-ab`.
 */
function imageFromApprovedRegistry(image: string, approvedRegistries: readonly string[]): boolean {
  return approvedRegistries.some((registry) => image.startsWith(`${registry}/`));
}

/**
 * Invariant 5 for an offering: the image must be a registry-qualified,
 * digest-pinned reference (`HARNESS_IMAGE_PATTERN`) under one of the
 * deployment's approved registries. A tag without a digest, a registry-less
 * name or an unapproved registry is refused before anything is recorded or
 * composed.
 */
export function validateOfferingImage(image: string, approvedRegistries: readonly string[]): void {
  if (typeof image !== 'string' || !HARNESS_IMAGE_PATTERN.test(image)) {
    throw new OfferingError(
      'offering_unsupported',
      'the offering image must be a registry-qualified reference pinned by digest',
      { requirement: 'runtime.image' },
    );
  }
  if (!imageFromApprovedRegistry(image, approvedRegistries)) {
    throw new OfferingError(
      'offering_unsupported',
      'the offering image registry is not approved by this deployment',
      { requirement: 'runtime.image' },
    );
  }
}

/**
 * The offering names a harness key that must exist and be enabled in the
 * catalogue. Existing agents keep starting when the key is later disabled or
 * deleted (the runtime deliberately ignores `enabled`); this check gates the
 * creation of a NEW offering agent only.
 */
export function assertOfferingHarnessEnabled(row: { enabled: boolean } | undefined): void {
  if (row === undefined || !row.enabled) {
    throw new OfferingError(
      'offering_unsupported',
      'the offering harness key is not enabled on this deployment',
      { requirement: 'runtime.harness' },
    );
  }
}

/**
 * A recorded release's runtime is re-checked on read (#366): it came from a
 * validated definition, but a hand-edited/corrupted row must surface as the
 * offering path's typed refusal, not a TypeError from deep inside the
 * composer or an untyped 500. The patterns are the ones the admin catalog PUT
 * enforces, so a recorded value can never be weaker than a catalog value.
 */
export function validateOfferingRuntime(runtime: AgentOfferingRuntime): void {
  const value = runtime as unknown;
  if (
    !isPlainObject(value) ||
    typeof value.cpu !== 'string' ||
    !HARNESS_CPU_PATTERN.test(value.cpu) ||
    typeof value.memory !== 'string' ||
    !HARNESS_VOLUME_SIZE_PATTERN.test(value.memory) ||
    typeof value.volumeSize !== 'string' ||
    !HARNESS_VOLUME_SIZE_PATTERN.test(value.volumeSize) ||
    !isPlainObject(value.interface)
  ) {
    throw new OfferingError(
      'offering_unsupported',
      'the recorded offering runtime is not a valid resource declaration',
      { requirement: 'runtime' },
    );
  }
  const web = value.interface.web;
  if (web === undefined) {
    return;
  }
  if (
    !isPlainObject(web) ||
    typeof web.serviceName !== 'string' ||
    !HARNESS_SERVICE_NAME_PATTERN.test(web.serviceName) ||
    typeof web.port !== 'number' ||
    !Number.isInteger(web.port) ||
    web.port < 1 ||
    web.port > 65535
  ) {
    throw new OfferingError(
      'offering_unsupported',
      'the recorded offering interface is not a valid web declaration',
      { requirement: 'runtime.interface' },
    );
  }
}
