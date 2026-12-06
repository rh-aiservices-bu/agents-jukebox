// Offering definition validation (#365, M25 25.2).
//
// The console never trusts a definition because a caller says it is fine. The
// order mirrors the Record Store validator (scripts/validate.py): size cap,
// safe YAML, header, the contract's structural rules, the vendored JSON
// Schema, then the cross-field rules the schema cannot express. Every refusal
// is an `OfferingError` with rule names — never the offending values, never a
// parser message (a YAML parser error can quote the document).
//
// The structural rules run on the parsed document BEFORE the schema, so a
// refusal still names them when the schema refuses too; a future schema
// refresh that relaxes one cannot silently drop the console-side check. The
// typed cross-field pass runs only after the schema produced an `Offering`.

import {
  isOfferingAllowedHost,
  OFFERING_API_VERSION,
  OFFERING_CATALOG_KIND,
  OFFERING_KIND,
  type Offering,
  type OfferingCatalog,
  type OfferingIdentity,
  type OfferingInputSchema,
  type OfferingRule,
} from '@agents-jukebox/shared';
import type { AnySchemaObject } from 'ajv/dist/2020.js';
import { parseDocument as parseYamlDoc } from 'yaml';

import { createOfferingValidatorAjv, loadOfferingSchemas } from './schemas.js';
import {
  OfferingError,
  type OfferingValidationOptions,
  offeringInvalid,
  type SupportedOfferingRequirements,
  type UnsupportedOfferingRequirement,
} from './types.js';

/** The security-worked YAML bound: 100 aliases is the library default and the
 *  smallest value an anchor-bomb test reliably trips. */
const MAX_YAML_ALIASES = 100;

/** The contract's filesystem bound: at most 256 paths across both lists. */
const MAX_POLICY_PATHS = 256;

// The task-input `pattern` is a caller-supplied regular expression that would
// be run against a caller-supplied `default` by the JS engine. Keep both small
// and the pattern in a backtracking-free subset: the Record Store examples use
// `^https://`, which passes. Every quantifier/optional is an independent
// choice point, so a group-free chain (`^a?a?…b$`) is also refused past 16
// choices (round-2 review: 26 optionals take over a second against a long
// default).
const MAX_INPUT_PATTERN_LENGTH = 256;
const MAX_INPUT_PATTERN_CHOICE_POINTS = 16;
const MAX_INPUT_DEFAULT_LENGTH = 2048;
const MAX_INPUT_PATTERN_DEFAULT_LENGTH = 256;
const MAX_INPUT_DEFAULT_ITEMS = 32;
const MAX_INPUT_QUANTIFIER_BOUND = 1000;
/** Upper bound on the summed `2^choicePoints x valueLength` work one document
 *  may ask the embedded-default checks to perform. */
const MAX_INPUT_SCHEMA_MATCH_WORK = 1_000_000;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonRecord;
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

interface PatternGroupState {
  hasQuantifier: boolean;
}

interface RepeatRange {
  min: number;
  max: number;
}

/** The `{m,n}` range of a repeat at the start of `source`, or undefined when
 *  it is not a repeat (`{` is a literal in JS). Infinity for `{m,}`; the
 *  caller refuses it because it exceeds the repeat bound. */
function repeatingRange(source: string): RepeatRange | undefined {
  const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source);
  if (match === null) {
    return undefined;
  }
  const min = Number(match[1]);
  const comma = match[2];
  const max = comma === undefined ? min : comma === '' ? Number.POSITIVE_INFINITY : Number(comma);
  return { min, max };
}

/**
 * The number of independent choice points a `pattern` contributes, or
 * undefined when it is outside the safe subset: at most 256 characters, no
 * alternation (an unescaped `|` — even unquantified, `^(a|a)…` is 2^n), no
 * lookarounds, atomic groups or named groups, no backreferences, no repeat
 * bound over 1000 (so `{m,}` is refused), and no quantified group that
 * contains a quantifier (`(a+)+`). `?`, `*` and `+` count one choice point;
 * `{m,n}` counts n-m; an exact `{m}` counts none. Plain anchors, literals,
 * character classes and single quantifiers are allowed, so the contract's
 * `^https://` passes. A full RE2 engine is not a dependency M25 takes.
 */
export function inputPatternChoicePoints(pattern: string): number | undefined {
  if (pattern.length === 0 || pattern.length > MAX_INPUT_PATTERN_LENGTH) {
    return undefined;
  }
  let choicePoints = 0;
  const root: PatternGroupState = { hasQuantifier: false };
  const stack: PatternGroupState[] = [root];
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === '\\') {
      const escaped = pattern.charAt(index + 1);
      // A trailing escape is invalid; \1-\9 and \k are backreferences.
      if (escaped === '' || /[1-9k]/.test(escaped)) {
        return undefined;
      }
      index += 1;
      continue;
    }
    if (inClass) {
      if (char === ']') {
        inClass = false;
      }
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    const top = stack[stack.length - 1] ?? root;
    if (char === '(') {
      const prefix = pattern.slice(index + 1, index + 3);
      // `(?:` is the only group form allowed; `?=`, `?!`, `?<`, `?>`, `(?i`
      // and friends are outside the subset.
      if (prefix.startsWith('?') && prefix !== '?:') {
        return undefined;
      }
      stack.push({ hasQuantifier: false });
      if (prefix === '?:') {
        index += 1;
      }
      continue;
    }
    if (char === ')') {
      const group = stack.pop();
      if (group === undefined || stack.length === 0) {
        return undefined;
      }
      const parent = stack[stack.length - 1] ?? root;
      parent.hasQuantifier = parent.hasQuantifier || group.hasQuantifier;
      const quantified = pattern.charAt(index + 1);
      if (quantified === '*' || quantified === '+' || quantified === '?') {
        if (group.hasQuantifier) {
          return undefined;
        }
      } else if (quantified === '{') {
        const range = repeatingRange(pattern.slice(index + 1));
        if (range !== undefined) {
          if (range.max > MAX_INPUT_QUANTIFIER_BOUND) {
            return undefined;
          }
          if (group.hasQuantifier) {
            return undefined;
          }
        }
      }
      continue;
    }
    if (char === '|') {
      // Alternation is outside the subset: each unquantified branch is still
      // an independent choice point, so `^(a|a)…` is 2^n even without a group
      // quantifier.
      return undefined;
    }
    if (char === '*' || char === '+' || char === '?') {
      top.hasQuantifier = true;
      choicePoints += 1;
      continue;
    }
    if (char === '{') {
      const range = repeatingRange(pattern.slice(index));
      if (range !== undefined) {
        if (range.max > MAX_INPUT_QUANTIFIER_BOUND) {
          return undefined;
        }
        top.hasQuantifier = true;
        choicePoints += Math.max(0, range.max - range.min);
        const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(index));
        if (match !== null) {
          index += match[0].length - 1;
        }
      }
    }
  }
  return !inClass && stack.length === 1 ? choicePoints : undefined;
}

/** True when a pattern is in the subset AND under the choice-point bound. */
export function isSafeInputPattern(pattern: string): boolean {
  const points = inputPatternChoicePoints(pattern);
  return points !== undefined && points <= MAX_INPUT_PATTERN_CHOICE_POINTS;
}

/**
 * Strict, silent YAML parsing: ANY parse error or warning (an unknown tag is a
 * warning) becomes one fixed refusal. The library's diagnostic text can quote
 * the document — an unknown tag's warning includes the offending line — so it
 * must never be printed or returned (invariant 3). `schema: 'core'` loads no
 * custom tags; `maxAliasCount` bounds an anchor bomb during `toJS()`.
 */
function parseYamlDocument(text: string, label: string): unknown {
  try {
    const document = parseYamlDoc(text, {
      schema: 'core',
      strict: true,
      logLevel: 'silent',
    });
    if (document.errors.length > 0 || document.warnings.length > 0) {
      throw offeringInvalid(['yaml'], `${label} uses unsupported YAML constructs`);
    }
    return document.toJS({ maxAliasCount: MAX_YAML_ALIASES });
  } catch (error) {
    if (error instanceof OfferingError) {
      throw error;
    }
    throw offeringInvalid(['yaml'], `${label} is not valid YAML`);
  }
}

function parseDocument(text: unknown, maxBytes: number, label: string): JsonRecord {
  if (typeof text !== 'string') {
    throw offeringInvalid(['schema'], `${label} must be text`);
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw offeringInvalid(['document_too_large'], `${label} exceeds the size limit`);
  }
  const parsed = parseYamlDocument(text, label);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw offeringInvalid(['schema'], `${label} must be a mapping`);
  }
  return parsed as JsonRecord;
}

/** `apiVersion` and `kind` first, so an unknown version is named rather than
 *  reported as a generic schema failure (contract § Versioning). */
function assertHeader(document: JsonRecord, apiVersion: string, kind: string): void {
  if (document.apiVersion !== apiVersion) {
    throw offeringInvalid(
      ['api_version'],
      `offering apiVersion must be ${apiVersion} (a v0.1 definition is refused, not read as v0.2)`,
    );
  }
  if (document.kind !== kind) {
    throw offeringInvalid(['kind'], `offering kind must be ${kind}`);
  }
}

/**
 * The contract's structural rules on the PARSED document, before the schema —
 * the shapes `validate.py` checks by hand and the vendored schema also
 * expresses. Running them here makes the named rules reachable (and refused)
 * even when the schema refuses first, so a schema refresh cannot silence them.
 */
function contractShapeRules(document: JsonRecord): OfferingRule[] {
  const rules: OfferingRule[] = [];

  const policy = asRecord(asRecord(document.openshell)?.policy);
  if (policy !== undefined && Object.keys(asRecord(policy.networkPolicies) ?? {}).length > 0) {
    rules.push('network_policies');
  }
  const filesystem = policy === undefined ? undefined : asRecord(policy.filesystem);
  if (filesystem !== undefined) {
    const readWrite = asArray(filesystem.readWrite) ?? [];
    const paths = [...(asArray(filesystem.readOnly) ?? []), ...readWrite];
    const strings = paths.filter((path): path is string => typeof path === 'string');
    if (
      strings.length !== paths.length ||
      strings.some((path) => !path.startsWith('/') || path.split('/').includes('..')) ||
      readWrite.some((path) => path === '/')
    ) {
      rules.push('policy_path');
    }
  }

  const configuration = asRecord(document.configuration);
  const defaults = asRecord(configuration?.defaults);
  if (defaults !== undefined) {
    const hosts = asArray(defaults.allowedHosts) ?? [];
    if (hosts.some((host) => !isOfferingAllowedHost(host))) {
      rules.push('allowed_hosts');
    }
  }

  const connections = asArray(configuration?.connections);
  if (connections !== undefined) {
    let models = 0;
    for (const raw of connections) {
      const connection = asRecord(raw);
      if (connection === undefined) {
        continue;
      }
      const hasBinding = typeof connection.bindingRef === 'string';
      if (connection.source === 'organization' && !hasBinding) {
        rules.push('connection_binding_ref');
      }
      if (connection.source === 'user' && connection.bindingRef !== undefined) {
        rules.push('connection_binding_ref');
      }
      if (connection.kind === 'model') {
        models += 1;
        if (connection.source !== 'organization' || connection.required !== true || !hasBinding) {
          rules.push('model_connection');
        }
      }
    }
    if (models !== 1) {
      rules.push('model_connection');
    }
  }

  return rules;
}

function defaultWithinLimit(value: string | string[], limit: number): boolean {
  if (typeof value === 'string') {
    return value.length <= limit;
  }
  return value.length <= MAX_INPUT_DEFAULT_ITEMS && value.every((item) => item.length <= limit);
}

function defaultLength(value: string | string[]): number {
  return typeof value === 'string'
    ? value.length
    : value.reduce((sum, item) => sum + item.length, 0);
}

/** The task-input schema's regex surface: the restricted subset admits only
 *  `pattern` (and `items.pattern`) plus `format: uri`, which ajv-formats owns.
 *  A pattern outside the safe subset, over the choice-point bound, or with a
 *  default that would exceed the pattern-matching work budget is refused
 *  before any compile or match. A pattern with choice points may only be
 *  matched against a short default (256 chars); the summed
 *  `2^choicePoints x length` work over the whole inputSchema is capped too,
 *  so validating one document is provably bounded. */
function inputSchemaPatternRules(inputSchema: OfferingInputSchema): OfferingRule[] {
  const rules: OfferingRule[] = [];
  let work = 0;
  if ('patternProperties' in inputSchema) {
    rules.push('unsafe_pattern');
  }

  // The choice points of a safe pattern; undefined after reporting an unsafe
  // one, so the caller skips that pattern's default checks.
  const checkPattern = (pattern: string | undefined): number | undefined => {
    if (pattern === undefined) {
      return 0;
    }
    const points = inputPatternChoicePoints(pattern);
    if (points === undefined || points > MAX_INPUT_PATTERN_CHOICE_POINTS) {
      rules.push('unsafe_pattern');
      return undefined;
    }
    return points;
  };

  for (const property of Object.values(inputSchema.properties)) {
    if (property.format !== undefined && property.format !== 'uri') {
      rules.push('unsafe_pattern');
    }
    const propertyPoints = checkPattern(property.pattern);
    const items = property.items;
    if (items !== undefined && items.format !== undefined && items.format !== 'uri') {
      rules.push('unsafe_pattern');
    }
    const itemPoints = checkPattern(items?.pattern);

    if (property.default === undefined) {
      continue;
    }
    // Only the pattern that applies to the default's JSON type can run.
    const points = property.type === 'string' ? propertyPoints : itemPoints;
    if (points === undefined) {
      continue;
    }
    const limit = points > 0 ? MAX_INPUT_PATTERN_DEFAULT_LENGTH : MAX_INPUT_DEFAULT_LENGTH;
    if (!defaultWithinLimit(property.default, limit)) {
      rules.push('input_schema_default');
      continue;
    }
    if (points > 0) {
      // Worst case: 2^choicePoints backtracking paths over the value.
      work += 2 ** points * defaultLength(property.default);
      if (work > MAX_INPUT_SCHEMA_MATCH_WORK) {
        rules.push('input_schema_default');
      }
    }
  }

  return [...new Set(rules)];
}

function inputSchemaRules(inputSchema: OfferingInputSchema): OfferingRule[] {
  const patternRules = inputSchemaPatternRules(inputSchema);
  if (patternRules.length > 0) {
    // Never compile or match a refused pattern/default combination.
    return patternRules;
  }

  const rules: OfferingRule[] = [];
  // A throwaway instance: the embedded schemas are new objects every request,
  // and compiling them on the shared schema Ajv would grow its identity-keyed
  // compile cache without bound (round-3 gate finding).
  const ajv = createOfferingValidatorAjv();
  // The vendored schema checks the restricted subset structurally; compiling
  // the embedded schema additionally catches an invalid `pattern` expression
  // (validate.py: Draft202012Validator.check_schema).
  try {
    const inputSchemaObject = inputSchema as unknown as AnySchemaObject;
    ajv.compile(inputSchemaObject);
  } catch {
    return ['input_schema'];
  }

  for (const key of inputSchema.required) {
    if (!Object.hasOwn(inputSchema.properties, key)) {
      rules.push('input_schema_required');
    }
  }
  for (const property of Object.values(inputSchema.properties)) {
    if (property.default === undefined) {
      continue;
    }
    const propertySchema = property as unknown as AnySchemaObject;
    let valid: boolean;
    try {
      const validateProperty = ajv.compile(propertySchema);
      valid = validateProperty(property.default) === true;
    } catch {
      rules.push('input_schema');
      continue;
    }
    if (!valid) {
      rules.push('input_schema_default');
    }
  }
  return rules;
}

/** The rules the schema cannot express on an already-validated document:
 *  reference identity, unique connection/skill ids, a primary interface the
 *  list supports, and the task-input schema. */
function crossFieldRules(offering: Offering, expected?: OfferingIdentity): OfferingRule[] {
  const rules: OfferingRule[] = [];

  if (expected !== undefined) {
    if (offering.metadata.id !== expected.id) {
      rules.push('id_mismatch');
    }
    if (offering.release.version !== expected.version) {
      rules.push('version_mismatch');
    }
  }

  const connections = offering.configuration.connections;
  if (new Set(connections.map((connection) => connection.id)).size !== connections.length) {
    rules.push('connection_id_duplicate');
  }

  const skills = offering.contents.skills;
  if (new Set(skills.map((skill) => skill.id)).size !== skills.length) {
    rules.push('skill_id_duplicate');
  }

  const iface = offering.runtime.interface;
  if (!iface.supported.includes(iface.primary)) {
    rules.push('interface_primary');
  }

  const filesystem = offering.openshell.policy.filesystem;
  const paths = [...filesystem.readOnly, ...filesystem.readWrite];
  if (paths.length > MAX_POLICY_PATHS) {
    rules.push('policy_path_count');
  }
  if (new Set(paths).size !== paths.length) {
    rules.push('policy_path_duplicate');
  }

  rules.push(...inputSchemaRules(offering.configuration.inputSchema));
  return rules;
}

/** Validate one AgentOffering document. `expected` is the catalogue entry's
 *  identity when the caller has one (contract § Discovery: metadata.id and
 *  release.version must match the reference). */
export function validateOfferingDocument(
  text: string,
  options: OfferingValidationOptions,
): Offering {
  const document = parseDocument(text, options.maxBytes, 'offering document');
  assertHeader(document, OFFERING_API_VERSION, OFFERING_KIND);
  const shapeRules = contractShapeRules(document);
  const { validate } = loadOfferingSchemas();
  if (!validate.agent(document)) {
    throw offeringInvalid([...shapeRules, 'schema']);
  }
  // The vendored schema has validated every field; this cast is the one
  // checked boundary between untyped YAML and the typed contract.
  const offering = document as unknown as Offering;
  const rules = [...shapeRules, ...crossFieldRules(offering, options.expected)];
  if (rules.length > 0) {
    throw offeringInvalid(rules);
  }
  return offering;
}

/** Validate an AgentCatalog. Production consumers never read `mode: example`
 *  (contract § Discovery); the console has no test-only opt-in. */
export function validateCatalogDocument(
  text: string,
  options: { maxBytes: number },
): OfferingCatalog {
  const document = parseDocument(text, options.maxBytes, 'offering catalogue');
  assertHeader(document, OFFERING_API_VERSION, OFFERING_CATALOG_KIND);
  const { validate } = loadOfferingSchemas();
  if (!validate.catalog(document)) {
    throw offeringInvalid(['schema']);
  }
  const catalog = document as unknown as OfferingCatalog;
  const rules: OfferingRule[] = [];
  if (catalog.mode === 'example') {
    rules.push('catalog_mode_example');
  }
  if (new Set(catalog.offerings.map((entry) => entry.id)).size !== catalog.offerings.length) {
    rules.push('catalog_id_duplicate');
  }
  if (rules.length > 0) {
    throw offeringInvalid(rules);
  }
  return catalog;
}

/** Every requirement this deployment cannot serve, named as the contract's
 *  dotted path plus the (enum-constrained) value — never a substitute. */
export function unsupportedOfferingRequirements(
  offering: Offering,
  supported: SupportedOfferingRequirements,
): UnsupportedOfferingRequirement[] {
  const missing: UnsupportedOfferingRequirement[] = [];
  if (!supported.harnesses.includes(offering.runtime.harness)) {
    missing.push({ requirement: 'runtime.harness', value: offering.runtime.harness });
  }
  for (const iface of offering.runtime.interface.supported) {
    if (!supported.interfaces.includes(iface)) {
      missing.push({ requirement: 'runtime.interface.supported', value: iface });
    }
  }
  return missing;
}

/** Throw `offering_unsupported` naming every missing requirement. */
export function validateSupportedRequirements(
  offering: Offering,
  supported: SupportedOfferingRequirements,
): void {
  const missing = unsupportedOfferingRequirements(offering, supported);
  if (missing.length === 0) {
    return;
  }
  const detail = missing.map((item) => `${item.requirement}: ${item.value}`).join(', ');
  const first = missing[0];
  throw new OfferingError('offering_unsupported', `unsupported offering requirement ${detail}`, {
    requirement: first?.requirement,
    value: first?.value,
  });
}
