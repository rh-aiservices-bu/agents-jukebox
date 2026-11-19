// The policy-override validator (#93, 10.4): pure parse/validate/serialize
// for the admin's raw per-agent policy YAML. No I/O, no clocks, no env
// reads — the same fail-loud contract as the composers (policy/filesystem.ts),
// except that the PUT boundary maps every refusal to a FIXED reason string
// (400 `invalid_policy_override`), never the raw parse exception: an
// exception message could embed a submitted value; fixed reasons do not
// (invariant 3 hygiene).
//
// Dialect (decision OQ2): proto camelCase — the TS proto shape the create
// request carries (`version`, `filesystem: { includeWorkdir, readOnly,
// readWrite }`, `landlock: { compatibility }`, optional `process:
// { runAsUser, runAsGroup }`). The same dialect serves GET serialization
// and PUT parsing, so the round-trip is lossless; the live-acceptance probe
// compares the applied override against `sandbox get --policy-only` and any
// CLI dialect divergence is a lessons.md fact (recorded at acceptance).
//
// Blast radius (decision OQ1): an override replaces FILESYSTEM/LANDLOCK/
// PROCESS only. A YAML carrying `network_policies` (or any unknown field)
// is REFUSED — the ceiling-governed network surface stays single-source
// (the composer's), so the create spec can never diverge from the
// effective-policy report.
//
// Schema constraints (S2 §1, verified rejected live): paths absolute, no
// `..` segment, no duplicate paths, ≤ 256 total, `read_write` never
// contains `/`; `hard_requirement` only (the composer's own fail-loud
// invariant — a `best_effort` override could silently weaken the
// fail-closed default).

import { parse, stringify } from 'yaml';

import type { AgentPolicy } from './filesystem.js';

export const MAX_OVERRIDE_PATHS = 256;

/** The override's structural shape: the proto `SandboxPolicy` mirror minus
 *  `networkPolicies` (OQ1 — refused, never stored). */
export interface PolicyOverride {
  version: number;
  filesystem: {
    includeWorkdir: boolean;
    readOnly: string[];
    readWrite: string[];
  };
  landlock: { compatibility: string };
  process?: { runAsUser: string; runAsGroup: string };
}

export type OverrideParseResult =
  | { ok: true; value: PolicyOverride }
  | { ok: false; reason: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The override lifted into the composer's `AgentPolicy` shape for the
 *  create request (`agents/runtime.ts`): fs/landlock/process only — the
 *  `networkPolicies` map is filled by the caller from the composed rules
 *  (OQ1: the override NEVER carries a network block). Pure; the value is
 *  fail-closed re-validated by the caller before this runs. */
export function overrideToAgentPolicy(override: PolicyOverride): AgentPolicy {
  return {
    version: override.version,
    filesystem: {
      readOnly: [...override.filesystem.readOnly],
      readWrite: [...override.filesystem.readWrite],
    },
    landlock: { compatibility: override.landlock.compatibility },
    networkPolicies: {},
  };
}

function validatePaths(list: readonly unknown[], field: string): string | undefined {
  for (const entry of list) {
    if (typeof entry !== 'string') {
      return `${field} entries must be strings`;
    }
    if (!entry.startsWith('/')) {
      return `${field} paths must be absolute (S2 schema): got a relative entry`;
    }
    if (entry.split('/').includes('..')) {
      return `${field} paths must not contain a .. segment (S2 schema)`;
    }
  }
  return undefined;
}

/** Validates the already-parsed object against the proto field set plus
 *  the S2 constraints. Every refusal is a fixed reason naming the
 *  constraint, never the offending value beyond the constraint's name. */
function validateOverride(value: unknown): OverrideParseResult {
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'the override must be a YAML mapping' };
  }
  const keys = Object.keys(value);
  const allowed: readonly string[] = ['version', 'filesystem', 'landlock', 'process'];
  if (keys.includes('network_policies') || keys.includes('networkPolicies')) {
    return {
      ok: false,
      reason:
        'the override cannot carry a network_policies section: the composed network policy stays under the administrator ceiling (applied at the next recreate)',
    };
  }
  const unknown = keys.filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `the override accepts only version, filesystem, landlock and process fields (unknown field present)`,
    };
  }
  if (value.version !== 1) {
    return { ok: false, reason: 'version must be 1' };
  }
  if (!isPlainObject(value.filesystem)) {
    return { ok: false, reason: 'filesystem must be a mapping' };
  }
  const fsKeys = Object.keys(value.filesystem);
  const fsAllowed: readonly string[] = ['includeWorkdir', 'readOnly', 'readWrite'];
  const fsUnknown = fsKeys.filter((k) => !fsAllowed.includes(k));
  if (fsUnknown.length > 0) {
    return {
      ok: false,
      reason:
        'filesystem accepts only includeWorkdir, readOnly and readWrite (unknown field present)',
    };
  }
  if (typeof value.filesystem.includeWorkdir !== 'boolean') {
    return { ok: false, reason: 'filesystem.includeWorkdir must be a boolean' };
  }
  if (!Array.isArray(value.filesystem.readOnly) || !Array.isArray(value.filesystem.readWrite)) {
    return { ok: false, reason: 'filesystem.readOnly and readWrite must be lists of paths' };
  }
  if (value.filesystem.readOnly.length + value.filesystem.readWrite.length > MAX_OVERRIDE_PATHS) {
    return {
      ok: false,
      reason: `the override exceeds ${MAX_OVERRIDE_PATHS} total paths (S2 schema)`,
    };
  }
  const ro = validatePaths(value.filesystem.readOnly, 'filesystem.readOnly');
  if (ro !== undefined) {
    return { ok: false, reason: ro };
  }
  const rw = validatePaths(value.filesystem.readWrite, 'filesystem.readWrite');
  if (rw !== undefined) {
    return { ok: false, reason: rw };
  }
  if (value.filesystem.readWrite.includes('/')) {
    return {
      ok: false,
      reason:
        'filesystem.readWrite must not contain / (S2 schema forbids granting the filesystem root)',
    };
  }
  const total = [...value.filesystem.readOnly, ...value.filesystem.readWrite];
  if (total.some((path, i) => total.indexOf(path) !== i)) {
    return { ok: false, reason: 'the override contains duplicate paths (S2 schema)' };
  }
  if (!isPlainObject(value.landlock)) {
    return { ok: false, reason: 'landlock must be a mapping' };
  }
  if (
    !Object.keys(value.landlock).every((k) => k === 'compatibility') ||
    typeof value.landlock.compatibility !== 'string'
  ) {
    return { ok: false, reason: 'landlock accepts only compatibility (a string)' };
  }
  if (value.landlock.compatibility !== 'hard_requirement') {
    return {
      ok: false,
      reason:
        "landlock.compatibility must be 'hard_requirement' (the fail-closed default; the console never composes best_effort)",
    };
  }
  const override: PolicyOverride = {
    version: 1,
    filesystem: {
      includeWorkdir: value.filesystem.includeWorkdir,
      readOnly: [...value.filesystem.readOnly],
      readWrite: [...value.filesystem.readWrite],
    },
    landlock: { compatibility: value.landlock.compatibility },
  };
  if (value.process !== undefined) {
    if (!isPlainObject(value.process)) {
      return { ok: false, reason: 'process must be a mapping' };
    }
    if (
      !Object.keys(value.process).every((k) => k === 'runAsUser' || k === 'runAsGroup') ||
      typeof value.process.runAsUser !== 'string' ||
      typeof value.process.runAsGroup !== 'string'
    ) {
      return { ok: false, reason: 'process accepts only runAsUser and runAsGroup (strings)' };
    }
    override.process = {
      runAsUser: value.process.runAsUser,
      runAsGroup: value.process.runAsGroup,
    };
  }
  return { ok: true, value: override };
}

/** Parses and validates the raw YAML. A malformed document returns a fixed
 *  reason (`the override is not valid YAML`), never the parser's exception
 *  text. */
export function parsePolicyOverrideYaml(text: string): OverrideParseResult {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return { ok: false, reason: 'the override is not valid YAML' };
  }
  return validateOverride(parsed);
}

/** Validates a parsed composed policy as an override (the create path's
 *  read-back: a stored row is re-validated fail-closed before it reaches
 *  the sandbox — a row that slipped past the PUT boundary must never
 *  launch unvalidated). */
export function validatePolicyOverride(value: unknown): OverrideParseResult {
  return validateOverride(value);
}

/** The override rendered back to the same camelCase YAML dialect (OQ2) —
 *  the PUT round-trips through GET verbatim. */
export function serializeOverrideYaml(override: PolicyOverride): string {
  const doc: Record<string, unknown> = {
    version: override.version,
    filesystem: {
      includeWorkdir: override.filesystem.includeWorkdir,
      readOnly: [...override.filesystem.readOnly],
      readWrite: [...override.filesystem.readWrite],
    },
    landlock: { compatibility: override.landlock.compatibility },
  };
  if (override.process !== undefined) {
    doc.process = {
      runAsUser: override.process.runAsUser,
      runAsGroup: override.process.runAsGroup,
    };
  }
  return stringify(doc);
}

/** Renders the COMPOSED policy (the console's own `AgentPolicy`) into the
 *  report's `composedYaml`: the fs/landlock/process block in the same
 *  camelCase dialect, plus the composer's `network_policies` map (the
 *  gateway mapper's shape — camelCase, `endpoints[].protocol`,
 *  `binaries[].path`) so the report shows the FULL policy the create
 *  request carries. The composed map is rendered from the composer's
 *  output, never from an override (OQ1). */
export function serializeComposedPolicyYaml(policy: AgentPolicy): string {
  const doc: Record<string, unknown> = {
    version: policy.version,
    filesystem: {
      includeWorkdir: false,
      readOnly: [...policy.filesystem.readOnly],
      readWrite: [...policy.filesystem.readWrite],
    },
    landlock: { compatibility: policy.landlock.compatibility },
  };
  const networkKeys = Object.keys(policy.networkPolicies);
  if (networkKeys.length > 0) {
    doc.network_policies = Object.fromEntries(
      networkKeys.map((name) => {
        const rule = policy.networkPolicies[name];
        if (rule === undefined) {
          throw new Error(`composed network policy entry ${name} is missing`);
        }
        return [
          name,
          {
            name: rule.name,
            endpoints: rule.endpoints.map((e) => ({
              host: e.host,
              port: e.port,
              protocol: e.protocol,
              enforcement: e.enforcement,
              ...(e.tls !== undefined ? { tls: e.tls } : {}),
            })),
            binaries: rule.binaries.map((b) => ({ path: b.path })),
          },
        ];
      }),
    );
  }
  return stringify(doc);
}
