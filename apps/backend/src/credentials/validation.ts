// Credential body validation (#87, ADR-012 § Design 3): pure parser for
// `POST /api/agents/:id/credentials`, reusing the agent API's `Validated`
// convention and #85's shared bounds. Every failure is a 400 with the
// unified `{ error: { code, message } }` shape.
//
// ADR-012 § Amendment 2026-10-23: the credential env var must be the name
// the CLI reads natively (`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
// `CODEX_API_KEY`, `OPENCODE_API_KEY`, `AIAND_API_KEY`) — those five names
// are ACCEPTED here even though #85 reserves some of them for the
// non-secret agent-env channel, so qwen cannot work otherwise. The
// credential-reserved set is therefore composed from the exported pieces
// below instead of calling `isReservedAgentEnvName` (which would reject the
// five native names).
//
// ADR-012 § Amendment (profiles): OpenShell never broadens a credential
// boundary from a base-URL env var — the profile must name each host. So
// credential hosts are exact hostnames only (`*.domain` rejected here even
// though #85 accepts it for `allowedHosts`), lowercase-normalized.
//
// `value` is relayed byte-exact: not trimmed, not normalized, no charset
// restriction beyond no control characters (a key may legitimately contain
// `+/=`, spaces never matter but are kept). Rejection messages name the
// credential name, the env-var name, or an index — never a value, never a
// value prefix (invariant 3).

import {
  AGENT_ENV_NAME_MAX_LENGTH,
  AGENT_ENV_NAME_PATTERN,
  AGENT_ENV_VALUE_MAX_LENGTH,
  AGENT_HOSTS_MAX,
  type AgentCredential,
  hasControlChar,
  isConnectionCredentialName,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  normalizeAgentHost,
  type OfferingConnection,
} from '@agents-jukebox/shared';

import { type AgentErrorBody, agentError } from '../agents/access.js';

export type Validated<T> = { ok: true; value: T } | { ok: false; body: AgentErrorBody };

export interface CreateCredentialFields {
  name: string;
  envVar: string;
  hosts: string[];
  value: string;
  /** #455 — the explicit offering connection link, when supplied. */
  connectionId?: string;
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

// The credential-reserved env names ≠ #85's agent-env reserved list. The
// five native credential names (`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
// `CODEX_API_KEY`, `OPENCODE_API_KEY`, `AIAND_API_KEY`) are deliberately
// absent — they are the ADR-012 amendment's whole point. Reject only the
// exact system names, the two prefixes, and every name
// `launch/inference-env.ts`'s `deriveInferenceEnv` can set (the derived
// base-URL/model keys — a credential must never collide with the
// non-secret inference wiring).
const CREDENTIAL_RESERVED_EXACT: readonly string[] = [
  'HOME',
  'PATH',
  'USER',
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
];

const CREDENTIAL_RESERVED_PREFIXES: readonly string[] = ['TMUX', 'JUKEBOX_'];

function isReservedCredentialEnvName(name: string): boolean {
  return (
    CREDENTIAL_RESERVED_EXACT.includes(name) ||
    CREDENTIAL_RESERVED_PREFIXES.some((p) => name.startsWith(p))
  );
}

const INVALID_CREDENTIAL_NAME_MESSAGE =
  'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation';
const INVALID_ENV_VAR_MESSAGE =
  'envVar must match ^[A-Z_][A-Z0-9_]*$ and be at most 128 characters';
const INVALID_HOSTS_MESSAGE = 'hosts must be an array of 1-100 hostnames';
const INVALID_HOST_MESSAGE = 'each host must be an exact hostname (no wildcards, no IP literals)';
const INVALID_VALUE_MESSAGE_PREFIX =
  'value must be a string of at most 4096 characters without control characters';

export function parseCreateCredentialBody(
  body: unknown,
  options?: {
    /** #369 r4 / #455 — the agent offering's declared connections: a name
     *  equal to one of their ids follows the schema's id pattern (which may
     *  end in `-`) instead of the user-name rules, and `connectionId` may
     *  only name a `source: user` connection. */
    connections?: readonly OfferingConnection[];
  },
): Validated<CreateCredentialFields> {
  if (
    !isPlainObject(body) ||
    !hasOnlyKeys(body, ['name', 'envVar', 'hosts', 'value', 'connectionId'])
  ) {
    return fail(
      'invalid_body',
      'request body must be a JSON object with name, envVar, hosts and value',
    );
  }
  const { name, envVar, hosts, value, connectionId } = body;
  const declaredConnections = options?.connections ?? [];
  const connectionName =
    typeof name === 'string' &&
    isConnectionCredentialName(name) &&
    declaredConnections.some((connection) => connection.id === name);
  if (
    typeof name !== 'string' ||
    name.length < 1 ||
    name.length > NAME_MAX_LENGTH ||
    (!NAME_PATTERN.test(name) && !connectionName)
  ) {
    return fail('invalid_credential_name', INVALID_CREDENTIAL_NAME_MESSAGE);
  }
  if (
    typeof envVar !== 'string' ||
    !AGENT_ENV_NAME_PATTERN.test(envVar) ||
    envVar.length > AGENT_ENV_NAME_MAX_LENGTH
  ) {
    return fail('invalid_env_var', INVALID_ENV_VAR_MESSAGE);
  }
  if (isReservedCredentialEnvName(envVar)) {
    return fail('reserved_env_var', `envVar is reserved: ${envVar}`);
  }
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > AGENT_HOSTS_MAX) {
    return fail('invalid_hosts', INVALID_HOSTS_MESSAGE);
  }
  const normalizedHosts: string[] = [];
  for (let i = 0; i < hosts.length; i += 1) {
    const entry = hosts[i];
    if (typeof entry !== 'string') {
      return fail('invalid_host', `${INVALID_HOST_MESSAGE} (index ${i})`);
    }
    // #85's normalizer: trim + lowercase, rejects IP literals; a wildcard
    // (accepted there for allowedHosts) is rejected here per the profiles
    // amendment — the profile must name each host.
    const normalized = normalizeAgentHost(entry);
    if (normalized === undefined || normalized.startsWith('*.')) {
      return fail('invalid_host', `${INVALID_HOST_MESSAGE} (index ${i})`);
    }
    normalizedHosts.push(normalized);
  }
  const dedupedHosts = [...new Set(normalizedHosts)].sort();
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > AGENT_ENV_VALUE_MAX_LENGTH ||
    hasControlChar(value)
  ) {
    // The message carries only the bounds, never the value or a prefix.
    return fail('invalid_value', INVALID_VALUE_MESSAGE_PREFIX);
  }
  // #455 — the explicit link: only a declared USER connection can be
  // satisfied by a relayed credential (an organization one is a provider).
  if (connectionId !== undefined) {
    const linked =
      typeof connectionId === 'string' &&
      declaredConnections.some(
        (connection) => connection.id === connectionId && connection.source === 'user',
      );
    if (!linked) {
      return fail(
        'invalid_connection_link',
        'connectionId must name a declared user connection of this agent',
      );
    }
  }
  const fields: CreateCredentialFields = {
    name,
    envVar,
    hosts: dedupedHosts,
    value,
    ...(connectionId !== undefined ? { connectionId } : {}),
  };
  return { ok: true, value: fields };
}

// Re-exported so the store/tests can name the wire type without importing
// the shared package twice in one file.
export type { AgentCredential };
