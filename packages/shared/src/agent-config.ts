// Agent configuration wire shapes (#85, ADR-012) shared by the backend
// config API and the frontend (#89): bounds, patterns, validators, the
// reserved-name lists and the secret-shaped-value guard. The reserved list
// must stay a superset of the derived inference keys — change both
// together. No credential value ever passes through this module
// (invariant 3); `isSecretLikeEnvEntry` inspects shapes only and its
// callers report key names, never values.

export const AGENT_HOST_MAX_LENGTH = 253;
export const AGENT_HOSTS_MAX = 100;
// Hostname or *.wildcard; the {1,253} lookahead embeds AGENT_HOST_MAX_LENGTH.
export const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
// A wildcard must cover at least TWO labels after *. ('*.com' rejected);
// the {1,250} lookahead embeds AGENT_HOST_MAX_LENGTH on this branch too
// ('*.' + at most 250 chars = at most 253 total).
export const WILDCARD_HOST_PATTERN =
  /^(?=\*\..{1,250}$)\*\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

// trim + lowercase, then either pattern; undefined when invalid; an
// all-digits-and-dots value (/^[0-9.]+$/ — an IP literal) is rejected.
export function normalizeAgentHost(value: string): string | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || /^[0-9.]+$/.test(normalized)) {
    return undefined;
  }
  if (normalized.startsWith('*.')) {
    return WILDCARD_HOST_PATTERN.test(normalized) ? normalized : undefined;
  }
  return HOSTNAME_PATTERN.test(normalized) ? normalized : undefined;
}

export function isValidAgentHost(value: string): boolean {
  return normalizeAgentHost(value) !== undefined;
}

export const AGENT_ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const AGENT_ENV_NAME_MAX_LENGTH = 128;
export const AGENT_ENV_MAX = 50;
export const AGENT_ENV_VALUE_MAX_LENGTH = 4096;
// Measured as the UTF-16 length of JSON.stringify(env) (≈ bytes for ASCII;
// .length keeps the check deterministic cross-runtime — the frontend reuses it).
export const AGENT_ENV_BYTES_MAX = 8192;

export const AGENT_ENV_RESERVED_NAMES: readonly string[] = [
  'HOME',
  'PATH',
  'USER',
  // #378 — Hermes's state directory is platform-set on the agent volume: the
  // hmbox image wrappers derive it from `$HOME`, and `composeAgentEnvironment`
  // forces it for hmbox (the term shim does too), so neither an agent env nor
  // a shared-env value may move Hermes state off the persisted volume.
  'HERMES_HOME',
  // the harness-agnostic union of the derived inference keys
  // (apps/backend/src/launch/inference-env.ts derivedEnvFor/derivedKeysFor):
  'JUKEBOX_LLM_BASE_URL',
  'JUKEBOX_LLM_MODEL',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_DISABLE_MODELS_FETCH',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'AIAND_BASE_URL',
]; // verified verbatim against derivedEnvFor's six harness branches
export const AGENT_ENV_RESERVED_PREFIXES: readonly string[] = ['TMUX', 'JUKEBOX_'];

// Exact match or startsWith any prefix.
export function isReservedAgentEnvName(name: string): boolean {
  return (
    AGENT_ENV_RESERVED_NAMES.includes(name) ||
    AGENT_ENV_RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

// Placeholder VALUES belong to the credential relay (#87); the NAME side of
// the openshell:* family is impossible by construction (':' fails the name pattern).
export const AGENT_ENV_PLACEHOLDER_PREFIX = 'openshell:';

// Delimiter-delimited — TOKENIZERS_PARALLELISM's TOKEN is followed by I
// (no match); OPENAI_API_KEY, MY_SECRET, DB_PASSWORD match.
const SECRET_LIKE_NAME = /(^|_)(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|CREDENTIAL|PRIVATE_KEY)(_|$)/;
const SECRET_LIKE_VALUE_PATTERNS: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^xox[abprs]-[A-Za-z0-9-]{10,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[A-Za-z0-9+/]{40,}={0,2}$/,
];
// Extends the shared-env.ts CREDENTIAL_LOOKING_KEY precedent (a warn) into
// a rejection with tighter patterns. `sk-…` and JWT values carry an
// arbitrary tail ('Bearer sk-…'), so those two match anywhere in the
// value (the sk- form needs a non-alphanumeric left boundary so an
// ordinary word like 'Task-force-budget-allocation' does not trip it);
// the rest are anchored.
export function isSecretLikeEnvEntry(name: string, value: string): boolean {
  if (SECRET_LIKE_NAME.test(name)) {
    return true;
  }
  for (const pattern of SECRET_LIKE_VALUE_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(value);
}

export function findSecretLikeEnvKeys(env: Record<string, string>): string[] {
  return Object.keys(env).filter(
    (k) => typeof env[k] === 'string' && isSecretLikeEnvEntry(k, env[k] as string),
  );
}

export interface AgentConfig {
  allowedHosts: string[];
  env: Record<string, string>;
  configVersion: number;
  appliedGeneration: number;
  restartRequired: boolean; // derived: configVersion > appliedConfigVersion (in the store/readers)
  updatedAt: string | null; // ISO; null = never written
}

export interface UpdateAgentConfigRequest {
  allowedHosts: string[];
  env: Record<string, string>;
}
