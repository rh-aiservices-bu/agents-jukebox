// #191 — the `credential-profiles` ops command body, split from `cli.ts` so
// the console sinks and the exit rule are testable without a database pool
// or a live gateway. `cli.ts` keeps the pool/gateway wiring and hands this
// module the JOIN rows, the catalog templates and the pool-backed bump.
// Ids and counts only — never a profile body, a template or a value
// (invariant 3).
import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';

import {
  type CredentialProfileGateway,
  type CredentialRefreshLog,
  type ProfileRefreshReport,
  refreshCredentialProfiles,
} from '../credentials/refresh.js';
import type { AgentCredentialRefreshRow } from '../db/index.js';

export interface CredentialProfilesCommandDeps {
  gateway: CredentialProfileGateway;
  rows: readonly AgentCredentialRefreshRow[];
  /** Catalog template by harness; absent = no template (the base profile). */
  templates: ReadonlyMap<Harness, HarnessProfileTemplate | null>;
  /** #302 — relayed-credential endpoint path per harness (the deployment's
   *  MaaS Anthropic base); absent = `/v1/**`. */
  endpointPathFor?: (harness: Harness) => string;
  bumpConfigVersion: (agentId: string) => Promise<unknown>;
  /** stdout: the ids/counts report only (the ops output contract). */
  print: (line: string) => void;
  /** stderr: the refresh's ids-only warnings. Without this sink a failed
   *  `config_version` bump leaves `updated N` with no recreate prompt and
   *  no signal at all. */
  warn: (line: string) => void;
}

/** `  <label>: <id>` — the ops CLI's id lines, shared by every command. */
export function printIds(
  label: string,
  ids: readonly string[],
  print: (line: string) => void = (line) => console.log(line),
): void {
  for (const id of ids) {
    print(`  ${label}: ${id}`);
  }
}

/**
 * Runs the refresh, prints its report and sets exit 1 when any profile
 * failed (the `status` drift convention). A `config_version` bump failure
 * is a warning, not a failed row: the profile did converge, only the
 * recreate prompt is missing.
 */
export async function runCredentialProfilesCommand(
  deps: CredentialProfilesCommandDeps,
): Promise<ProfileRefreshReport> {
  const log: CredentialRefreshLog = {
    warn: (obj, msg) => {
      const fields = [`harness ${obj.harness}`, `profileId ${obj.profileId}`];
      if (obj.code != null) {
        fields.push(`code ${obj.code}`);
      }
      deps.warn(`  warn: ${msg} (${fields.join(', ')})`);
    },
  };
  const report = await refreshCredentialProfiles({
    gateway: deps.gateway,
    rows: deps.rows,
    templateFor: (harness) => deps.templates.get(harness) ?? null,
    endpointPathFor: deps.endpointPathFor,
    bumpConfigVersion: deps.bumpConfigVersion,
    log,
  });
  deps.print(
    `credential-profiles: updated ${report.updated.length}, imported ${report.imported.length}, unchanged ${report.unchanged.length}, failed ${report.failed.length}`,
  );
  printIds('updated', report.updated, deps.print);
  printIds('imported', report.imported, deps.print);
  printIds('unchanged', report.unchanged, deps.print);
  printIds('failed', report.failed, deps.print);
  if (report.failed.length > 0) {
    process.exitCode = 1; // the `status` drift convention
  }
  return report;
}
