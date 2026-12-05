/**
 * Client-side mirrors of the backend's harness-catalog bounds (#90,
 * `apps/backend/src/admin/validation.ts`): the shared patterns, the shared
 * profile-template parser and the shared `hasControlChar`
 * (`packages/shared/src/harness-catalog.ts`), so the edit modal reports a
 * problem before the round trip. The backend remains the authority.
 */
import {
  GLOBAL_NETWORK_HOSTS_MAX,
  HARNESS_CPU_PATTERN,
  HARNESS_DEFAULT_COMMAND_MAX,
  HARNESS_DEFAULT_COMMAND_PATTERN,
  HARNESS_DIGEST_PATTERN,
  HARNESS_DISPLAY_NAME_MAX_LENGTH,
  HARNESS_IMAGE_PATTERN,
  HARNESS_PIN_METADATA_MAX_LENGTH,
  HARNESS_SERVICE_NAME_MAX_LENGTH,
  HARNESS_SERVICE_NAME_PATTERN,
  HARNESS_VOLUME_SIZE_PATTERN,
  type HarnessInterface,
  type HarnessProfileTemplate,
  hasControlChar,
  isValidSessionCommand,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  normalizeAgentHost,
  parseImagePin,
  parseProfileTemplate,
} from '@agents-jukebox/shared';

export const HARNESS_IMAGE_REQUIRED = 'Enter the pinned image reference.';
export const HARNESS_IMAGE_INVALID =
  'Use the full pin: <name>:<tag>@sha256:<digest> (64 lowercase hex characters).';
export const HARNESS_DISPLAY_NAME_TOO_LONG = `Use at most ${HARNESS_DISPLAY_NAME_MAX_LENGTH} characters.`;
export const HARNESS_CPU_REQUIRED = 'Enter the CPU limit.';
export const HARNESS_CPU_INVALID = 'Use whole cores or millicores (e.g. 2 or 500m).';
export const HARNESS_MEMORY_INVALID = 'Use a size such as 4Gi.';
export const HARNESS_VOLUME_SIZE_INVALID = 'Use a size such as 10Gi, or leave empty.';
export const HARNESS_PIN_METADATA_TOO_LONG = `Use at most ${HARNESS_PIN_METADATA_MAX_LENGTH} characters, or leave empty.`;
export const HARNESS_DIGEST_INVALID =
  'Use the 64 lowercase hex characters of the image digest, or leave empty.';
export const HARNESS_DEFAULT_COMMAND_INVALID = `Use at most ${HARNESS_DEFAULT_COMMAND_MAX} bare lowercase CLI words.`;
export const HARNESS_TEMPLATE_INVALID_JSON = 'Use a JSON object, or leave empty.';
// #354 — the session command (mirrors the backend's `isValidSessionCommand`).
export const HARNESS_SESSION_COMMAND_INVALID =
  'Session command must be at most 8 comma-separated tokens (a word or a flag such as --model / --flag=value), 64 bytes per token and 256 bytes total.';
export const HARNESS_SESSION_COMMAND_REQUIRED = 'A chat harness needs a session command.';

export function validateHarnessImage(image: string): string | undefined {
  if (image === '') {
    return HARNESS_IMAGE_REQUIRED;
  }
  if (!HARNESS_IMAGE_PATTERN.test(image)) {
    return HARNESS_IMAGE_INVALID;
  }
  return undefined;
}

export function validateHarnessDisplayName(displayName: string): string | undefined {
  if (displayName === '') {
    return undefined; // null is the valid "no display name"
  }
  if (displayName.length > HARNESS_DISPLAY_NAME_MAX_LENGTH || hasControlChar(displayName)) {
    return HARNESS_DISPLAY_NAME_TOO_LONG;
  }
  return undefined;
}

/** `tag`/`digest` are metadata parsed from the image pin; the bound is the
 *  pin-metadata one (a 64-hex digest alone is 64 characters). */
export function validateHarnessPinMetadata(value: string): string | undefined {
  if (value === '') {
    return undefined; // empty = re-derive from the image
  }
  if (value.length > HARNESS_PIN_METADATA_MAX_LENGTH || hasControlChar(value)) {
    return HARNESS_PIN_METADATA_TOO_LONG;
  }
  return undefined;
}

/** The digest metadata: empty = re-derive from the image; otherwise the
 *  bare 64-hex digest the pin carries. */
export function validateHarnessDigest(value: string): string | undefined {
  if (value === '') {
    return undefined;
  }
  if (!HARNESS_DIGEST_PATTERN.test(value)) {
    return HARNESS_DIGEST_INVALID;
  }
  return undefined;
}

/** The pin's metadata must match the image (the backend refuses a mismatch):
 *  empty fields mean "derive", a non-empty one must equal the pin. */
export function validateHarnessPinMatch(
  image: string,
  tag: string,
  digest: string,
): { tag?: string; digest?: string } {
  const pin = parseImagePin(image);
  return {
    tag: tag !== '' && tag !== (pin?.tag ?? '') ? 'Must match the image tag.' : undefined,
    digest:
      digest !== '' && digest !== (pin?.digest ?? '') ? 'Must match the image digest.' : undefined,
  };
}

export function validateHarnessCpu(cpu: string): string | undefined {
  if (cpu === '') {
    return HARNESS_CPU_REQUIRED;
  }
  if (!HARNESS_CPU_PATTERN.test(cpu)) {
    return HARNESS_CPU_INVALID;
  }
  return undefined;
}

export function validateHarnessMemory(memory: string): string | undefined {
  if (!HARNESS_VOLUME_SIZE_PATTERN.test(memory)) {
    return HARNESS_MEMORY_INVALID;
  }
  return undefined;
}

export function validateHarnessVolumeSize(volumeSize: string): string | undefined {
  if (volumeSize === '') {
    return undefined; // null = the platform default
  }
  if (!HARNESS_VOLUME_SIZE_PATTERN.test(volumeSize)) {
    return HARNESS_VOLUME_SIZE_INVALID;
  }
  return undefined;
}

// #113 — the exposed-service pair: a port is an integer 1-65535 (empty =
// null) and the service name is an RFC 1123 label (it becomes part of the
// service host). A name is required exactly when a port is set; a name
// without a port is stored and unused (the backend's rule).
export const HARNESS_EXPOSED_PORT_INVALID = 'Use an integer between 1 and 65535, or leave empty.';
export const HARNESS_SERVICE_NAME_INVALID =
  'Use lowercase letters, digits and interior hyphens, at most 63 characters.';
export const HARNESS_SERVICE_NAME_REQUIRED = 'Enter a service name when an exposed port is set.';

export function validateHarnessExposedPort(exposedPort: string): string | undefined {
  const value = exposedPort.trim();
  if (value === '') {
    return undefined;
  }
  if (!/^[0-9]{1,5}$/.test(value)) {
    return HARNESS_EXPOSED_PORT_INVALID;
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    return HARNESS_EXPOSED_PORT_INVALID;
  }
  return undefined;
}

export function validateHarnessServiceName(
  serviceName: string,
  exposedPort: string,
): string | undefined {
  const value = serviceName.trim();
  if (value === '') {
    return exposedPort.trim() === '' ? undefined : HARNESS_SERVICE_NAME_REQUIRED;
  }
  if (value.length > HARNESS_SERVICE_NAME_MAX_LENGTH || !HARNESS_SERVICE_NAME_PATTERN.test(value)) {
    return HARNESS_SERVICE_NAME_INVALID;
  }
  return undefined;
}

/** The comma-separated input the modal edits, split into the wire array. An
 *  entry failing the bare-CLI-word pattern keeps its raw text so the submit
 *  path can report it. */
export function parseHarnessDefaultCommand(text: string): {
  entries: string[];
  error: string | undefined;
} {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const invalid =
    entries.length > HARNESS_DEFAULT_COMMAND_MAX ||
    entries.some((entry) => !HARNESS_DEFAULT_COMMAND_PATTERN.test(entry));
  return {
    entries,
    error: invalid ? HARNESS_DEFAULT_COMMAND_INVALID : undefined,
  };
}

/** #354 — the comma-separated session argv the modal edits. Empty is an
 *  error only for a chat interface; a non-empty array must pass the shared
 *  bounds check. */
export function parseHarnessSessionCommand(
  text: string,
  interfaces: readonly HarnessInterface[],
): { entries: string[]; error: string | undefined } {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length === 0) {
    return {
      entries,
      error: interfaces.includes('chat') ? HARNESS_SESSION_COMMAND_REQUIRED : undefined,
    };
  }
  return {
    entries,
    error: isValidSessionCommand(entries) ? undefined : HARNESS_SESSION_COMMAND_INVALID,
  };
}

export type TemplateTextParseResult =
  | { ok: true; value: HarnessProfileTemplate | null }
  | { ok: false; error: string };
/** The profile-template textarea: empty = no template; otherwise a JSON
 *  object validated by the shared parser (same allow-list as the backend). */
export function parseHarnessProfileTemplateText(text: string): TemplateTextParseResult {
  if (text.trim() === '') {
    return { ok: true, value: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: HARNESS_TEMPLATE_INVALID_JSON };
  }
  const result = parseProfileTemplate(parsed);
  if (!result.ok) {
    return { ok: false, error: result.message };
  }
  return { ok: true, value: result.value };
}

// #91 — the global network policy's host entries. Unlike the agent config's
// allowed websites, the ceiling ACCEPTS `*.domain` wildcards (the matcher
// admits the subdomains, never the apex); a bare `*` is not an entry
// (mode "open" is its representation).
export const CEILING_HOST_REQUIRED = 'Enter a hostname.';
export const CEILING_HOST_INVALID = 'Use a hostname or a *.domain pattern.';
export const CEILING_HOST_BARE_STAR = 'Use mode "open" instead of a bare * entry.';
export const CEILING_HOST_DUPLICATE = 'This host is already in the list.';
// #186 — the list bound the backend enforces on both lists
// (`parseNetworkHostList`, `apps/backend/src/admin/validation.ts`): adding the
// 513th host is refused here instead of surfacing as a raw 400.
export const CEILING_HOSTS_MAX = `An allowlist holds at most ${GLOBAL_NETWORK_HOSTS_MAX} hosts.`;

export function validateCeilingHost(value: string, list: readonly string[]): string | undefined {
  if (list.length >= GLOBAL_NETWORK_HOSTS_MAX) {
    return CEILING_HOSTS_MAX;
  }
  if (value === '') {
    return CEILING_HOST_REQUIRED;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === '*') {
    return CEILING_HOST_BARE_STAR;
  }
  if (normalizeAgentHost(normalized) === undefined) {
    return CEILING_HOST_INVALID;
  }
  if (list.includes(normalized)) {
    return CEILING_HOST_DUPLICATE;
  }
  return undefined;
}

// #92 — the shared-volume registration form (D1): `pvcName` becomes the
// `/sandbox/shared/<name>` mount suffix AND the PVC claim name, so it
// carries the agent-name pattern AND the DNS-1123 subdomain rule (the
// backend's `PVC_NAME_PATTERN`, `apps/backend/src/admin/validation.ts` —
// `_` passes NAME_PATTERN but is not a legal claim label); `displayName`
// is presentation-only but bounded like the harness display name.
export const SHARED_VOLUME_NAME_INVALID = `Use 1-${NAME_MAX_LENGTH} chars of [a-z0-9._-], not starting or ending with punctuation, and a DNS-1123 subdomain (no underscores).`;
export const SHARED_DISPLAY_NAME_TOO_LONG = `Use at most ${NAME_MAX_LENGTH} characters.`;

// The backend's PVC_NAME_PATTERN: dot-separated DNS-1123 labels.
const PVC_NAME_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

export function validateSharedVolumeName(pvcName: string): string | undefined {
  if (
    pvcName.length < 1 ||
    pvcName.length > NAME_MAX_LENGTH ||
    !NAME_PATTERN.test(pvcName) ||
    !PVC_NAME_PATTERN.test(pvcName)
  ) {
    return SHARED_VOLUME_NAME_INVALID;
  }
  return undefined;
}

export function validateSharedDisplayName(displayName: string): string | undefined {
  if (
    displayName.length < 1 ||
    displayName.length > NAME_MAX_LENGTH ||
    hasControlChar(displayName)
  ) {
    return SHARED_DISPLAY_NAME_TOO_LONG;
  }
  return undefined;
}
