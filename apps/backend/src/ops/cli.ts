import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';
import type { BackendConfig } from '../config.js';
import { loadConfig } from '../config.js';
import {
  bumpAgentConfigVersion,
  createPool,
  listAgentCredentialsWithHarness,
  listAllAgentCredentialProviderNames,
  listChannelProviderNames,
  listHarnesses,
  listSharedProviderNames,
  loadDatabaseConfig,
} from '../db/index.js';
import { createGatewayClient, type GatewayClient, type ProfileInit } from '../gateway/client.js';
import { relayEndpointPath } from '../launch/inference-env.js';
import { readSharedEnv } from '../shared-env.js';
import { printIds, runCredentialProfilesCommand } from './credential-profiles.js';
import { deleteOrphanCandidates, relayExclusionSet, selectOrphanedRelayNames } from './orphans.js';
import { checkPlatformProfiles, ensurePlatformProfiles, toProfileInit } from './profiles.js';
import { runSettingsCommand } from './settings.js';

/**
 * #118 (dev-install ops CLI) — `node dist/ops/cli.js
 * <orphans|credential-profiles|settings|profiles|status>`.
 *
 * Runs inside the console pod (`infra/dev-install/lib/ops.sh` execs this via
 * `oc exec -i deploy/agents-jukebox-console`), reusing the exact
 * `loadConfig()` + `createGatewayClient()` sequence `index.ts` builds the
 * server with — but it NEVER starts the HTTP server and never runs
 * migrations: this is a one-shot operator tool, not a server variant.
 * `orphans` and `credential-profiles` are the exceptions to "no database":
 * each opens a short-lived pool only for its own reads (and, for
 * `credential-profiles`, the `config_version` bumps) and ends it before the
 * forced exit. `credential-profiles` re-composes every relayed credential's
 * `aj-*` platform profile from the stored row + catalog template + compiled
 * `HARNESS_BINARIES` (the post-console-upgrade repair); it never calls
 * `ensurePlatformProfiles` and never touches a committed profile
 * (`m8-*`/`github-https`). SDK runtime imports stay confined to
 * `gateway/client.ts` (ADR-006, invariant 3) — this file imports only the
 * facade.
 *
 * #112 — `settings` is the only gateway-global writer: it converges
 * `agent_policy_proposals_enabled` and `proposal_approval_mode` through the
 * facade, takes no stdin and no database, and prints key names, counts and
 * the settings revision only (never a value). `settings --check` is
 * read-only; drift exits 1 in both modes (the `status` drift convention).
 *
 * Output is ids and counts ONLY (invariant 3's "never persisted/logged"
 * spirit extended to stdout): never a profile body, a config value, or an
 * env value. Errors print the message only — no stack, no config dump —
 * and exit 2; a successful run exits 0.
 *
 * #80 (ADR-014 amended): the `templates` command is gone — there is no
 * gateway workload template to seed anymore, every agent sandbox is
 * created inline (`agents/runtime.ts`). `status` now reports on provider
 * profiles only.
 */

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The profile bundle on stdin (a JSON array, `lib/ops.sh` converts the
 * YAML files) — shared by `profiles` and `status`. An empty bundle or a
 * duplicated id is rejected: either would let `status` report a vacuous
 * or miscounted "in sync". */
async function readProfileBundle(): Promise<ProfileInit[]> {
  const parsed: unknown = JSON.parse(await readStdin());
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('profiles input must be a non-empty JSON array of profile objects');
  }
  const profiles = parsed.map((item) => toProfileInit(item));
  const seen = new Set<string>();
  for (const { id } of profiles) {
    if (seen.has(id)) {
      throw new Error(`duplicate profile id in input: ${id}`);
    }
    seen.add(id);
  }
  return profiles;
}

async function runProfiles(gateway: GatewayClient): Promise<void> {
  const result = await ensurePlatformProfiles(gateway, await readProfileBundle());
  console.log(
    `profiles: created ${result.created.length}, updated ${result.updated.length}, unchanged ${result.unchanged.length}`,
  );
  printIds('created', result.created);
  printIds('updated', result.updated);
  printIds('unchanged', result.unchanged);
}

/**
 * `status` is read-only (no create/import/update/delete calls) and compares
 * CONTENT, not presence: it takes the same profile bundle on stdin as
 * `profiles` and runs the same comparison `profiles` uses to decide its
 * writes, so "N/N in sync" proves a re-run would be a no-op. Prints the
 * missing/drifted ids; exits 1 unless everything is in sync.
 */
async function runStatus(gateway: GatewayClient): Promise<void> {
  const desiredProfiles = await readProfileBundle();
  const profiles = await checkPlatformProfiles(gateway, desiredProfiles);

  const profilesTotal = desiredProfiles.length;
  console.log(`profiles ${profiles.inSync.length}/${profilesTotal} in sync`);
  printIds('missing', profiles.missing);
  printIds('drifted', profiles.drifted);

  if (profiles.inSync.length !== profilesTotal) {
    process.exitCode = 1;
  }
}

/**
 * #176 — the one-off orphan sweep. Candidates are gateway names shaped like
 * the relay (`aj-<uuid>`) with neither an `agent_credentials` nor a
 * `shared_providers` row; dry-run by default, `--delete` performs the
 * provider→profile pair per name. Exit 1 when the dry run found candidates
 * or when any delete failed (the `status` drift convention); exit 0 only
 * when the gateway is clean / fully swept.
 */
async function runOrphans(args: readonly string[], gateway: GatewayClient): Promise<void> {
  const deleteMode = args.length === 1 && args[0] === '--delete';
  if (args.length > 0 && !deleteMode) {
    throw new Error('usage: cli.js orphans [--delete]  (dry run by default)');
  }
  const pool = createPool(loadDatabaseConfig(process.env));
  try {
    // Read the LIVE lists first, the database sets second: a provider that
    // appears after the lists is never a candidate, and a row that appears
    // before the row read excludes its provider — for agent credentials the
    // sweep is biased to false negatives, never to deleting live state. The
    // one registration that can still race is a shared provider adopted from
    // a pre-existing leak: its gateway instance predates the registry row, so
    // a registration committing between the row read and the delete leaves
    // the name a candidate. That is why the runbook requires a maintenance
    // window with no registration in flight (§ deployment.md). A row deleted
    // between the two reads only turns its provider into a candidate, and the
    // sweep's deletes repeat what the credential/agent DELETE is already
    // doing (allowMissing).
    const [providers, profiles] = await Promise.all([
      gateway.listProviders(),
      gateway.listPlatformProfiles(),
    ]);
    // Two row sources: live agents' credentials AND the admin registry — a
    // relay-shaped provider adopted as a shared provider is operator state,
    // not an orphan.
    const [agentNames, channelNames, sharedNames] = await Promise.all([
      listAllAgentCredentialProviderNames(pool),
      listChannelProviderNames(pool),
      listSharedProviderNames(pool),
    ]);
    const candidates = selectOrphanedRelayNames(
      { providerNames: providers.map((p) => p.name), profileIds: profiles.map((p) => p.id) },
      relayExclusionSet([...agentNames, ...channelNames], sharedNames),
    );
    if (!deleteMode) {
      console.log(`orphans: ${candidates.length} candidate(s)`);
      printIds('candidate', candidates);
      if (candidates.length > 0) {
        process.exitCode = 1;
      }
      return;
    }
    const { deleted, failed } = await deleteOrphanCandidates(gateway, candidates, (line) =>
      console.log(line),
    );
    console.log(`orphans: deleted ${deleted.length}, failed ${failed.length}`);
    if (failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    // Best effort: the forced exit below would otherwise leave the pool's
    // sockets to process teardown (the gateway transport already needs it).
    await pool.end().catch(() => {});
  }
}

/**
 * #191 — converge every relayed credential's platform profile to the current
 * composition (stored row + catalog template + compiled HARNESS_BINARIES).
 * The post-console-upgrade repair for a `HARNESS_BINARIES` change: an admin
 * template edit is already handled by the catalog PUT. Opens a short-lived
 * database pool (the `orphans` precedent) and ends it before the forced exit.
 * Prints ids and counts to stdout and the refresh's ids-only warnings to
 * stderr; exit 1 when any profile failed.
 */
async function runCredentialProfiles(gateway: GatewayClient, config: BackendConfig): Promise<void> {
  // #302 — the relayed-credential endpoint path must be the SAME composition
  // the console uses, or this repair would converge a proxy-enabled
  // deployment's ccbox credentials back onto `/v1/**`. Any read failure is
  // fatal here, an absent ConfigMap included (`requireConfigMap`): silently
  // repairing with the wrong path is worse than not repairing.
  const sharedEnv = await readSharedEnv(config, undefined, { requireConfigMap: true });
  const pool = createPool(loadDatabaseConfig(process.env));
  try {
    const [rows, harnessRows] = await Promise.all([
      listAgentCredentialsWithHarness(pool),
      listHarnesses(pool),
    ]);
    const templates = new Map<Harness, HarnessProfileTemplate | null>();
    for (const entry of harnessRows) {
      templates.set(entry.key, entry.profileTemplate ?? null);
    }
    await runCredentialProfilesCommand({
      gateway,
      rows,
      templates,
      endpointPathFor: (harness) => relayEndpointPath(harness, sharedEnv),
      bumpConfigVersion: (agentId) => bumpAgentConfigVersion(pool, agentId),
      print: (line) => console.log(line),
      warn: (line) => console.error(line),
    });
  } finally {
    await pool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (
    command !== 'profiles' &&
    command !== 'status' &&
    command !== 'orphans' &&
    command !== 'credential-profiles' &&
    command !== 'settings'
  ) {
    throw new Error(
      'usage: cli.js <orphans|credential-profiles|settings|profiles|status>  (profiles/status read the profile bundle on stdin; orphans takes [--delete]; credential-profiles takes no input; settings takes [--check])',
    );
  }

  const config = loadConfig(process.env);
  const gateway = await createGatewayClient(config);

  if (command === 'orphans') {
    await runOrphans(process.argv.slice(3), gateway);
    return;
  }
  if (command === 'credential-profiles') {
    await runCredentialProfiles(gateway, config);
    return;
  }
  if (command === 'settings') {
    const args = process.argv.slice(3);
    const check = args.length === 1 && args[0] === '--check';
    if (args.length > 0 && !check) {
      throw new Error('usage: cli.js settings [--check]');
    }
    const code = await runSettingsCommand({ gateway, check });
    if (code !== 0) {
      process.exitCode = code;
    }
    return;
  }
  if (command === 'profiles') {
    await runProfiles(gateway);
    return;
  }
  await runStatus(gateway);
}

main()
  .then(() => {
    // One-shot CLI: force the exit so a lingering gateway transport socket
    // never keeps the process (and the `oc exec` session) alive. `status`
    // may have set `process.exitCode` to 1 above — `process.exit()` with no
    // argument respects it.
    process.exit(process.exitCode ?? 0);
  })
  .catch((err: unknown) => {
    // Message only — never a stack (which could echo a file path holding
    // config) and never the config/env itself (invariant 3).
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  });
