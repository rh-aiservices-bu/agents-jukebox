// #235 — G2, the one credential teardown helper (plan § Shared groundwork):
// the three gateway calls a credential's relay owns — the detach (opt-in,
// #248) then the two deletes, in order provider → profile. Consumers today:
// the credential DELETE (fail-fast, #235) and the create's compensation
// (best-effort, #176); the agent DELETE's per-credential loop and the orphan
// sweep migrate here in #236.
//
// The helper never acquires the per-agent lock (holder-callee contract,
// agent-lock.ts:15-24 — both consumers already hold it), never logs and never
// throws: `allowMissing` lives inside the client (gateway/client.ts), so a
// missing provider/profile is a success, and the caller maps the returned
// failures to its own log lines, error bodies and ordering.

import { errorCode } from '../gateway/client.js';

export type TeardownStep = 'detach' | 'provider' | 'profile';

/** `code` is the SDK's `errorCode` exactly (`string | null`, the SDK's
 *  `errors.d.ts` return type) — a non-secret identifier (invariant 3). */
export interface TeardownFailure {
  step: TeardownStep;
  code: string | null;
}

/** The gateway slice a teardown needs. `detachSandboxProvider` is REQUIRED
 *  while the detach STEP is opt-in (`opts.sandboxName`): a wiring regression
 *  must be a compile error, and the three consumers that must never detach
 *  simply never pass the sandbox name (#248). */
export interface CredentialTeardownGateway {
  detachSandboxProvider(sandboxName: string, providerName: string): Promise<{ detached: boolean }>;
  deleteProvider(name: string): Promise<void>;
  deleteProviderProfile(id: string): Promise<void>;
}

/**
 * Deletes a credential's provider and its platform profile — and, when
 * `sandboxName` is given, first detaches the provider from that sandbox — in
 * that order. A step is attempted only when the previous one succeeded,
 * unless `continueOnFailure` is set (the create compensation wants both
 * attempts; the DELETE and the agent-level teardown fail fast). Returns one
 * entry per failed step — `[]` means every attempted step succeeded.
 */
export async function teardownCredentialProvider(
  gateway: CredentialTeardownGateway,
  providerName: string,
  opts?: { continueOnFailure?: boolean; sandboxName?: string },
): Promise<TeardownFailure[]> {
  const failures: TeardownFailure[] = [];
  if (opts?.sandboxName !== undefined) {
    try {
      await gateway.detachSandboxProvider(opts.sandboxName, providerName);
    } catch (err) {
      // #248 — a sandbox (or provider) that no longer exists is
      // detach-succeeded: the provider cannot be attached to nothing. The
      // same tolerance the two deletes get through `allowMissing` inside the
      // client. Every other code is a real failure and obeys the same
      // fail-fast rule as the provider delete.
      const code = errorCode(err);
      if (code !== 'not_found') {
        failures.push({ step: 'detach', code });
        if (!opts.continueOnFailure) {
          return failures;
        }
      }
    }
  }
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
