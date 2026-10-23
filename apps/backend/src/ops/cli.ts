import { type BackendConfig, loadConfig } from '../config.js';
import { createGatewayClient, type GatewayClient, type ProfileInit } from '../gateway/client.js';
import { checkHarnessTemplates, ensureHarnessTemplates } from '../launch/templates.js';
import { readSharedEnv } from '../shared-env.js';
import { checkPlatformProfiles, ensurePlatformProfiles, toProfileInit } from './profiles.js';

/**
 * #118 (dev-install ops CLI) — `node dist/ops/cli.js <profiles|templates|status>`.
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
 * #70: `templates` and `status` read the shared env (`readSharedEnv`) and
 * pass it through `checkHarnessTemplates`/`ensureHarnessTemplates`, which
 * derive the per-harness MaaS inference env (`launch/inference-env.ts`).
 * A D3 config error (one of the two `JUKEBOX_LLM_*` keys set without the
 * other, an invalid URL/model, or a key collision) is just another thrown
 * `Error` here — it surfaces through the same message-only, exit-2 path,
 * naming the offending key and never its value.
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

async function runTemplates(gateway: GatewayClient, config: BackendConfig): Promise<void> {
  // The shared env is baked into every template (ADR-006 channel 1) —
  // read it exactly as the `seedHarnessTemplates` re-seed one-liner does.
  const result = await ensureHarnessTemplates(gateway, config, await readSharedEnv(config));
  console.log(
    `templates: created ${result.created.length}, recreated ${result.recreated.length}, unchanged ${result.unchanged.length}`,
  );
  printIds('created', result.created);
  printIds('recreated', result.recreated);
  printIds('unchanged', result.unchanged);
}

/**
 * `status` is read-only (no create/import/update/delete calls) and compares
 * CONTENT, not presence: it takes the same profile bundle on stdin as
 * `profiles` and runs the same comparisons `profiles`/`templates` use to
 * decide their writes, so "6/6 in sync" proves a re-run would be a no-op.
 * Prints the missing/drifted ids; exits 1 unless everything is in sync.
 */
async function runStatus(gateway: GatewayClient, config: BackendConfig): Promise<void> {
  const desiredProfiles = await readProfileBundle();
  const profiles = await checkPlatformProfiles(gateway, desiredProfiles);
  const templates = await checkHarnessTemplates(gateway, config, await readSharedEnv(config));

  const profilesTotal = desiredProfiles.length;
  const templatesTotal =
    templates.inSync.length + templates.missing.length + templates.drifted.length;
  console.log(`profiles ${profiles.inSync.length}/${profilesTotal} in sync`);
  printIds('missing', profiles.missing);
  printIds('drifted', profiles.drifted);
  console.log(`templates ${templates.inSync.length}/${templatesTotal} in sync`);
  printIds('missing', templates.missing);
  printIds('drifted', templates.drifted);

  if (profiles.inSync.length !== profilesTotal || templates.inSync.length !== templatesTotal) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'profiles' && command !== 'templates' && command !== 'status') {
    throw new Error(
      'usage: cli.js <profiles|templates|status>  (profiles/status read the profile bundle on stdin)',
    );
  }

  const config = loadConfig(process.env);
  const gateway = await createGatewayClient(config);

  if (command === 'profiles') {
    await runProfiles(gateway);
    return;
  }
  if (command === 'templates') {
    await runTemplates(gateway, config);
    return;
  }
  await runStatus(gateway, config);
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
