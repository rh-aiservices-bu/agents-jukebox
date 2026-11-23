import { loadConfig } from '../config.js';
import {
  createPool,
  listAllAgentCredentialProviderNames,
  listSharedProviderNames,
  loadDatabaseConfig,
} from '../db/index.js';
import { createGatewayClient, type GatewayClient, type ProfileInit } from '../gateway/client.js';
import { deleteOrphanCandidates, relayExclusionSet, selectOrphanedRelayNames } from './orphans.js';
import { checkPlatformProfiles, ensurePlatformProfiles, toProfileInit } from './profiles.js';

/**
 * #118 (dev-install ops CLI) — `node dist/ops/cli.js <profiles|status|orphans>`.
 *
 * Runs inside the console pod (`infra/dev-install/lib/ops.sh` execs this via
 * `oc exec -i deploy/agents-jukebox-console`), reusing the exact
 * `loadConfig()` + `createGatewayClient()` sequence `index.ts` builds the
 * server with — but it NEVER starts the HTTP server and never runs
 * migrations: this is a one-shot operator tool, not a server variant. The
 * `orphans` command is the one exception to "no database": it opens a
 * short-lived pool only to read `agent_credentials` and `shared_providers`
 * (the sweep's exclusion set) and ends it before the forced exit. SDK
 * runtime imports stay confined to `gateway/client.ts`
 * (ADR-006, invariant 3) — this file imports only the facade.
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

function printIds(label: string, ids: string[]): void {
  for (const id of ids) {
    console.log(`  ${label}: ${id}`);
  }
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
 * writes, so "6/6 in sync" proves a re-run would be a no-op. Prints the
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
    const [agentNames, sharedNames] = await Promise.all([
      listAllAgentCredentialProviderNames(pool),
      listSharedProviderNames(pool),
    ]);
    const candidates = selectOrphanedRelayNames(
      { providerNames: providers.map((p) => p.name), profileIds: profiles.map((p) => p.id) },
      relayExclusionSet(agentNames, sharedNames),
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

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'profiles' && command !== 'status' && command !== 'orphans') {
    throw new Error(
      'usage: cli.js <profiles|status|orphans>  (profiles/status read the profile bundle on stdin; orphans takes [--delete])',
    );
  }

  const config = loadConfig(process.env);
  const gateway = await createGatewayClient(config);

  if (command === 'orphans') {
    await runOrphans(process.argv.slice(3), gateway);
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
