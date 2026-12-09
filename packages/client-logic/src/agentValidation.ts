/**
 * Client-side mirrors of the backend validators: `agents/validation.ts`
 * (#82), plus #85's config and #87's credential bounds for #89. The
 * backend remains the authority; these checks only give the user feedback
 * before a round trip. Keep the bounds in sync with
 * `packages/shared/src/agents.ts`, `packages/shared/src/agent-config.ts`
 * and `packages/shared/src/index.ts`. The control-char predicate is the
 * shared `hasControlChar` (`packages/shared/src/harness-catalog.ts`, the
 * same module the backend validators import).
 */
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_ENV_NAME_MAX_LENGTH,
  AGENT_ENV_NAME_PATTERN,
  AGENT_ENV_PLACEHOLDER_PREFIX,
  AGENT_ENV_VALUE_MAX_LENGTH,
  AGENT_PRINCIPAL_MAX_LENGTH,
  AGENT_SHARES_MAX,
  hasControlChar,
  isConnectionCredentialName,
  isFullGroupPath,
  isReservedAgentEnvName,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  normalizeAgentHost,
  type PrincipalType,
  type ShareGrantRequest,
} from '@agents-jukebox/shared';

export const NAME_REQUIRED = 'Enter a name.';
export const NAME_INVALID =
  'Use 1–63 lowercase letters, digits, ".", "_" or "-", starting and ending with a letter or digit.';
export const DESCRIPTION_TOO_LONG = `Use at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters.`;
export const DESCRIPTION_CONTROL = 'Use a single line without control characters.';
export const HARNESS_REQUIRED = 'Select a harness.';
export const PRINCIPAL_TOO_LONG = `Use at most ${AGENT_PRINCIPAL_MAX_LENGTH} characters.`;
export const PRINCIPAL_CONTROL = 'Remove control characters.';
export const GROUP_PATH_INVALID =
  'Use the group\'s full Keycloak path, starting with "/" (e.g. /devs).';
export const SHARES_FULL = `An agent can be shared with at most ${AGENT_SHARES_MAX} users and groups.`;

export function principalRequired(type: PrincipalType): string {
  return type === 'user' ? 'Enter a username or Keycloak sub.' : 'Enter a group path.';
}

export function principalDuplicate(type: PrincipalType): string {
  return type === 'user'
    ? 'This user is already in the list.'
    : 'This group is already in the list.';
}

export function validateAgentName(name: string): string | undefined {
  if (name === '') {
    return NAME_REQUIRED;
  }
  if (name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    return NAME_INVALID;
  }
  return undefined;
}

export function validateAgentDescription(description: string): string | undefined {
  if (description.length > AGENT_DESCRIPTION_MAX_LENGTH) {
    return DESCRIPTION_TOO_LONG;
  }
  if (hasControlChar(description)) {
    return DESCRIPTION_CONTROL;
  }
  return undefined;
}

// `principal` is expected already trimmed by the caller (`value.trim()`),
// so the backend's "no surrounding spaces" rule always holds.
export function validatePrincipal(
  type: PrincipalType,
  principal: string,
  existing: readonly ShareGrantRequest[],
): string | undefined {
  if (existing.length >= AGENT_SHARES_MAX) {
    return SHARES_FULL;
  }
  if (principal === '') {
    return principalRequired(type);
  }
  if (principal.length > AGENT_PRINCIPAL_MAX_LENGTH) {
    return PRINCIPAL_TOO_LONG;
  }
  if (hasControlChar(principal)) {
    return PRINCIPAL_CONTROL;
  }
  // #196 — feedback only; the backend's `parseReplaceSharesBody` is
  // authoritative (invariant 8).
  if (type === 'group' && !isFullGroupPath(principal)) {
    return GROUP_PATH_INVALID;
  }
  if (existing.some((e) => e.principalType === type && e.principal === principal)) {
    return principalDuplicate(type);
  }
  return undefined;
}

// #89 — the Configuration tab's client-side checks. Constants/callables
// come from `@agents-jukebox/shared`; the only copied logic is the
// control-char loop above, which shared does not export (reused here for
// hosts/env values/credential values). Env names are NOT trimmed (the
// backend tests the raw key); hosts are normalized before storing.

export const HOST_REQUIRED = 'Enter a hostname.';
export const HOST_INVALID =
  'Use an exact hostname (e.g. pypi.org). Wildcards and IP addresses are not supported.';
export const HOST_DUPLICATE = 'This host is already in the list.';
export const ENV_NAME_REQUIRED = 'Enter a variable name.';
export const ENV_NAME_INVALID = `Use A–Z, digits and "_", starting with a letter or "_" (at most ${AGENT_ENV_NAME_MAX_LENGTH} characters).`;
export const ENV_NAME_DUPLICATE = 'This variable name is already in the list.';
export const ENV_NAME_RESERVED = (name: string): string =>
  `${name} is set by the platform and cannot be overridden.`;
export const ENV_VALUE_TOO_LONG = `Use at most ${AGENT_ENV_VALUE_MAX_LENGTH} characters.`;
export const ENV_VALUE_CONTROL = 'Remove control characters.';
export const ENV_VALUE_PLACEHOLDER =
  'Values starting with "openshell:" are reserved for credential placeholders.';
export const CRED_VALUE_REQUIRED = 'Enter the credential value.';
export const CRED_HOSTS_REQUIRED = 'Add at least one authorized host.';

export function validateConfigHost(value: string, draft: readonly string[]): string | undefined {
  if (value === '') {
    return HOST_REQUIRED;
  }
  const normalized = normalizeAgentHost(value);
  if (normalized === undefined) {
    return HOST_INVALID;
  }
  // The merged PUT rejects wildcards pre-persist
  // (`apps/backend/src/agents/routes.ts` — "allowedHosts entries in a
  // sandbox network policy must be exact hostnames; *.domain wildcards are
  // not supported"), but shared's `normalizeAgentHost` accepts them — this
  // client-side mirror of the route's rule is the named unavoidable copy.
  if (normalized.startsWith('*.')) {
    return HOST_INVALID;
  }
  if (draft.includes(normalized)) {
    return HOST_DUPLICATE;
  }
  return undefined;
}

export function validateEnvName(
  name: string,
  rows: readonly { name: string }[],
  selfIndex: number,
): string | undefined {
  if (name === '') {
    return ENV_NAME_REQUIRED;
  }
  if (!AGENT_ENV_NAME_PATTERN.test(name) || name.length > AGENT_ENV_NAME_MAX_LENGTH) {
    return ENV_NAME_INVALID;
  }
  if (rows.some((row, index) => index !== selfIndex && row.name === name)) {
    return ENV_NAME_DUPLICATE;
  }
  if (isReservedAgentEnvName(name)) {
    return ENV_NAME_RESERVED(name);
  }
  return undefined;
}

export function validateEnvValue(value: string): string | undefined {
  if (value === '') {
    return undefined; // empty values are allowed
  }
  if (value.length > AGENT_ENV_VALUE_MAX_LENGTH) {
    return ENV_VALUE_TOO_LONG;
  }
  if (hasControlChar(value)) {
    return ENV_VALUE_CONTROL;
  }
  if (value.startsWith(AGENT_ENV_PLACEHOLDER_PREFIX)) {
    return ENV_VALUE_PLACEHOLDER;
  }
  return undefined;
}

export function validateCredentialName(name: string): string | undefined {
  if (name === '') {
    return NAME_REQUIRED;
  }
  if (name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    return NAME_INVALID;
  }
  return undefined;
}

/** #369 r4 — the fixed name of a setup-page credential is a DECLARED
 *  connection id: it follows the offering schema's id pattern, which may end
 *  in `-` (the backend still requires the id to be declared). */
export function validateConnectionCredentialName(name: string): string | undefined {
  if (name === '') {
    return NAME_REQUIRED;
  }
  if (!isConnectionCredentialName(name)) {
    return NAME_INVALID;
  }
  return undefined;
}

// Pattern + length ONLY: the credential channel deliberately accepts the
// five native CLI names (`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
// `CODEX_API_KEY`, `OPENCODE_API_KEY`, `AIAND_API_KEY`) that the agent-env
// channel reserves — `isReservedAgentEnvName` must NOT be called here
// (the backend's `credentials/validation.ts` composes its own reserved set).
export function validateCredentialEnvVar(envVar: string): string | undefined {
  if (envVar === '') {
    return ENV_NAME_REQUIRED;
  }
  if (!AGENT_ENV_NAME_PATTERN.test(envVar) || envVar.length > AGENT_ENV_NAME_MAX_LENGTH) {
    return ENV_NAME_INVALID;
  }
  return undefined;
}

export function validateCredentialHosts(hosts: readonly string[]): string | undefined {
  if (hosts.length < 1) {
    return CRED_HOSTS_REQUIRED;
  }
  return undefined;
}

export function validateCredentialValue(value: string): string | undefined {
  if (value === '') {
    return CRED_VALUE_REQUIRED;
  }
  if (value.length > AGENT_ENV_VALUE_MAX_LENGTH) {
    return ENV_VALUE_TOO_LONG;
  }
  if (hasControlChar(value)) {
    return ENV_VALUE_CONTROL;
  }
  return undefined;
}
