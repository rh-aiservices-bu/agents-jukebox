// Admin body validation (#90, 10.1; #94, 10.5): pure parsers for the admin
// harness POST/PUT bodies and the quotas PUT body, over the shared bounds and
// patterns (`packages/shared/src/harness-catalog.ts`, `quotas.ts`, reused by
// the frontend mirrors). Every failure is a 400 with the unified
// `{ error: { code, message } }` shape (the `agents/validation.ts:29-51`
// convention). `profile_template` is validated through the shared allow-list
// parser: no credential value and no request-driven field (`envVars`, `host`,
// `id`) can pass (invariant 3).
import type { SharedProviderAccessRule } from '@agents-jukebox/shared';
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_ENV_NAME_MAX_LENGTH,
  AGENT_ENV_NAME_PATTERN,
  AGENT_HOSTS_MAX,
  GLOBAL_NETWORK_HOSTS_MAX,
  HARNESS_CPU_PATTERN,
  HARNESS_DEFAULT_COMMAND_MAX,
  HARNESS_DEFAULT_COMMAND_PATTERN,
  HARNESS_DIGEST_PATTERN,
  HARNESS_DISPLAY_NAME_MAX_LENGTH,
  HARNESS_IMAGE_PATTERN,
  HARNESS_INTERFACES,
  HARNESS_NAMES,
  HARNESS_PIN_METADATA_MAX_LENGTH,
  HARNESS_SERVICE_NAME_MAX_LENGTH,
  HARNESS_SERVICE_NAME_PATTERN,
  HARNESS_VOLUME_SIZE_PATTERN,
  type Harness,
  type HarnessInterface,
  type HarnessProfileTemplate,
  hasControlChar,
  isConsoleChannelHost,
  isExposureDeclared,
  isHarnessInterface,
  isValidQuotaValue,
  isValidSessionCommand,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  normalizeAgentHost,
  parseImagePin,
  parseProfileTemplate,
  QUOTAS_MAX_VALUE,
  SESSION_COMMAND_MAX_TOKENS,
  SHARED_REGISTRY_TEXT_MAX_LENGTH,
  type UpdateGlobalNetworkPolicyRequest,
  type UpdateHarnessRequest,
  type UpdateQuotasRequest,
} from '@agents-jukebox/shared';

import {
  type AgentErrorBody,
  agentError,
  CONSOLE_HOST_RESERVED_MESSAGE,
} from '../agents/access.js';
import type { Validated } from '../agents/validation.js';
import type { CreateHarnessRowInput } from '../db/index.js';

const CREATE_KEYS = [
  'key',
  'displayName',
  'image',
  'tag',
  'digest',
  'defaultCommand',
  'cpu',
  'memory',
  'volumeSize',
  'enabled',
  'profileTemplate',
  'exposedPort',
  'serviceName',
  'interfaces',
  'sessionCommand',
  'sessionResume',
] as const;

// `key` is immutable: it lives in the PUT path, never in the body.
const UPDATE_KEYS = CREATE_KEYS.filter((key) => key !== 'key');

// #94/#143/#374 — the quotas PUT body's keys (all optional, at least one
// required). The three minutes fields: 0 disables (periods) / forbids (cap).
const QUOTA_UPDATE_KEYS = [
  'maxAgentsPerUser',
  'maxRunningAgentsPerUser',
  'maxKeptVolumesPerUser',
  'idleStopMinutes',
  'idleStopTerminalMinutes',
  'maxKeepRunningMinutes',
] as const;
// #92 r1 L5 — a legal PVC claim name is a DNS-1123 subdomain (the same
// grammar `driver-config.ts` asserts at compose time): dot-separated labels
// of [a-z0-9-]. `NAME_PATTERN` alone admits `_`, which would pass parsing
// and then fail at the Kubernetes boundary — rejected here instead.
const PVC_NAME_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

const INVALID_IMAGE_MESSAGE =
  'image must be a pinned reference of the form name:tag@sha256:<digest>';
const INVALID_DEFAULT_COMMAND_MESSAGE = `defaultCommand must be an array of at most ${HARNESS_DEFAULT_COMMAND_MAX} bare lowercase CLI words`;
// #354 — the session-layer declaration (migration 022).
const INVALID_INTERFACES_MESSAGE =
  'interfaces must be an array of chat, terminal and web, each at most once';
const INVALID_SESSION_COMMAND_MESSAGE =
  `sessionCommand must be an array of 1-${SESSION_COMMAND_MAX_TOKENS} argv tokens ` +
  '(a word or a flag such as --model / --flag=value), 64 bytes per token and 256 bytes total';
const SESSION_COMMAND_REQUIRED_MESSAGE = 'a chat interface needs a non-empty sessionCommand';
const INVALID_SESSION_RESUME_MESSAGE = 'sessionResume must be true or false';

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

function isBoundedText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && !hasControlChar(v);
}

/** A nullable metadata field: absent (`undefined`) or explicit `null` both
 *  parse to `null`; a present value must be the bounded text. */
function parseNullableText(
  value: unknown,
  max: number,
  code: string,
  name: string,
): Validated<string | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (!isBoundedText(value, max)) {
    return fail(code, `${name} must be 1-${max} characters without control characters, or null`);
  }
  return ok(value);
}

// #113 — the service name becomes part of the exposed service's host
// (`<workspace>--<sandbox>--<name>`), so only an RFC 1123 label passes; the
// message names the grammar, never the submitted value.
const INVALID_SERVICE_NAME_MESSAGE = `serviceName must be 1-${HARNESS_SERVICE_NAME_MAX_LENGTH} lowercase letters, digits or interior hyphens (an RFC 1123 label)`;

function parseServiceName(value: unknown): Validated<string | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (
    !isBoundedText(value, HARNESS_SERVICE_NAME_MAX_LENGTH) ||
    !HARNESS_SERVICE_NAME_PATTERN.test(value)
  ) {
    return fail('invalid_service_name', INVALID_SERVICE_NAME_MESSAGE);
  }
  return ok(value);
}

/**
 * #113 — the exposure pair, checked against the row that WILL be stored:
 * the create parser passes its body values, the PUT route passes the merged
 * (body over stored) pair. A port requires a name; a name without a port is
 * allowed (stored, unused). Defensively re-runs `isExposureDeclared` so a
 * value that slipped past `parseServiceName` still cannot land.
 */
export function exposurePairError(
  exposedPort: number | null | undefined,
  serviceName: string | null | undefined,
): AgentErrorBody | undefined {
  if (exposedPort === null || exposedPort === undefined) {
    return undefined;
  }
  if (serviceName === null || serviceName === undefined) {
    return agentError('invalid_service_name', 'serviceName is required when exposedPort is set');
  }
  if (!isExposureDeclared({ exposedPort, serviceName })) {
    return agentError('invalid_service_name', INVALID_SERVICE_NAME_MESSAGE);
  }
  return undefined;
}

function parseImage(value: unknown): Validated<string> {
  if (typeof value !== 'string' || !HARNESS_IMAGE_PATTERN.test(value)) {
    return fail('invalid_image', INVALID_IMAGE_MESSAGE);
  }
  return ok(value);
}

function parseDefaultCommand(value: unknown): Validated<string[]> {
  if (value === undefined) {
    return ok([]);
  }
  if (!Array.isArray(value) || value.length > HARNESS_DEFAULT_COMMAND_MAX) {
    return fail('invalid_default_command', INVALID_DEFAULT_COMMAND_MESSAGE);
  }
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !HARNESS_DEFAULT_COMMAND_PATTERN.test(entry)) {
      return fail('invalid_default_command', INVALID_DEFAULT_COMMAND_MESSAGE);
    }
    entries.push(entry);
  }
  return ok(entries);
}

/** #354 — `interfaces`: absent = `['terminal']` (the SQL default); an array
 *  of the three shared values, deduped preserving first occurrence. */
function parseInterfaces(value: unknown): Validated<HarnessInterface[]> {
  if (value === undefined) {
    return ok(['terminal']);
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > HARNESS_INTERFACES.length) {
    return fail('invalid_interfaces', INVALID_INTERFACES_MESSAGE);
  }
  const entries: HarnessInterface[] = [];
  for (const entry of value) {
    if (!isHarnessInterface(entry)) {
      return fail('invalid_interfaces', INVALID_INTERFACES_MESSAGE);
    }
    if (!entries.includes(entry)) {
      entries.push(entry);
    }
  }
  return ok(entries);
}

/** #354 — `sessionCommand`: absent/`[]` = `[]`; a non-empty array must pass
 *  `isValidSessionCommand` (the one shared bounds check). */
function parseSessionCommand(value: unknown): Validated<string[]> {
  if (value === undefined) {
    return ok([]);
  }
  if (!Array.isArray(value)) {
    return fail('invalid_session_command', INVALID_SESSION_COMMAND_MESSAGE);
  }
  if (value.length === 0) {
    return ok([]);
  }
  if (!isValidSessionCommand(value)) {
    return fail('invalid_session_command', INVALID_SESSION_COMMAND_MESSAGE);
  }
  return ok(value);
}

/** #354 — `sessionResume`: absent = false (the SQL default). */
function parseSessionResume(value: unknown): Validated<boolean> {
  if (value === undefined) {
    return ok(false);
  }
  if (typeof value !== 'boolean') {
    return fail('invalid_session_resume', INVALID_SESSION_RESUME_MESSAGE);
  }
  return ok(value);
}

/** #354 — the cross-field rule on the row that WILL be stored: a `chat`
 *  interface needs a non-empty valid `sessionCommand`. The create parser
 *  applies it body-only; the PUT route passes the merged (body over stored)
 *  pair and answers 400 `invalid_session_command`. */
export function chatCommandError(
  interfaces: readonly HarnessInterface[],
  command: readonly string[],
): AgentErrorBody | undefined {
  if (!interfaces.includes('chat')) {
    return undefined;
  }
  if (!isValidSessionCommand(command)) {
    return agentError('invalid_session_command', SESSION_COMMAND_REQUIRED_MESSAGE);
  }
  return undefined;
}

function parseCpu(value: unknown): Validated<string> {
  if (typeof value !== 'string' || !HARNESS_CPU_PATTERN.test(value)) {
    return fail('invalid_cpu', 'cpu must be whole cores or millicores (e.g. 2 or 500m)');
  }
  return ok(value);
}

function parseMemory(value: unknown): Validated<string> {
  if (typeof value !== 'string' || !HARNESS_VOLUME_SIZE_PATTERN.test(value)) {
    return fail('invalid_memory', 'memory must be a size such as 4Gi');
  }
  return ok(value);
}

function parseVolumeSize(value: unknown): Validated<string | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (typeof value !== 'string' || !HARNESS_VOLUME_SIZE_PATTERN.test(value)) {
    return fail('invalid_volume_size', 'volumeSize must be a size such as 10Gi, or null');
  }
  return ok(value);
}

function parseEnabled(value: unknown): Validated<boolean> {
  if (value === undefined) {
    return ok(true);
  }
  if (typeof value !== 'boolean') {
    return fail('invalid_enabled', 'enabled must be true or false');
  }
  return ok(value);
}

/** The digest metadata: absent/null, or the bare 64-hex digest the pin
 *  carries (the edit modal always resends it). */
function parseDigest(value: unknown): Validated<string | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (typeof value !== 'string' || !HARNESS_DIGEST_PATTERN.test(value)) {
    return fail(
      'invalid_digest',
      'digest must be the 64 lowercase hex characters of the pin, or null',
    );
  }
  return ok(value);
}

function parseExposedPort(value: unknown): Validated<number | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    return fail(
      'invalid_exposed_port',
      'exposedPort must be an integer between 1 and 65535, or null',
    );
  }
  return ok(value);
}

function parseProfileTemplateField(value: unknown): Validated<HarnessProfileTemplate | null> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  const parsed = parseProfileTemplate(value);
  if (!parsed.ok) {
    return fail('invalid_profile_template', parsed.message);
  }
  return ok(parsed.value);
}

// `tag`/`digest` are the pin's metadata: a write that sets `image` may omit
// them (they are derived) or repeat them, but a value that contradicts the
// pin is refused — the row can never disagree with its own image.
function pinMetadata(
  image: string,
  tag: Validated<string | null>,
  digest: Validated<string | null>,
): Validated<{ tag: string | null; digest: string | null }> {
  const pin = parseImagePin(image);
  const derivedTag = pin?.tag ?? null;
  const derivedDigest = pin?.digest ?? null;
  if (tag.ok && tag.value !== null && tag.value !== derivedTag) {
    return fail('invalid_tag', 'tag must match the image pin');
  }
  if (digest.ok && digest.value !== null && digest.value !== derivedDigest) {
    return fail('invalid_digest', 'digest must match the image pin');
  }
  return ok({ tag: derivedTag, digest: derivedDigest });
}

export function parseCreateHarnessBody(body: unknown): Validated<CreateHarnessRowInput> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, CREATE_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (typeof body.key !== 'string' || !HARNESS_NAMES.includes(body.key as Harness)) {
    return fail('invalid_harness', `harness key must be one of: ${HARNESS_NAMES.join(', ')}`);
  }
  const key = body.key as Harness;

  const image = parseImage(body.image);
  if (!image.ok) {
    return image;
  }
  const cpu = parseCpu(body.cpu);
  if (!cpu.ok) {
    return cpu;
  }
  const memory = parseMemory(body.memory);
  if (!memory.ok) {
    return memory;
  }
  const displayName = parseNullableText(
    body.displayName,
    HARNESS_DISPLAY_NAME_MAX_LENGTH,
    'invalid_display_name',
    'displayName',
  );
  if (!displayName.ok) {
    return displayName;
  }
  const tag = parseNullableText(body.tag, HARNESS_PIN_METADATA_MAX_LENGTH, 'invalid_tag', 'tag');
  if (!tag.ok) {
    return tag;
  }
  const digest = parseDigest(body.digest);
  if (!digest.ok) {
    return digest;
  }
  const defaultCommand = parseDefaultCommand(body.defaultCommand);
  if (!defaultCommand.ok) {
    return defaultCommand;
  }
  // #354 — the session-layer declaration; a chat row needs a valid command.
  const interfaces = parseInterfaces(body.interfaces);
  if (!interfaces.ok) {
    return interfaces;
  }
  const sessionCommand = parseSessionCommand(body.sessionCommand);
  if (!sessionCommand.ok) {
    return sessionCommand;
  }
  const sessionResume = parseSessionResume(body.sessionResume);
  if (!sessionResume.ok) {
    return sessionResume;
  }
  const sessionError = chatCommandError(interfaces.value, sessionCommand.value);
  if (sessionError !== undefined) {
    return { ok: false, body: sessionError };
  }
  const volumeSize = parseVolumeSize(body.volumeSize);
  if (!volumeSize.ok) {
    return volumeSize;
  }
  const enabled = parseEnabled(body.enabled);
  if (!enabled.ok) {
    return enabled;
  }
  const profileTemplate = parseProfileTemplateField(body.profileTemplate);
  if (!profileTemplate.ok) {
    return profileTemplate;
  }
  const exposedPort = parseExposedPort(body.exposedPort);
  if (!exposedPort.ok) {
    return exposedPort;
  }
  const serviceName = parseServiceName(body.serviceName);
  if (!serviceName.ok) {
    return serviceName;
  }
  const pairError = exposurePairError(exposedPort.value, serviceName.value);
  if (pairError !== undefined) {
    return { ok: false, body: pairError };
  }
  const pin = pinMetadata(image.value, tag, digest);
  if (!pin.ok) {
    return pin;
  }

  return ok({
    key,
    displayName: displayName.value,
    image: image.value,
    tag: pin.value.tag,
    digest: pin.value.digest,
    defaultCommand: defaultCommand.value,
    cpu: cpu.value,
    memory: memory.value,
    volumeSize: volumeSize.value,
    enabled: enabled.value,
    profileTemplate: profileTemplate.value,
    exposedPort: exposedPort.value,
    serviceName: serviceName.value,
    interfaces: interfaces.value,
    sessionCommand: sessionCommand.value,
    sessionResume: sessionResume.value,
  });
}

export function parseUpdateHarnessBody(body: unknown): Validated<UpdateHarnessRequest> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, UPDATE_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (Object.keys(body).length === 0) {
    return fail('invalid_body', 'request body must set at least one field');
  }
  const patch: UpdateHarnessRequest = {};

  if (body.displayName !== undefined) {
    const parsed = parseNullableText(
      body.displayName,
      HARNESS_DISPLAY_NAME_MAX_LENGTH,
      'invalid_display_name',
      'displayName',
    );
    if (!parsed.ok) {
      return parsed;
    }
    patch.displayName = parsed.value;
  }
  if (body.image !== undefined) {
    const parsed = parseImage(body.image);
    if (!parsed.ok) {
      return parsed;
    }
    patch.image = parsed.value;
  }
  // Derived AFTER the image: a body that also sets tag/digest must agree
  // with the pin (pinMetadata), otherwise they follow it.
  const nextImage = patch.image;
  if (nextImage !== undefined) {
    const tag = parseNullableText(body.tag, HARNESS_PIN_METADATA_MAX_LENGTH, 'invalid_tag', 'tag');
    if (!tag.ok) {
      return tag;
    }
    const digest = parseDigest(body.digest);
    if (!digest.ok) {
      return digest;
    }
    const pin = pinMetadata(nextImage, tag, digest);
    if (!pin.ok) {
      return pin;
    }
    patch.tag = pin.value.tag;
    patch.digest = pin.value.digest;
  } else {
    if (body.tag !== undefined) {
      const tag = parseNullableText(
        body.tag,
        HARNESS_PIN_METADATA_MAX_LENGTH,
        'invalid_tag',
        'tag',
      );
      if (!tag.ok) {
        return tag;
      }
      patch.tag = tag.value;
    }
    if (body.digest !== undefined) {
      const digest = parseDigest(body.digest);
      if (!digest.ok) {
        return digest;
      }
      patch.digest = digest.value;
    }
  }
  if (body.defaultCommand !== undefined) {
    const parsed = parseDefaultCommand(body.defaultCommand);
    if (!parsed.ok) {
      return parsed;
    }
    patch.defaultCommand = parsed.value;
  }
  // #354 — parsed individually; the cross-field chat/command rule runs in
  // the route against the merged row (the stored command is unknown here).
  if (body.interfaces !== undefined) {
    const parsed = parseInterfaces(body.interfaces);
    if (!parsed.ok) {
      return parsed;
    }
    patch.interfaces = parsed.value;
  }
  if (body.sessionCommand !== undefined) {
    const parsed = parseSessionCommand(body.sessionCommand);
    if (!parsed.ok) {
      return parsed;
    }
    patch.sessionCommand = parsed.value;
  }
  if (body.sessionResume !== undefined) {
    const parsed = parseSessionResume(body.sessionResume);
    if (!parsed.ok) {
      return parsed;
    }
    patch.sessionResume = parsed.value;
  }
  if (body.cpu !== undefined) {
    const parsed = parseCpu(body.cpu);
    if (!parsed.ok) {
      return parsed;
    }
    patch.cpu = parsed.value;
  }
  if (body.memory !== undefined) {
    const parsed = parseMemory(body.memory);
    if (!parsed.ok) {
      return parsed;
    }
    patch.memory = parsed.value;
  }
  if (body.volumeSize !== undefined) {
    const parsed = parseVolumeSize(body.volumeSize);
    if (!parsed.ok) {
      return parsed;
    }
    patch.volumeSize = parsed.value;
  }
  if (body.enabled !== undefined) {
    const parsed = parseEnabled(body.enabled);
    if (!parsed.ok) {
      return parsed;
    }
    patch.enabled = parsed.value;
  }
  if (body.profileTemplate !== undefined) {
    const parsed = parseProfileTemplateField(body.profileTemplate);
    if (!parsed.ok) {
      return parsed;
    }
    patch.profileTemplate = parsed.value;
  }
  if (body.exposedPort !== undefined) {
    const parsed = parseExposedPort(body.exposedPort);
    if (!parsed.ok) {
      return parsed;
    }
    patch.exposedPort = parsed.value;
  }
  if (body.serviceName !== undefined) {
    const parsed = parseServiceName(body.serviceName);
    if (!parsed.ok) {
      return parsed;
    }
    patch.serviceName = parsed.value;
  }

  return ok(patch);
}

// #91 — the global network policy body. The whole document is written (last
// write wins), so unlike the harness PUT every field is required and nothing
// is optional-but-empty. A bare `*` is refused in either list (mode `open`
// is its representation); exact hostnames and `*.domain` patterns are legal
// in BOTH lists (the ceiling matcher applies the same wildcard rule to the
// allowlist and the blocklist).
const GLOBAL_NETWORK_POLICY_KEYS = ['mode', 'allowedHosts', 'blockedHosts'] as const;

const INVALID_HOST_MESSAGE = 'entries must be hostnames or *.domain patterns';

function parseNetworkMode(value: unknown): Validated<'allowlist' | 'open'> {
  if (value === 'allowlist' || value === 'open') {
    return ok(value);
  }
  return fail('invalid_mode', 'mode must be "allowlist" or "open"');
}

function parseNetworkHostList(
  value: unknown,
  field: 'allowedHosts' | 'blockedHosts',
  code: string,
): Validated<string[]> {
  if (!Array.isArray(value)) {
    return fail(code, `${field} must be an array of hostnames`);
  }
  if (value.length > GLOBAL_NETWORK_HOSTS_MAX) {
    return fail(code, `${field} holds at most ${GLOBAL_NETWORK_HOSTS_MAX} entries`);
  }
  const hosts: string[] = [];
  for (const member of value) {
    if (typeof member !== 'string' || hasControlChar(member)) {
      return fail(code, `${field} entries must be plain hostname strings`);
    }
    if (member.trim() === '*') {
      // The open ceiling has its own representation; a bare `*` as an entry
      // would let the mode and the lists disagree.
      return fail(code, 'a bare * is not an entry — use mode "open" instead');
    }
    const host = normalizeAgentHost(member);
    if (host === undefined) {
      return fail(code, `${field} ${INVALID_HOST_MESSAGE}`);
    }
    if (!hosts.includes(host)) {
      hosts.push(host);
    }
  }
  return ok(hosts);
}

export function parseUpdateGlobalNetworkPolicyBody(
  body: unknown,
): Validated<UpdateGlobalNetworkPolicyRequest> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, GLOBAL_NETWORK_POLICY_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  const mode = parseNetworkMode(body.mode);
  if (!mode.ok) {
    return mode;
  }
  const allowedHosts = parseNetworkHostList(
    body.allowedHosts,
    'allowedHosts',
    'invalid_allowed_hosts',
  );
  if (!allowedHosts.ok) {
    return allowedHosts;
  }
  const blockedHosts = parseNetworkHostList(
    body.blockedHosts,
    'blockedHosts',
    'invalid_blocked_hosts',
  );
  if (!blockedHosts.ok) {
    return blockedHosts;
  }
  if (mode.value === 'allowlist' && allowedHosts.value.length === 0) {
    // An empty ceiling denies every host: a deploy error, not a policy.
    return fail('invalid_allowed_hosts', 'allowlist mode needs at least one allowed host');
  }
  if (mode.value === 'open' && allowedHosts.value.length > 0) {
    return fail(
      'invalid_allowed_hosts',
      'open mode admits every host — allowedHosts must be empty',
    );
  }
  return ok({
    mode: mode.value,
    allowedHosts: allowedHosts.value,
    blockedHosts: blockedHosts.value,
  });
}

/**
 * `PUT /api/admin/quotas` body (#94/#143): at least one of the three limits,
 * each an integer in `0..QUOTAS_MAX_VALUE` (the `AGENT_MAX_PER_USER` bound at
 * `agents/limits.ts`; `0 = no cap`). Unknown keys are refused (the
 * harness-body rule) so a typo can never silently edit nothing.
 */
export function parseUpdateQuotasBody(body: unknown): Validated<UpdateQuotasRequest> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, QUOTA_UPDATE_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  const patch: UpdateQuotasRequest = {};
  if (body.maxAgentsPerUser !== undefined) {
    if (!isValidQuotaValue(body.maxAgentsPerUser)) {
      return fail(
        'invalid_max_agents_per_user',
        `maxAgentsPerUser must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = no cap)`,
      );
    }
    patch.maxAgentsPerUser = body.maxAgentsPerUser;
  }
  if (body.maxRunningAgentsPerUser !== undefined) {
    if (!isValidQuotaValue(body.maxRunningAgentsPerUser)) {
      return fail(
        'invalid_max_running_agents_per_user',
        `maxRunningAgentsPerUser must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = no cap)`,
      );
    }
    patch.maxRunningAgentsPerUser = body.maxRunningAgentsPerUser;
  }
  if (body.maxKeptVolumesPerUser !== undefined) {
    if (!isValidQuotaValue(body.maxKeptVolumesPerUser)) {
      return fail(
        'invalid_max_kept_volumes_per_user',
        `maxKeptVolumesPerUser must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = no cap)`,
      );
    }
    patch.maxKeptVolumesPerUser = body.maxKeptVolumesPerUser;
  }
  if (body.idleStopMinutes !== undefined) {
    if (!isValidQuotaValue(body.idleStopMinutes)) {
      return fail(
        'invalid_idle_stop_minutes',
        `idleStopMinutes must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = disabled)`,
      );
    }
    patch.idleStopMinutes = body.idleStopMinutes;
  }
  if (body.idleStopTerminalMinutes !== undefined) {
    if (!isValidQuotaValue(body.idleStopTerminalMinutes)) {
      return fail(
        'invalid_idle_stop_terminal_minutes',
        `idleStopTerminalMinutes must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = disabled)`,
      );
    }
    patch.idleStopTerminalMinutes = body.idleStopTerminalMinutes;
  }
  if (body.maxKeepRunningMinutes !== undefined) {
    if (!isValidQuotaValue(body.maxKeepRunningMinutes)) {
      return fail(
        'invalid_max_keep_running_minutes',
        `maxKeepRunningMinutes must be an integer between 0 and ${QUOTAS_MAX_VALUE} (0 = forbidden)`,
      );
    }
    patch.maxKeepRunningMinutes = body.maxKeepRunningMinutes;
  }
  if (Object.keys(patch).length === 0) {
    return fail('invalid_body', 'request body must set at least one field');
  }
  return ok(patch);
}

// #92 — the shared-registry registration bodies (D1/D3, additive). The
// same ok/fail/bounded-text discipline as the harness parser above;
// `hosts` reuse the agent-config host bounds and the wildcard refusal
// follows the PUT-config precedent (a stored wildcard would brick every
// composition). One 400 code per route; the message disambiguates.

const SHARED_PROVIDER_KEYS = [
  'providerName',
  'displayName',
  'harness',
  'hosts',
  'envVar',
  'bindingRefs',
  'accessRule',
] as const;
/** #454 — the logical binding names one registration may answer. */
export const SHARED_PROVIDER_BINDING_REFS_MAX = 8;
const SHARED_VOLUME_KEYS = ['pvcName', 'displayName', 'description'] as const;

export interface ParsedSharedProviderBody {
  providerName: string;
  displayName: string;
  harness: string | null;
  hosts: string[];
  envVar: string;
  /** #454 — logical binding names (absent when none were supplied). */
  bindingRefs?: string[];
  /** #608 — who may attach. */
  accessRule?: SharedProviderAccessRule;
}

export interface ParsedUpdateSharedProviderBody {
  accessRule: SharedProviderAccessRule;
}

export interface ParsedSharedVolumeBody {
  pvcName: string;
  displayName: string;
  description: string;
}

export function parseCreateSharedProviderBody(
  body: unknown,
  publicOrigin?: string,
): Validated<ParsedSharedProviderBody> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, SHARED_PROVIDER_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (!isBoundedText(body.providerName, SHARED_REGISTRY_TEXT_MAX_LENGTH)) {
    return fail(
      'invalid_shared_provider',
      `providerName must be 1-${SHARED_REGISTRY_TEXT_MAX_LENGTH} characters without control characters`,
    );
  }
  if (!isBoundedText(body.displayName, NAME_MAX_LENGTH)) {
    return fail(
      'invalid_shared_provider',
      `displayName must be 1-${NAME_MAX_LENGTH} characters without control characters`,
    );
  }
  // D2's parser-side validation, no FK: a harness DELETE must never orphan
  // or block registry rows.
  let harness: string | null = null;
  if (body.harness !== undefined && body.harness !== null) {
    if (typeof body.harness !== 'string' || !HARNESS_NAMES.includes(body.harness as Harness)) {
      return fail('invalid_shared_provider', `harness must be one of: ${HARNESS_NAMES.join(', ')}`);
    }
    harness = body.harness;
  }
  if (
    !Array.isArray(body.hosts) ||
    body.hosts.length === 0 ||
    body.hosts.length > AGENT_HOSTS_MAX
  ) {
    return fail(
      'invalid_shared_provider',
      `hosts must be a non-empty array of at most ${AGENT_HOSTS_MAX} hostnames`,
    );
  }
  const hosts: string[] = [];
  for (const member of body.hosts) {
    if (typeof member !== 'string' || hasControlChar(member)) {
      return fail('invalid_shared_provider', 'hosts entries must be plain hostname strings');
    }
    const host = normalizeAgentHost(member);
    if (host === undefined) {
      return fail('invalid_shared_provider', 'hosts entries must be exact hostnames');
    }
    if (host.startsWith('*.')) {
      // The PUT-config wildcard precedent (agents/routes.ts): a stored
      // wildcard would brick every composition — the composer throws on it.
      return fail(
        'invalid_shared_provider',
        'hosts entries must be exact hostnames; *.domain wildcards are not supported',
      );
    }
    // #354 — endpoint exclusivity (S18): the console's own host is the
    // session channel's endpoint and cannot enter any non-platform source.
    if (publicOrigin !== undefined && isConsoleChannelHost(host, publicOrigin)) {
      return fail('console_host_reserved', CONSOLE_HOST_RESERVED_MESSAGE);
    }
    if (!hosts.includes(host)) {
      hosts.push(host);
    }
  }
  if (
    typeof body.envVar !== 'string' ||
    body.envVar.length === 0 ||
    body.envVar.length > AGENT_ENV_NAME_MAX_LENGTH ||
    !AGENT_ENV_NAME_PATTERN.test(body.envVar)
  ) {
    return fail(
      'invalid_shared_provider',
      `envVar must match ^[A-Z_][A-Z0-9_]*$ and be at most ${AGENT_ENV_NAME_MAX_LENGTH} characters`,
    );
  }
  let bindingRefs: string[] | undefined;
  if (body.bindingRefs !== undefined) {
    if (
      !Array.isArray(body.bindingRefs) ||
      body.bindingRefs.length === 0 ||
      body.bindingRefs.length > SHARED_PROVIDER_BINDING_REFS_MAX
    ) {
      return fail(
        'invalid_shared_provider',
        `bindingRefs must be a non-empty array of at most ${SHARED_PROVIDER_BINDING_REFS_MAX} names`,
      );
    }
    bindingRefs = [];
    for (const member of body.bindingRefs) {
      // Normalize before the bounds check: a whitespace-only member would
      // otherwise pass the raw-length test and persist as an empty key
      // (#454 acceptance).
      const ref = typeof member === 'string' ? member.trim() : member;
      if (!isBoundedText(ref, SHARED_REGISTRY_TEXT_MAX_LENGTH)) {
        return fail(
          'invalid_shared_provider',
          'bindingRefs entries must be 1-255 characters without control characters',
        );
      }
      if (!bindingRefs.includes(ref)) {
        bindingRefs.push(ref);
      }
    }
  }
  // #608 — optional accessRule; validated against the shared union shape.
  let accessRule: SharedProviderAccessRule | undefined;
  if (body.accessRule !== undefined) {
    const parsedRule = parseAccessRuleValue(body.accessRule);
    if (!parsedRule.ok) return parsedRule as Validated<never>;
    accessRule = parsedRule.value;
  }
  return ok({
    providerName: body.providerName,
    displayName: body.displayName,
    harness,
    hosts,
    envVar: body.envVar,
    ...(bindingRefs !== undefined ? { bindingRefs } : {}),
    ...(accessRule !== undefined ? { accessRule } : {}),
  });
}

const SHARED_PROVIDER_UPDATE_KEYS = ['accessRule'] as const;

export function parseUpdateSharedProviderBody(
  body: unknown,
): Validated<ParsedUpdateSharedProviderBody> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, SHARED_PROVIDER_UPDATE_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  if (body.accessRule === undefined) {
    return fail('invalid_shared_provider', 'accessRule is required');
  }
  const parsed = parseAccessRuleValue(body.accessRule);
  if (!parsed.ok) return parsed;
  return ok({ accessRule: parsed.value });
}

function parseAccessRuleValue(value: unknown): Validated<SharedProviderAccessRule> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(
      'invalid_shared_provider',
      'accessRule must be an object with kind "everyone" or "restricted"',
    );
  }
  const obj = value as Record<string, unknown>;
  if (obj.kind === 'everyone') {
    if (Object.keys(obj).length !== 1) {
      return fail(
        'invalid_shared_provider',
        'accessRule kind "everyone" must have no other fields',
      );
    }
    return ok({ kind: 'everyone' });
  }
  if (obj.kind === 'restricted') {
    if (!Array.isArray(obj.users) || !Array.isArray(obj.groups)) {
      return fail(
        'invalid_shared_provider',
        'accessRule kind "restricted" needs users and groups arrays',
      );
    }
    const users: string[] = [];
    const groups: string[] = [];
    for (const entry of obj.users) {
      if (
        typeof entry !== 'string' ||
        entry.trim().length === 0 ||
        entry.trim().length > SHARED_REGISTRY_TEXT_MAX_LENGTH ||
        hasControlChar(entry)
      ) {
        return fail(
          'invalid_shared_provider',
          'accessRule users entries must be 1-255 characters without control characters',
        );
      }
      const trimmed = entry.trim();
      if (!users.includes(trimmed)) users.push(trimmed);
    }
    for (const entry of obj.groups) {
      if (
        typeof entry !== 'string' ||
        entry.trim().length === 0 ||
        entry.trim().length > SHARED_REGISTRY_TEXT_MAX_LENGTH ||
        hasControlChar(entry)
      ) {
        return fail(
          'invalid_shared_provider',
          'accessRule groups entries must be 1-255 characters without control characters',
        );
      }
      const trimmed = entry.trim();
      if (!trimmed.startsWith('/')) {
        return fail(
          'invalid_shared_provider',
          'accessRule groups must be full Keycloak paths starting with /',
        );
      }
      if (!groups.includes(trimmed)) groups.push(trimmed);
    }
    if (users.length === 0 && groups.length === 0) {
      return fail(
        'invalid_shared_provider',
        'accessRule kind "restricted" needs at least one user or group',
      );
    }
    return ok({ kind: 'restricted', users, groups });
  }
  return fail('invalid_shared_provider', 'accessRule kind must be "everyone" or "restricted"');
}

export function parseCreateSharedVolumeBody(body: unknown): Validated<ParsedSharedVolumeBody> {
  if (!isPlainObject(body)) {
    return fail('invalid_body', 'request body must be a JSON object');
  }
  if (!hasOnlyKeys(body, SHARED_VOLUME_KEYS)) {
    return fail('invalid_body', 'request body contains an unsupported field');
  }
  // D1 — pvc_name is the registry key AND the mount-name component, so it
  // must satisfy NAME_PATTERN/NAME_MAX_LENGTH AND be a legal PVC name:
  // the claimName the driver composes from it is a DNS-1123 subdomain
  // (driver-config.ts asserts it at compose time), and `_` is not legal
  // there — `a_b` would pass NAME_PATTERN and then fail (or 404/500)
  // at the Kubernetes boundary. Dot-separated DNS labels only.
  if (
    typeof body.pvcName !== 'string' ||
    body.pvcName.length < 1 ||
    body.pvcName.length > NAME_MAX_LENGTH ||
    !NAME_PATTERN.test(body.pvcName) ||
    !PVC_NAME_PATTERN.test(body.pvcName)
  ) {
    return fail(
      'invalid_shared_volume',
      `pvcName must be 1-${NAME_MAX_LENGTH} chars of [a-z0-9._-], not starting or ending with punctuation, and a DNS-1123 subdomain (no underscores; it becomes the /sandbox/shared/<name> mount suffix and the PVC claim name)`,
    );
  }
  if (!isBoundedText(body.displayName, NAME_MAX_LENGTH)) {
    return fail(
      'invalid_shared_volume',
      `displayName must be 1-${NAME_MAX_LENGTH} characters without control characters`,
    );
  }
  let description = '';
  if (body.description !== undefined) {
    if (
      typeof body.description !== 'string' ||
      body.description.length > AGENT_DESCRIPTION_MAX_LENGTH ||
      hasControlChar(body.description)
    ) {
      return fail(
        'invalid_shared_volume',
        `description must be a string of at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters without control characters`,
      );
    }
    description = body.description;
  }
  return ok({
    pvcName: body.pvcName,
    displayName: body.displayName,
    description,
  });
}
