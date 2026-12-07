/**
 * Per-harness MaaS inference env, derived from the two ADR-006 channel 1
 * shared-env keys (#70, spike S-C).
 *
 * Provenance: spike S-C (`docs/project/spikes/S15-maas-first-call.md`)
 * proved, per harness, which native env var (or CLI flag, handled by the
 * term bootstrap's wrapper shim instead — `term/bootstrap.ts`) each CLI
 * reads for the MaaS base URL and model. Template env cannot alias one variable to another (S-C Q3), so
 * this module maps the two generic keys onto each harness's own variable
 * names. The env-var *names* are harness knowledge and live in code, next
 * to `HARNESS_STATE_DIRS`; only the *values* (the base URL and model) are
 * deploy config, read from the shared-env ConfigMap.
 *
 * D3 (fail loud): a caller that sets exactly one of the two keys, an
 * invalid URL, an invalid model id, or a shared env that already carries
 * one of the keys this module would derive, gets a thrown `Error` naming
 * the offending key — never the value (the ops CLI output contract,
 * invariant 3). Setting neither key is the "inference wiring is off"
 * state: `harnessEnvironment` then returns `sharedEnv` unchanged, so
 * existing installs that never set the keys keep today's behaviour.
 *
 * #230 (M19-b): the optional third key `JUKEBOX_ANTHROPIC_BASE_URL` (the
 * MaaS Anthropic base — the opt-in translating proxy's Route when enabled)
 * is an INPUT key, not a derived one: it adds no reservation to
 * `derivedKeysFor`. ccbox derives `ANTHROPIC_BASE_URL` from it (trailing
 * `/v1` stripped) and the cxbox term shim reads it at run time for codex's
 * `base_url` (#125); no other harness derives anything from it. Set without
 * the `JUKEBOX_LLM_BASE_URL`/`JUKEBOX_LLM_MODEL` pair it fails loud naming
 * itself, and unset or `''` is byte-identical to the pre-#230 derivation.
 *
 * #80 (ADR-012 as landed): the shared-env ConfigMap is read per CREATE
 * call and merged here (with the agent env, #88), then
 * `agents/runtime.ts`'s `composeAgentEnvironment` applies `HOME` last on
 * top; the fixed order lives in `composeAgentEnvironment`'s docblock.
 */

import type { Harness } from '@agents-jukebox/shared';

export const INFERENCE_BASE_URL_KEY = 'JUKEBOX_LLM_BASE_URL';
export const INFERENCE_MODEL_KEY = 'JUKEBOX_LLM_MODEL';
// #230 (M19-b) — the optional third channel-1 key: the MaaS Anthropic base
// (the opt-in translating proxy's Route, or MaaS itself). An INPUT key, not
// a derived one (no reservation). ccbox uses it for `ANTHROPIC_BASE_URL`;
// cxbox (#125) uses it for codex's `base_url` in the term shim and for its
// relayed-credential endpoint path (the Responses translator).
export const INFERENCE_ANTHROPIC_BASE_URL_KEY = 'JUKEBOX_ANTHROPIC_BASE_URL';

// Defence in depth only: the wrapper shim (term/bootstrap.ts) and the
// opencode JSON builder below always reference these values through a
// double-quoted env expansion or JSON.stringify, never by string-pasting
// them into a shell command. These patterns additionally reject a value
// that could not expand safely even if something upstream slipped.
// Exported (#230): the translating proxy's `UPSTREAM_BASE_URL` is validated
// against the SAME pattern, so the three MaaS URLs cannot disagree.
export const MAAS_BASE_URL_PATTERN =
  /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~-]+)*\/v1$/;
// #302 — the relayed-credential endpoint path when nothing moves it: the
// MaaS `/v1/**` API every harness talks to. `relayEndpointPath` derives it
// for ccbox and cxbox from `JUKEBOX_ANTHROPIC_BASE_URL`;
// `credentials/profiles.ts`
// uses this constant as the generated profile's default path, so the two
// cannot drift.
export const RELAY_ENDPOINT_PATH_DEFAULT = '/v1/**';
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;

function stripTrailingV1(baseUrl: string): string {
  return baseUrl.slice(0, -'/v1'.length);
}

/** Last path segment of the model id, used as opencode's display name. */
function modelShortName(model: string): string {
  const parts = model.split('/');
  return parts[parts.length - 1] ?? model;
}

function opencodeConfigContent(baseUrl: string, model: string): string {
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: {
      maas: {
        npm: '@ai-sdk/openai-compatible',
        name: 'RHOAI MaaS',
        options: {
          baseURL: baseUrl,
          apiKey: '{env:OPENCODE_API_KEY}',
        },
        models: {
          [model]: { name: modelShortName(model) },
        },
      },
    },
    // #356 (M23) — approvals are the product: without a permission block
    // OpenCode auto-approves every tool call, so no `permission_request`
    // ever reaches the console. `edit` + `bash` are the S19-proven pair;
    // the console maps the options to allow_once/allow_session/deny.
    permission: { edit: 'ask', bash: 'ask' },
    model: `maas/${model}`,
  });
}

/** The per-harness derived template env, keyed by harness. Built fresh on
 * every call from the validated `baseUrl`/`model` pair — no shared state.
 * `anthropicBaseUrl` (#230) feeds ccbox's derived env only: the optional
 * `JUKEBOX_ANTHROPIC_BASE_URL`, whose `/v1` is stripped exactly as
 * `baseUrl`'s is today. No other harness derives from it (cxbox's shim reads
 * the key at run time, #125). */
function derivedEnvFor(
  harness: Harness,
  baseUrl: string,
  model: string,
  anthropicBaseUrl?: string,
): Record<string, string> {
  switch (harness) {
    case 'ccbox':
      return {
        ANTHROPIC_BASE_URL: stripTrailingV1(anthropicBaseUrl ?? baseUrl),
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
    case 'ocbox':
      return {
        OPENCODE_CONFIG_CONTENT: opencodeConfigContent(baseUrl, model),
        OPENCODE_DISABLE_MODELS_FETCH: 'true',
      };
    case 'qcbox':
      return {
        OPENAI_BASE_URL: baseUrl,
        OPENAI_MODEL: model,
      };
    case 'cxbox':
      // codex ignores OPENAI_BASE_URL/env entirely (S-C); its wiring is the
      // wrapper shim (term/bootstrap.ts), driven by the plain JUKEBOX_LLM_*
      // shared env. No derived template env.
      return {};
    case 'ompbox':
      return {
        AIAND_BASE_URL: baseUrl,
      };
    case 'hmbox':
      // #378 — the image's $HERMES_HOME/config.yaml references these two;
      // Hermes expands ${VAR} at config load (spike S24). config.yaml is
      // authoritative on the ACP path: OPENAI_BASE_URL alone is ignored and
      // OPENAI_MODEL is never read. OPENAI_API_KEY comes from the
      // credential profile, not this derivation.
      return {
        OPENAI_BASE_URL: baseUrl,
        OPENAI_MODEL: model,
      };
    default:
      // Exhaustiveness guard — HARNESS_NAMES covers every Harness.
      throw new Error(`deriveInferenceEnv: unknown harness ${JSON.stringify(harness)}`);
  }
}

/** The set of derived keys `derivedEnvFor` could produce for this harness,
 * used by the D3 collision check against the caller's own `sharedEnv`. */
function derivedKeysFor(harness: Harness): readonly string[] {
  // A placeholder base URL/model pair that satisfies both patterns, used
  // only to enumerate the keys this harness's derivation would set.
  return Object.keys(derivedEnvFor(harness, 'https://example.invalid/v1', 'placeholder/model'));
}

/**
 * Pure: the per-harness env `harnessEnvironment` adds on top of the plain
 * shared env for one harness, given the generic shared-env keys. Both
 * `JUKEBOX_LLM_BASE_URL`/`JUKEBOX_LLM_MODEL` unset (neither present in
 * `sharedEnv`) returns `{}` — the "inference wiring is off" case (D3).
 * Exactly one of the pair set, an invalid base URL, an invalid model id, or
 * a `sharedEnv` that already defines one of this harness's derived keys,
 * throws.
 *
 * #230: `JUKEBOX_ANTHROPIC_BASE_URL` is an optional third INPUT key. ccbox
 * derives `ANTHROPIC_BASE_URL` from it (the opt-in translating proxy's base)
 * and the cxbox term shim reads it for codex's `base_url` (#125); no other
 * harness derives from it after the shared validation. It still requires the
 * pair (which supplies the model ids) — set alone it throws naming itself —
 * and unset or `''` is today's behaviour byte-for-byte.
 */
export function deriveInferenceEnv(
  harness: Harness,
  sharedEnv: Record<string, string>,
): Record<string, string> {
  const baseUrl = sharedEnv[INFERENCE_BASE_URL_KEY];
  const model = sharedEnv[INFERENCE_MODEL_KEY];
  const anthropicBaseUrl = sharedEnv[INFERENCE_ANTHROPIC_BASE_URL_KEY];

  const baseUrlSet = baseUrl !== undefined && baseUrl !== '';
  const modelSet = model !== undefined && model !== '';
  const anthropicBaseUrlSet = anthropicBaseUrl !== undefined && anthropicBaseUrl !== '';

  if (!baseUrlSet && !modelSet) {
    if (anthropicBaseUrlSet) {
      throw new Error(
        `deriveInferenceEnv: ${INFERENCE_ANTHROPIC_BASE_URL_KEY} requires ${INFERENCE_BASE_URL_KEY} and ${INFERENCE_MODEL_KEY}`,
      );
    }
    return {};
  }
  if (baseUrlSet !== modelSet) {
    const missing = baseUrlSet ? INFERENCE_MODEL_KEY : INFERENCE_BASE_URL_KEY;
    throw new Error(`deriveInferenceEnv: ${missing} must be set together with its counterpart`);
  }
  if (!MAAS_BASE_URL_PATTERN.test(baseUrl as string)) {
    throw new Error(`deriveInferenceEnv: ${INFERENCE_BASE_URL_KEY} is not a valid MaaS base URL`);
  }
  if (!MODEL_PATTERN.test(model as string)) {
    throw new Error(`deriveInferenceEnv: ${INFERENCE_MODEL_KEY} is not a valid model id`);
  }
  // Validated for EVERY harness: a malformed shared env is a deploy error
  // whichever harness is being created (the key name only, never a value).
  if (anthropicBaseUrlSet && !MAAS_BASE_URL_PATTERN.test(anthropicBaseUrl as string)) {
    throw new Error(
      `deriveInferenceEnv: ${INFERENCE_ANTHROPIC_BASE_URL_KEY} is not a valid MaaS base URL`,
    );
  }

  for (const key of derivedKeysFor(harness)) {
    if (Object.hasOwn(sharedEnv, key)) {
      throw new Error(
        `deriveInferenceEnv: shared env key ${key} is reserved for the inference wiring of ${harness}`,
      );
    }
  }

  return derivedEnvFor(
    harness,
    baseUrl as string,
    model as string,
    anthropicBaseUrlSet ? (anthropicBaseUrl as string) : undefined,
  );
}

/**
 * `{...sharedEnv, ...derived}` for one harness — the env
 * `agents/runtime.ts`'s `composeAgentCreateRequest` sends on the inline
 * create spec (#80; there is no template to bake it into anymore).
 * Throws (via `deriveInferenceEnv`) on a key collision: `shared env key
 * <K> is reserved for the inference wiring of <harness>` (key name only,
 * never a value).
 */
export function harnessEnvironment(
  harness: Harness,
  sharedEnv: Record<string, string>,
): Record<string, string> {
  return { ...sharedEnv, ...deriveInferenceEnv(harness, sharedEnv) };
}

/** #302 — the endpoint path a relayed credential's provider profile grants
 *  for one harness. The profile governs connect-time egress and value
 *  substitution (ADR-012), so it must name the API the harness actually
 *  calls. ccbox talks to `JUKEBOX_ANTHROPIC_BASE_URL`'s path — the MaaS
 *  Anthropic route `/v1/**` by default, or the opt-in translating proxy's
 *  `/maas/v1/**` when the chart computes that key (#230) — and cxbox (#125)
 *  calls the same base: codex appends `/responses` to it, so the proxy's
 *  `/maas/v1/**` is its API whenever the key is set. Every other harness
 *  keeps the fixed MaaS `/v1/**`.
 *
 *  Pure and total: an absent/`''`/malformed/unparseable value falls back to
 *  `/v1/**` here (a malformed key already fails the sandbox create loud in
 *  `deriveInferenceEnv`, so no credential can be in use against it; an
 *  unparseable one is caught so a create can never throw after its row is
 *  stored). The profile's `port` stays fixed at 443 (#87: the request has
 *  no port field), so a hand-set base with another port composes an
 *  endpoint that cannot match — fail-closed DENY, never a wider grant. A
 *  catalog profile template's own `endpoints[].path` still wins over this
 *  value (`applyProfileTemplate`, #90).
 */
export function relayEndpointPath(
  harness: Harness,
  sharedEnv: Readonly<Record<string, string>>,
): string {
  if (harness !== 'ccbox' && harness !== 'cxbox') {
    return RELAY_ENDPOINT_PATH_DEFAULT;
  }
  const anthropicBaseUrl = sharedEnv[INFERENCE_ANTHROPIC_BASE_URL_KEY];
  if (anthropicBaseUrl === undefined || anthropicBaseUrl === '') {
    return RELAY_ENDPOINT_PATH_DEFAULT;
  }
  if (!MAAS_BASE_URL_PATTERN.test(anthropicBaseUrl)) {
    return RELAY_ENDPOINT_PATH_DEFAULT;
  }
  let pathname: string;
  try {
    // The host class is looser than the WHATWG host parser (e.g.
    // `https://999.999.999.999/v1` matches the pattern and throws), so the
    // parse is guarded: an unparseable value falls back to the default
    // (connect-time deny, never a widened grant). Parsing also collapses
    // dot segments, matching the URL the sandbox derives.
    pathname = new URL(anthropicBaseUrl).pathname;
  } catch {
    return RELAY_ENDPOINT_PATH_DEFAULT;
  }
  return `${pathname.replace(/\/+$/, '')}/**`;
}
