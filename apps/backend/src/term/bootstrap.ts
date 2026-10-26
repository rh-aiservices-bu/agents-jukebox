/**
 * Pure argv builders for the term bridge's tmux bootstrap (#69).
 *
 * Moved out of term.ts so they are unit-testable without a websocket or a
 * gateway — term.ts imports them and never duplicates the recipe.
 *
 * Gateway exec safety (verified against OpenShell v0.1.5, S3):
 * `build_remote_exec_command` (crates/openshell-server/src/grpc/sandbox.rs
 * :3404-3426) runs `shell_escape` on each argv element (:3343-3358) and
 * joins them with spaces; the supervisor then runs
 * `<login shell> -lc "<joined>"` (crates/openshell-sandbox/src/boundary_exec.rs
 * :137-143, `noLoginShell` unset). Every argv element therefore reaches the
 * sandbox as exactly one word — this layer is injection-safe by
 * construction, whatever it contains.
 *
 * tmux 3.7c facts (reproduced locally, not from the gateway):
 * - `-c`/`-s` arguments are format-expanded (`#{...}`, `#(...)`); a `#` in
 *   a name would let it run a shell command. `NAME_PATTERN` excludes `#`,
 *   so a valid repo/sandbox name can never trigger this.
 * - A session name containing `.` breaks `-t <name>` (`attach -t
 *   ccbox-my.repo` parses as a pane reference and fails); `-t '=<name>:'`
 *   (exact match, session only) works for every valid name.
 * - A missing `-c` dir silently falls back to HOME.
 * - A non-interactive wrapper script exits when its foreground child dies
 *   of SIGINT (a Ctrl-C while the harness runs kills the harness with
 *   SIGINT; bash's wait-and-cooperative-exit then kills the untrapped
 *   wrapper too), unless the wrapper traps and ignores INT first —
 *   `trap : INT;` lets the wrapper survive that Ctrl-C and exec the
 *   harness. A signal the child *catches* is reset to default across
 *   `exec`, so the harness and the final shell keep normal Ctrl-C
 *   behaviour.
 *
 * Decisions (#69 blueprint D1-D2, D4):
 * - For a worker sandbox (`<harness>-<repo>`, parsed by
 *   `parseWorkerSandboxName`), the bootstrap starts the harness CLI inside
 *   the tmux pane via a fixed wrapper script, cwd'd into the repo. On
 *   harness exit the wrapper reports the exit status and drops to a login
 *   shell — no auto-restart.
 * - Non-worker sandbox names (anything `parseWorkerSandboxName` rejects —
 *   clone-*, ad hoc test names) keep the legacy bare login-shell bootstrap.
 * - The repo and sandbox name only ever appear as standalone argv elements
 *   (`-L`, `-s`, `-c`); the `bash -lc` script is built only from the fixed
 *   `HARNESS_CLI` literal for the parsed harness, never from user input.
 *
 * #81 — agent sandboxes: `agentBootstrapRecipe` starts the harness CLI
 * named on the agent row (`agent.harness`, never parsed from the sandbox
 * name — agent sandboxes do not match `<harness>-<repo>`), cwd'd into the
 * agent's home mount (`AGENT_HOME_MOUNT_PATH`, not a repo). The session
 * name is always the agent's stored `sandboxName` column, stable across
 * recreate, so every authorized principal (owner, shared, admin) attaches
 * the same tmux session.
 *
 * #70 D4 — MaaS inference CLI shims: cxbox (codex) ignores
 * `OPENAI_BASE_URL`/env entirely and needs `-c model_provider…` flags;
 * qcbox (qwen) needs `--auth-type openai`; ompbox (omp) needs `--model`.
 * `HARNESS_CLI_SHIM` holds a **compile-time literal** shell function
 * definition per CLI, `export -f`'d ahead of the bare CLI invocation in
 * `harnessWrapperScript`. Every flag value is a double-quoted reference to
 * an env var the sandbox's template env sets (`JUKEBOX_LLM_BASE_URL`,
 * `JUKEBOX_LLM_MODEL`) or to the harness's own derived var — expanded by
 * the sandbox's shell at run time, never pasted into the script by this
 * module. The script element itself is therefore still built only from
 * fixed literals (the injection argument above holds unchanged). A guard
 * (`if [ -n "${<var>:-}" ]`) falls back to the bare CLI when the sandbox
 * has no inference env, so an install that never sets the two shared-env
 * keys sees today's behaviour. `export -f` means the post-exit
 * `exec bash -l` login shell inherits the function too (so re-running the
 * CLI by name after exit still carries the flags); a *new* tmux window
 * does not inherit it, since it is not a child of this shell.
 */

import {
  AGENT_SANDBOX_NAME_PATTERN,
  HARNESS_CLI,
  type Harness,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  parseWorkerSandboxName,
  REPOS_MOUNT_PATH,
} from '@agents-jukebox/shared';
import { AGENT_HOME_MOUNT_PATH } from '../driver-config.js';

const SOCKET_PREFIX = 'jukebox-';

export function nameSocket(sandboxName: string): string {
  return `${SOCKET_PREFIX}${sandboxName}`;
}

const HARNESS_CLI_PATTERN = /^[a-z]+$/;

/**
 * #70 D4 — per-CLI shell function shim, `export -f`'d so it shadows the
 * bare command for the rest of this shell (and `exec bash -l` after it).
 * Every value here is a fixed literal; the only run-time inputs are the
 * double-quoted env expansions, resolved by the sandbox's shell, never by
 * this module. A CLI with no entry (ccbox's `claude`, ocbox's `opencode`)
 * reads its MaaS config from plain env vars already, so it needs none.
 */
// biome's noTemplateCurlyInString flags `${...}` inside a plain string as a
// likely-forgotten template literal. Every occurrence below is bash
// parameter-expansion syntax (`${VAR:-}`), not JS — split across the `+`
// concatenation so the literal `${` never appears whole in one string.
// omp: `--allow-home` is load-bearing for agent sandboxes. Started with its
// cwd equal to $HOME (`/sandbox/home`, `AGENT_HOME_MOUNT_PATH`) omp
// silently switches its working directory to a temp dir (`/tmp`) unless
// told otherwise — tmux and the login shell are in `/sandbox/home`, omp is
// not (observed live, #81 round 3), so harness work files would land
// outside the persisted agent volume. In a repo sandbox (cwd = the repo
// dir) the flag is a no-op.
const HARNESS_CLI_SHIM: Readonly<Record<string, string>> = {
  qwen:
    'qwen() { if [ -n "$' +
    '{OPENAI_BASE_URL:-}" ]; then command qwen --auth-type openai "$@"; ' +
    'else command qwen "$@"; fi; }; export -f qwen; ',
  codex:
    'codex() { if [ -n "$' +
    '{JUKEBOX_LLM_MODEL:-}" ]; then command codex ' +
    '-c model_provider=maas -c model_providers.maas.name=MaaS ' +
    '-c "model_providers.maas.base_url=$JUKEBOX_LLM_BASE_URL" ' +
    '-c model_providers.maas.env_key=CODEX_API_KEY ' +
    '-c model_providers.maas.wire_api=responses -c "model=$JUKEBOX_LLM_MODEL" "$@"; ' +
    'else command codex "$@"; fi; }; export -f codex; ',
  omp:
    'omp() { if [ -n "$' +
    '{JUKEBOX_LLM_MODEL:-}" ]; then ' +
    'command omp --allow-home --model "aiand/$JUKEBOX_LLM_MODEL" "$@"; ' +
    'else command omp --allow-home "$@"; fi; }; ' +
    'export -f omp; ',
};

/** `''` for a CLI word with no shim (defined, not thrown — every
 * `HARNESS_CLI` value is a legitimate lookup here). */
export function harnessCliShim(cli: string): string {
  return HARNESS_CLI_SHIM[cli] ?? '';
}

/**
 * The fixed wrapper script run as `bash -lc <script>` inside the tmux pane.
 * Asserts the CLI is a bare lowercase word (defense in depth: this must
 * only ever be called with a `HARNESS_CLI` value) and throws otherwise —
 * never silently accepts a crafted string.
 */
export function harnessWrapperScript(cli: string): string {
  if (!HARNESS_CLI_PATTERN.test(cli)) {
    throw new Error(`harnessWrapperScript: invalid cli ${JSON.stringify(cli)}`);
  }
  const shim = harnessCliShim(cli);
  return (
    `trap : INT; ${shim}${cli}; rc=$?; ` +
    `printf "\\n[%s exited with status %s; run %s to start it again]\\n" ${cli} "$rc" ${cli}; ` +
    'exec bash -l'
  );
}

function assertName(label: string, name: string): void {
  if (name.length === 0 || name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    throw new Error(`bootstrapRecipe: invalid ${label} ${JSON.stringify(name)}`);
  }
}

function assertHarness(label: string, harness: string): asserts harness is Harness {
  if (!Object.hasOwn(HARNESS_CLI, harness)) {
    throw new Error(`${label}: invalid harness ${JSON.stringify(harness)}`);
  }
}

/**
 * The idempotent bootstrap recipe run when `tmux ls` on the sandbox's
 * socket exits 1 (no server yet). For a worker sandbox name this starts
 * the harness CLI (D1); for anything else it is the legacy bare login
 * shell. Re-asserts D2 (name validity, harness membership, CLI shape) and
 * throws on violation — callers (term.ts's `handleSocket`) map a throw to
 * the fixed `internal` close code, never leaking detail to the client.
 */
export function bootstrapRecipe(sandboxName: string): string[] {
  assertName('sandbox name', sandboxName);
  const parsed = parseWorkerSandboxName(sandboxName);
  if (parsed === null) {
    return [
      'setsid',
      'tmux',
      '-L',
      nameSocket(sandboxName),
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      sandboxName,
    ];
  }
  const { harness, repo } = parsed;
  assertHarness('bootstrapRecipe', harness);
  assertName('repo', repo);
  const cli = HARNESS_CLI[harness];
  return [
    'setsid',
    'tmux',
    '-L',
    nameSocket(sandboxName),
    '-f',
    '/dev/null',
    'new-session',
    '-d',
    '-s',
    sandboxName,
    '-c',
    `${REPOS_MOUNT_PATH}/${repo}`,
    '--',
    'bash',
    '-lc',
    harnessWrapperScript(cli),
  ];
}

/**
 * #81 (D7, F3) — the bootstrap recipe for an agent sandbox: starts the
 * agent's harness CLI inside the tmux pane, cwd'd into the agent's home
 * mount (never a repo — agent sandboxes have no `REPOS_MOUNT_PATH`). The
 * sandbox name is always the agent row's own `sandboxName` column
 * (`agent-<13hex>`), never derived here. Re-asserts shape (name, harness)
 * and throws on violation — same contract as `bootstrapRecipe`.
 */
export function agentBootstrapRecipe(sandboxName: string, harness: string): string[] {
  if (!AGENT_SANDBOX_NAME_PATTERN.test(sandboxName)) {
    throw new Error(`agentBootstrapRecipe: invalid sandbox name ${JSON.stringify(sandboxName)}`);
  }
  assertHarness('agentBootstrapRecipe', harness);
  const cli = HARNESS_CLI[harness];
  return [
    'setsid',
    'tmux',
    '-L',
    nameSocket(sandboxName),
    '-f',
    '/dev/null',
    'new-session',
    '-d',
    '-s',
    sandboxName,
    '-c',
    AGENT_HOME_MOUNT_PATH,
    '--',
    'bash',
    '-lc',
    harnessWrapperScript(cli),
  ];
}

/** Exact-match, session-only attach target — fixes the dotted-repo-name
 * attach defect (`-t <name>` parses `.` as a pane separator; `=<name>:`
 * never does). */
export function attachCommand(sandboxName: string): string[] {
  return [
    'tmux',
    '-L',
    nameSocket(sandboxName),
    '-f',
    '/dev/null',
    'attach-session',
    '-t',
    `=${sandboxName}:`,
  ];
}
