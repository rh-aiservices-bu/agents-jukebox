// Pure body/query parsers for the agent API (#78). Every failure is a 400
// with the unified `{ error: { code, message } }` shape; the route decides
// the status code (always 400 here — callers just forward `v.body`).
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_PRINCIPAL_MAX_LENGTH,
  AGENT_SHARES_MAX,
  HARNESS_NAMES,
  type Harness,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  PRINCIPAL_TYPES,
  type PrincipalType,
  STORAGE_MODES,
  type StorageMode,
} from '@agents-jukebox/shared';
import type { AgentPatch, ShareGrant } from '../db/index.js';
import { type AgentErrorBody, agentError } from './access.js';

export type Validated<T> = { ok: true; value: T } | { ok: false; body: AgentErrorBody };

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

/** No control-char regex (Biome's noControlCharactersInRegex): loop instead. */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const INVALID_NAME_MESSAGE =
  'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation';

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
  'each share needs principalType user or group and a non-empty principal of at most 255 characters without surrounding spaces';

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
