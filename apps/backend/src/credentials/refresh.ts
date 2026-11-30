// #191 — the credential-profile refresh: one code path for the admin
// catalog-PUT hook (`admin/routes.ts`) and `ops/cli.js credential-profiles`.
// `credentials/profiles.ts` stays pure; this module owns the gateway calls,
// the per-row isolation and the `config_version` bump. Ids and counts only —
// never a profile body, a template or a value (invariant 3).
import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';

import type { AgentCredentialRefreshRow } from '../db/index.js';
import { errorCode, type GatewayClient, type ProfileLive } from '../gateway/client.js';
import { profileContentEquals } from '../ops/profiles.js';
import { regenerateCredentialProfile } from './profiles.js';

/** The three platform-profile RPCs the refresh needs (the app.ts Pick
 *  pattern: the facade, narrowed). */
export type CredentialProfileGateway = Pick<
  GatewayClient,
  'listPlatformProfiles' | 'importPlatformProfiles' | 'updatePlatformProfile'
>;

/** The one log call the refresh makes. Structural (the
 *  `policy/network-ceiling.ts:58` slice): pino's `req.log`, the ops CLI's
 *  console sink and the test fakes all satisfy it. `code` is the SDK's own
 *  error code or the refresh's own classification (`not_updated` /
 *  `not_imported`), never a payload. */
export interface CredentialRefreshLog {
  warn(obj: { harness: Harness; profileId: string; code?: string | null }, msg: string): void;
}

export interface RefreshCredentialProfilesDeps {
  gateway: CredentialProfileGateway;
  rows: readonly AgentCredentialRefreshRow[];
  templateFor: (harness: Harness) => HarnessProfileTemplate | null | undefined;
  bumpConfigVersion: (agentId: string) => Promise<unknown>;
  log?: CredentialRefreshLog;
  // #302 — the deployment's relayed-credential endpoint path per harness
  // (`relayEndpointPath`); absent = `/v1/**`. The refresh must compose the
  // SAME value the create and needs-re-entry paths use, or it would
  // converge a proxy-enabled deployment back onto the wrong path.
  endpointPathFor?: (harness: Harness) => string;
}

/** Profile ids only (`aj-<uuid>`). */
export interface ProfileRefreshReport {
  updated: string[];
  imported: string[];
  unchanged: string[];
  failed: string[];
}

type RowOutcome = keyof ProfileRefreshReport; // 'updated' | 'imported' | 'unchanged' | 'failed'

/**
 * Regenerates every given credential's platform profile and converges the
 * gateway: content-equal → `unchanged`; missing → one import (there is no RV
 * to update); drifted → `updatePlatformProfile` with the live
 * `resourceVersion` from the SAME list read. An updated/imported profile
 * bumps its owning agent's `config_version` once per run ("recreate to
 * apply"); a bump failure is logged and never moves the row to `failed` (the
 * profile IS refreshed, only the recreate prompt is missing). A failed
 * profile never bumps — a recreate would compose the old, still-standing
 * profile. One credential never aborts the run; the list read is the only
 * throwing call (the PUT hook catches it, the CLI exits 2). A gateway answer
 * that does not apply the write (`imported`/`updated` false, even without an
 * error-severity diagnostic — a stale-RV or conflict refusal) is a failed
 * row: the old profile still stands, so it must never bump either.
 */
export async function refreshCredentialProfiles(
  deps: RefreshCredentialProfilesDeps,
): Promise<ProfileRefreshReport> {
  const report: ProfileRefreshReport = { updated: [], imported: [], unchanged: [], failed: [] };
  if (deps.rows.length === 0) {
    return report; // no gateway call, no bump
  }
  // A throw here propagates: the PUT hook catches it, the CLI exits 2.
  const live = await deps.gateway.listPlatformProfiles();
  const liveById = new Map<string, ProfileLive>(live.map((profile) => [profile.id, profile]));
  const ignoredTemplateHarnesses = new Set<Harness>();
  const bumpedAgents = new Set<string>();

  for (const row of deps.rows) {
    const { outcome, profileId } = await refreshOneRow(
      deps,
      liveById,
      ignoredTemplateHarnesses,
      row,
    );
    report[outcome].push(profileId);
    if (outcome !== 'updated' && outcome !== 'imported') {
      continue;
    }
    if (bumpedAgents.has(row.agentId)) {
      continue; // once per distinct agent per run
    }
    bumpedAgents.add(row.agentId);
    try {
      await deps.bumpConfigVersion(row.agentId);
    } catch {
      // The profile IS refreshed; only the recreate prompt is missing.
      deps.log?.warn(
        { harness: row.harness, profileId },
        'credential profile refresh: config version bump failed (recreate prompt missing)',
      );
    }
  }
  return report;
}

async function refreshOneRow(
  deps: RefreshCredentialProfilesDeps,
  liveById: ReadonlyMap<string, ProfileLive>,
  ignoredTemplateHarnesses: Set<Harness>,
  row: AgentCredentialRefreshRow,
): Promise<{ outcome: RowOutcome; profileId: string }> {
  const profileId = row.providerName; // = credentialProviderName(row.id) by construction
  try {
    const desired = regenerateCredentialProfile({
      harness: row.harness,
      providerName: row.providerName,
      credentialName: row.name,
      envVar: row.envVar,
      hosts: row.hosts,
      profileTemplate: deps.templateFor(row.harness),
      endpointPath: deps.endpointPathFor?.(row.harness),
    });
    if (desired.templateIgnored && !ignoredTemplateHarnesses.has(row.harness)) {
      ignoredTemplateHarnesses.add(row.harness); // once per harness per run
      deps.log?.warn(
        { harness: row.harness, profileId },
        `credential profile refresh: stored profile template ignored (${desired.reason ?? 'invalid template'})`,
      );
    }
    const existing = liveById.get(profileId);
    if (existing !== undefined && profileContentEquals(existing, desired.profile)) {
      return { outcome: 'unchanged', profileId };
    }
    if (existing === undefined) {
      const imported = await deps.gateway.importPlatformProfiles([
        { profile: desired.profile, source: 'console' },
      ]);
      if (imported.diagnostics.some((d) => d.severity === 'error')) {
        deps.log?.warn(
          { harness: row.harness, profileId },
          'credential profile refresh: the gateway reported an error diagnostic on import',
        );
        return { outcome: 'failed', profileId };
      }
      if (imported.imported !== true) {
        deps.log?.warn(
          { harness: row.harness, profileId, code: 'not_imported' },
          'credential profile refresh: the gateway did not import the profile',
        );
        return { outcome: 'failed', profileId };
      }
      return { outcome: 'imported', profileId };
    }
    const updated = await deps.gateway.updatePlatformProfile(
      profileId,
      desired.profile,
      existing.resourceVersion, // the RV the SAME list read returned
    );
    if (updated.diagnostics.some((d) => d.severity === 'error')) {
      deps.log?.warn(
        { harness: row.harness, profileId },
        'credential profile refresh: the gateway reported an error diagnostic on update',
      );
      return { outcome: 'failed', profileId };
    }
    if (updated.updated !== true) {
      deps.log?.warn(
        { harness: row.harness, profileId, code: 'not_updated' },
        'credential profile refresh: the gateway did not apply the profile update',
      );
      return { outcome: 'failed', profileId };
    }
    return { outcome: 'updated', profileId };
  } catch (err) {
    deps.log?.warn(
      { harness: row.harness, profileId, code: errorCode(err) },
      'credential profile refresh: gateway call failed',
    );
    return { outcome: 'failed', profileId };
  }
}
