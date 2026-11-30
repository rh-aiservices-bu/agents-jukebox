// The manifest pack loader (#202, M12 12.3): reads the five versioned
// rule packs under src/agents/presence/manifests/ (one JSON per harness
// key, HARNESS_NAMES order) and compiles them once at startup.
//
// Fail-loud (the config.ts loadNetworkGlobalAllow philosophy): a missing,
// corrupt or schema-violating pack is a DEPLOY ERROR — a silent tier would
// strand qwen (no OSC 7501 today) and mask the fallback's absence. The
// load runs inside index.ts's startup sequence, before .listen().
//
// Rust→JS regex translation happens HERE, once, at compile time (the
// herdr rules are authored against the linear-time Rust regex crate):
// a leading inline `(?i)`/`(?m)`/`(?s)` becomes RegExp flags; every
// pattern compiles with the `u` flag (the ported `\u{...}` glyph classes
// require it); `\A`→`^` and `\z`→`$` were applied when the packs were
// written. `contains` needles are lowercased (herdr :1184-1185/:1201 —
// contains is case-insensitive on both sides; the evaluator lowercases
// the region text).
//
// Invariant 3: pack patterns are static repo data, not screen content —
// validation errors may quote the offending pattern (it is a file we
// ship), never captured evidence.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';

import type { CompiledPresencePack, PresenceGate, PresencePack, PresenceRule } from './evaluate.js';

/** Resolves from src/ AND dist/ (the build script copies manifests/
 *  beside the compiled code — the migrations-copy pattern). */
export const PRESENCE_MANIFESTS_DIR = fileURLToPath(new URL('./manifests/', import.meta.url));

/** Herdr's per-manifest rule cap (manifest.rs:268). */
const MAX_RULES_PER_PACK = 128;
/** Herdr's matcher-length cap (manifest.rs:273). */
const MAX_MATCHER_CHARS = 512;
/** The capture is `capture-pane -p -S -25` — a bottomLines beyond 25 can
 *  never see more than the capture holds (clamped at port time). */
const CAPTURE_LINES = 25;

// herdr's screen enum plus the two repo-local heuristic words (#229); a
// rule carrying done/error must also carry the `heuristic_` id prefix and
// is recorded in the pack's `notes` (loadPresencePacks does not enforce the
// prefix — the pack is reviewed data, fail-loud on unknown states only).
const STATES: Record<string, true> = {
  idle: true,
  working: true,
  blocked: true,
  done: true,
  error: true,
  unknown: true,
};

interface RawGate {
  contains?: unknown;
  regex?: unknown;
  lineRegex?: unknown;
  allOf?: unknown;
  anyOf?: unknown;
  not?: unknown;
}

interface RawRule {
  id?: unknown;
  state?: unknown;
  priority?: unknown;
  region?: unknown;
  bottomLines?: unknown;
  match?: unknown;
}

interface RawPack {
  attribution?: unknown;
  version?: unknown;
  notes?: unknown;
  rules?: unknown;
}

class PackError extends Error {}

function fail(harness: string, what: string): never {
  throw new PackError(`presence pack ${harness}: ${what}`);
}

/** A leading inline `(?i)`/`(?m)`/`(?s)` (herdr's convention) becomes
 *  RegExp flags. Herdr patterns never nest inline groups mid-pattern —
 *  a non-leading one fails the compile below (fail-loud), pinning the
 *  port assumption. */
function compilePattern(harness: string, ruleId: string, field: string, raw: string): RegExp {
  if (raw.length > MAX_MATCHER_CHARS) {
    fail(harness, `rule ${ruleId} ${field} exceeds ${MAX_MATCHER_CHARS} chars`);
  }
  let flags = '';
  let source = raw;
  const inline = /^\(\?([ims]+)\)/.exec(raw);
  if (inline !== null) {
    flags = inline[1] ?? '';
    source = raw.slice(inline[0].length);
  }
  // Drift/cost guard (security review r1 MED-1; widened per review r2
  // LOW): two unbounded ANY-CHARACTER runs in one pattern is quadratic
  // on JS engines (the Rust crate the herdr rules are authored against
  // is linear). The literal `.*` is only one spelling: `.{0,}` and
  // `[^\n]*` (same swallowing class over the capture's single line) are
  // counted too. A trailing `[ \t]*` whitespace-skip is NOT counted —
  // it cannot combine with a second swallowing run into a quadratic
  // loop (the shipped background_mcp_task_working pattern ends in five
  // of them by construction). Bounded forms (`.{0,256}`, `[^\n]{0,3}`)
  // are not runs. A newly ported pattern that forgets its bounds fails
  // the compile here instead of stalling a tick.
  const unbounded = source.match(/(?:\.\*|\.\{0,\}|\[\^\\n\]\*)/g) ?? [];
  if (unbounded.length > 1) {
    fail(
      harness,
      `rule ${ruleId} ${field} carries ${unbounded.length} unbounded runs — bound them (.{0,N} / [^\\n]{0,N}); JS backtracking is quadratic`,
    );
  }
  try {
    return new RegExp(source, `${flags}u`);
  } catch (err) {
    fail(harness, `rule ${ruleId} has an invalid ${field} pattern: ${(err as Error).message}`);
  }
}

function compileGate(harness: string, ruleId: string, raw: RawGate): PresenceGate {
  const gate: PresenceGate = {};
  // Unknown-key strictness (review r1 LOW): a typo'd key (`all_of`,
  // `line_regex`) beside a valid matcher silently WIDENS a rule — the
  // exact drift class the conformance seat found. Fail the compile.
  for (const key of Object.keys(raw)) {
    if (
      key !== 'contains' &&
      key !== 'regex' &&
      key !== 'lineRegex' &&
      key !== 'allOf' &&
      key !== 'anyOf' &&
      key !== 'not'
    ) {
      fail(harness, `rule ${ruleId} gate carries an unknown matcher key '${key}'`);
    }
  }
  if (raw.contains !== undefined) {
    if (!Array.isArray(raw.contains) || raw.contains.some((c) => typeof c !== 'string')) {
      fail(harness, `rule ${ruleId} contains must be a string array`);
    }
    (raw.contains as string[]).forEach((needle) => {
      if (needle.length > MAX_MATCHER_CHARS) {
        fail(harness, `rule ${ruleId} contains exceeds ${MAX_MATCHER_CHARS} chars`);
      }
    });
    gate.contains = (raw.contains as string[]).map((needle) => needle.toLowerCase());
  }
  for (const field of ['regex', 'lineRegex'] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((p) => typeof p !== 'string')) {
      fail(harness, `rule ${ruleId} ${field} must be a string array`);
    }
    gate[field] = (value as string[]).map((p) => compilePattern(harness, ruleId, field, p));
  }
  for (const field of ['allOf', 'anyOf', 'not'] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      fail(harness, `rule ${ruleId} ${field} must be an array`);
    }
    gate[field] = (value as RawGate[]).map((nested) => compileGate(harness, ruleId, nested));
  }
  // Herdr's gate_has_positive_matcher (:1082-1088): a gate must carry at
  // least one positive matcher; a bare `not` gate is valid only as a
  // nested exclusion (the rule level still needs a positive match).
  // Deliberately STRICTER than herdr on nested gates (review r1 LOW,
  // re-raised r2, now recorded): upstream's validate_not_gate only
  // demands gate_has_any_matcher on `not` children (manifest.rs:1003,
  // :1090-1092 — a not-only NESTED gate loads upstream), so a faithful
  // future port of such a gate fails to load here. None of the five
  // shipped packs nests a not-only gate; if a port ever needs one,
  // relax this to the gate_has_any_matcher shape — fail-loud beats
  // silently accepting a degenerate exclusion-only gate until then.
  const positive =
    (gate.contains !== undefined && gate.contains.length > 0) ||
    (gate.regex !== undefined && gate.regex.length > 0) ||
    (gate.lineRegex !== undefined && gate.lineRegex.length > 0) ||
    (gate.allOf !== undefined && gate.allOf.length > 0) ||
    (gate.anyOf !== undefined && gate.anyOf.length > 0);
  if (!positive) {
    fail(harness, `rule ${ruleId} must contain a positive matcher`);
  }
  return gate;
}

/** Compile one parsed pack JSON (pure; throws PackError). Exported for
 *  the tests' failure-mode cases and the collector tests' inline packs. */
export function compilePresencePack(harness: Harness, raw: string): CompiledPresencePack {
  let parsed: RawPack;
  try {
    parsed = JSON.parse(raw) as RawPack;
  } catch (err) {
    fail(harness, `is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed.attribution !== 'string' || parsed.attribution.trim() === '') {
    fail(harness, 'attribution must be a non-empty string');
  }
  if (typeof parsed.version !== 'string' || parsed.version.trim() === '') {
    fail(harness, 'version must be a non-empty string');
  }
  if (parsed.notes !== undefined && typeof parsed.notes !== 'string') {
    fail(harness, 'notes must be a string when present');
  }
  if (!Array.isArray(parsed.rules) || parsed.rules.length === 0) {
    fail(harness, 'must contain at least one rule');
  }
  if (parsed.rules.length > MAX_RULES_PER_PACK) {
    fail(harness, `contains ${parsed.rules.length} rules, max is ${MAX_RULES_PER_PACK}`);
  }
  const rules: PresenceRule[] = parsed.rules.map((entry, index) => {
    const rule = entry as RawRule;
    const id = typeof rule.id === 'string' && rule.id.trim() !== '' ? rule.id : undefined;
    const label = id ?? `#${index}`;
    if (id === undefined) fail(harness, 'rule id must be a non-empty string');
    if (typeof rule.state !== 'string' || STATES[rule.state] !== true) {
      fail(harness, `rule ${label} state must be one of idle|working|blocked|done|error|unknown`);
    }
    if (typeof rule.priority !== 'number' || !Number.isFinite(rule.priority)) {
      fail(harness, `rule ${label} priority must be a finite number`);
    }
    if (rule.region !== 'pane_title' && rule.region !== 'bottom_lines') {
      fail(harness, `rule ${label} region must be pane_title or bottom_lines`);
    }
    if (rule.region === 'bottom_lines') {
      if (
        typeof rule.bottomLines !== 'number' ||
        !Number.isInteger(rule.bottomLines) ||
        rule.bottomLines < 1 ||
        rule.bottomLines > CAPTURE_LINES
      ) {
        fail(
          harness,
          `rule ${label} bottomLines must be an integer between 1 and ${CAPTURE_LINES}`,
        );
      }
    } else if (rule.bottomLines !== undefined) {
      fail(harness, `rule ${label} must not carry bottomLines on the pane_title region`);
    }
    if (typeof rule.match !== 'object' || rule.match === null) {
      fail(harness, `rule ${label} must carry a match gate`);
    }
    return {
      id,
      state: rule.state as PresenceRule['state'],
      priority: rule.priority,
      region: rule.region,
      bottomLines: rule.bottomLines,
      match: compileGate(harness, label, rule.match as RawGate),
    };
  });
  const pack: PresencePack = {
    attribution: parsed.attribution,
    version: parsed.version,
    ...(parsed.notes === undefined ? {} : { notes: parsed.notes }),
    rules,
  };
  return pack;
}

/** Load + compile every harness pack. Missing or corrupt ⇒ throw (a
 *  deploy error, never a silent tier). */
export function loadPresencePacks(
  dir: string = PRESENCE_MANIFESTS_DIR,
): Readonly<Record<Harness, CompiledPresencePack>> {
  let present: string[];
  try {
    present = readdirSync(dir);
  } catch (err) {
    throw new Error(`presence packs directory ${dir} is not readable: ${(err as Error).message}`);
  }
  const packs = {} as Record<Harness, CompiledPresencePack>;
  for (const harness of HARNESS_NAMES) {
    const file = join(dir, `${harness}.json`);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`presence pack ${file} is not readable: ${(err as Error).message}`);
    }
    packs[harness] = compilePresencePack(harness, raw);
  }
  if (present.length !== HARNESS_NAMES.length) {
    throw new Error(
      `presence packs directory ${dir} carries unexpected files: ${present.join(', ')}`,
    );
  }
  return packs;
}
