import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_ENV_BYTES_MAX,
  AGENT_ENV_MAX,
  AGENT_ENV_NAME_MAX_LENGTH,
  AGENT_ENV_NAME_PATTERN,
  AGENT_ENV_PLACEHOLDER_PREFIX,
  AGENT_ENV_VALUE_MAX_LENGTH,
  AGENT_HOSTS_MAX,
  AGENT_PRINCIPAL_MAX_LENGTH,
  AGENT_SHARES_MAX,
  AGENTS_LIST_MAX,
  findSecretLikeEnvKeys,
  HARNESS_NAMES,
  type Harness,
  hasControlChar,
  isConsoleChannelHost,
  isFullGroupPath,
  isReservedAgentEnvName,
  isValidQuotaValue,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  normalizeAgentHost,
  PRINCIPAL_TYPES,
  type PrincipalType,
  QUOTAS_MAX_VALUE,
  SHARED_PROVIDERS_MAX,
  SHARED_REGISTRY_TEXT_MAX_LENGTH,
  STORAGE_MODES,
  type StorageMode,
  type UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';

import type { AgentPatch, ShareGrant } from '../db/index.js';
import { type AgentErrorBody, agentError, CONSOLE_HOST_RESERVED_MESSAGE } from './access.js';

// Pure body/query parsers for the agent API (#78) — extended by #85's
// `parseUpdateConfigBody`. Every failure is a 400
// with the unified `{ error: { code, message } }` shape; the route decides
// the status code (always 400 here — callers just forward `v.body`).
export type Validated<T> =
  | { ok: true; value: T }
  | { ok: false; body: AgentErrorBody; secretKeys?: string[] };

export interface CreateAgentFields {
  name: string;
  description: string;
  harness: Harness;
  storageMode: StorageMode;
  sharedVolumeName: string | null;
}

function ok<T>(value: T): Validated<T> {
  return { ok: true, value };
}

function fail<T>(code: string, message: string): Validated<T> {
  return { ok: false, body: agentError(code, message) };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

/** Same predicate as sandboxes/index.ts: a valid Kubernetes-safe name. */
function isValidAgentName(v: unknown): v is string {
  return (
    typeof v === 'string' && v.length >= 1 && v.length <= NAME_MAX_LENGTH && NAME_PATTERN.test(v)
  );
}

const INVALID_NAME_MESSAGE =
  'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation';
const INVALID_HOST_MESSAGE = 'each entry of allowedHosts must be a hostname or *.domain pattern';
const INVALID_ENV_NAME_MESSAGE =
  'env keys must match ^[A-Z_][A-Z0-9_]*$ and be at most 128 characters';
const RESERVED_ENV_NAME_PREFIX = 'env key is reserved: ';
const INVALID_ENV_VALUE_MESSAGE =
  'env values must be strings of at most 4096 characters without control characters and must not start with openshell:';
const SECRET_VALUE_MESSAGE_PREFIX = 'env entries rejected as credential-shaped: ';

/** Same control-char rule as `principal`: no C0/DEL (PostgreSQL rejects NUL
 * in `text` with 22021, and raw control chars render badly wherever the
 * description is later shown, e.g. the 8.6 UI or an operator terminal). */
function isValidDescription(v: unknown): v is string {
  return typeof v === 'string' && v.length <= AGENT_DESCRIPTION_MAX_LENGTH && !hasControlChar(v);
}

const INVALID_DESCRIPTION_MESSAGE = `description must be a string of at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters without control characters`;

export function parseCreateAgentBody(body: unknown): Validated<CreateAgentFields> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, ['name', 'description', 'harness', 'storageMode', 'sharedVolumeName'])) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (!isValidAgentName(body.name)) {
    return fail('invalid_name', INVALID_NAME_MESSAGE);
  }
  const name = body.name;

  let description = '';
  if (body.description !== undefined) {
    if (!isValidDescription(body.description)) {
      return fail('invalid_description', INVALID_DESCRIPTION_MESSAGE);
    }
    description = body.description;
  }

  if (typeof body.harness !== 'string' || !HARNESS_NAMES.includes(body.harness as Harness)) {
    return fail('invalid_harness', `harness must be one of: ${HARNESS_NAMES.join(', ')}`);
  }
  const harness = body.harness as Harness;

  let storageMode: StorageMode = 'private';
  if (body.storageMode !== undefined) {
    if (
      typeof body.storageMode !== 'string' ||
      !STORAGE_MODES.includes(body.storageMode as StorageMode)
    ) {
      return fail('invalid_storage_mode', 'storageMode must be private or shared');
    }
    storageMode = body.storageMode as StorageMode;
  }

  let sharedVolumeName: string | null = null;
  if (storageMode === 'private') {
    if (body.sharedVolumeName !== undefined && body.sharedVolumeName !== null) {
      return fail(
        'invalid_shared_volume',
        'sharedVolumeName is only allowed with storageMode shared',
      );
    }
  } else {
    if (!isValidAgentName(body.sharedVolumeName)) {
      return fail('invalid_shared_volume', 'sharedVolumeName must be a valid volume name');
    }
    sharedVolumeName = body.sharedVolumeName;
  }

  return ok({ name, description, harness, storageMode, sharedVolumeName });
}

export function parseUpdateAgentBody(body: unknown): Validated<AgentPatch> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, ['name', 'description'])) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (body.name === undefined && body.description === undefined) {
    return fail('invalid_body', 'request body must set name or description');
  }
  const patch: AgentPatch = {};
  if (body.name !== undefined) {
    if (!isValidAgentName(body.name)) {
      return fail('invalid_name', INVALID_NAME_MESSAGE);
    }
    patch.name = body.name;
  }
  if (body.description !== undefined) {
    if (!isValidDescription(body.description)) {
      return fail('invalid_description', INVALID_DESCRIPTION_MESSAGE);
    }
    patch.description = body.description;
  }
  return ok(patch);
}

const INVALID_SHARE_MESSAGE =
  'each share needs principalType user or group; user principals are a non-empty sub, group principals a full Keycloak path starting with "/" (e.g. /devs), at most 255 characters, without surrounding spaces or control characters';

function isValidShareGrant(v: unknown): v is ShareGrant {
  if (!isPlainObject(v) || !hasOnlyKeys(v, ['principalType', 'principal'])) {
    return false;
  }
  if (
    typeof v.principalType !== 'string' ||
    !PRINCIPAL_TYPES.includes(v.principalType as PrincipalType)
  ) {
    return false;
  }
  if (typeof v.principal !== 'string') {
    return false;
  }
  const principal = v.principal;
  if (principal.length < 1 || principal.length > AGENT_PRINCIPAL_MAX_LENGTH) {
    return false;
  }
  if (principal !== principal.trim() || hasControlChar(principal)) {
    return false;
  }
  // #196 — a group share is an exact full Keycloak path; a bare leaf name
  // would be stored and silently never match the full-path claim.
  if (v.principalType === 'group' && !isFullGroupPath(principal)) {
    return false;
  }
  return true;
}

export function parseReplaceSharesBody(body: unknown): Validated<ShareGrant[]> {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ['shares']) || body.shares === undefined) {
    return fail('invalid_body', 'request body must be a JSON object with a shares field');
  }
  const { shares } = body;
  if (!Array.isArray(shares) || shares.length > AGENT_SHARES_MAX) {
    return fail('invalid_shares', `shares must be an array of at most ${AGENT_SHARES_MAX} entries`);
  }
  const grants: ShareGrant[] = [];
  for (const entry of shares) {
    if (!isValidShareGrant(entry)) {
      return fail('invalid_shares', INVALID_SHARE_MESSAGE);
    }
    grants.push({ principalType: entry.principalType, principal: entry.principal });
  }
  return ok(grants);
}

export function parseDeleteData(query: unknown): Validated<boolean> {
  if (!isPlainObject(query) || typeof query.deleteData !== 'string') {
    return fail('invalid_delete_data', 'deleteData must be true or false');
  }
  if (query.deleteData === 'true') {
    return ok(true);
  }
  if (query.deleteData === 'false') {
    return ok(false);
  }
  return fail('invalid_delete_data', 'deleteData must be true or false');
}

// #183 — the list route's `limit` query param (decision 2026-11-12):
// absent → the AGENTS_LIST_MAX cap; a valid integer above the cap clamps
// to it; anything else (non-numeric, zero, negative, non-string) is a
// 400 `invalid_limit`. No OFFSET — a second page is never fetchable.
export function parseListLimit(query: unknown): Validated<number> {
  if (!isPlainObject(query) || query.limit === undefined) {
    return ok(AGENTS_LIST_MAX);
  }
  const raw = query.limit;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    return fail('invalid_limit', 'limit must be a positive integer');
  }
  const value = Number(raw);
  if (value < 1) {
    return fail('invalid_limit', 'limit must be a positive integer');
  }
  return ok(Math.min(value, AGENTS_LIST_MAX));
}

// #195 — the list route's admin-only `owner` filter: an exact Keycloak `sub`.
// Absent → undefined (the unfiltered admin list). Anything that cannot be a
// stored sub — a non-string (repeated param), an empty string, or one longer
// than AGENT_PRINCIPAL_MAX_LENGTH — is 400 `invalid_owner`. No trimming: the
// wire contract is exact; the UI trims before it sends.
export function parseOwnerFilter(query: unknown): Validated<string | undefined> {
  if (!isPlainObject(query) || query.owner === undefined) {
    return ok(undefined);
  }
  const raw = query.owner;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > AGENT_PRINCIPAL_MAX_LENGTH) {
    return fail('invalid_owner', 'owner must be a single Keycloak user sub');
  }
  return ok(raw);
}

// #135 — the lookup query. Missing / repeated / non-string is a client bug
// (400 invalid_username); the value is trimmed (paste-friendly) and bounded.
// An EMPTY value is returned as ok('') on purpose: the route answers the
// same 404 user_not_found as a non-match (spec: "an empty string returns
// nothing"), so emptiness is not a distinguishable error.
export function parseUsernameLookupQuery(query: unknown): Validated<string> {
  if (!isPlainObject(query) || query.username === undefined) {
    return fail('invalid_username', 'username must be a single string');
  }
  const raw = query.username;
  if (typeof raw !== 'string') {
    return fail('invalid_username', 'username must be a single string');
  }
  const value = raw.trim();
  if (value.length > AGENT_PRINCIPAL_MAX_LENGTH) {
    return fail(
      'invalid_username',
      `username must be at most ${AGENT_PRINCIPAL_MAX_LENGTH} characters`,
    );
  }
  if (hasControlChar(value)) {
    return fail('invalid_username', 'username must not contain control characters');
  }
  return ok(value);
}

// #85: `PUT /api/agents/:id/config`. First failure wins; all codes are 400
// (the route forwards `v.body`). On success the hosts are canonicalized —
// normalized, de-duplicated and sorted ascending — so a reordered resend
// is a true no-op under the store's CONFIG_CHANGED compare.
export function parseUpdateConfigBody(
  body: unknown,
  publicOrigin?: string,
): Validated<UpdateAgentConfigRequest> {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ['allowedHosts', 'env'])) {
    return fail('invalid_body', 'request body must be a JSON object with allowedHosts and env');
  }
  if (body.allowedHosts === undefined || body.env === undefined) {
    return fail('invalid_body', 'request body must set allowedHosts and env');
  }
  if (!Array.isArray(body.allowedHosts) || body.allowedHosts.length > AGENT_HOSTS_MAX) {
    return fail('invalid_body', 'allowedHosts must be an array of at most 100 hostnames');
  }
  const hosts: string[] = [];
  for (let i = 0; i < body.allowedHosts.length; i += 1) {
    const entry = body.allowedHosts[i];
    if (typeof entry !== 'string') {
      return fail('invalid_host', `${INVALID_HOST_MESSAGE} (index ${i})`);
    }
    const normalized = normalizeAgentHost(entry);
    if (normalized === undefined) {
      return fail('invalid_host', `${INVALID_HOST_MESSAGE} (index ${i})`);
    }
    // #354 — endpoint exclusivity (S18): the console's own host is the
    // session channel's endpoint and cannot enter an agent's allowlist.
    if (publicOrigin !== undefined && isConsoleChannelHost(entry, publicOrigin)) {
      return fail('console_host_reserved', CONSOLE_HOST_RESERVED_MESSAGE);
    }
    hosts.push(normalized);
  }
  if (!isPlainObject(body.env) || Object.keys(body.env).length > AGENT_ENV_MAX) {
    return fail('invalid_body', 'env must be an object of at most 50 entries');
  }
  if (JSON.stringify(body.env).length > AGENT_ENV_BYTES_MAX) {
    return fail('invalid_body', 'env must serialize to at most 8192 characters');
  }
  const env: Record<string, string> = {};
  for (const key of Object.keys(body.env)) {
    if (!AGENT_ENV_NAME_PATTERN.test(key) || key.length > AGENT_ENV_NAME_MAX_LENGTH) {
      return fail('invalid_env_name', `${key} — ${INVALID_ENV_NAME_MESSAGE}`);
    }
    if (isReservedAgentEnvName(key)) {
      return fail('reserved_env_name', `${RESERVED_ENV_NAME_PREFIX}${key}`);
    }
    const value: unknown = body.env[key];
    if (
      typeof value !== 'string' ||
      value.length > AGENT_ENV_VALUE_MAX_LENGTH ||
      hasControlChar(value) ||
      value.startsWith(AGENT_ENV_PLACEHOLDER_PREFIX)
    ) {
      return fail('invalid_env_value', `${key} — ${INVALID_ENV_VALUE_MESSAGE}`);
    }
    env[key] = value;
  }
  const secretKeys = findSecretLikeEnvKeys(env);
  if (secretKeys.length > 0) {
    const v: Validated<UpdateAgentConfigRequest> = {
      ok: false,
      body: agentError(
        'secret_value_rejected',
        `${SECRET_VALUE_MESSAGE_PREFIX}${secretKeys.join(', ')}`,
      ),
      secretKeys,
    };
    return v;
  }
  return ok({ allowedHosts: [...new Set(hosts)].sort(), env });
}

// #92 — the per-agent shared-provider replace-set body: one key, an array
// bounded by SHARED_PROVIDERS_MAX (the sibling-array discipline —
// `parseReplaceSharesBody`'s AGENT_SHARES_MAX), of bounded strings, deduped
// in one pass with a Set (first occurrence wins — the set is a PK pair).
// Empty array is valid (detach-all).
export function parseReplaceSharedProvidersBody(
  body: unknown,
): Validated<{ providerNames: string[] }> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, ['providerNames'])) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (!Array.isArray(body.providerNames) || body.providerNames.length > SHARED_PROVIDERS_MAX) {
    return fail(
      'invalid_shared_providers',
      `providerNames must be an array of at most ${SHARED_PROVIDERS_MAX} registered provider names`,
    );
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const member of body.providerNames) {
    if (
      typeof member !== 'string' ||
      member.length < 1 ||
      member.length > SHARED_REGISTRY_TEXT_MAX_LENGTH ||
      hasControlChar(member)
    ) {
      return fail(
        'invalid_shared_providers',
        `providerNames entries must be 1-${SHARED_REGISTRY_TEXT_MAX_LENGTH} characters without control characters`,
      );
    }
    if (!seen.has(member)) {
      seen.add(member);
      names.push(member);
    }
  }
  return ok({ providerNames: names });
}

/** #374 — `PUT /api/agents/:id/keep-running`: exactly one integer `minutes`
 *  (0 = off, 1..QUOTAS_MAX_VALUE). The route clamps it to the admin cap
 *  before the store write. */
export function parseKeepRunningBody(body: unknown): Validated<{ minutes: number }> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, ['minutes'])) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (!isValidQuotaValue(body.minutes)) {
    return fail(
      'invalid_minutes',
      `minutes must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = off)`,
    );
  }
  return ok({ minutes: body.minutes });
}
