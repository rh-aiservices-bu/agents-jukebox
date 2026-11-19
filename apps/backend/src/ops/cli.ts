import { loadConfig } from '../config.js';
import { createGatewayClient, type GatewayClient, type ProfileInit } from '../gateway/client.js';
import { checkPlatformProfiles, ensurePlatformProfiles, toProfileInit } from './profiles.js';

/**
 * #118 (dev-install ops CLI) — `node dist/ops/cli.js <profiles|status>`.
 *
 * Runs inside the console pod (`infra/dev-install/lib/ops.sh` execs this via
 * `oc exec -i deploy/agents-jukebox-console`), reusing the exact
 * `loadConfig()` + `createGatewayClient()` sequence `index.ts` builds the
 * server with — but it NEVER starts the HTTP server, opens the database
 * pool, or runs migrations: this is a one-shot operator tool, not a server
 * variant. SDK runtime imports stay confined to `gateway/client.ts`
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

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'profiles' && command !== 'status') {
    throw new Error('usage: cli.js <profiles|status>  (both read the profile bundle on stdin)');
  }

  const config = loadConfig(process.env);
  const gateway = await createGatewayClient(config);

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
