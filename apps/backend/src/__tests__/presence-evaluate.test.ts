// #202 (12.3) — unit tests for `agents/presence/evaluate.ts` (the pure
// classifier) and `agents/presence/packs.ts` (the fail-loud loader),
// against the six REAL rule packs in `agents/presence/manifests/`.
// Exemplar: `policy-network.test.ts` (flat describe, happy/edge/failure).
//
// FIXTURE PROVENANCE (handoff § S16 V4 evidence):
// - ompbox happy-path + unknown cases use the two REAL captures staged
//   at `src/__tests__/fixtures/presence/*.txt` — live S16 V4 evidence
//   recorded on the gateway (2026-11-06 run, ompbox leg). The `done`
//   capture's pane title carries the π + 📄 marker; its body says
//   "Done." — the manifest tier must answer `unknown`, never done/idle.
// - The claude / codex / qwen / opencode screens are DERIVED from
//   herdr's own TOMLs (`docs` of each rule + herdr's example screens in
//   `.omp-scratch/*.toml` at build time) — S16 ran the ompbox leg only.
//   Exception: `ccbox-turn-working.txt` is the REAL claude 2.1.303
//   mid-turn screen recorded on the 2026-11-11 ccbox leg and
//   transcribed in the #216 spec (tap forensics: one `7501` frame — the
//   probe itself — so the screen tier is ccbox's only classifier).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { HARNESS_NAMES } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { normalizedPaneTitle } from '../agents/presence/collector.js';
import {
  aggregateManifestVerdicts,
  bottomNonEmptyLines,
  evaluatePresence,
  evaluatePresenceDetailed,
  type PresenceEvidence,
} from '../agents/presence/evaluate.js';
import { compilePresencePack, loadPresencePacks } from '../agents/presence/packs.js';

/** The REAL loader output — the same packs the runtime starts with. */
const PACKS = loadPresencePacks();

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/presence/', import.meta.url));
/** S16 V4 real capture: working-pane body (the "Done." state). */
const OMP_FINAL_PANE = readFileSync(`${FIXTURES_DIR}final-pane.txt`, 'utf8').split('\n');
/** S16 V4 real capture: the same pane with its pane title (π + 📄 …) —
 *  line 0 of the file (empty file ⇒ the suite fails loudly on `?? ''`). */
const OMP_DONE_TITLE =
  readFileSync(`${FIXTURES_DIR}done-state-evidence.txt`, 'utf8').split('\n')[0] ?? '';
/** 2026-11-11 ccbox leg (#216): the real claude 2.1.303 mid-turn screen —
 *  a `✶ <verb>…` status line above the composer and the `esc to interrupt`
 *  footer. */
const CCBOX_WORKING = readFileSync(`${FIXTURES_DIR}ccbox-turn-working.txt`, 'utf8').split('\n');
/** #229 — the recorded claude 2.1.303 end-of-turn screens (transcribed
 *  from the 2026-11-11 leg; the `· done <time>` status line and the
 *  failed-turn `● API Error:` block). The heuristic rules exist for
 *  ccbox because its tap carries no state frames. */
const CCBOX_TURN_DONE = readFileSync(`${FIXTURES_DIR}ccbox-turn-done.txt`, 'utf8').split('\n');
const CCBOX_TURN_ERROR = readFileSync(`${FIXTURES_DIR}ccbox-turn-error.txt`, 'utf8').split('\n');

/** #357 live row (2026-12-04): the OpenCode 1.19.3 idle footer, transcribed
 *  from the console terminal screenshot. The TUI emits no OSC 7501, so the
 *  footer is the steady idle marker the ocbox pack can use. */
const OPENCODE_IDLE = readFileSync(`${FIXTURES_DIR}opencode-idle.txt`, 'utf8').split('\n');

function ev(paneTitle: string | null, bottomLines: string[]): PresenceEvidence {
  return { paneTitle, bottomLines };
}

// --- per-harness happy paths -------------------------------------------------

describe('presence evaluator — per-harness happy paths', () => {
  it('claude: braille/dial title glyph ⇒ working (osc_title_working)', () => {
    expect(evaluatePresence(PACKS.ccbox, ev('⠸ claude — plan', []))).toBe('working');
  });

  it('claude: recorded working turn ⇒ working, from the title or from the body', () => {
    // 2026-11-11 ccbox leg (#216): claude 2.1.303 emits no OSC 7501, so the
    // screen tier is its only classifier. Its real title spinner is ✻/✶
    // with the prompt word beside it; when tmux's pod-name fallback leaves
    // the pack titleless, live_turn_working's `✶ <verb>…` bottom line
    // carries the turn instead.
    const titled = evaluatePresenceDetailed(PACKS.ccbox, ev('✻ TAPTESTOK', CCBOX_WORKING));
    expect(titled.verdict).toBe('working');
    expect(titled.ruleId).toBe('osc_title_working');
    const titleless = evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_WORKING));
    expect(titleless.verdict).toBe('working');
    expect(titleless.ruleId).toBe('live_turn_working');
  });

  it('claude: bash permission dialog ⇒ blocked (bash_permission_prompt)', () => {
    const screen = [
      'Read 12 lines',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      "  2. Yes, and don't ask again this session",
      '  3. No, and tell claude what to do differently (esc)',
      '',
      'Bash command: rm -rf /tmp/x',
      '',
    ];
    expect(evaluatePresence(PACKS.ccbox, ev(null, screen))).toBe('blocked');
  });

  // #229 — the two heuristic words. Their safety is the priority order:
  // every working/blocked rule outranks them, and `done` (260) still beats
  // the idle title (250).
  it('claude: recorded completed turn ⇒ done (heuristic_turn_done)', () => {
    const detail = evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_TURN_DONE));
    expect(detail.verdict).toBe('done');
    expect(detail.ruleId).toBe('heuristic_turn_done');
  });

  it('claude: recorded failed turn ⇒ error (heuristic_turn_error)', () => {
    const detail = evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_TURN_ERROR));
    expect(detail.verdict).toBe('error');
    expect(detail.ruleId).toBe('heuristic_turn_error');
  });

  it('claude: a done line never outranks a live prompt or a working line', () => {
    const prompt = [
      ...CCBOX_TURN_DONE,
      'Do you want to proceed?',
      '❯ 1. Yes',
      'Bash command: rm -rf /tmp/x',
    ];
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, prompt)).verdict).toBe('blocked');
    // A live turn's status line above the stale done line wins.
    const both = ['✶ Meandering…', ...CCBOX_TURN_DONE];
    const detail = evaluatePresenceDetailed(PACKS.ccbox, ev(null, both));
    expect(detail.verdict).toBe('working');
    expect(detail.ruleId).toBe('live_turn_working');
  });

  it('claude: the two heuristics never cross-match (done vs working vs error)', () => {
    // The done rule must not fire on a working screen or on the error
    // screen; the error rule must not fire on the done screen.
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_WORKING)).ruleId).not.toBe(
      'heuristic_turn_done',
    );
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_TURN_ERROR)).ruleId).not.toBe(
      'heuristic_turn_done',
    );
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, CCBOX_TURN_DONE)).ruleId).not.toBe(
      'heuristic_turn_error',
    );
  });

  it('claude: done outranks the idle title; a fresh resting composer stays unknown', () => {
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev('✳ claude', CCBOX_TURN_DONE)).ruleId).toBe(
      'heuristic_turn_done',
    );
    // No done line and no title: a footer alone proves nothing (M4).
    expect(
      evaluatePresence(PACKS.ccbox, ev(null, ['> type your message', '? for shortcuts'])),
    ).toBe('unknown');
  });

  it('omp: border-framed spinner line ⇒ working (working_border, border-only shape)', () => {
    // `working_literal`'s lineRegex `^[braille] Working$` does NOT match a
    // framed line — the border rule's `^── [braille] Working ─+$` does.
    const border = ['── ⠋ Working ──', 'other'];
    expect(evaluatePresenceDetailed(PACKS.ompbox, ev(null, border)).ruleId).toBe('working_border');
  });

  it('qwen: ◐ title glyph ⇒ working (osc_title_working)', () => {
    expect(evaluatePresence(PACKS.qcbox, ev('◐ qwen', []))).toBe('working');
  });

  it('qwen: waiting-for-confirmation dialog ⇒ blocked (waiting_for_confirmation)', () => {
    const screen = ['⠏ Applying edit to src/foo.ts...', '', 'Waiting for user confirmation...'];
    expect(evaluatePresence(PACKS.qcbox, ev(null, screen))).toBe('blocked');
  });

  it('codex: "Action Required" title ⇒ blocked (osc_title_blocked)', () => {
    expect(evaluatePresence(PACKS.cxbox, ev('Action Required — codex', []))).toBe('blocked');
  });

  it('opencode: "esc to interrupt" ⇒ working (interrupt_hint_working)', () => {
    const screen = ['Building…', '', 'esc to interrupt'];
    expect(evaluatePresence(PACKS.ocbox, ev(null, screen))).toBe('working');
  });

  it('opencode: idle footer ⇒ idle; a working hint on the same screen still wins', () => {
    expect(evaluatePresenceDetailed(PACKS.ocbox, ev(null, OPENCODE_IDLE))).toEqual({
      verdict: 'idle',
      ruleId: 'idle_footer',
    });
    const working = evaluatePresenceDetailed(
      PACKS.ocbox,
      ev(null, [...OPENCODE_IDLE, 'esc to interrupt']),
    );
    expect(working).toEqual({ verdict: 'working', ruleId: 'interrupt_hint_working' });
    // The rule needs both footer needles: "Build" alone is not OpenCode idle.
    expect(evaluatePresence(PACKS.ocbox, ev(null, ['Build complete']))).toBe('unknown');
  });

  it('omp: "Working..." body ⇒ working (working_literal, REAL pack rule)', () => {
    const screen = ['', '  ● Running tool: read', '', '  Working...', ''];
    expect(evaluatePresence(PACKS.ompbox, ev(null, screen))).toBe('working');
  });
});

// --- real S16 V4 omp captures: unknown, never idle/done ----------------------

describe('presence evaluator — real S16 V4 omp captures (fixtures)', () => {
  it('the live done-state capture matches nothing ⇒ unknown (never done/idle)', () => {
    // done-state-evidence.txt line 0 is the pane title (π + 📄 marker).
    const verdict = evaluatePresence(PACKS.ompbox, ev(OMP_DONE_TITLE, OMP_FINAL_PANE));
    expect(verdict).toBe('unknown');
  });

  it('the live final-pane capture (titleless) matches nothing ⇒ unknown', () => {
    expect(evaluatePresence(PACKS.ompbox, ev(null, OMP_FINAL_PANE))).toBe('unknown');
  });

  it('the omp done capture stays unknown against the ccbox heuristics (#229)', () => {
    // The real omp "Done." body has no `· done <time>` line and no
    // `● API Error:` headline, so neither heuristic rule matches.
    const detail = evaluatePresenceDetailed(PACKS.ccbox, ev(null, OMP_FINAL_PANE));
    expect(detail.verdict).toBe('unknown');
    expect(detail.ruleId).toBeNull();
  });

  it('the capture BODY stays unknown against EVERY pack (tier never fakes a state)', () => {
    // Titleless evidence: title rules have no region text, body rules
    // match nothing in a real omp transcript — every pack answers
    // unknown. (The π + 📄 TITLE matches codex's broad `^\S` idle rule —
    // a per-harness pack sees only its own agent's evidence, so the
    // title is fed to the ompbox pack alone, asserted above.)
    for (const harness of HARNESS_NAMES) {
      expect(evaluatePresence(PACKS[harness], ev(null, OMP_FINAL_PANE)), harness).toBe('unknown');
    }
  });
});

// --- unknown ≠ idle; exit notice; tier honesty -------------------------------

describe('presence evaluator — unknown-not-idle and exit notice', () => {
  it('unknown when evidence exists but no rule matches — on every pack', () => {
    const screen = ev(null, ['completely unremarkable terminal output', 'no rules here']);
    for (const harness of HARNESS_NAMES) {
      expect(evaluatePresence(PACKS[harness], screen), harness).toBe('unknown');
    }
  });

  it('the bootstrap exit notice never classifies working or blocked — every pack', () => {
    // term/bootstrap.ts's literal: `[%s exited with status %s; run %s to
    // start it again]` — a dead harness must not look alive.
    for (const harness of HARNESS_NAMES) {
      for (const cli of ['claude', 'opencode', 'qwen', 'codex', 'omp']) {
        const v = evaluatePresence(
          PACKS[harness],
          ev(null, [`[ ${cli} exited with status 1; run ${cli} to start it again ]`]),
        );
        expect(v, `${harness}/${cli}`).not.toBe('working');
        expect(v, `${harness}/${cli}`).not.toBe('blocked');
      }
    }
  });
});

// --- priority, ties, not-gates ------------------------------------------------

describe('presence evaluator — priority and not-gates', () => {
  it('claude transcript_viewer (unknown, 1000) beats bash_permission_prompt (blocked, 850)', () => {
    // Re-derived from a REAL transcript-viewer screen (review r1 HIGH):
    // `claude` resumed from the /resume picker (or ctrl+o from a live
    // turn) shows the invariant header line "Showing detailed transcript"
    // inside bottom_non_empty_lines(3), the ctrl+o/↑↓ footer, AND the
    // permission dialog text of a queued approval above it. The
    // mandatory contains-gate ("showing detailed transcript") admits the
    // rule; the higher priority then wins over the 850 prompt ⇒ unknown
    // (the honest "cannot classify" answer).
    const screen = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No, and tell claude what to do differently (esc)',
      'Bash command: rm -rf /tmp/x',
      'ctrl+o to toggle',
      '↑↓ prev/next',
      '',
      'Showing detailed transcript',
      'ctrl+o to toggle',
      '? for shortcuts',
    ];
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, screen)).ruleId).toBe(
      'transcript_viewer',
    );
    expect(evaluatePresence(PACKS.ccbox, ev(null, screen))).toBe('unknown');
  });

  it('claude idle composer (footer + ✳ idle title glyph) resolves idle — transcript_viewer never fires without the header', () => {
    // Review r1 HIGH's failure scenario: the resting composer carries
    // "? for shortcuts" in its bottom 3 non-empty lines; the drifted
    // rule (no contains gate) matched it at 1000 and swallowed the ✳
    // idle title (250) — claude could NEVER resolve idle through the
    // manifest tier. With the gate restored, the composer matches
    // nothing and the title rule answers idle.
    const idle = ev('✳ claude', ['> type your message', '? for shortcuts']);
    expect(evaluatePresenceDetailed(PACKS.ccbox, idle).ruleId).toBe('osc_title_idle');
    expect(evaluatePresence(PACKS.ccbox, idle)).toBe('idle');
    // The same body WITHOUT the idle title is unknown (never idle): the
    // manifest tier's M4 honesty — a footer alone proves nothing.
    expect(
      evaluatePresence(PACKS.ccbox, ev(null, ['> type your message', '? for shortcuts'])),
    ).toBe('unknown');
    // A transcript footer over the resting composer (no header) does
    // NOT fire transcript_viewer either.
    const noHeader = ['ctrl+o to toggle', '? for shortcuts', '↑↓ scroll'];
    expect(evaluatePresence(PACKS.ccbox, ev(null, noHeader))).toBe('unknown');
  });

  it('claude model_picker_menu (unknown, 900) is suppressed by its not-gate ⇒ bash_permission wins', () => {
    // model_picker_menu's `not` excludes "do you want to proceed?" — the
    // picker text + a permission prompt (with the anyOf 'Bash command:'
    // arm) resolves to the prompt (blocked, 850 over the suppressed 900).
    const screen = [
      'select model',
      'enter to set as default',
      'esc to cancel',
      'Do you want to proceed?',
      '❯ 1. Yes',
      'Bash command: rm -rf /tmp/x',
    ];
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, screen)).ruleId).toBe(
      'bash_permission_prompt',
    );
  });

  it('claude legacy blocker (300) is suppressed by a bare `❯` line (not-gate) ⇒ unknown, never a guess', () => {
    // legacy_no_prompt_blocker's `not` excludes a bare-prompt line
    // (lineRegex ^\s*❯\s*$): the connection prompt + a bare ❯ marker
    // matches no rule ⇒ unknown (ruleId null — no rule matched).
    const withBarePrompt = ['do you want to allow this connection?', '❯'];
    expect(evaluatePresence(PACKS.ccbox, ev(null, withBarePrompt))).toBe('unknown');
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, withBarePrompt)).ruleId).toBeNull();
  });

  it('priority ties keep the EARLIER rule (herdr :465) — qwen both title rules never tie; omp ties do', () => {
    // omp's working_literal (100) and working_border (100) tie; the
    // pack lists working_literal first, so it wins on a both-match.
    const screen = ['⠋ Working', '', 'Working...'];
    expect(evaluatePresenceDetailed(PACKS.ompbox, ev(null, screen)).ruleId).toBe('working_literal');
  });
});

// --- translation fidelity ------------------------------------------------------

describe('presence evaluator — Rust→JS translation fidelity', () => {
  it('contains is case-insensitive (herdr lowercases both sides :1184/:1201)', () => {
    // codex's osc_title_blocked is `contains: ["Action Required"]`.
    expect(evaluatePresence(PACKS.cxbox, ev('ACTION REQUIRED — codex', []))).toBe('blocked');
    expect(evaluatePresence(PACKS.cxbox, ev('action required', []))).toBe('blocked');
  });

  it('`\\u{…}` glyph classes compile with the u flag (qwen ◐ / claude ✳)', () => {
    // qwen's osc_title_working: ^◐ (with the optional VS15 \uFE0E).
    expect(evaluatePresence(PACKS.qcbox, ev('◐ qwen-code', []))).toBe('working');
    expect(evaluatePresence(PACKS.qcbox, ev('◐︎ qwen-code', []))).toBe('working');
    // claude's osc_title_idle: ^✳ (U+2733, the packed \u2733 form).
    expect(evaluatePresence(PACKS.ccbox, ev('✳ claude', []))).toBe('idle');
  });

  it('inline (?i)/(?m) at pattern start become RegExp flags', () => {
    // claude's btw_overlay_working is ONE gate with two line_regex
    // patterns (herdr: EVERY pattern must match some line — a real
    // overlay shows the /btw command line AND the esc-to-close footer).
    // The footer carries (?i)esc to close\s*$ — case folding survives
    // the port.
    const screen = ['/btw something', 'ESC TO CLOSE'];
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, screen)).ruleId).toBe(
      'btw_overlay_working',
    );
    // FIDELITY DISCRIMINATOR (review r1 MED): the footer ALONE must NOT
    // be working — herdr's line_regex is a conjunction; the drifted
    // OR-port (anyOf) would have matched it.
    const footerOnly = ['some overlay body', 'esc to close'];
    expect(evaluatePresence(PACKS.ccbox, ev(null, footerOnly))).toBe('unknown');
    const footerOnlyUpper = ['some overlay body', 'ESC TO CLOSE'];
    expect(evaluatePresence(PACKS.ccbox, ev(null, footerOnlyUpper))).toBe('unknown');
    // And the command line alone (no footer) does not match either —
    // both patterns are mandatory.
    expect(evaluatePresence(PACKS.ccbox, ev(null, ['/btw something']))).toBe('unknown');
    // mcp_elicitation_prompt carries (?i)^\s*MCP server … + (?m)-style
    // line matching — a lowercase line matches.
    const elicitation = [
      'MCP server "github" requests your input',
      '❯ Accept',
      '  Decline',
      'esc to cancel',
    ];
    expect(evaluatePresenceDetailed(PACKS.ccbox, ev(null, elicitation)).ruleId).toBe(
      'mcp_elicitation_prompt',
    );
  });

  it('claude title glyphs use the braille/dial/spinner class ([\u2800-\u28FF\u25D0-\u25D3\u2736\u273B])', () => {
    // ⠸ U+2838 (braille), ◐ U+25D0 and ◓ U+25D3 (the dial class ends), plus
    // claude 2.1.303's real title spinner ✶ U+2736 and ✻ U+273B (#216:
    // recorded live 2026-11-11 — the braille/dial-only class herdr carries
    // is not what claude paints, so the title rule never matched).
    for (const glyph of ['⠸', '◐', '◓', '✶', '✻']) {
      const detail = evaluatePresenceDetailed(PACKS.ccbox, ev(`${glyph} claude`, []));
      expect(detail.verdict, glyph).toBe('working');
      expect(detail.ruleId, glyph).toBe('osc_title_working');
    }
  });
});

// --- aggregation ---------------------------------------------------------------

describe('aggregateManifestVerdicts — severity-max across panes', () => {
  it('blocked > working > idle > unknown; nulls abstain; empty ⇒ null', () => {
    expect(aggregateManifestVerdicts(['unknown', 'idle', 'working'])).toBe('working');
    expect(aggregateManifestVerdicts(['working', 'blocked', 'idle'])).toBe('blocked');
    expect(aggregateManifestVerdicts(['idle', 'unknown'])).toBe('idle');
    expect(aggregateManifestVerdicts([null, 'unknown', null])).toBe('unknown');
    expect(aggregateManifestVerdicts([null, null])).toBeNull();
    expect(aggregateManifestVerdicts([])).toBeNull();
  });

  it('#229 — done/error sit between working and idle; a live pane outranks them', () => {
    expect(aggregateManifestVerdicts(['idle', 'done'])).toBe('done');
    expect(aggregateManifestVerdicts(['done', 'error'])).toBe('error');
    expect(aggregateManifestVerdicts(['error', 'working'])).toBe('working');
    expect(aggregateManifestVerdicts(['done', 'blocked'])).toBe('blocked');
  });

  it('a blocked SECOND window survives an idle primary (the spec case)', () => {
    const primary = evaluatePresence(PACKS.qcbox, ev(null, ['>', 'type your message']));
    const second = evaluatePresence(
      PACKS.qcbox,
      ev(null, ['⠏ Applying edit to src/foo.ts...', '', 'Waiting for user confirmation...']),
    );
    expect(primary).toBe('idle');
    expect(second).toBe('blocked');
    expect(aggregateManifestVerdicts([primary, second])).toBe('blocked');
  });
});

// --- abstain --------------------------------------------------------------------

describe('presence evaluator — abstain (null)', () => {
  it('empty evidence abstains: null title + no lines ⇒ null on every pack', () => {
    for (const harness of HARNESS_NAMES) {
      expect(evaluatePresence(PACKS[harness], ev(null, [])), harness).toBeNull();
      expect(evaluatePresence(PACKS[harness], ev('', [])), harness).toBeNull();
    }
  });

  it('an empty title WITH capture lines is still evidence (unknown, not null)', () => {
    expect(evaluatePresence(PACKS.ompbox, ev(null, ['plain output']))).toBe('unknown');
  });

  it('a title with no capture lines classifies the title region', () => {
    expect(evaluatePresence(PACKS.qcbox, ev('✳︎ qwen', []))).toBe('blocked');
  });
});

// --- the bottom_non_empty_lines slice -------------------------------------------

describe('bottomNonEmptyLines — herdr manifest.rs:1346-1360', () => {
  it('skips blank lines BELOW the slice, keeps blanks inside it', () => {
    const lines = ['a', '', 'b', 'c', '', '', 'd'];
    // The bottom 3 non-blank are b/c/d starting at index 2.
    expect(bottomNonEmptyLines(lines, 3)).toEqual(['b', 'c', '', '', 'd']);
    // Count beyond the content returns everything.
    expect(bottomNonEmptyLines(lines, 99)).toEqual(lines);
  });

  it('all-blank input yields an empty slice (no non-blank line to anchor)', () => {
    expect(bottomNonEmptyLines(['', '  ', ''], 5)).toEqual([]);
  });

  it('a rule bottomLines cap bounds how much of the capture the rule can see', () => {
    // claude's transcript_viewer sees the bottom 3 NON-BLANK lines only.
    const screen = ['Do you want to proceed?', '❯ 1. Yes', 'ctrl+o to toggle'];
    const three = bottomNonEmptyLines(screen, 3).join('\n');
    expect(three).toContain('ctrl+o to toggle');
  });
});

// --- adversarial regex cost ------------------------------------------------------

describe('presence evaluator — adversarial regex bounded cost', () => {
  it('background_mcp_task_working backtracks bounded with the mandatory MCP literal absent', () => {
    // The hardened regex requires the literal `MCP` — without it the
    // contains precondition fails FIRST and the regex never runs (the
    // gate short-circuits on contains). A pathological 25-line screen
    // of near-miss characters must classify quickly regardless.
    const adversarial: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      adversarial.push(`* line ${i} ${'· 1 '.repeat(60)}MCP tasks still running`);
    }
    const t0 = performance.now();
    const verdict = evaluatePresence(PACKS.ccbox, ev(null, adversarial));
    const elapsed = performance.now() - t0;
    // It WILL match (the screen really says the MCP sentence) — the pin
    // is the COST, not the verdict.
    expect(verdict).toBe('working');
    expect(elapsed).toBeLessThan(1000);
  });

  it('background_mcp_task_working without the mandatory literal stays bounded and non-matching', () => {
    const noLiteral: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      noLiteral.push(`* line ${i} ${'· 1 '.repeat(60)}tasks still running`);
    }
    const t0 = performance.now();
    const verdict = evaluatePresence(PACKS.ccbox, ev(null, noLiteral));
    const elapsed = performance.now() - t0;
    expect(verdict).not.toBe('working'); // unknown: nothing else matches
    expect(elapsed).toBeLessThan(1000);
  });

  it('a full-width line-regex near-miss stays bounded on every pack', () => {
    const noise = Array.from({ length: 25 }, (_, i) => `⠋ busy line ${i} ${'x'.repeat(400)}`);
    const t0 = performance.now();
    for (const harness of HARNESS_NAMES) {
      evaluatePresence(PACKS[harness], ev(null, noise));
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

// --- evidence-layer title normalization (r2 HIGH) -------------------------------

describe('normalizedPaneTitle — the pod-name fallback is no title signal', () => {
  const SB = 'agent-0123456789abc';

  it('the pod-name title (<workspace>--<sb>) normalizes to null', () => {
    expect(normalizedPaneTitle('default--agent-0123456789abc', 'default', SB)).toBeNull();
    expect(normalizedPaneTitle('team-a--agent-0123456789abc', 'team-a', SB)).toBeNull();
    // Whitespace-padded variants too (display-message may pad).
    expect(normalizedPaneTitle('  default--agent-0123456789abc  ', 'default', SB)).toBeNull();
  });

  it('a bare-sandbox-name title is a REAL title (the pod name always carries the workspace prefix)', () => {
    // S4/S5: the pod/resource name is `<workspace>--<sandbox>` — never
    // the bare sandbox name — so a bare-name title is some harness's
    // deliberate title, not tmux's fallback (r3 MED: the r2 bare-name
    // nulling is gone).
    expect(normalizedPaneTitle('agent-0123456789abc', 'default', SB)).toBe('agent-0123456789abc');
  });

  it('an empty or whitespace-only title normalizes to null', () => {
    expect(normalizedPaneTitle('', 'default', SB)).toBeNull();
    expect(normalizedPaneTitle('   ', 'default', SB)).toBeNull();
  });

  it('a REAL OSC title passes through untouched (positive control)', () => {
    expect(normalizedPaneTitle('codex — pick a model', 'default', SB)).toBe('codex — pick a model');
    // A pod-name-like title for a DIFFERENT sandbox is a real title.
    expect(normalizedPaneTitle('default--other-sandbox', 'default', SB)).toBe(
      'default--other-sandbox',
    );
    // A suffix-bearing title (e.g. a CLI appends context) is a real title.
    expect(normalizedPaneTitle('default--agent-0123456789abc extra', 'default', SB)).toBe(
      'default--agent-0123456789abc extra',
    );
    // A WRONG workspace prefix is a real title too.
    expect(normalizedPaneTitle('team-a--agent-0123456789abc', 'default', SB)).toBe(
      'team-a--agent-0123456789abc',
    );
  });
});

// --- drift guard: the committed packs vs the loader ------------------------------

describe('presence packs — drift guard (real loader over the shipped packs)', () => {
  it('all six packs load via the REAL loader (fail-loud deploy gate)', () => {
    expect(Object.keys(PACKS).sort()).toEqual([...HARNESS_NAMES].sort());
  });

  it('one pack per HARNESS key, with attribution + version + rules', () => {
    for (const harness of HARNESS_NAMES) {
      const pack = PACKS[harness];
      if (harness === 'hmbox') {
        // #378 — no herdr manifest exists for Hermes Agent 0.19.0; the pack
        // is a repo-local fallback whose strings come from the pinned wheel.
        expect(pack.attribution, harness).toContain('Repo-local');
        expect(pack.attribution, harness).toContain('hermes_cli/tui_dist/entry.js');
      } else {
        expect(pack.attribution, harness).toContain('herdrdev/herdr');
        expect(pack.attribution, harness).toContain('Apache-2.0');
      }
      expect(pack.version.trim(), harness).not.toBe('');
      expect(pack.rules.length, harness).toBeGreaterThan(0);
    }
  });

  it('every rule carries an in-domain state, region and bottomLines (1..25, bottom only)', () => {
    for (const harness of HARNESS_NAMES) {
      for (const rule of PACKS[harness].rules) {
        expect(['idle', 'working', 'blocked', 'done', 'error', 'unknown']).toContain(rule.state);
        expect(['pane_title', 'bottom_lines']).toContain(rule.region);
        if (rule.region === 'bottom_lines') {
          expect(rule.bottomLines).toBeGreaterThanOrEqual(1);
          expect(rule.bottomLines).toBeLessThanOrEqual(25);
        } else {
          expect(rule.bottomLines).toBeUndefined();
        }
      }
    }
  });

  it('done/error come only from explicit heuristic rules, below every working/blocked rule (#229)', () => {
    for (const harness of HARNESS_NAMES) {
      const liveMin = Math.min(
        ...PACKS[harness].rules
          .filter((rule) => rule.state === 'working' || rule.state === 'blocked')
          .map((rule) => rule.priority),
      );
      const idleMax = Math.max(
        0,
        ...PACKS[harness].rules
          .filter((rule) => rule.state === 'idle')
          .map((rule) => rule.priority),
      );
      for (const rule of PACKS[harness].rules) {
        if (rule.state !== 'done' && rule.state !== 'error') {
          continue;
        }
        // The deviation is declared twice: the id prefix and the pack notes.
        expect(rule.id.startsWith('heuristic_'), rule.id).toBe(true);
        // ...and the ordering is the safety mechanism both ways.
        expect(rule.priority, rule.id).toBeLessThan(liveMin);
        expect(rule.priority, rule.id).toBeGreaterThan(idleMax);
      }
    }
    // #229 — ccbox is the one pack that declares them (its tap has no state).
    expect(
      PACKS.ccbox.rules
        .filter((rule) => rule.state === 'done' || rule.state === 'error')
        .map((rule) => rule.id),
    ).toEqual(['heuristic_turn_done', 'heuristic_turn_error']);
  });

  it('ompbox ports pi (2 rules) — herdr has NO omp screen manifest (Agent::Omp absent)', () => {
    expect(PACKS.ompbox.rules.map((r) => r.id)).toEqual(['working_literal', 'working_border']);
  });
});

// --- loader failure modes (compilePresencePack, pure, throws) --------------------

describe('compilePresencePack — failure modes (fail-loud)', () => {
  function raw(rules: unknown, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
      attribution: 'test',
      version: 'v1',
      rules,
      ...extra,
    });
  }

  const OK_RULE = {
    id: 'r1',
    state: 'working',
    priority: 1,
    region: 'bottom_lines',
    bottomLines: 5,
    match: { contains: ['hi'] },
  };

  it('corrupt JSON throws', () => {
    expect(() => compilePresencePack('ccbox', '{not json')).toThrow(/not valid JSON/);
  });

  it('empty attribution / version throws', () => {
    expect(() =>
      compilePresencePack(
        'ccbox',
        JSON.stringify({ attribution: '', version: 'v', rules: [OK_RULE] }),
      ),
    ).toThrow(/attribution/);
    expect(() =>
      compilePresencePack(
        'ccbox',
        JSON.stringify({ attribution: 'a', version: ' ', rules: [OK_RULE] }),
      ),
    ).toThrow(/version/);
  });

  it('zero rules / too many rules throws', () => {
    expect(() => compilePresencePack('ccbox', raw([]))).toThrow(/at least one rule/);
    const many = Array.from({ length: 129 }, (_, i) => ({ ...OK_RULE, id: `r${i}` }));
    expect(() => compilePresencePack('ccbox', raw(many))).toThrow(/max is 128/);
  });

  it('the heuristic words compile — done/error are admitted pack states (#229)', () => {
    const pack = compilePresencePack(
      'ccbox',
      raw([
        { ...OK_RULE, id: 'heuristic_r', state: 'done' },
        { ...OK_RULE, id: 'heuristic_e', state: 'error', priority: 2 },
      ]),
    );
    expect(pack.rules.map((rule) => rule.state)).toEqual(['done', 'error']);
  });

  it('a bad state / region / bottomLines throws', () => {
    expect(() => compilePresencePack('ccbox', raw([{ ...OK_RULE, state: 'finished' }]))).toThrow(
      /state/,
    );
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, region: 'whole_recent' }])),
    ).toThrow(/region/);
    expect(() => compilePresencePack('ccbox', raw([{ ...OK_RULE, bottomLines: 26 }]))).toThrow(
      /bottomLines/,
    );
    expect(() => compilePresencePack('ccbox', raw([{ ...OK_RULE, bottomLines: 0 }]))).toThrow(
      /bottomLines/,
    );
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([
          {
            id: 't',
            state: 'working',
            priority: 1,
            region: 'pane_title',
            bottomLines: 3,
            match: { contains: ['x'] },
          },
        ]),
      ),
    ).toThrow(/bottomLines/);
  });

  it('a not-only gate throws (no positive matcher)', () => {
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { not: [{ contains: ['no'] }] } }])),
    ).toThrow(/positive matcher/);
  });

  it('an invalid regex throws with the pattern context', () => {
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { regex: ['[unclosed'] } }])),
    ).toThrow(/invalid regex/);
  });

  it('a mid-pattern inline flag fails the compile (herdr patterns never nest inline groups)', () => {
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { regex: ['a(?i)b'] } }])),
    ).toThrow();
  });

  it('the happy compile round-trips contains to lowercase + regexes to RegExp', () => {
    const pack = compilePresencePack(
      'ccbox',
      raw([
        {
          id: 'r',
          state: 'blocked',
          priority: 2,
          region: 'pane_title',
          match: { contains: ['ACTION Required'], regex: ['(?i)^x$'] },
        },
      ]),
    );
    expect(pack.rules[0]?.match.contains).toEqual(['action required']);
    expect(pack.rules[0]?.match.regex?.[0]).toBeInstanceOf(RegExp);
    expect(pack.rules[0]?.match.regex?.[0]?.flags).toContain('i');
    expect(pack.rules[0]?.match.regex?.[0]?.flags).toContain('u');
  });

  it('a pattern with two unbounded runs fails the compile (r1 MED-1 drift/cost guard, widened r2)', () => {
    // The literal `.*` spelling…
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { lineRegex: ['^a.*b.*c$'] } }])),
    ).toThrow(/unbounded/);
    // …and the class-star spellings of the SAME quadratic class (r2
    // LOW: the guard used to count only the literal form).
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([{ ...OK_RULE, match: { lineRegex: ['^a[^\\n]*b[^\\n]*c$'] } }]),
      ),
    ).toThrow(/unbounded/);
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { lineRegex: ['a.{0,}b.{0,}c'] } }])),
    ).toThrow(/unbounded/);
    // A trailing [ \t]* whitespace-skip is NOT counted (it cannot pair
    // with a second swallowing run into a quadratic loop — see the
    // guard comment in packs.ts): this compiles.
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([{ ...OK_RULE, match: { lineRegex: ['a[ \\t]*b[ \\t]*c$'] } }]),
      ),
    ).not.toThrow();
    // Bounded forms compile fine — including ONE unbounded run.
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([{ ...OK_RULE, match: { lineRegex: ['^a.{0,8}b.{0,8}c$'] } }]),
      ),
    ).not.toThrow();
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([{ ...OK_RULE, match: { lineRegex: ['^a[^\\n]*b.{0,8}c$'] } }]),
      ),
    ).not.toThrow();
  });

  it('an unknown gate key fails the compile (r1 LOW: a typo must not widen a rule)', () => {
    // The snake_case herdr spellings are the live hazard.
    expect(() =>
      compilePresencePack(
        'ccbox',
        raw([{ ...OK_RULE, match: { contains: ['x'], line_regex: ['^y$'] } }]),
      ),
    ).toThrow(/unknown matcher key/);
    expect(() =>
      compilePresencePack('ccbox', raw([{ ...OK_RULE, match: { contains: ['x'], all_of: [] } }])),
    ).toThrow(/unknown matcher key/);
  });
});

// --- loader hard failure modes (directory-level) ---------------------------------

describe('loadPresencePacks — deploy-error surface', () => {
  it('an unreadable directory throws the deploy error', () => {
    expect(() => loadPresencePacks('/nonexistent/presence/packs')).toThrow(/not readable/);
  });
});
