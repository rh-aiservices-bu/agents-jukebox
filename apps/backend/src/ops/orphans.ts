import { CREDENTIAL_PROVIDER_NAME_PATTERN } from '../credentials/profiles.js';
import { teardownCredentialProvider } from '../credentials/teardown.js';
import type { GatewayClient } from '../gateway/client.js';
import { CHANNEL_PROVIDER_NAME_PATTERN } from '../sessions/channel-credential.js';

/**
 * #176 — the one-off orphan sweep's helpers (`ops/cli.js orphans`). An
 * orphan is a gateway provider/profile named like a relayed credential
 * (`aj-<uuid>`) with neither an `agent_credentials` nor a `shared_providers`
 * row: state left by an agent delete that predates #176, holding the user's
 * secret and invisible to the console (invariant 3). Selection is pure; the
 * delete loop prints names and SDK codes only — never an error object, a
 * message or a payload.
 */

/** #176 — the sweep's gateway slice: metadata lists + the two allowMissing
 *  deletes. The detach member is carried because the shared helper requires
 *  it; this sweep can never call it — it holds a provider name only, no
 *  sandbox (#248). Nothing here can read a credential value
 *  (client.ts:938-991). */
export type OrphanGateway = Pick<
  GatewayClient,
  'detachSandboxProvider' | 'deleteProvider' | 'deleteProviderProfile'
>;

/** #176 (security review) — the names the sweep must treat as live: every
 *  agent credential's provider name AND every registered shared provider's
 *  name. A relay-shaped provider may have been adopted into the admin
 *  registry (`/api/admin/shared-providers`), so `agent_credentials` alone
 *  is an incomplete exclusion set. */
export function relayExclusionSet(
  agentProviderNames: readonly string[],
  sharedProviderNames: readonly string[],
): Set<string> {
  return new Set([...agentProviderNames, ...sharedProviderNames]);
}

/** Names derived from the relay pattern that exist in the gateway but are
 *  absent from the row set the caller accounts for (`agent_credentials` ∪
 *  `shared_providers`, composed by `relayExclusionSet`). Sorted,
 *  de-duplicated across the provider and profile lists (a leftover profile
 *  whose provider is already gone is still a candidate). Pure: no I/O, no
 *  logging. */
export function selectOrphanedRelayNames(
  live: { providerNames: readonly string[]; profileIds: readonly string[] },
  rowNames: ReadonlySet<string>,
): string[] {
  const candidates = new Set<string>();
  for (const name of [...live.providerNames, ...live.profileIds]) {
    if (
      (CREDENTIAL_PROVIDER_NAME_PATTERN.test(name) || CHANNEL_PROVIDER_NAME_PATTERN.test(name)) &&
      !rowNames.has(name)
    ) {
      candidates.add(name);
    }
  }
  return [...candidates].sort();
}

/** Deletes the provider then the profile of every candidate through the one
 *  shared credential-teardown helper (#235), printing one line per step
 *  (names + SDK codes only). `continueOnFailure` asks for both attempts; a
 *  failed step is printed and counted but never aborts: the other half and
 *  the remaining candidates are still attempted, so one retry converges. A
 *  candidate counts as `failed` when either step failed. The sweep is
 *  deliberately unbudgeted: `ops/cli.js orphans` has no Route in front of
 *  it. A code-less failure prints the literal `null`, exactly as the
 *  pre-#236 loop's `errorCode(err)` did. */
export async function deleteOrphanCandidates(
  gateway: OrphanGateway,
  names: readonly string[],
  print: (line: string) => void,
): Promise<{ deleted: string[]; failed: string[] }> {
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const name of names) {
    const failures = await teardownCredentialProvider(gateway, name, {
      continueOnFailure: true,
    });
    for (const step of ['provider', 'profile'] as const) {
      const failure = failures.find((entry) => entry.step === step);
      print(
        failure === undefined
          ? `deleted ${step}: ${name}`
          : `failed ${step}: ${name} (${failure.code})`,
      );
    }
    if (failures.length === 0) {
      deleted.push(name);
    } else {
      failed.push(name);
    }
  }
  return { deleted, failed };
}
