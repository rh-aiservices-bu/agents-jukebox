/**
 * Client-side mirror of `apps/backend/src/agents/validation.ts` (#82). The
 * backend remains the authority; these checks only give the user feedback
 * before a round trip. Keep the bounds in sync with
 * `packages/shared/src/agents.ts` and `packages/shared/src/index.ts`.
 */
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_PRINCIPAL_MAX_LENGTH,
  AGENT_SHARES_MAX,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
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
export const SHARES_FULL = `An agent can be shared with at most ${AGENT_SHARES_MAX} users and groups.`;

export function principalRequired(type: PrincipalType): string {
  return type === 'user' ? 'Enter a user sub.' : 'Enter a group name.';
}

export function principalDuplicate(type: PrincipalType): string {
  return type === 'user'
    ? 'This user is already in the list.'
    : 'This group is already in the list.';
}

// No control-char regex (Biome `noControlCharactersInRegex`): loop instead,
// same as the backend's `hasControlChar` (`apps/backend/src/agents/validation.ts:53-62`).
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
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
  if (existing.some((e) => e.principalType === type && e.principal === principal)) {
    return principalDuplicate(type);
  }
  return undefined;
}
