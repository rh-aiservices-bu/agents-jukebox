// The screen-manifest evaluator (#202, M12 12.3): pure classification of
// one pane's captured evidence against one harness's compiled rule pack.
// Ported from herdrdev/herdr src/detect/manifest.rs (Apache-2.0) — the
// gate algebra (`compiled_gate_matches` :1227-1274), the
// bottom_non_empty_lines slice (:1346-1360), the priority-tie rule
// (`previous.priority >= rule.priority` keeps the EARLIER rule, :465) and
// the no-match fallback (`default_known_agent_idle_fallback`, mod.rs:14)
// preserved exactly; the Rust→JS regex translation happens once, at pack
// compile time (packs.ts), never here.
//
// Pure: no I/O, no clocks, no env reads (the policy/network.ts composer
// exemplar). Herdr's screen enum is idle|working|blocked|unknown only — a
// screen cannot prove completion — so every non-heuristic rule keeps that
// meaning and a no-match is `unknown` (M4: a missed rule must not mask a
// working agent; herdr's own fallback for a KNOWN agent is idle, ours is
// deliberately stricter). The ONE exception is repo-local (#229): a pack
// may carry rules whose ids start `heuristic_` and whose state is
// `done`/`error`, INFERRED from the harness's own end-of-turn screen for a
// harness whose tap emits no state frames (ccbox). They must sit below
// every working/blocked rule, and the pack's `notes` records the
// deviation. `null` = abstain: empty evidence, nothing to say, nothing
// written.
//
// Invariant 3: the evidence bytes are screen content (a session
// recording). Callers log matched rule ids / pane counts / byte counts —
// never the evidence text.

/** The pack's states — herdr's AgentState screen enum (mod.rs:11-20) plus
 *  the two repo-local heuristic words (#229): herdr has no done/error, so
 *  a rule carrying one is marked by its `heuristic_` id prefix and the
 *  pack's `notes` record the deviation. */
export type ManifestState = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';

/** `null` = abstain (no evidence). */
export type PresenceVerdict = ManifestState | null;

/** One pane's evidence: the tmux pane title (`display-message -p
 *  '#{pane_title}'`, or null when tmux yields nothing) and the bottom
 *  slice of the pane (`capture-pane -p -S -25`, line-split). */
export interface PresenceEvidence {
  paneTitle: string | null;
  bottomLines: string[];
}

/** A compiled matcher gate — the JSON pack's `match` shape after
 *  packs.ts compilation (regexes as RegExp, contains lowercased). */
export interface PresenceGate {
  contains?: string[];
  regex?: RegExp[];
  lineRegex?: RegExp[];
  allOf?: PresenceGate[];
  anyOf?: PresenceGate[];
  not?: PresenceGate[];
}

export interface PresenceRule {
  id: string;
  state: ManifestState;
  priority: number;
  region: 'pane_title' | 'bottom_lines';
  /** Required for bottom_lines (1..25 — the capture depth), absent for
   *  pane_title. */
  bottomLines?: number;
  match: PresenceGate;
}

export interface PresencePack {
  attribution: string;
  version: string;
  /** Port audit trail: dropped upstream rules and port decisions. */
  notes?: string;
  rules: PresenceRule[];
}

export type CompiledPresencePack = PresencePack;

/** One pane's classified result with the matched rule id — the
 *  invariant-3 log surface (ids only, never the evidence). */
export interface PresenceEvaluation {
  verdict: PresenceVerdict;
  ruleId: string | null;
}

/** Aggregation severity (spec): blocked > working > error > done > idle >
 *  unknown; `null` panes carry no vote. A live working pane outranks a
 *  settled done/error pane, and a prompt anywhere still wins; within one
 *  pane the rule priority decides (#229: heuristic done/error are 260/270,
 *  below every working/blocked rule). */
const SEVERITY: Record<Exclude<PresenceVerdict, null>, number> = {
  unknown: 0,
  idle: 1,
  done: 2,
  error: 3,
  working: 4,
  blocked: 5,
};

/** herdr's `bottom_non_empty_lines` (manifest.rs:1346-1360): the slice
 *  starts at the first of the bottom `count` non-blank lines — blank
 *  lines BELOW that slice are skipped, blank lines inside it are kept. */
export function bottomNonEmptyLines(lines: readonly string[], count: number): string[] {
  let nonEmpty = 0;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]?.trim() !== '') {
      nonEmpty += 1;
      start = i;
      if (nonEmpty >= count) break;
    }
  }
  return nonEmpty === 0 ? [] : lines.slice(start);
}

/** One matcher kind against one region text. `contains` is
 *  case-insensitive (herdr lowercases both sides, :1184/:1201); the
 *  needles arrive pre-lowercased from packs.ts. */
function gateMatches(gate: PresenceGate, text: string, lowerText: string): boolean {
  for (const needle of gate.contains ?? []) {
    if (!lowerText.includes(needle)) return false;
  }
  for (const re of gate.regex ?? []) {
    re.lastIndex = 0;
    if (!re.test(text)) return false;
  }
  for (const re of gate.lineRegex ?? []) {
    re.lastIndex = 0;
    let any = false;
    // Herdr iterates content.lines() — CRLF/CR endings would poison a
    // naive whole-text match, so every line is tested individually.
    for (const line of text.split('\n')) {
      if (re.test(line)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }
  for (const nested of gate.allOf ?? []) {
    if (!gateMatches(nested, text, lowerText)) return false;
  }
  if (gate.anyOf !== undefined && gate.anyOf.length > 0) {
    let any = false;
    for (const nested of gate.anyOf) {
      if (gateMatches(nested, text, lowerText)) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }
  for (const nested of gate.not ?? []) {
    if (gateMatches(nested, text, lowerText)) return false;
  }
  return true;
}

/** A pane with no title AND no captured lines has nothing to classify —
 *  the tier abstains (null), it never guesses. An empty-string title
 *  with captured lines is still evidence (some harnesses set empty
 *  titles deliberately). */
function isEmptyEvidence(evidence: PresenceEvidence): boolean {
  const noTitle = evidence.paneTitle === null || evidence.paneTitle === '';
  return noTitle && evidence.bottomLines.length === 0;
}

/** Evaluate one pane: the matched rule's state, `'unknown'` when
 *  evidence exists but no rule matched (M4), `null` on empty evidence. */
export function evaluatePresenceDetailed(
  pack: CompiledPresencePack,
  evidence: PresenceEvidence,
): PresenceEvaluation {
  if (isEmptyEvidence(evidence)) {
    return { verdict: null, ruleId: null };
  }
  let matched: PresenceRule | undefined;
  for (const rule of pack.rules) {
    // Herdr evaluates every rule over its region and keeps the
    // highest-priority match, ties to the earlier rule (:465).
    const regionText =
      rule.region === 'pane_title'
        ? (evidence.paneTitle ?? '')
        : bottomNonEmptyLines(evidence.bottomLines, rule.bottomLines ?? 25).join('\n');
    if (!gateMatches(rule.match, regionText, regionText.toLowerCase())) continue;
    if (matched === undefined || rule.priority > matched.priority) {
      matched = rule;
    }
  }
  if (matched === undefined) {
    // Herdr's `default_known_agent_idle_fallback` for a known agent
    // (mod.rs:14, manifest.rs:550-551) — ours resolves to `unknown`
    // (M4): the honesty annotation rides the write path's log line.
    return { verdict: 'unknown', ruleId: null };
  }
  return { verdict: matched.state, ruleId: matched.id };
}

/** The spec-exact signature: `evaluatePresence(manifest, evidence) →
 *  state | 'unknown' | null`. */
export function evaluatePresence(
  pack: CompiledPresencePack,
  evidence: PresenceEvidence,
): PresenceVerdict {
  return evaluatePresenceDetailed(pack, evidence).verdict;
}

/** Multi-pane aggregation (spec): severity-max across panes — a blocked
 *  prompt in a background window must surface, and an idle second window
 *  must never mask a working primary. All-abstain ⇒ null. */
export function aggregateManifestVerdicts(verdicts: readonly PresenceVerdict[]): PresenceVerdict {
  let best: Exclude<PresenceVerdict, null> | undefined;
  for (const verdict of verdicts) {
    if (verdict === null) continue;
    if (best === undefined || SEVERITY[verdict] > SEVERITY[best]) {
      best = verdict;
    }
  }
  return best ?? null;
}
