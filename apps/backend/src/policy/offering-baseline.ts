// The offering baseline check (#366, M25 item 25.3; owner decision
// 2026-12-04: strict).
//
// An offering declares an OpenShell policy baseline. It is a CHECKED
// DECLARATION, not a replacement: the sandbox always receives the platform
// composer's policy (`policy/filesystem.ts composeAgentPolicy`, or the
// administrator's override). The baseline may never weaken invariant 2:
//
//   1. `landlock.compatibility` stays `hard_requirement`;
//   2. every read-only and read-write path the platform default grants is
//      present in the baseline (mandatory grants retained);
//   3. the baseline adds no read-write path the platform default does not
//      grant — widening the write surface is a later decision;
//   4. `networkPolicies` is empty: the network policy is composer-owned
//      (`policy/network.ts`) and never comes from an offering.
//
// Refusals are the offering path's typed `offering_unsupported`, naming the
// dotted contract requirement and no value. Pure: no I/O, no clocks.

import type { OfferingOpenShellPolicy } from '@agents-jukebox/shared';

import { OfferingError } from '../offerings/types.js';
import type { AgentPolicy } from './filesystem.js';

function refuse(requirement: string, message: string): never {
  throw new OfferingError('offering_unsupported', message, { requirement });
}

// The repo's per-module guard shape (the override validator's isPlainObject).
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Validate one offering baseline against the platform default the sandbox
 * will actually receive (composed with the agent's shared volume, so a shared
 * agent's mount grant is mandatory too). Throws `OfferingError`
 * (`offering_unsupported`) on the first violated rule.
 */
export function validateOfferingBaseline(
  baseline: OfferingOpenShellPolicy,
  platformDefault: AgentPolicy,
): void {
  // A recorded baseline is re-checked on every create/recreate; a corrupted
  // stored value must be this typed refusal, never a TypeError downstream.
  const stored = baseline as unknown;
  if (
    !isPlainObject(stored) ||
    !isPlainObject(stored.filesystem) ||
    !isStringArray(stored.filesystem.readOnly) ||
    !isStringArray(stored.filesystem.readWrite) ||
    !isPlainObject(stored.landlock) ||
    !isPlainObject(stored.networkPolicies)
  ) {
    refuse('openshell.policy', 'the offering baseline is not a valid policy declaration');
  }
  if (baseline.landlock.compatibility !== 'hard_requirement') {
    refuse(
      'openshell.policy.landlock.compatibility',
      'the offering baseline must keep landlock.compatibility at hard_requirement',
    );
  }

  const missingReadOnly = platformDefault.filesystem.readOnly.some(
    (path) => !baseline.filesystem.readOnly.includes(path),
  );
  if (missingReadOnly) {
    refuse(
      'openshell.policy.filesystem.readOnly',
      'the offering baseline must keep every mandatory platform read-only grant',
    );
  }

  const platformReadWrite = new Set(platformDefault.filesystem.readWrite);
  const missingReadWrite = platformDefault.filesystem.readWrite.some(
    (path) => !baseline.filesystem.readWrite.includes(path),
  );
  if (missingReadWrite) {
    refuse(
      'openshell.policy.filesystem.readWrite',
      'the offering baseline must keep every mandatory platform read-write grant',
    );
  }

  if (baseline.filesystem.readWrite.some((path) => !platformReadWrite.has(path))) {
    refuse(
      'openshell.policy.filesystem.readWrite',
      'the offering baseline may not add a read-write path outside the platform default',
    );
  }

  if (Object.keys(baseline.networkPolicies).length > 0) {
    refuse(
      'openshell.policy.networkPolicies',
      'the offering baseline may not carry network policies; the network policy is composed by the console',
    );
  }
}
