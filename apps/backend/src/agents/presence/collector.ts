/**
 * The presence collector (#201, M12 12.2; #202, M12 12.3): one
 * background interval loop that, per tick, sweeps the running agents'
 * tmux panes and drains each pane's OSC 7501 tap file through the
 * parser. One execStream RPC per pane per poll (a combined `stat` +
 * `tail -c` in one `sh -c`, Decision #13), one sweep exec per agent per
 * tick, one `send-keys -l` only when a probe was seen — inside the V5
 * budget (~2 RPC/agent/tick, ≈460–480 ms each). Transport = file-offset
 * poll (V5 verdict); no persistent stream (a non-goal).
 *
 * #202 (12.3) appends the screen-manifest fallback: for an agent whose
 * OSC tier is NOT fresh (no `reported_at` inside the volatile window —
 * the resolver already owns read-time precedence; this gate saves the
 * exec RPC), ONE extra exec per agent per tick captures each pane's
 * title + bottom 25 lines and classifies them against the harness's
 * compiled rule pack (agents/presence/evaluate.ts). Only a real state
 * (idle|working|blocked) reaches the store's column-scoped
 * `upsertManifest`; `unknown` (no matching rule) and `null` (no
 * evidence) write nothing — `unknown` logs the
 * `default_known_agent_idle_fallback` annotation instead (M4: a missed
 * rule must not mask a working agent, and a screen can never prove
 * done/error).
 *
 * Invariant 3: the tap is a full session recording — it lives strictly
 * under `/tmp` in the sandbox, one file per pane, dies with the sandbox
 * (no rm here; Decision #8), and is NEVER logged raw: log lines carry
 * counts/codes/offsets only. `msg` is untrusted content: it goes nowhere
 * but its DB column (the log-scrubber test pins this). #202's
 * `capture-pane` bytes are screen content under the SAME rule: the
 * manifest log line carries verdicts, matched rule ids, pane and byte
 * counts — never pane titles, never capture text (the scrubber test
 * pins this too).
 *
 * Invariant 4/8: execStream (the service credential) is the only
 * transport; no sandbox→console push channel; no new route. The store
 * functions arrive pre-bound to the db (index.ts) — the collector never
 * touches a pool.
 */
import { randomBytes } from 'node:crypto';

import { AGENT_SANDBOX_NAME_PATTERN, type Harness } from '@agents-jukebox/shared';
import type { AgentStatusRow, PresenceReportInput } from '../../db/stores/agent-status-store.js';
import type { GatewayClient, SandboxSummary } from '../../gateway/client.js';
import {
  aggregateManifestVerdicts,
  type CompiledPresencePack,
  evaluatePresenceDetailed,
  type PresenceEvidence,
  type PresenceVerdict,
} from './evaluate.js';
import { extractFrames } from './parser.js';
import { SHELL_COMMANDS } from './shell-commands.js';

/** The collector's own log surface — warn-shape, structured fields only
 *  (the runtime's `console.warn` shape, index.ts). */
export type PresenceLogger = (message: string, fields?: Record<string, unknown>) => void;

/** Upstream deps; structural so tests fake each slice. The store
 *  functions are pre-bound to the db by the wiring site (index.ts). */
export interface PresenceCollectorDeps {
  gateway: Pick<GatewayClient, 'execStream'>;
  /** One labelSelector sweep per tick (the runtime's statusMap shape,
   *  runtime.ts:831-835). */
  statusMap: () => Promise<Map<string, SandboxSummary>>;
  getAgentStatus: (agentId: string) => Promise<AgentStatusRow | undefined>;
  upsertReported: (agentId: string, r: PresenceReportInput) => Promise<AgentStatusRow | undefined>;
  clearReportedTier: (agentId: string) => Promise<void>;
  /** #202 (review r1 MED-2) — the manifest tier's session-end clear:
   *  fired beside clearReportedTier on the sweep-exit-1 path. */
  clearManifestTier: (agentId: string) => Promise<void>;
  /** #202 — the manifest tier: the per-harness rule packs (compiled
   *  once at startup, packs.ts), the sandbox→harness resolution (the
   *  agent row's `harness` — never guessed from the template name) and
   *  the column-scoped manifest writer. */
  packs: Readonly<Record<Harness, CompiledPresencePack>>;
  getAgentHarness: (agentId: string) => Promise<Harness | undefined>;
  /** #198 — the harness's effective argv[0] (the catalog row's non-empty
   *  `defaultCommand`, else the compiled `HARNESS_CLI` word), resolved once
   *  per manifest sweep beside `getAgentHarness` (no cache). The counter
   *  below is a log annotation only, never precedence. */
  getHarnessCommand: (harness: Harness) => Promise<string>;
  upsertManifest: (
    agentId: string,
    m: { state: 'idle' | 'working' | 'blocked' },
  ) => Promise<AgentStatusRow | undefined>;
  /** The collector's log surface (index.ts console.warn shape) and the
   *  poll interval — 0 = polling off (start() is a no-op). */
  pollMs: number;
  log: PresenceLogger;
}

export interface PresenceCollector {
  start(): void;
  stop(): void;
}

/** Per-pane tap bookkeeping: `size` = the tap file's size at the last
 *  read, `offset` = the byte offset already parsed. */
interface PaneTapState {
  offset: number;
  size: number;
}

/** term/bootstrap.ts's `nameSocket` value without importing term/ (the
 *  socket prefix is a pinned format, `jukebox-<sb>`). */
function socketFor(sandboxName: string): string {
  return `jukebox-${sandboxName}`;
}

/** Decision #2 — the tap file path, per sandbox + pane (`$TMUX_PANE`).
 *  Must stay in sync with the wrapper tap in term/bootstrap.ts. */
export function tapFileFor(sandboxName: string, paneId: string): string {
  return `/tmp/jukebox-presence-${sandboxName}-${paneId}.tap`;
}

/** The probe reply, spike S16 :49-51 verbatim: literal ESC (0x1b) bytes
 *  inside the single argv element (plan Repro P2 proved `send-keys -l`
 *  delivers raw ESC). Decision #14. */
function probeReply(): string {
  return '\u001b]7501;? : states=idle,working,done,blocked,error : kinds=permission,question,auth\u001b\\';
}

/** tmux `list-panes` exit 1 = no server on the socket (the
 *  TMUX_NO_SERVER_EXIT semantic, term.ts:84/:443). */
const TMUX_NO_SERVER_EXIT = 1;

/** One error shape for log fields: the gRPC SdkError carries a `code`;
 *  anything else logs as undefined (codes only, never messages — the
 *  gateway's own message never reaches the log, R7's shape). */
function errorCodeOf(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err) {
    const code: unknown = err.code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** Per-exec safety bounds (review r1 HIGH 1/2): a tap read may return at
 *  most this many stdout bytes, and any single exec may take at most this
 *  long before it is abandoned. A pane whose tap grows without bound
 *  (`yes` in the pane) or whose read hangs (`ln -sf /dev/zero <tap>`,
 *  a fifo) then skips its tick instead of wedging the shared console or
 *  freezing the collector loop for every other agent. */
const READ_MAX_BYTES = 262_144; // 256 KiB — orders of magnitude above the
// observed ~745 B/s working-state growth (S16 V5) at a 5 s poll.
// GUARDRAIL, asserted below (review r2 conformance): READ_MAX_BYTES MUST
// stay above REPORT_MAX_BYTES + 16 — below it the parser's
// unterminated-frame discard is unreachable and a >4 KiB unterminated
// frame pins `consumed` forever.
const EXEC_TIMEOUT_MS = 10_000;
/** Review r2 HIGH 1 — panes per agent per tick: a sandbox that opens
 *  hundreds of tmux windows must not set every tenant's refresh (the
 *  tick is serial). Beyond the cap the pane is skipped and counted. */
const MAX_PANES_PER_AGENT = 32;

if (READ_MAX_BYTES <= 4112) {
  throw new Error(
    `READ_MAX_BYTES (${READ_MAX_BYTES}) must exceed REPORT_MAX_BYTES + 16 (4112) — a smaller cap lets a >4 KiB unterminated frame pin the parser's consumed offset forever`,
  );
}

/** #202 — the manifest evidence exec captures at most this many panes
 *  (the same per-agent bound as the tap loop: one tenant's window count
 *  must not set every tenant's refresh; the tick is serial). */
const MAX_CAPTURE_PANES = MAX_PANES_PER_AGENT;
/** The manifest exec's own byte cap — 25 lines × 32 panes × generous
 *  line width is far below this; a pane printing unbounded garbage is
 *  bounded here and parseManifestCaptures keeps every COMPLETE section
 *  (only the unterminated tail section is discarded — review r1 MED:
 *  a truncated capture is a readable partial, not a failure). */
const CAPTURE_MAX_BYTES = 262_144;
/** tmux display-message/capture exit 1 covers "no server" AND "no such
 *  pane"; the evidence exec's own exit-9 sentinel marks the no-server
 *  race (the sweep succeeded, then the server died before the capture).
 *  Any other non-zero exit is a failed capture ⇒ no write this tick. */
const CAPTURE_NO_SERVER_EXIT = 9;
/** Annotation only (review r2 HIGH — never an exclusion): every agent
 *  pane in this product reports `pane_current_command` = `bash`,
 *  because the multi-command wrapper (`tap; trap; <cli>; …; exec bash
 *  -l`, term/bootstrap.ts) leaves the CLI in bash's process group with
 *  no job control, so tmux's foreground-pgid lookup answers `bash`
 *  (repo live evidence .omp/plans/m6-69-live.md:30; a one-command
 *  `bash -lc 'sleep 30'` DOES report `sleep` — which is how the r1
 *  seat misread it). An exclusion built on this field ate the real
 *  harness pane itself and shipped the tier dead: every capture hit
 *  the exclusion, the aggregate came back empty, and the return was
 *  silent. It is REVERTED; the shell word is still counted for the
 *  logs (`shell_panes`). The hazard the exclusion tried to fix (a
 *  titleless shell pane out-voting an unclassified harness pane) is
 *  killed at the EVIDENCE layer instead — see the pod-name title
 *  normalization in collectManifestEvidence. */

/**
 *  Trust model (security review r1 LOW-3): the sandbox already authors
 *  its own screen and OSC reports, so the evidence is only as honest as
 *  the agent's own pane — the nonce rides the exec argv (`/proc/<pid>/
 *  cmdline` is readable in-sandbox), so a pane CAN print a forged
 *  `===<nonce>T/E` marker or truncate its own capture, and a newline-
 *  bearing `pane_current_command` could inject a `P` header (the
 *  `%<digits>` id gate and the marker-equality checks bound the blast
 *  radius to the pane's own section: no shell injection — every
 *  interpolation is a quoted argv element; no cross-agent reach — the
 *  exec sees only its own sandbox's tmux server). The nonce prevents
 *  confusion ACROSS execs; within one exec the pane is trusted with its
 *  own section's contents, never with another pane's.
 *
 *  The fixed-literal evidence snippet (#202). ONE exec per agent per
 *  tick lists the panes, then captures each pane's title + bottom 25
 *  lines, sections delimited by a per-exec random nonce so a pane's
 *  capture can never be confused with a marker (and the nonce never
 *  appears in any capture, so a hostile screen cannot forge one —
 *  `$1` is the socket, `$2` the nonce, `$3` the pane cap).
 *
 *  tmux hazards honored (docs/project/lessons.md): the socket name
 *  carries no `#` (AGENT_SANDBOX_NAME_PATTERN) so no format expansion;
 *  pane ids arrive as `%<digits>` (validated by the caller before the
 *  exec — the same PANE_ID_PATTERN as the tap loop — and re-checked to
 *  the exact all-digits form inside the snippet, below);
 *  `list-panes -a`
 *  lists LIVE panes only; `capture-pane -p -S -25` prints without the
 *  trailing colon. Exit 9 = the no-server sentinel (tmux exit 1 also
 *  covers "no server", but so does a bad pane — the sentinel keeps the
 *  two distinguishable). */
const MANIFEST_SNIPPET = [
  'n=$3; p=0; i=0;',
  'panes=$(tmux -L "$1" list-panes -a -F \'#{pane_id} #{pane_current_command} #{pane_dead}\' 2>/dev/null)',
  'if [ $? -ne 0 ]; then exit 9; fi',
  'while IFS= read -r line; do',
  '  id=${' + 'line%% *}; rest=${' + 'line#* }; cmd=${' + 'rest%% *}; dead=${' + 'rest##* }',
  '  case "$id" in %[0-9]*) ;; *) continue ;; esac',
  '  digits=${' + 'id#%}; case "$digits" in ""|*[!0-9]*) continue ;; esac',
  '  [ "$dead" = "1" ] && continue',
  '  p=$((p + 1)); [ "$p" -gt "$n" ] && break',
  '  printf "%s\\n" "===${' + '2}P $id $cmd"',
  '  tmux -L "$1" display-message -t "$id" -p "#{pane_title}" 2>/dev/null',
  '  printf "%s\\n" "===${' + '2}T"',
  '  tmux -L "$1" capture-pane -p -t "$id" -S -25 2>/dev/null',
  '  printf "%s\\n" "===${' + '2}E"',
  'done <<< "$panes"',
].join('\n');

/** The parsed evidence exec output: one section per live pane. */
interface PaneCapture {
  paneId: string;
  /** `pane_current_command` — the harness-CLI annotation only (never
   *  precedence). */
  command: string;
  paneTitle: string;
  bottomLines: string[];
}

/** Per-line cap (security review r1 MED-1): a rule runs against every
 *  captured line, so one multi-kilobyte line would multiply its cost by
 *  the pane count — the console's own geometry stays ≤500 cols (S16),
 *  an in-sandbox `tmux resize-window -x 20000` is the exposure. Lines
 *  are SLICED here, before evaluation; `®…` marks the cut so no packed
 *  `…$`-anchored hint pattern can match across it. */
const CAPTURE_LINE_MAX_CHARS = 1024;

function sliceCaptureLine(line: string): string {
  return line.length > CAPTURE_LINE_MAX_CHARS ? `${line.slice(0, CAPTURE_LINE_MAX_CHARS)}®…` : line;
}

/** Delimiters are exactly four bytes + nonce: `===<nonce>P|T|E`. */
function nonceTag(nonce: string, kind: 'P' | 'T' | 'E'): string {
  return `===${nonce}${kind}`;
}

function randomNonce(): string {
  // crypto is already in the Node runtime; a short random token is all
  // the delimiter needs (128 bits over hex keeps it printable).
  return randomBytes(8).toString('hex');
}

/** Parse the evidence exec's stdout into per-pane captures. The LAST
 *  section may be truncated (the byte cap / exec deadline) — an
 *  unterminated section is DISCARDED, never classified.
 *
 *  Review r2 HIGH — evidence-layer title normalization: tmux's
 *  pane_title falls back to the pod name (`<workspace>--<sandbox>`, the shell
 *  prompt's host string; S16 V4 / lessons.md "plain bash never sets a
 *  title (stays the pod name)") where a real OSC 0 title is EMPTY.
 *  The rule packs are ported from herdr, whose osc_title rules are
 *  authored for an EMPTY title (herdr treats an absent title as
 *  no-signal and abstains), so a pod-name title must be presented as
 *  EMPTY or e.g. cxbox's `osc_title_idle` `\S` over-matches a titleless
 *  shell pane and lets it out-vote an unclassified harness pane
 *  (unknown=0 < idle=1). normalizedPaneTitle does that at the evidence
 *  layer — herdr's abstain-on-absent behavior is preserved exactly,
 *  and NO pane is excluded from the vote (the r1 command-based
 *  exclusion ate the real harness pane, whose pane_current_command is
 *  always `bash` here). It must stay in sync with the pod-name shape
 *  `<workspace>--<sandbox>`; the caller threads `sandbox.workspace`,
 *  review r3 MED — the prefix is the chart-level workspace, never a
 *  hard-coded `default`). */
/** One pane's raw title, normalized to what herdr would have seen:
 *  null = "no title signal" (the pod-name fallback or an empty
 *  title), a non-empty string = a real OSC title. Residual
 *  false-positive surface (review r3 LOW): a harness DELIBERATELY
 *  setting its OSC title to the pod-name string abstains on the title
 *  channel — bounded consequence: no title vote from that pane (body
 *  rules still run; worst case `unknown`, never a wrong state). */
export function normalizedPaneTitle(
  rawTitle: string,
  workspace: string,
  sandboxName: string,
): string | null {
  const title = rawTitle.trim();
  // The pod name ALWAYS carries the workspace prefix (S4/S5), so a
  // bare-sandbox-name title is a real title and passes through (the
  // r2 bare-sandbox fallback is gone, review r3 MED).
  if (title === '' || title === `${workspace}--${sandboxName}`) {
    return null;
  }
  return title;
}
/** The per-pane sections of the snippet's stdout (the entry point the
 *  collector calls after the exec). */
export function parseManifestCaptures(stdout: string, nonce: string): PaneCapture[] {
  const panes: PaneCapture[] = [];
  const tagP = nonceTag(nonce, 'P');
  const tagT = nonceTag(nonce, 'T');
  const tagE = nonceTag(nonce, 'E');
  let current: { paneId: string; command: string; title: string[]; lines: string[] } | undefined;
  let stage: 'title' | 'capture' | 'none' = 'none';
  for (const rawLine of stdout.split('\n')) {
    if (rawLine.startsWith(tagP)) {
      // `===<nonce>P %id command`
      const rest = rawLine.slice(tagP.length).trimStart();
      const space = rest.indexOf(' ');
      const paneId = space === -1 ? rest : rest.slice(0, space);
      const command = space === -1 ? '' : rest.slice(space + 1).trim();
      if (/^%\d+$/.test(paneId)) {
        current = { paneId, command, title: [], lines: [] };
        stage = 'title';
        panes.push({
          paneId,
          command,
          paneTitle: '',
          bottomLines: [],
        });
      } else {
        current = undefined;
        stage = 'none';
      }
      continue;
    }
    if (rawLine === tagT) {
      stage = 'capture';
      continue;
    }
    if (rawLine === tagE) {
      // Section complete — fold the staged title/capture into the pane.
      if (current !== undefined) {
        const entry = panes.find((p) => p.paneId === current?.paneId);
        if (entry !== undefined) {
          // The title is ONE display-message line (a multi-line title
          // would mean forged/expanded input — take the first line).
          entry.paneTitle = (current.title[0] ?? '').replace(/\r$/, '');
          // capture-pane -p emits the slice with a trailing newline;
          // drop the final empty element only (an empty capture stays
          // empty — blank lines INSIDE the slice are kept; the
          // evaluator's blank-skip handles them).
          if (current.lines.length > 0 && current.lines[current.lines.length - 1] === '') {
            current.lines.pop();
          }
          entry.bottomLines = current.lines;
        }
      }
      current = undefined;
      stage = 'none';
      continue;
    }
    if (current === undefined) continue;
    if (stage === 'title') current.title.push(sliceCaptureLine(rawLine));
    else if (stage === 'capture') current.lines.push(sliceCaptureLine(rawLine));
  }
  return panes;
}

class ExecTimeoutError extends Error {
  code = 'deadline_exceeded';
}

/**
 * Drains one execStream to exit: stdout bytes + exit code (the
 * term.ts:120-135 drainExecStream shape, local so presence stays
 * import-clean of the websocket bridge). Bounded two ways (review r1
 * HIGH 1): a hard EXEC_TIMEOUT_MS deadline raced against the loop —
 * `execStream` now takes an optional abort signal (#105), but presence has
 * no abort source of its own, so the deadline cancellation stays a
 * `cancelled` flag the loop checks BEFORE each push
 * (a bare `break` on a stalled async generator could hang forever and
 * still grow memory) — and a per-call byte cap checked on the running
 * total BEFORE the push (never after a Buffer.concat). The raced timer
 * reject surfaces as a throw to the caller; the underlying stream is
 * ABANDONED, not cancelled (r2 LOW a): the flag only stops THIS loop's
 * consumption — a generator suspended inside `await next()` cannot run
 * `.return()` until its next yield; the SDK's own request lifecycle
 * closes the underlying gRPC stream. No memory growth either way. */
async function drain(
  gateway: Pick<GatewayClient, 'execStream'>,
  sandboxName: string,
  command: string[],
  maxBytes: number = READ_MAX_BYTES,
): Promise<{ exitCode: number | null; truncated: boolean; stdout: Buffer }> {
  const parts: Buffer[] = [];
  let total = 0;
  let exitCode: number | null = null;
  let truncated = false;
  let cancelled = false;
  let rejectDeadline: ((err: Error) => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  const drainPromise = (async () => {
    for await (const event of gateway.execStream(sandboxName, command)) {
      if (cancelled) return; // deadline already fired; stop consuming
      if ('type' in event) {
        exitCode = event.exitCode;
      } else if (event.stream === 'stdout') {
        if (cancelled) return;
        // Review r2 MED 2 — the cap TRUNCATES, never throws: a throw
        // leaves the offset untouched and re-pulls the same 256 KiB
        // every tick (a permanent stall). Keeping the partial read lets
        // `offset += consumed` (of the partial) drain a big backlog
        // progressively and makes the BACKLOG_SKIP path reachable.
        if (total >= maxBytes) {
          // Review r3 MED 2 — the truncation outcome is DISTINCT from a
          // failed exec: exitCode is genuinely unknown here (the terminal
          // exit event never arrived), so readPane branches on
          // `truncated` FIRST and applies the partial.
          truncated = true;
          cancelled = true; // stop consuming; keep what we have
          return;
        }
        total += event.data.length;
        parts.push(event.data);
      }
    }
  })();
  const timer = setTimeout(() => {
    cancelled = true;
    rejectDeadline?.(new ExecTimeoutError('presence: exec deadline exceeded'));
  }, EXEC_TIMEOUT_MS);
  try {
    // Whichever settles first wins. The LOSING promise's later rejection
    // (stream error after a deadline, sandbox deleted mid-drain) must
    // never surface as an unhandledRejection — attach a catch NOW, not
    // only on the winner path (review r1 residual 1).
    void drainPromise.catch(() => {});
    await Promise.race([drainPromise, deadline]);
  } finally {
    clearTimeout(timer);
  }
  return { exitCode, truncated, stdout: Buffer.concat(parts) };
}

export function createPresenceCollector(deps: PresenceCollectorDeps): PresenceCollector {
  /** agentId → (paneId → tap state). Vanished agents/panes are dropped. */
  const panesByAgent = new Map<string, Map<string, PaneTapState>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  // First-sight classifier's reference instant, captured ONCE per
  // collector (review r2 MED 4 / r3 MED 1 — recomputing per tick lets
  // clock drift flip fresh→pre-existing and seed-at-EOF past a startup
  // probe). Both sides in epoch SECONDS (tmux `#{window_created}` is
  // seconds).
  const COLLECTOR_START_S = Math.floor(Date.now() / 1000);
  const CLASSIFIER_MARGIN_S = 60;

  async function tick(): Promise<void> {
    if (ticking) return; // a slow tick never overlaps itself
    ticking = true;
    try {
      const statuses = await deps.statusMap();
      for (const [sandboxName, sandbox] of statuses) {
        const agentId = sandbox.labels['agents-jukebox.io/agent'];
        if (agentId === undefined) continue; // not an agent sandbox
        try {
          // Per-agent containment (review r1 residual 2): one agent's
          // failure must not abort the remaining agents' tick.
          await pollAgent(agentId, sandboxName, sandbox);
        } catch (err) {
          deps.log('presence: agent poll failed', { agentId, code: errorCodeOf(err) });
        }
      }
    } catch (err) {
      deps.log('presence: sweep failed', { code: errorCodeOf(err) });
    } finally {
      ticking = false;
    }
  }

  async function pollAgent(
    agentId: string,
    sandboxName: string,
    sandbox: SandboxSummary,
  ): Promise<void> {
    // Review r1 MED 3 — the gateway key is interpolated into tmux argv
    // and the tap path; the wrapper validates the same shape
    // (bootstrap.ts), so the collector must too. Skip the agent on
    // mismatch (never feed an unvalidated name toward an exec).
    if (!AGENT_SANDBOX_NAME_PATTERN.test(sandboxName)) {
      deps.log('presence: invalid sandbox name; skipping agent', { agentId });
      panesByAgent.delete(agentId);
      return;
    }
    // Pod-phase liveness is read-time (the resolver) but the poll itself
    // only touches running agents — a stopped pod has no tap to read.
    if (sandbox.phase !== 'ready') {
      panesByAgent.delete(agentId);
      return;
    }
    const socket = socketFor(sandboxName);
    let sweep: { exitCode: number | null; stdout: Buffer };
    try {
      // The pane sweep: one exec per agent per tick. `list-panes -a`
      // lists only LIVE panes — a dead pane is never tapped again
      // (Decision #4/#8). `window_created` classifies first sight
      // (review r1 MED, final recipe): older than the collector start
      // (60 s clock-skew margin) ⇒ pre-existing (seed at size, zero
      // replay); newer ⇒ fresh (read from 0 — the startup probe must
      // survive).
      sweep = await drain(deps.gateway, sandboxName, [
        'tmux',
        '-L',
        socket,
        'list-panes',
        '-a',
        '-F',
        '#{pane_id} #{pane_dead} #{window_created}',
      ]);
    } catch (err) {
      deps.log('presence: pane sweep failed', { agentId, code: errorCodeOf(err) });
      return; // skip the agent this tick; offsets untouched
    }
    if (sweep.exitCode === TMUX_NO_SERVER_EXIT) {
      // Session end: working/blocked (and done/error) die here —
      // clearReportedTier, NEVER an `idle` write (Decision #10's
      // lifetime counterpart). The manifest tier dies with it (review
      // r1 MED-2): a screen verdict derived from this tmux server must
      // not outlive the server.
      await deps.clearReportedTier(agentId);
      await deps.clearManifestTier(agentId);
      panesByAgent.delete(agentId);
      return;
    }
    if (sweep.exitCode !== 0) {
      deps.log('presence: pane sweep exited non-zero', {
        agentId,
        code: sweep.exitCode === null ? 'no_exit' : `exit_${sweep.exitCode}`,
      });
      return;
    }

    // ONE pane-id gate (review r2 MED 3): every downstream use (install,
    // seed, read, log) is behind this validation — the raw id from tmux
    // never reaches an argv or a log field. Invalid ⇒ skip + count.
    // `window_created` unparsable ⇒ undefined ⇒ treated FRESH at the
    // classifier (the prefer-fresh rule: a false fresh costs one
    // bounded replay; a false pre-existing loses a startup probe).
    const live = new Map<string, number | undefined>(); // paneId → window_created (epoch s)
    let droppedPanes = 0;
    for (const line of sweep.stdout.toString('utf8').split('\n')) {
      const trimmed = line.trim();
      const space = trimmed.indexOf(' ');
      if (trimmed === '' || space === -1) continue;
      const paneId = trimmed.slice(0, space);
      if (!PANE_ID_PATTERN.test(paneId)) {
        droppedPanes += 1;
        continue;
      }
      const rest = trimmed.slice(space + 1).trim();
      const restSpace = rest.indexOf(' ');
      const deadWord = restSpace === -1 ? rest : rest.slice(0, restSpace);
      if (deadWord === '1') continue; // dead pane — never tapped again
      const createdRaw = restSpace === -1 ? undefined : rest.slice(restSpace + 1).trim();
      const created = createdRaw === undefined || createdRaw === '' ? NaN : Number(createdRaw);
      live.set(paneId, Number.isFinite(created) ? created : undefined);
    }

    // Review r2 HIGH 1 — pane cap: beyond MAX_PANES_PER_AGENT the pane
    // is skipped and counted (the tick is serial; one tenant's window
    // count must not set every tenant's refresh).
    const paneIds = [...live.keys()].slice(0, MAX_PANES_PER_AGENT);
    droppedPanes += Math.max(0, live.size - paneIds.length);
    if (droppedPanes > 0) {
      deps.log('presence: panes dropped', { agentId, dropped_panes: droppedPanes });
    }

    let paneState = panesByAgent.get(agentId);
    if (paneState === undefined) {
      paneState = new Map();
      panesByAgent.set(agentId, paneState);
    }
    for (const paneId of paneState.keys()) {
      if (!live.has(paneId)) paneState.delete(paneId); // vanished pane
    }

    for (const paneId of paneIds) {
      const windowCreated = live.get(paneId);
      if (!paneState.has(paneId)) {
        // New pane ⇒ ONE pipe-pane exec, only for panes new to the
        // collector (Decision #4). `-o` makes a re-run a no-op.
        const tapFile = tapFileFor(sandboxName, paneId);
        try {
          await drain(deps.gateway, sandboxName, [
            'tmux',
            '-L',
            socket,
            'pipe-pane',
            '-o',
            '-t',
            paneId,
            `cat >> ${tapFile}`,
          ]);
        } catch (err) {
          deps.log('presence: pipe-pane install failed', {
            agentId,
            pane: paneId,
            code: errorCodeOf(err),
          });
          continue; // no seed on a failed install — retry next tick
        }
        // First-sight classification (review r1 MED, final recipe).
        // ASYMMETRY RULE: prefer "fresh" when uncertain — a false fresh
        // costs at most one bounded READ_MAX replay (the upserts are
        // idempotent; `reported_at` moves); a false pre-existing loses a
        // startup probe PERMANENTLY (claude/codex disable emission when
        // their probe goes unanswered). pre-existing ⇔ (window_created
        // < start − 60s) OR (size > READ_MAX — the fast-sandbox-clock
        // backstop, checked at the seed stat below). Residual: a split
        // pane (C-b %) inherits the window's creation time — an empty
        // tap makes the seed a no-op (0 == read-from-0); an
        // already-emitting split can lose one frame. Accepted, no
        // machinery.
        const preExisting =
          windowCreated !== undefined && windowCreated + CLASSIFIER_MARGIN_S < COLLECTOR_START_S;
        if (preExisting) {
          // Stat-only seed (review r1 QUAL option a): ONE `stat -c %s`
          // exec, zero bytes pulled — a pre-existing window's history is
          // never read, applied, or re-answered; `reported_at` is
          // unchanged across a console restart (hard assertion). A
          // missing/unstatable file reads as 0 (a harmless seed).
          let statSize = 0;
          try {
            const stat = await drain(deps.gateway, sandboxName, [
              'sh',
              '-c',
              'stat -c %s "$1" 2>/dev/null || echo 0',
              '_',
              tapFile,
            ]);
            const parsed = Number(stat.stdout.toString('utf8').trim());
            if (Number.isFinite(parsed) && parsed >= 0) statSize = parsed;
          } catch (err) {
            deps.log('presence: seed stat failed; reading from 0', {
              agentId,
              pane: paneId,
              code: errorCodeOf(err),
            });
          }
          // Pre-existing ⇒ seed at the stat size unconditionally: zero
          // replay (review r1). The 12.5 stamp stays honest even for a
          // small tap.
          paneState.set(paneId, { offset: statSize, size: statSize });
          deps.log('presence: seeded_at_eof', { agentId, pane: paneId, size: statSize });
        } else {
          // Fresh pane (or uncertain): read from 0 — the startup
          // probe/report in the head MUST be seen (V0/V2). The
          // fast-sandbox-clock backstop: a tap already larger than the
          // read cap cannot be a fresh pane's first window, so seed at
          // EOF (loses at most one bounded window, never a replay).
          let statSize = 0;
          try {
            const stat = await drain(deps.gateway, sandboxName, [
              'sh',
              '-c',
              'stat -c %s "$1" 2>/dev/null || echo 0',
              '_',
              tapFile,
            ]);
            const parsed = Number(stat.stdout.toString('utf8').trim());
            if (Number.isFinite(parsed) && parsed >= 0) statSize = parsed;
          } catch {
            // best-effort backstop only
          }
          if (statSize > READ_MAX_BYTES) {
            paneState.set(paneId, { offset: statSize, size: statSize });
            deps.log('presence: seeded_at_eof', { agentId, pane: paneId, size: statSize });
          } else {
            paneState.set(paneId, { offset: 0, size: 0 });
            deps.log('presence: seeded_from_zero', { agentId, pane: paneId });
          }
        }
      }
      await readPane(agentId, sandboxName, paneId, tapFileFor(sandboxName, paneId), paneState);
    }
    // #202 — the screen-manifest fallback, AFTER the tap loop: the OSC
    // tier's freshness gate lives inside (it skips its own exec when
    // fresh). Own try/catch: a manifest failure never aborts the
    // remaining agents' tick.
    try {
      await collectManifestEvidence(agentId, sandboxName, sandbox.workspace);
    } catch (err) {
      deps.log('presence: manifest collection failed', {
        agentId,
        code: errorCodeOf(err),
      });
    }
  }

  /** #202 (12.3) — the screen-manifest fallback for ONE agent: when the
   *  OSC tier can lose — not fresh AND not a non-volatile `done`/`error`
   *  word, which the resolver projects indefinitely (the gate is
   *  precedence-aware, r3 MED) — ONE exec captures every live pane's
   *  title + bottom 25 lines, the harness's pack classifies each pane,
   *  the severity-max verdict writes ONLY a real state
   *  (idle|working|blocked) through upsertManifest; unknown/null write
   *  nothing (unknown logs the default_known_agent_idle_fallback
   *  annotation). */
  async function collectManifestEvidence(
    agentId: string,
    sandboxName: string,
    workspace: string,
  ): Promise<void> {
    // The freshness gate FIRST — a fresh OSC tier means this exec is
    // skipped entirely (the RPC is the cost this gate exists to save).
    // A missing row is NOT fresh (nothing reported yet): collect.
    // The precedence gate SECOND (r3 MED): a non-volatile reported word
    // (`done`/`error`) is projected indefinitely by the resolver, so no
    // manifest verdict can ever win precedence there — the sweep would
    // be pure cost AND pure stamp risk (its word change would move the
    // shared `last_activity_at` the projected state reads, re-flipping
    // the card's "Done, unseen"). Skip quietly, like the freshness gate.
    const status = await deps.getAgentStatus(agentId);
    if (
      status?.reportedAt !== undefined &&
      status.reportedAt !== null &&
      Date.now() - Date.parse(status.reportedAt) <= 3 * deps.pollMs
    ) {
      return;
    }
    if (status?.reportedState === 'done' || status?.reportedState === 'error') {
      return;
    }
    // Harness identity comes from the agent row — never guessed from
    // the template name; unknown harness ⇒ skip + count.
    const harness = await deps.getAgentHarness(agentId);
    if (harness === undefined) {
      deps.log('presence: manifest skipped; unknown harness', { agentId });
      return;
    }
    // Object.hasOwn (security review r1 LOW-4): a `__proto__` harness
    // would pass a bare bracket lookup, then throw on pack.rules — a
    // per-tick exception log. Own-property only; the harness is
    // validated at create, this is defense-in-depth.
    const pack = Object.hasOwn(deps.packs, harness) ? deps.packs[harness] : undefined;
    if (pack === undefined) {
      deps.log('presence: manifest skipped; no pack', { agentId, harness });
      return;
    }
    // #198 — the pane-command annotation follows the catalog's effective
    // argv[0], not the compiled word: a renamed CLI must still count as the
    // harness pane. One read per sweep (no cache, Decision addendum 2). A
    // rejection is the manifest tier's existing failure: the caller's
    // try/catch logs `manifest collection failed` and the tick continues.
    const harnessCommand = await deps.getHarnessCommand(harness);
    const nonce = randomNonce();
    let result: { exitCode: number | null; truncated: boolean; stdout: Buffer };
    try {
      result = await drain(
        deps.gateway,
        sandboxName,
        [
          'sh',
          '-c',
          MANIFEST_SNIPPET,
          '_',
          socketFor(sandboxName),
          nonce,
          String(MAX_CAPTURE_PANES),
        ],
        CAPTURE_MAX_BYTES,
      );
    } catch (err) {
      deps.log('presence: manifest exec failed', { agentId, code: errorCodeOf(err) });
      return;
    }
    if (result.exitCode === CAPTURE_NO_SERVER_EXIT) {
      // The sweep succeeded, then the tmux server died: no session ⇒
      // no evidence ⇒ no write (a session-end clear is the tap loop's
      // decision, already taken this tick).
      deps.log('presence: manifest capture found no tmux server', { agentId });
      return;
    }
    // Review r1 MED — a TRUNCATED capture (the CAPTURE_MAX_BYTES cap
    // fired before the terminal exit event) is a readable PARTIAL, not
    // a failure: parse the complete sections (the parser discards only
    // the unterminated tail). Mirrors readPane's `!result.truncated`
    // guard. Only a REAL non-zero exit discards the capture.
    if (!result.truncated && result.exitCode !== 0) {
      deps.log('presence: manifest capture exited non-zero', {
        agentId,
        code: result.exitCode === null ? 'no_exit' : `exit_${result.exitCode}`,
      });
      return;
    }
    const captures = parseManifestCaptures(result.stdout.toString('utf8'), nonce);
    if (captures.length === 0) {
      deps.log('presence: manifest capture found no panes', { agentId });
      return;
    }
    const verdicts: PresenceVerdict[] = [];
    const matchedRules: string[] = [];
    let harnessPanes = 0;
    let shellPanes = 0;
    let bytes = 0;
    for (const capture of captures) {
      if (capture.command === harnessCommand) harnessPanes += 1;
      // Review r2 HIGH — the shell-command exclusion is REVERTED: in
      // this launch model EVERY agent pane carries `bash` as
      // pane_current_command (the multi-command wrapper, no job
      // control), so the r1 exclusion dropped the real harness pane and
      // the tier never wrote. The word is only counted now. The hazard
      // it aimed at (a titleless shell pane out-voting an unclassified
      // harness pane via a broad idle-title rule) is killed in the
      // evidence below: a pod-name fallback title is presented as null,
      // so herdr's osc_title rules abstain on a shell pane exactly as
      // upstream intends (no title signal).
      if (SHELL_COMMANDS[capture.command] === true) shellPanes += 1;
      bytes += capture.bottomLines.reduce((n, line) => n + line.length + 1, 0);
      const evidence: PresenceEvidence = {
        paneTitle: normalizedPaneTitle(capture.paneTitle, workspace, sandboxName),
        bottomLines: capture.bottomLines,
      };
      const evaluation = evaluatePresenceDetailed(pack, evidence);
      verdicts.push(evaluation.verdict);
      if (evaluation.ruleId !== null) matchedRules.push(evaluation.ruleId);
    }
    const verdict = aggregateManifestVerdicts(verdicts);
    if (verdict === null) {
      // Every pane abstained (no evidence anywhere) — nothing to write.
      // Logged (review r2 MED): this silence is exactly how the r2 HIGH
      // (an empty aggregate from a dead exclusion) hid; an all-abstain
      // tick must stay visible in the logs.
      deps.log('presence: manifest all panes abstained; no write', {
        agentId,
        panes: captures.length,
        harness_panes: harnessPanes,
        shell_panes: shellPanes,
        abstained: verdicts.filter((v) => v === null).length,
        bytes,
      });
      return;
    }
    if (verdict === 'unknown') {
      // M4 + herdr's fallback honesty label: evidence exists, nothing
      // matched — log the annotation, never write a tier state.
      deps.log('presence: manifest unknown; no write', {
        agentId,
        fallback: 'default_known_agent_idle_fallback',
        panes: captures.length,
        harness_panes: harnessPanes,
        shell_panes: shellPanes,
        bytes,
      });
      return;
    }
    await deps.upsertManifest(agentId, { state: verdict });
    deps.log('presence: manifest verdict', {
      agentId,
      verdict,
      rules: matchedRules,
      panes: captures.length,
      harness_panes: harnessPanes,
      shell_panes: shellPanes,
      bytes,
    });
  }

  /** tmux pane ids are `%<digits>` (the format list-panes -F emits);
   *  anything else never reaches an argv or a log (review r1 MED 3). */
  const PANE_ID_PATTERN = /^%\d+$/;

  /** Backlog skip-ahead threshold (review r1 residual 3): a firehose
   *  pane lags unboundedly behind a capped read; presence is a
   *  latest-state signal, so past this backlog the collector jumps to
   *  the tail and logs the discarded bytes. */
  const BACKLOG_SKIP_BYTES = 8 * 1024 * 1024;

  /** Review r1 HIGH 2 — per-read work bound: at most one probe reply
   *  and this many store applications per pane per tick; surplus
   *  reports' bytes are still consumed (the offset advances past them —
   *  never a permanent re-read loop) and the dropped count is logged.
   *  Decision #19's 256 cap, repurposed as the work bound. */
  const MAX_REPORTS_PER_TICK = 256;

  async function readPane(
    agentId: string,
    sandboxName: string,
    paneId: string,
    tapFile: string,
    paneState: Map<string, PaneTapState>,
  ): Promise<void> {
    if (!PANE_ID_PATTERN.test(paneId)) {
      deps.log('presence: invalid pane id; skipping pane', { agentId });
      return;
    }
    const state = paneState.get(paneId);
    if (state === undefined) return;
    const preReadOffset = state.offset;
    // ONE exec per pane per poll (Decision #13): first stdout line = the
    // file's current size, remainder = bytes from the stored offset. The
    // tap path is passed POSITIONALLY (`"$1"`), never interpolated into
    // the script text (review r1 MED 3); `[ -f "$1" ]` is a best-effort
    // guard against the open() hang on a fifo/symlink — the cap and the
    // deadline are the real invariants (review r1 residual notes).
    let result: { exitCode: number | null; truncated: boolean; stdout: Buffer };
    try {
      result = await drain(deps.gateway, sandboxName, [
        'sh',
        '-c',
        // `tail -c +N` is a 1-based START offset from the file's
        // beginning: reading bytes [off, …) is `tail -c +$((off + 1))`.
        // `sz` feeds the size line only (the shrink comparison); the
        // head -c bounds the read server-side (review r1 HIGH 1).
        'if [ -f "$1" ]; then off=$2; sz=$(stat -c %s "$1" 2>/dev/null || echo 0); printf "%s\\n" "$sz"; tail -c +"$((off + 1))" "$1" 2>/dev/null | head -c ' +
          String(READ_MAX_BYTES) +
          '; fi',
        '_',
        tapFile,
        String(state.offset),
      ]);
    } catch (err) {
      deps.log('presence: tap read failed', {
        agentId,
        pane: paneId,
        code: errorCodeOf(err),
      });
      return; // offsets untouched (the pane skips this tick)
    }
    // Review r3 MED 2 — a TRUNCATED read (the byte cap fired before the
    // terminal exit event) is a readable PARTIAL, not a failure: apply
    // it and advance by what was consumed. Only a real non-zero exit
    // discards the read.
    if (!result.truncated && result.exitCode !== 0) {
      deps.log('presence: tap read exited non-zero', {
        agentId,
        pane: paneId,
        code: result.exitCode === null ? 'no_exit' : `exit_${result.exitCode}`,
      });
      return;
    }
    const nl = result.stdout.indexOf(0x0a);
    if (nl === -1) return; // degenerate output (no size line) — skip
    const size = Number(result.stdout.subarray(0, nl).toString('utf8').trim());
    if (!Number.isFinite(size) || size < 0) return;
    const chunk = result.stdout.subarray(nl + 1);

    if (size < state.size) {
      // Review-F5 rule: the file shrank (sandbox restart / tap
      // recreated). Reset the offset to 0 and re-read — NEXT tick; this
      // tick's tail was read at the OLD offset against the NEW file, so
      // its bytes are not positionally valid and are discarded.
      state.offset = 0;
      state.size = size;
      deps.log('presence: tap shrank; offset reset', { agentId, pane: paneId, size });
      return;
    }

    state.size = size;
    const { reports, consumed } = extractFrames(chunk);

    let frames = 0;
    let probes = 0;
    let dropped = 0;
    try {
      for (const report of reports) {
        if (report.probe) {
          // Probe form: reply once, in-loop, one send-keys exec
          // (Decision #5); beyond one per pane per tick: dropped.
          if (probes >= 1) {
            dropped += 1;
            continue;
          }
          probes += 1;
          try {
            await drain(deps.gateway, sandboxName, [
              'tmux',
              '-L',
              socketFor(sandboxName),
              'send-keys',
              '-l',
              '-t',
              paneId,
              probeReply(),
            ]);
          } catch (err) {
            // Decision #5: probe unreliability is acceptable — a failed
            // reply must NOT revert the offset (the frames behind it are
            // already consumed; a re-answer is harmless, a dropped
            // done/clear is not).
            deps.log('presence: probe reply failed', {
              agentId,
              pane: paneId,
              code: errorCodeOf(err),
            });
          }
          continue;
        }
        if (frames >= MAX_REPORTS_PER_TICK) {
          dropped += 1;
          continue;
        }
        frames += 1;
        if (report.state === 'clear') {
          // `clear` resets the reported tier only (Decision #10).
          await deps.clearReportedTier(agentId);
        } else {
          // The parser already enforces msg-only-when-present and
          // progress-only-with-working/blocked.
          await deps.upsertReported(agentId, {
            state: report.state,
            kind: report.kind,
            msg: report.msg,
            progress: report.progress,
            app: report.app,
          });
        }
      }
    } catch (err) {
      // Review r1 MED 5 — a store write failed: revert the offset (keep
      // `size` at the stat value so the shrink check still works) so the
      // next poll re-reads and re-applies (the upserts are idempotent).
      // Contained HERE so one agent's DB hiccup never aborts the tick
      // for the others (review r1 residual 2).
      state.offset = preReadOffset;
      deps.log('presence: store write failed; offset reverted', {
        agentId,
        pane: paneId,
        code: errorCodeOf(err),
      });
      return;
    }

    // Offset advance (review r1 invariants, final): `offset += consumed`
    // on every non-skip path (an incomplete tail is re-read next poll);
    // a clamped skip-ahead ONLY when the unread backlog dwarfs the cap —
    // unconditional on the pending-frame question (a read boundary that
    // always lands mid-frame would never open a consumed === length
    // gate; extractFrames resyncs at the next ESC from the new offset).
    // Presence is a latest-state signal. First-sight classification is
    // NOT here — it ran in the new-pane branch (window_created seed);
    // the shrink reset above never reclassifies.
    const unreadAfter = size - (state.offset + consumed);
    if (unreadAfter > BACKLOG_SKIP_BYTES) {
      const skipped = unreadAfter - READ_MAX_BYTES;
      state.offset += consumed + skipped;
      deps.log('presence: backlog skipped', { agentId, pane: paneId, dropped_bytes: skipped });
    } else {
      state.offset += consumed;
    }

    if (frames + probes + dropped > 0) {
      // Counts/codes only — never the bytes (invariant 3).
      deps.log('presence: tap frames', {
        agentId,
        pane: paneId,
        bytes: chunk.length,
        frames,
        probes,
        dropped,
      });
    }
  }

  return {
    start() {
      if (deps.pollMs === 0) return; // presence polling off
      if (timer !== undefined) return;
      // First tick after pollMs (Decision #22); `stop()` is called by the
      // #180 shutdown handler before `app.close()` (an in-flight tick's
      // DB writes may still be cut at pool close — accepted: rows are
      // idempotent upserts, the next pod re-derives from the taps).
      timer = setInterval(() => {
        void tick();
      }, deps.pollMs);
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
