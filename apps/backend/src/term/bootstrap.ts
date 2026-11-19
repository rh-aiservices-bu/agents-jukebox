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
 *   a name would let it run a shell command. `AGENT_SANDBOX_NAME_PATTERN` excludes `#`,
 *   so a valid sandbox name can never trigger this.
 * - A session name containing `.` breaks `-t <name>` (`attach -t
 *   agent-my.name` parses as a pane reference and fails); `-t '=<name>:'`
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
 * - `default-command` is the command for every window or pane created
 *   without one (the `C-b c` binding is a bare `new-window`). It runs as
 *   `<default-shell> -c <value>`, it is not format-expanded, and a key
 *   binding's new window starts in the session's start dir (live 3.7c
 *   binding and session path; expansion and cwd reproduced on local 3.8).
 *   A standalone `;` argv element is tmux's command separator; the
 *   gateway's `shell_escape` passes it through as one word.
 *
 * Decisions (#69 blueprint D1-D2, D4): the sandbox name only ever appears as a
 * standalone argv element (`-L`, `-s`); the `bash -lc` script is built only
 * from the fixed `HARNESS_CLI` literal for the harness on the agent row,
 * never from user input. On harness exit the wrapper reports the exit
 * status and drops to a login shell — no auto-restart.
 *
 * #81 — agent sandboxes: `agentBootstrapRecipe` starts the harness CLI
 * named on the agent row (`agent.harness`, never parsed from the sandbox
 * name), cwd'd into the agent's home mount (`AGENT_HOME_MOUNT_PATH`). The session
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
 * CLI by name after exit still carries the flags). A window or pane opened
 * later is started by the tmux server, not by this shell, so it would not
 * inherit the function. #154: `agentBootstrapRecipe` therefore sets the
 * server's `default-command` to `harnessNewWindowCommand(cli)`, which
 * defines the same literal shim and then execs a login shell. `set-option`
 * runs before `new-session` in the same tmux invocation, so a failed option
 * leaves no session behind: no window can exist without the shim, and the
 * attach that follows cannot succeed. (The recipe's exit status is no
 * evidence: the OpenShell v0.1.5 supervisor starts a non-PTY exec in its
 * own process group, and `setsid` run as a group leader forks and exits 0
 * before tmux finishes.)
 */

import { AGENT_SANDBOX_NAME_PATTERN, HARNESS_CLI, type Harness } from '@agents-jukebox/shared';
import { AGENT_HOME_MOUNT_PATH } from '../driver-config.js';

const SOCKET_PREFIX = 'jukebox-';

export function nameSocket(sandboxName: string): string {
  return `${SOCKET_PREFIX}${sandboxName}`;
}

const HARNESS_CLI_PATTERN = /^[a-z]+$/;

/**
 * #70 D4 — per-CLI shell function shim, `export -f`'d so it shadows the
 * bare command for the rest of this shell, `exec bash -l` after it and —
 * via `harnessNewWindowCommand` — every later tmux window or pane opened
 * without a command of its own.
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
// outside the persisted agent volume.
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
 * Asserts the CLI is a bare lowercase word and the sandbox name is a valid
 * agent sandbox name (defense in depth: these must only ever be called
 * with a `HARNESS_CLI` value and an agent row's own `sandboxName`) and
 * throws otherwise — never silently accepts a crafted string.
 * `sandboxName` builds the per-pane OSC 7501 tap path (#201).
 */
export function harnessWrapperScript(cli: string, sandboxName: string): string {
  if (!HARNESS_CLI_PATTERN.test(cli)) {
    throw new Error(`harnessWrapperScript: invalid cli ${JSON.stringify(cli)}`);
  }
  if (!AGENT_SANDBOX_NAME_PATTERN.test(sandboxName)) {
    throw new Error(`harnessWrapperScript: invalid sandbox name ${JSON.stringify(sandboxName)}`);
  }
  const shim = harnessCliShim(cli);
  // #201 — the OSC 7501 tap (M12 12.2): a per-pane `pipe-pane` recording
  // under /tmp, installed BEFORE the CLI execs so a startup probe/frame is
  // seen (V0 ordering). `-o` makes a re-run a no-op; `|| :` keeps a tap
  // failure from ever blocking the harness. The cat path is DOUBLE-quoted
  // so this wrapper shell — where tmux-set `$TMUX_PANE` is proven present
  // (the `-t` target works live) — expands it into the literal pane id at
  // install time: tmux's pipe child is spawned by the tmux SERVER, and on
  // the gateway exec path that child loses `TMUX_PANE`, so single quotes
  // (#201's original form) left the name empty there and the collector's
  // tapFileFor(<sb>, '%0') never saw the file (#215). The child now cats a
  // fixed literal path; its environment is irrelevant. The file is read
  // out of band by the presence collector (agents/presence/collector.ts,
  // tapFileFor) and NEVER logged raw (invariant 3). Split across `+` for
  // biome's noTemplateCurlyInString (the `$TMUX_PANE` occurrences are
  // bash, not JS).
  const tap =
    'tmux -L ' +
    nameSocket(sandboxName) +
    ' pipe-pane -o -t "$TMUX_PANE" ' +
    '"cat >> /tmp/jukebox-presence-' +
    sandboxName +
    '-$TMUX_PANE.tap" 2>/dev/null || :; ';
  return (
    tap +
    `trap : INT; ${shim}${cli}; rc=$?; ` +
    `printf "\\n[%s exited with status %s; run %s to start it again]\\n" ${cli} "$rc" ${cli}; ` +
    'exec bash -l'
  );
}

/**
 * #154 — tmux `default-command` for every window or pane opened later
 * without a command of its own (`C-b c`, `C-b %`/`"`): defines the CLI's
 * literal shim, then execs a login shell, so a harness started there by
 * hand gets the same flags as the first window (omp: `--allow-home`, else
 * it leaves $HOME for /tmp).
 * Execs `bash` itself because tmux runs this through `default-shell -c`,
 * which need not be bash (`export -f` is bash-only). `''` for a CLI
 * without a shim — tmux's default login shell is left as is.
 */
export function harnessNewWindowCommand(cli: string): string {
  if (!HARNESS_CLI_PATTERN.test(cli)) {
    throw new Error(`harnessNewWindowCommand: invalid cli ${JSON.stringify(cli)}`);
  }
  const shim = harnessCliShim(cli);
  if (shim === '') return '';
  // The shim is wrapped in single quotes below: it must never contain one.
  if (shim.includes("'")) {
    throw new Error(`harnessNewWindowCommand: shim for ${cli} contains a single quote`);
  }
  return `exec bash -c '${shim}exec bash -l'`;
}

function assertHarness(label: string, harness: string): asserts harness is Harness {
  if (!Object.hasOwn(HARNESS_CLI, harness)) {
    throw new Error(`${label}: invalid harness ${JSON.stringify(harness)}`);
  }
}

/**
 * #81 (D7, F3) — the bootstrap recipe for an agent sandbox: starts the
 * agent's harness CLI inside the tmux pane, cwd'd into the agent's home
 * mount, the pane's starting directory. The sandbox name is always the agent
 * row's own `sandboxName` column (`agent-<13hex>`), never derived here.
 * Re-asserts shape (sandbox name, harness) and throws on violation —
 * callers (term.ts's `handleSocket`) map a throw to the fixed `internal`
 * close code, never leaking detail to the client. For a CLI with a shim it
 * first sets the server's `default-command` (`-g`: the server is
 * per-agent, so global means this agent only), chained ahead of
 * `new-session` so a failed option leaves no session (see the header).
 */
export function agentBootstrapRecipe(sandboxName: string, harness: string): string[] {
  if (!AGENT_SANDBOX_NAME_PATTERN.test(sandboxName)) {
    throw new Error(`agentBootstrapRecipe: invalid sandbox name ${JSON.stringify(sandboxName)}`);
  }
  assertHarness('agentBootstrapRecipe', harness);
  const cli = HARNESS_CLI[harness];
  const newWindow = harnessNewWindowCommand(cli);
  return [
    'setsid',
    'tmux',
    '-L',
    nameSocket(sandboxName),
    '-f',
    '/dev/null',
    ...(newWindow === '' ? [] : ['set-option', '-g', 'default-command', newWindow, ';']),
    'new-session',
    '-d',
    '-s',
    sandboxName,
    '-c',
    AGENT_HOME_MOUNT_PATH,
    '--',
    'bash',
    '-lc',
    harnessWrapperScript(cli, sandboxName),
  ];
}

/** Exact-match, session-only attach target — fixes the dotted-name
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
