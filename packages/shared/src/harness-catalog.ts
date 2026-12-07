// Admin-curated harness catalog wire shapes (#90, 10.1; ADR-010 amendment
// 2026-11-04): the `harnesses` row as the API emits it, the create/update
// request bodies, the invariant-5 image-pin rule, the profile-template guard
// (invariant 3) and the frontend path builders. Change
// `apps/backend/src/db/migrations/008-harness-catalog.sql` (and the additive
// `022-harness-interfaces.sql` for the session-layer columns), this module and
// the harness route sections of `docs/architecture/api.md` together. Migration
// `022` adds `interfaces`, `session_command` and `session_resume` — additive
// columns with terminal-only defaults, so a rollback leaves three inert
// columns and a pre-#354 row reads as a terminal-only harness.
//
// The key set is fixed (`Harness`); admin CRUD curates them, it never
// introduces a key outside the union — a new key needs a `HARNESS_CLI`
// word, a `HARNESS_BINARIES` list and a network baseline (#378 supplies
// all three for hmbox).
//
// No credential value ever passes through this module: the profile template
// is validated field-by-field against an allow-list, and `envVars`/`value`
// are not among the allowed fields (the credential request's `envVar` drives
// the generated profile, the relay supplies the value).
import type { Harness } from './index.js';
// #354 — the interface vocabulary, the token shape and #351's lower-half
// predicate live in `sessions.ts` (D-B owns that file). Direct module import:
// `sessions.ts` imports nothing, so there is no cycle; never the barrel.
import {
  type HarnessInterface,
  isChatDeclared,
  SESSION_COMMAND_TOKEN_PATTERN,
} from './sessions.js';

/** One harness catalog row as the API emits it (GET /api/harnesses and the
 *  admin list). Dates are ISO-8601 strings. `profileTemplate` is a partial
 *  ProfileInit (see `HarnessProfileTemplate`), never a credential value. */
export interface HarnessCatalogEntry {
  key: Harness;
  displayName: string | null;
  image: string; // the full `name:tag@sha256:<digest>` pin (invariant 5)
  tag: string | null; // metadata parsed from the pin
  digest: string | null; // metadata parsed from the pin
  defaultCommand: string[]; // empty = the shared HARNESS_CLI fallback
  cpu: string; // the limit the inline create spec composes
  memory: string;
  volumeSize: string | null; // only the global chart value exists today (#94)
  enabled: boolean;
  // Admin-only: the admin list carries it, the enabled-only read used by the
  // create modal omits it (no secret in it, but the modal never needs it and
  // the any-session read stays the catalog's public surface).
  profileTemplate?: HarnessProfileTemplate | null;
  // #113 — the exposed-service pair: `exposedPort` is the loopback port the
  // sandbox serves, `serviceName` the endpoint name within the sandbox (part
  // of the service host). `isExposureDeclared` is the one predicate that
  // decides whether a row serves a web UI.
  exposedPort: number | null;
  serviceName: string | null;
  // #354 — declared interfaces; `web` is accepted and unused in M23.
  interfaces: HarnessInterface[];
  // #354 — the session-host argv (JSON-encoded into the sandbox env); empty
  // for a terminal-only row.
  sessionCommand: string[];
  // #354 — the host may resume a harness session (`session/load`, S19).
  sessionResume: boolean;
  // #381 — the memory directory (home-relative), one per harness. `null` = no
  // versioned memory repository. Only hmbox ships one today (`.hermes`).
  // Optional in the type so a pre-#381 fixture/consumer that never sets it
  // keeps compiling; `toHarnessCatalogEntry` always emits it.
  memoryDir?: string | null;
  // Admin-only provenance (#194): like `profileTemplate`, the admin list
  // carries it and the any-session read omits it; null = never edited in
  // the console (a boot-seeded row, or one re-created by the seed).
  updatedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The invariant-5 pin: a registry-qualified reference pinned by digest —
 *  `<registry>[/<port>]/<repository>:<tag>@sha256:<64 hex>`, e.g.
 *  `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:2.1.303-4@sha256:<hex>`.
 *  A bare tag, a registry-less name or a digest-less reference is not a
 *  pin; the admin write path enforces this form. */
export const HARNESS_IMAGE_PATTERN =
  /^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._/-]+:[a-z0-9._-]+@sha256:[0-9a-f]{64}$/;

const IMAGE_PIN_PARTS =
  /^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9._/-]+:([a-z0-9._-]+)@sha256:([0-9a-f]{64})$/;

/** Splits a validated pin into its `tag` and `digest` metadata. `undefined`
 *  for a string that is not a pin (callers validate with
 *  `HARNESS_IMAGE_PATTERN` first). */
export function parseImagePin(image: string): { tag: string; digest: string } | undefined {
  const match = IMAGE_PIN_PARTS.exec(image);
  const tag = match?.[1];
  const digest = match?.[2];
  if (tag === undefined || digest === undefined) {
    return undefined;
  }
  return { tag, digest };
}

// Bounds the API enforces (the DB columns are unbounded text except the
// CHECKed ones). The display-name bound equals `NAME_MAX_LENGTH`
// (./index.ts) — redeclared here so this module carries no runtime import
// from the barrel it is re-exported by (no circular evaluation).
export const HARNESS_DISPLAY_NAME_MAX_LENGTH = 63;
// #322 — the service name becomes the gateway routing label
// (`<workspace>--<sandbox>--<name>`): the OpenShell 0.1.10 gateway rejects
// a sandbox routing service name longer than 19 characters
// (`[invalid_config] service must be at most 19 characters for sandbox
// service routing`, verified live 2026-12-01). The console must not accept
// a value the gateway will refuse at the agent's first start.
export const HARNESS_SERVICE_NAME_MAX_LENGTH = 19;

// #113/#322 — the service name becomes part of the exposed service's host
// (`<workspace>--<sandbox>--<name>`, S12 § Exposure URL shape), so the
// console accepts only a lowercase DNS label: lowercase alphanumerics with
// interior hyphens, at most 19 characters. The gateway grammar is now
// verified (0.1.10 probe, #322): lowercase DNS label, same character rule,
// 19-character cap with sandbox service routing; the console rule is the
// intersection and may only ever tighten.
export const HARNESS_SERVICE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,17}[a-z0-9])?$/;

/** #113 — one shared predicate behind every exposure decision: the agent
 *  page's "Open app" path, the create composer's inline spec and the proxy's
 *  catalog gate. A row with a null/absent pair or a service name outside the
 *  host grammar declares no exposure (a legacy bad row degrades to "no
 *  app", never to a broken request). */
export function isExposureDeclared(
  row: Pick<HarnessCatalogEntry, 'exposedPort' | 'serviceName'>,
): boolean {
  return (
    row.exposedPort !== null &&
    row.exposedPort !== undefined &&
    row.serviceName !== null &&
    row.serviceName !== undefined &&
    HARNESS_SERVICE_NAME_PATTERN.test(row.serviceName)
  );
}
/** A bare lowercase CLI word — the `HARNESS_CLI` value shape
 *  (`apps/backend/src/term/bootstrap.ts:90`, `HARNESS_CLI_PATTERN`). */
export const HARNESS_DEFAULT_COMMAND_PATTERN = /^[a-z]+$/;
export const HARNESS_DEFAULT_COMMAND_MAX = 16;

// #354 — `session_command` bounds (the DB columns are unbounded text[]). The
// token SHAPE is #351's `SESSION_COMMAND_TOKEN_PATTERN` (`sessions.ts`): a
// bare word, or a flag with an optional value (`-x`, `--model`,
// `--flag=value`); `HARNESS_DEFAULT_COMMAND_PATTERN` is deliberately not
// reused — it forbids the flags a harness needs.
export const SESSION_COMMAND_MAX_TOKENS = 8;
export const SESSION_COMMAND_TOKEN_MAX_BYTES = 64;
export const SESSION_COMMAND_MAX_BYTES = 256;

/** A non-empty argv of at most 8 shell-free tokens (64 B each, 256 B total). */
export function isValidSessionCommand(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SESSION_COMMAND_MAX_TOKENS) {
    return false;
  }
  const encoder = new TextEncoder();
  let total = 0;
  for (const token of value) {
    if (typeof token !== 'string' || !SESSION_COMMAND_TOKEN_PATTERN.test(token)) {
      return false;
    }
    const bytes = encoder.encode(token).length;
    if (bytes > SESSION_COMMAND_TOKEN_MAX_BYTES) {
      return false;
    }
    total += bytes;
  }
  return total <= SESSION_COMMAND_MAX_BYTES;
}

/** #354 — the bounds-complete catalog predicate. #351's `isChatDeclared`
 *  supplies interface + token-shape; the numeric bounds live here because
 *  `sessions.ts` is #351's file (D-B). Every downstream decision reads this
 *  one predicate. */
export function isChatCatalogDeclared(
  row: Pick<HarnessCatalogEntry, 'interfaces' | 'sessionCommand'>,
): boolean {
  return isChatDeclared(row) && isValidSessionCommand(row.sessionCommand);
}
/** Kubernetes CPU limit: whole cores or millicores (`2`, `500m`). */
export const HARNESS_CPU_PATTERN = /^[1-9][0-9]*m?$/;
/** The PVC size pattern (Mi/Gi/Ti), moved here from
 *  `apps/backend/src/agents/volumes.ts:29` so the frontend edit modal and
 *  the catalog validator share one definition. */
export const HARNESS_VOLUME_SIZE_PATTERN = /^[1-9][0-9]*(Mi|Gi|Ti)$/;
/** Serialized profile-template bound (the free-text field family of
 *  `AGENT_ENV_BYTES_MAX`, `agent-config.ts:43`). */
export const HARNESS_PROFILE_TEMPLATE_MAX_BYTES = 16_384;
/** Description bound, equal to `AGENT_DESCRIPTION_MAX_LENGTH`. */
export const HARNESS_PROFILE_DESCRIPTION_MAX_LENGTH = 500;
/** Bound for the template's short free-text fields (auth style, header name,
 *  protocol, binary paths, ...). */
export const HARNESS_PROFILE_TEXT_MAX_LENGTH = 256;
/** Bound for the pin's `tag` metadata (a tag string; the digest has its own
 *  shape below). Deliberately not the display-name bound. */
export const HARNESS_PIN_METADATA_MAX_LENGTH = 128;
/** The `digest` metadata column: the bare 64-hex digest the pin carries
 *  (`parseImagePin` strips the `sha256:` prefix). */
export const HARNESS_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

// The gateway profile string spellings, mirrored from the committed
// `infra/openshell/profiles/*.yaml` and `ops/profiles.ts:72-101` maps.
export const HARNESS_PROFILE_CATEGORIES = [
  'unspecified',
  'other',
  'inference',
  'agent',
  'source_control',
  'messaging',
  'data',
  'knowledge',
] as const;
export type HarnessProfileCategory = (typeof HARNESS_PROFILE_CATEGORIES)[number];

export const HARNESS_PROFILE_ACCESS = ['unspecified', 'read-only', 'read-write', 'full'] as const;
export type HarnessProfileAccess = (typeof HARNESS_PROFILE_ACCESS)[number];

export const HARNESS_PROFILE_ENFORCEMENT = ['unspecified', 'enforce', 'audit'] as const;
export type HarnessProfileEnforcement = (typeof HARNESS_PROFILE_ENFORCEMENT)[number];

export const HARNESS_PROFILE_TLS = ['unspecified', 'skip', 'terminate', 'passthrough'] as const;
export type HarnessProfileTls = (typeof HARNESS_PROFILE_TLS)[number];

/** One template credential entry — an ATTRIBUTE donor. `envVars` is not
 *  templateable: the credential request's `envVar` drives the final entry
 *  (9.4), and admitting the name here would let a template pick a var the
 *  provider does not carry. */
export interface HarnessProfileTemplateCredential {
  name?: string;
  description?: string;
  required?: boolean;
  authStyle?: string;
  headerName?: string;
  queryParam?: string;
  pathTemplate?: string;
}

/** One template endpoint — an ATTRIBUTE donor. `host` is not templateable:
 *  the credential request's `hosts` drive the endpoint list (9.4). */
export interface HarnessProfileTemplateEndpoint {
  port?: number;
  protocol?: string;
  access?: HarnessProfileAccess;
  enforcement?: HarnessProfileEnforcement;
  tls?: HarnessProfileTls;
  path?: string;
  allowUninspectedCredentials?: boolean;
}

export interface HarnessProfileTemplateBinary {
  path: string;
}

/** A partial, JSON-safe provider-profile base for one harness (the
 *  `ProfileInit` field set minus the request-driven parts, minus the
 *  generated `id`). `null` in a catalog row = the generated profile is used
 *  unchanged. */
export interface HarnessProfileTemplate {
  displayName?: string;
  description?: string;
  category?: HarnessProfileCategory;
  credentials?: HarnessProfileTemplateCredential[];
  endpoints?: HarnessProfileTemplateEndpoint[];
  binaries?: HarnessProfileTemplateBinary[];
  inferenceCapable?: boolean;
  discovery?: { credentials: string[] };
}

export interface CreateHarnessRequest {
  key: Harness;
  displayName?: string | null;
  image: string;
  tag?: string | null;
  digest?: string | null;
  defaultCommand?: string[];
  cpu: string;
  memory: string;
  volumeSize?: string | null;
  enabled?: boolean;
  profileTemplate?: HarnessProfileTemplate | null;
  exposedPort?: number | null;
  serviceName?: string | null;
  // #354 — the session-layer declaration (optional; the SQL defaults are
  // `['terminal']`, `[]`, `false`).
  interfaces?: HarnessInterface[];
  sessionCommand?: string[];
  sessionResume?: boolean;
  // #381 — home-relative; `null` = no repository.
  memoryDir?: string | null;
}

/** Every editable field optional (`key` is immutable and lives in the path);
 *  the route rejects an empty patch. */
export interface UpdateHarnessRequest {
  displayName?: string | null;
  image?: string;
  tag?: string | null;
  digest?: string | null;
  defaultCommand?: string[];
  cpu?: string;
  memory?: string;
  volumeSize?: string | null;
  enabled?: boolean;
  profileTemplate?: HarnessProfileTemplate | null;
  exposedPort?: number | null;
  serviceName?: string | null;
  interfaces?: HarnessInterface[];
  sessionCommand?: string[];
  sessionResume?: boolean;
  memoryDir?: string | null;
}

export type ProfileTemplateParseResult =
  | { ok: true; value: HarnessProfileTemplate }
  | { ok: false; message: string };

const TEMPLATE_CREDENTIALS_MAX = 8;
const TEMPLATE_ENDPOINTS_MAX = 100;
const TEMPLATE_BINARIES_MAX = 32;
const TEMPLATE_DISCOVERY_CREDENTIALS_MAX = 8;

const TEMPLATE_ROOT_KEYS = [
  'displayName',
  'description',
  'category',
  'credentials',
  'endpoints',
  'binaries',
  'inferenceCapable',
  'discovery',
] as const;
// Deliberately excludes `envVars` (the request's env var drives the entry)
// and anything value-shaped (`value`, `secret`, ...) — invariant 3.
const TEMPLATE_CREDENTIAL_KEYS = [
  'name',
  'description',
  'required',
  'authStyle',
  'headerName',
  'queryParam',
  'pathTemplate',
] as const;
// The string-valued credential fields (all `string | undefined` on the
// template shape, so one loop can write them); `required` is handled apart.
const TEMPLATE_CREDENTIAL_TEXT_KEYS = [
  'name',
  'description',
  'authStyle',
  'headerName',
  'queryParam',
  'pathTemplate',
] as const;
// Deliberately excludes `host` (the request's hosts drive the endpoints).
const TEMPLATE_ENDPOINT_KEYS = [
  'port',
  'protocol',
  'access',
  'enforcement',
  'tls',
  'path',
  'allowUninspectedCredentials',
] as const;
const TEMPLATE_BINARY_KEYS = ['path'] as const;
const TEMPLATE_DISCOVERY_KEYS = ['credentials'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Control-char predicate shared by the backend validators and the SPA
 *  mirrors: C0 + DEL, no regex (Biome's `noControlCharactersInRegex` bans
 *  control-char regexes). The presence parser has its own deliberately
 *  stricter C0+C1 variant (`apps/backend/src/agents/presence/parser.ts`). */
export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isBoundedText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= max && !hasControlChar(value)
  );
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** First disallowed key, as a dotted/indexed path, or undefined when every
 *  key is allowed (the `ops/profiles.ts:120-126` fail-closed rule, camelCase
 *  wire spelling). */
function unknownKey(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): string | undefined {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return path === '' ? key : `${path}.${key}`;
    }
  }
  return undefined;
}

function fail(message: string): ProfileTemplateParseResult {
  return { ok: false, message };
}

/**
 * Validates a stored/edited profile template against the templateable subset
 * of the gateway `ProfileInit` field set (`gateway/client.ts:446-487`): plain
 * object, known keys only at every level, bounded strings without control
 * characters, known enum spellings. Messages name the field path — never a
 * value or a value prefix (invariant 3).
 */
export function parseProfileTemplate(value: unknown): ProfileTemplateParseResult {
  if (!isPlainObject(value)) {
    return fail('profileTemplate must be a JSON object');
  }
  if (JSON.stringify(value).length > HARNESS_PROFILE_TEMPLATE_MAX_BYTES) {
    return fail(
      `profileTemplate must serialize to at most ${HARNESS_PROFILE_TEMPLATE_MAX_BYTES} characters`,
    );
  }
  const badRoot = unknownKey(value, TEMPLATE_ROOT_KEYS, '');
  if (badRoot !== undefined) {
    return fail(`profileTemplate.${badRoot} is not a valid profile field`);
  }

  const template: HarnessProfileTemplate = {};

  if (value.displayName !== undefined) {
    if (!isBoundedText(value.displayName, HARNESS_DISPLAY_NAME_MAX_LENGTH)) {
      return fail(
        `profileTemplate.displayName must be 1-${HARNESS_DISPLAY_NAME_MAX_LENGTH} characters without control characters`,
      );
    }
    template.displayName = value.displayName;
  }
  if (value.description !== undefined) {
    if (!isBoundedText(value.description, HARNESS_PROFILE_DESCRIPTION_MAX_LENGTH)) {
      return fail(
        `profileTemplate.description must be 1-${HARNESS_PROFILE_DESCRIPTION_MAX_LENGTH} characters without control characters`,
      );
    }
    template.description = value.description;
  }
  if (value.category !== undefined) {
    if (!isOneOf(value.category, HARNESS_PROFILE_CATEGORIES)) {
      return fail(
        `profileTemplate.category must be one of: ${HARNESS_PROFILE_CATEGORIES.join(', ')}`,
      );
    }
    template.category = value.category;
  }
  if (value.inferenceCapable !== undefined) {
    if (typeof value.inferenceCapable !== 'boolean') {
      return fail('profileTemplate.inferenceCapable must be true or false');
    }
    template.inferenceCapable = value.inferenceCapable;
  }

  if (value.credentials !== undefined) {
    if (!Array.isArray(value.credentials) || value.credentials.length > TEMPLATE_CREDENTIALS_MAX) {
      return fail(
        `profileTemplate.credentials must be an array of at most ${TEMPLATE_CREDENTIALS_MAX} entries`,
      );
    }
    const credentials: HarnessProfileTemplateCredential[] = [];
    for (let i = 0; i < value.credentials.length; i += 1) {
      const entry: unknown = value.credentials[i];
      const path = `profileTemplate.credentials[${i}]`;
      if (!isPlainObject(entry)) {
        return fail(`${path} must be an object`);
      }
      const bad = unknownKey(entry, TEMPLATE_CREDENTIAL_KEYS, path);
      if (bad !== undefined) {
        return fail(`${bad} is not a valid profile credential field`);
      }
      const credential: HarnessProfileTemplateCredential = {};
      if (entry.required !== undefined) {
        if (typeof entry.required !== 'boolean') {
          return fail(`${path}.required must be true or false`);
        }
        credential.required = entry.required;
      }
      for (const key of TEMPLATE_CREDENTIAL_TEXT_KEYS) {
        const field: unknown = entry[key];
        if (field === undefined) {
          continue;
        }
        if (!isBoundedText(field, HARNESS_PROFILE_TEXT_MAX_LENGTH)) {
          return fail(
            `${path}.${key} must be 1-${HARNESS_PROFILE_TEXT_MAX_LENGTH} characters without control characters`,
          );
        }
        credential[key] = field;
      }
      credentials.push(credential);
    }
    template.credentials = credentials;
  }

  if (value.endpoints !== undefined) {
    if (!Array.isArray(value.endpoints) || value.endpoints.length > TEMPLATE_ENDPOINTS_MAX) {
      return fail(
        `profileTemplate.endpoints must be an array of at most ${TEMPLATE_ENDPOINTS_MAX} entries`,
      );
    }
    const endpoints: HarnessProfileTemplateEndpoint[] = [];
    for (let i = 0; i < value.endpoints.length; i += 1) {
      const entry: unknown = value.endpoints[i];
      const path = `profileTemplate.endpoints[${i}]`;
      if (!isPlainObject(entry)) {
        return fail(`${path} must be an object`);
      }
      const bad = unknownKey(entry, TEMPLATE_ENDPOINT_KEYS, path);
      if (bad !== undefined) {
        return fail(`${bad} is not a valid profile endpoint field`);
      }
      const endpoint: HarnessProfileTemplateEndpoint = {};
      if (entry.port !== undefined) {
        if (
          typeof entry.port !== 'number' ||
          !Number.isInteger(entry.port) ||
          entry.port < 1 ||
          entry.port > 65535
        ) {
          return fail(`${path}.port must be an integer between 1 and 65535`);
        }
        endpoint.port = entry.port;
      }
      if (entry.access !== undefined) {
        if (!isOneOf(entry.access, HARNESS_PROFILE_ACCESS)) {
          return fail(`${path}.access must be one of: ${HARNESS_PROFILE_ACCESS.join(', ')}`);
        }
        endpoint.access = entry.access;
      }
      if (entry.enforcement !== undefined) {
        if (!isOneOf(entry.enforcement, HARNESS_PROFILE_ENFORCEMENT)) {
          return fail(
            `${path}.enforcement must be one of: ${HARNESS_PROFILE_ENFORCEMENT.join(', ')}`,
          );
        }
        endpoint.enforcement = entry.enforcement;
      }
      if (entry.tls !== undefined) {
        if (!isOneOf(entry.tls, HARNESS_PROFILE_TLS)) {
          return fail(`${path}.tls must be one of: ${HARNESS_PROFILE_TLS.join(', ')}`);
        }
        endpoint.tls = entry.tls;
      }
      if (entry.allowUninspectedCredentials !== undefined) {
        if (typeof entry.allowUninspectedCredentials !== 'boolean') {
          return fail(`${path}.allowUninspectedCredentials must be true or false`);
        }
        endpoint.allowUninspectedCredentials = entry.allowUninspectedCredentials;
      }
      for (const key of ['protocol', 'path'] as const) {
        const field: unknown = entry[key];
        if (field === undefined) {
          continue;
        }
        if (!isBoundedText(field, HARNESS_PROFILE_TEXT_MAX_LENGTH)) {
          return fail(
            `${path}.${key} must be 1-${HARNESS_PROFILE_TEXT_MAX_LENGTH} characters without control characters`,
          );
        }
        endpoint[key] = field;
      }
      endpoints.push(endpoint);
    }
    template.endpoints = endpoints;
  }

  if (value.binaries !== undefined) {
    if (!Array.isArray(value.binaries) || value.binaries.length > TEMPLATE_BINARIES_MAX) {
      return fail(
        `profileTemplate.binaries must be an array of at most ${TEMPLATE_BINARIES_MAX} entries`,
      );
    }
    const binaries: HarnessProfileTemplateBinary[] = [];
    for (let i = 0; i < value.binaries.length; i += 1) {
      const entry: unknown = value.binaries[i];
      const path = `profileTemplate.binaries[${i}]`;
      if (!isPlainObject(entry)) {
        return fail(`${path} must be an object`);
      }
      const bad = unknownKey(entry, TEMPLATE_BINARY_KEYS, path);
      if (bad !== undefined) {
        return fail(`${bad} is not a valid profile binary field`);
      }
      if (!isBoundedText(entry.path, HARNESS_PROFILE_TEXT_MAX_LENGTH)) {
        return fail(
          `${path}.path must be 1-${HARNESS_PROFILE_TEXT_MAX_LENGTH} characters without control characters`,
        );
      }
      binaries.push({ path: entry.path });
    }
    template.binaries = binaries;
  }

  if (value.discovery !== undefined) {
    if (!isPlainObject(value.discovery)) {
      return fail('profileTemplate.discovery must be an object');
    }
    const bad = unknownKey(value.discovery, TEMPLATE_DISCOVERY_KEYS, 'profileTemplate.discovery');
    if (bad !== undefined) {
      return fail(`${bad} is not a valid profile discovery field`);
    }
    const names = value.discovery.credentials;
    if (names !== undefined) {
      if (!Array.isArray(names) || names.length > TEMPLATE_DISCOVERY_CREDENTIALS_MAX) {
        return fail(
          `profileTemplate.discovery.credentials must be an array of at most ${TEMPLATE_DISCOVERY_CREDENTIALS_MAX} names`,
        );
      }
      const credentials: string[] = [];
      for (let i = 0; i < names.length; i += 1) {
        const name: unknown = names[i];
        if (!isBoundedText(name, HARNESS_PROFILE_TEXT_MAX_LENGTH)) {
          return fail(
            `profileTemplate.discovery.credentials[${i}] must be 1-${HARNESS_PROFILE_TEXT_MAX_LENGTH} characters without control characters`,
          );
        }
        credentials.push(name);
      }
      template.discovery = { credentials };
    } else {
      template.discovery = { credentials: [] };
    }
  }

  return { ok: true, value: template };
}

/** `GET` route returning the enabled harness catalog (the create modal's read). */
export function harnessesPath(): string {
  return '/api/harnesses';
}

/** `GET` (all rows) and `POST` (one row) admin route. */
export function adminHarnessesPath(): string {
  return '/api/admin/harnesses';
}

/** `PUT`/`DELETE` admin route for one harness key. */
export function adminHarnessPath(key: string): string {
  return `/api/admin/harnesses/${encodeURIComponent(key)}`;
}
