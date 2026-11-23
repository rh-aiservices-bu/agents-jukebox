// #235 — G2, the one credential teardown helper (plan § Shared groundwork):
// the two gateway deletes a credential's relay owns, in order provider →
// profile. Consumers today: the credential DELETE (fail-fast, #235) and the
// create's compensation (best-effort, #176); the agent DELETE's per-credential
// loop and the orphan sweep migrate here in #236.
//
// The helper never acquires the per-agent lock (holder-callee contract,
// agent-lock.ts:15-24 — both consumers already hold it), never logs and never
// throws: `allowMissing` lives inside the client (gateway/client.ts), so a
// missing provider/profile is a success, and the caller maps the returned
// failures to its own log lines, error bodies and ordering.

import { errorCode } from '../gateway/client.js';

export type TeardownStep = 'provider' | 'profile';

/** `code` is the SDK's `errorCode` exactly (`string | null`, the SDK's
 *  `errors.d.ts` return type) — a non-secret identifier (invariant 3). */
export interface TeardownFailure {
  step: TeardownStep;
  code: string | null;
}

/** The gateway slice a teardown needs; structurally the same pair
 *  `CredentialGateway` and `OrphanGateway` carry, so callers pass their
 *  existing dep unchanged. */
export interface CredentialTeardownGateway {
  deleteProvider(name: string): Promise<void>;
  deleteProviderProfile(id: string): Promise<void>;
}

/**
 * Deletes a credential's provider and its platform profile, in that order.
 * The profile is attempted only when the provider succeeded, unless
 * `continueOnFailure` is set (the create compensation wants both attempts;
 * the DELETE and the agent-level teardown fail fast). Returns one entry per
 * failed step — `[]` means both succeeded.
 */
export async function teardownCredentialProvider(
  gateway: CredentialTeardownGateway,
  providerName: string,
  opts?: { continueOnFailure?: boolean },
): Promise<TeardownFailure[]> {
  const failures: TeardownFailure[] = [];
  try {
    await gateway.deleteProvider(providerName);
  } catch (err) {
    failures.push({ step: 'provider', code: errorCode(err) });
    if (!opts?.continueOnFailure) {
      return failures;
    }
  }
  try {
    await gateway.deleteProviderProfile(providerName);
  } catch (err) {
    failures.push({ step: 'profile', code: errorCode(err) });
  }
  return failures;
}
