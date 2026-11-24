import { isDeepStrictEqual } from 'node:util';

import {
  type GatewayClient,
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type ProfileBinaryInit,
  type ProfileCredentialInit,
  type ProfileEndpointInit,
  type ProfileInit,
  type ProfileLive,
  ProviderProfileCategory,
} from '../gateway/client.js';

/**
 * #118 (dev-install ops CLI) — pure converter from the CLI YAML profile
 * shape (the shape in `infra/openshell/profiles/*.yaml`, mirroring the
 * OpenShell CLI's own `profile.rs:983 to_proto` / `:1640 endpoint_to_proto`)
 * to the gateway SDK's raw `ProviderProfile` init shape (`ProfileInit`,
 * `../gateway/client.ts`). No SDK runtime import here — the enum VALUES
 * used below are re-exported from `../gateway/client.js`, the sole runtime
 * SDK import point (ADR-006, invariant 3).
 *
 * Fail closed (#118 contract): an unrecognized key at ANY level — the
 * profile root, a credential, an endpoint — throws
 * `Error("unknown profile key: <path>")` before anything is sent to the
 * gateway. An unrecognized enum string (category/access/enforcement/tls)
 * fails the same way, with its own message.
 */

const ROOT_KEYS = [
  'id',
  'display_name',
  'description',
  'category',
  'credentials',
  'discovery',
  'endpoints',
  'binaries',
  'inference_capable',
] as const;

const CREDENTIAL_KEYS = [
  'name',
  'description',
  'env_vars',
  'required',
  'auth_style',
  'header_name',
  'query_param',
  'path_template',
] as const;

const DISCOVERY_KEYS = ['credentials'] as const;

const ENDPOINT_KEYS = [
  'host',
  'port',
  'path',
  'protocol',
  'access',
  'enforcement',
  'tls',
  'allow_uninspected_credentials',
] as const;

// profile.rs's own category/access/enforcement/tls string spellings
// (snake_case for category, hyphenated for the NetworkAccessPreset shorthand
// — matching the captured `gateway/profiles/*.yaml` fixtures exactly:
// `category: source_control`, `access: read-write`, `enforcement: enforce`).
export const PROFILE_CATEGORY_MAP: Record<string, ProviderProfileCategory> = {
  unspecified: ProviderProfileCategory.UNSPECIFIED,
  other: ProviderProfileCategory.OTHER,
  inference: ProviderProfileCategory.INFERENCE,
  agent: ProviderProfileCategory.AGENT,
  source_control: ProviderProfileCategory.SOURCE_CONTROL,
  messaging: ProviderProfileCategory.MESSAGING,
  data: ProviderProfileCategory.DATA,
  knowledge: ProviderProfileCategory.KNOWLEDGE,
};

export const PROFILE_ACCESS_MAP: Record<string, NetworkAccessPreset> = {
  unspecified: NetworkAccessPreset.UNSPECIFIED,
  'read-only': NetworkAccessPreset.READ_ONLY,
  'read-write': NetworkAccessPreset.READ_WRITE,
  full: NetworkAccessPreset.FULL,
};

export const PROFILE_ENFORCEMENT_MAP: Record<string, NetworkEnforcementMode> = {
  unspecified: NetworkEnforcementMode.UNSPECIFIED,
  enforce: NetworkEnforcementMode.ENFORCE,
  audit: NetworkEnforcementMode.AUDIT,
};

export const PROFILE_TLS_MAP: Record<string, NetworkTlsMode> = {
  unspecified: NetworkTlsMode.UNSPECIFIED,
  skip: NetworkTlsMode.SKIP,
  terminate: NetworkTlsMode.TERMINATE,
  passthrough: NetworkTlsMode.PASSTHROUGH,
};

/** Builds the dotted/indexed path used in the fail-closed error message —
 * `''` at the root, `credentials[0]` for the first credential, etc. */
function childPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

function indexPath(path: string, index: number): string {
  return `${path}[${index}]`;
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`profile field ${path === '' ? '(root)' : path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`unknown profile key: ${childPath(path, key)}`);
    }
  }
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new Error(`profile field ${path} must be a string`);
  }
  return value;
}

function asOptionalString(value: unknown, path: string, fallback: string): string {
  return value === undefined ? fallback : asString(value, path);
}

function asBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`profile field ${path} must be a boolean`);
  }
  return value;
}

function asOptionalBoolean(value: unknown, path: string, fallback: boolean): boolean {
  return value === undefined ? fallback : asBoolean(value, path);
}

function asNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`profile field ${path} must be a number`);
  }
  return value;
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`profile field ${path} must be an array`);
  }
  return value;
}

function asStringArray(value: unknown, path: string): string[] {
  return asArray(value, path).map((item, i) => asString(item, indexPath(path, i)));
}

function mapEnum<T extends number>(
  map: Record<string, T>,
  raw: string,
  path: string,
  kind: string,
): T {
  const mapped = map[raw];
  if (mapped === undefined) {
    throw new Error(`unknown profile ${kind}: ${path}=${raw}`);
  }
  return mapped;
}

function toCredentialInit(value: unknown, path: string): ProfileCredentialInit {
  const obj = asRecord(value, path);
  assertKeys(obj, CREDENTIAL_KEYS, path);
  return {
    name: asString(obj.name, childPath(path, 'name')),
    description: asOptionalString(obj.description, childPath(path, 'description'), ''),
    envVars:
      obj.env_vars === undefined ? [] : asStringArray(obj.env_vars, childPath(path, 'env_vars')),
    required: asOptionalBoolean(obj.required, childPath(path, 'required'), false),
    authStyle: asOptionalString(obj.auth_style, childPath(path, 'auth_style'), ''),
    headerName: asOptionalString(obj.header_name, childPath(path, 'header_name'), ''),
    queryParam: asOptionalString(obj.query_param, childPath(path, 'query_param'), ''),
    pathTemplate: asOptionalString(obj.path_template, childPath(path, 'path_template'), ''),
  };
}

function toEndpointInit(value: unknown, path: string): ProfileEndpointInit {
  const obj = asRecord(value, path);
  assertKeys(obj, ENDPOINT_KEYS, path);
  const access = asOptionalString(obj.access, childPath(path, 'access'), 'unspecified');
  const enforcement = asOptionalString(
    obj.enforcement,
    childPath(path, 'enforcement'),
    'unspecified',
  );
  const tls = asOptionalString(obj.tls, childPath(path, 'tls'), 'unspecified');
  return {
    host: asString(obj.host, childPath(path, 'host')),
    port: asNumber(obj.port, childPath(path, 'port')),
    protocol: asOptionalString(obj.protocol, childPath(path, 'protocol'), ''),
    path: asOptionalString(obj.path, childPath(path, 'path'), ''),
    access: mapEnum(PROFILE_ACCESS_MAP, access, childPath(path, 'access'), 'access'),
    enforcement: mapEnum(
      PROFILE_ENFORCEMENT_MAP,
      enforcement,
      childPath(path, 'enforcement'),
      'enforcement',
    ),
    tls: mapEnum(PROFILE_TLS_MAP, tls, childPath(path, 'tls'), 'tls'),
    allowUninspectedCredentials: asOptionalBoolean(
      obj.allow_uninspected_credentials,
      childPath(path, 'allow_uninspected_credentials'),
      false,
    ),
  };
}

function toBinaryInit(value: unknown, path: string): ProfileBinaryInit {
  return { path: asString(value, path) };
}

function toDiscoveryInit(value: unknown, path: string): { credentials: string[] } {
  if (value === undefined) {
    return { credentials: [] };
  }
  const obj = asRecord(value, path);
  assertKeys(obj, DISCOVERY_KEYS, path);
  return {
    credentials:
      obj.credentials === undefined
        ? []
        : asStringArray(obj.credentials, childPath(path, 'credentials')),
  };
}

export function toProfileInit(yaml: unknown): ProfileInit {
  const root = asRecord(yaml, '');
  assertKeys(root, ROOT_KEYS, '');
  const category = asString(root.category, 'category');
  return {
    id: asString(root.id, 'id'),
    displayName: asOptionalString(root.display_name, 'display_name', ''),
    description: asOptionalString(root.description, 'description', ''),
    category: mapEnum(PROFILE_CATEGORY_MAP, category, 'category', 'category'),
    credentials: asArray(root.credentials ?? [], 'credentials').map((c, i) =>
      toCredentialInit(c, indexPath('credentials', i)),
    ),
    endpoints: asArray(root.endpoints ?? [], 'endpoints').map((e, i) =>
      toEndpointInit(e, indexPath('endpoints', i)),
    ),
    binaries: asArray(root.binaries ?? [], 'binaries').map((b, i) =>
      toBinaryInit(b, indexPath('binaries', i)),
    ),
    inferenceCapable: asOptionalBoolean(root.inference_capable, 'inference_capable', false),
    discovery: toDiscoveryInit(root.discovery, 'discovery'),
  };
}

export interface EnsureProfilesResult {
  created: string[];
  updated: string[];
  unchanged: string[];
}

/** The fields `ensurePlatformProfiles` compares to decide drift — every
 * `ProfileInit` field except (for the live side) the server-set
 * `resourceVersion`, which optimistic concurrency needs but content
 * equality must ignore. */
function normalize(profile: ProfileInit): ProfileInit {
  return {
    id: profile.id,
    displayName: profile.displayName,
    description: profile.description,
    category: profile.category,
    credentials: profile.credentials,
    endpoints: profile.endpoints,
    binaries: profile.binaries,
    inferenceCapable: profile.inferenceCapable,
    discovery: profile.discovery,
  };
}

/** #191 — the ONE definition of "in sync": every `ProfileInit` field except
 *  the server-set `resourceVersion`. Shared by `ops status`/`profiles`, the
 *  credential-profile refresh and the credential-list marker, so they cannot
 *  disagree. */
export function profileContentEquals(a: ProfileInit, b: ProfileInit): boolean {
  return isDeepStrictEqual(normalize(a), normalize(b));
}

/** The source string the import/update payload carries — never shown to
 * the operator beyond the id (the ops CLI prints ids and counts only). */
const IMPORT_SOURCE = 'dev-install';

function throwOnErrorDiagnostics(diagnostics: { profileId: string; severity: string }[]): void {
  const errorIds = [
    ...new Set(diagnostics.filter((d) => d.severity === 'error').map((d) => d.profileId)),
  ];
  if (errorIds.length > 0) {
    throw new Error(`profile import/update failed: ${errorIds.join(', ')}`);
  }
}

interface ProfilePlan {
  toImport: ProfileInit[];
  toUpdate: Array<{ id: string; profile: ProfileInit; resourceVersion: bigint }>;
  unchanged: string[];
}

/** Bucket the desired profiles against the live platform set — the one
 * comparison both `ensurePlatformProfiles` (writes) and
 * `checkPlatformProfiles` (read-only `status`) use, so a `status` that
 * reports "in sync" is exactly an `ensure` that would make no calls. */
function planPlatformProfiles(live: ProfileLive[], desired: ProfileInit[]): ProfilePlan {
  const liveById = new Map<string, ProfileLive>(live.map((p) => [p.id, p]));
  const plan: ProfilePlan = { toImport: [], toUpdate: [], unchanged: [] };
  for (const profile of desired) {
    const existing = liveById.get(profile.id);
    if (existing === undefined) {
      plan.toImport.push(profile);
    } else if (profileContentEquals(existing, profile)) {
      plan.unchanged.push(profile.id);
    } else {
      plan.toUpdate.push({ id: profile.id, profile, resourceVersion: existing.resourceVersion });
    }
  }
  return plan;
}

export interface CheckProfilesResult {
  missing: string[];
  drifted: string[];
  inSync: string[];
}

/**
 * #118 — read-only content check for `ops/cli.ts status`: lists the
 * platform profiles and compares each desired profile (from the same
 * bundle `profiles` consumes) by content, ignoring `resourceVersion`.
 * Makes no mutating call; returns ids only.
 */
export async function checkPlatformProfiles(
  gateway: GatewayClient,
  profiles: ProfileInit[],
): Promise<CheckProfilesResult> {
  const plan = planPlatformProfiles(await gateway.listPlatformProfiles(), profiles);
  return {
    missing: plan.toImport.map((p) => p.id),
    drifted: plan.toUpdate.map((u) => u.id),
    inSync: plan.unchanged,
  };
}

/**
 * #118 (dev-install ops CLI) — reconcile the platform provider profiles
 * against the desired set (already converted via `toProfileInit`):
 *   - absent on the gateway → batch-imported (one `importPlatformProfiles`
 *     call for every absent profile);
 *   - present and content-equal (ignoring `resourceVersion`) → `unchanged`;
 *   - present and drifted → `updatePlatformProfile` with the live
 *     `resourceVersion` (optimistic concurrency).
 * Any diagnostic with `severity === 'error'` on either call throws,
 * listing only the affected profile ids — never a payload (invariant 3's
 * "never persisted/logged" spirit extends to this CLI's stdout).
 */
export async function ensurePlatformProfiles(
  gateway: GatewayClient,
  profiles: ProfileInit[],
): Promise<EnsureProfilesResult> {
  const { toImport, toUpdate, unchanged } = planPlatformProfiles(
    await gateway.listPlatformProfiles(),
    profiles,
  );
  const result: EnsureProfilesResult = { created: [], updated: [], unchanged };

  if (toImport.length > 0) {
    const importResult = await gateway.importPlatformProfiles(
      toImport.map((profile) => ({ profile, source: IMPORT_SOURCE })),
    );
    throwOnErrorDiagnostics(importResult.diagnostics);
    result.created.push(...toImport.map((profile) => profile.id));
  }

  for (const { id, profile, resourceVersion } of toUpdate) {
    const updateResult = await gateway.updatePlatformProfile(id, profile, resourceVersion);
    throwOnErrorDiagnostics(updateResult.diagnostics);
    result.updated.push(id);
  }

  return result;
}
