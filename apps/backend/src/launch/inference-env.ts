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
 * #80 (ADR-012 as landed): the shared-env ConfigMap is read per CREATE
 * call and merged here (with the agent env, #88), then
 * `agents/runtime.ts`'s `composeAgentEnvironment` applies `HOME` last on
 * top; the fixed order lives in `composeAgentEnvironment`'s docblock.
 */

import type { Harness } from '@agents-jukebox/shared';

export const INFERENCE_BASE_URL_KEY = 'JUKEBOX_LLM_BASE_URL';
export const INFERENCE_MODEL_KEY = 'JUKEBOX_LLM_MODEL';

// Defence in depth only: the wrapper shim (term/bootstrap.ts) and the
// opencode JSON builder below always reference these values through a
// double-quoted env expansion or JSON.stringify, never by string-pasting
// them into a shell command. These patterns additionally reject a value
// that could not expand safely even if something upstream slipped.
const BASE_URL_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~-]+)*\/v1$/;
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
    model: `maas/${model}`,
  });
}

/** The per-harness derived template env, keyed by harness. Built fresh on
 * every call from the validated `baseUrl`/`model` pair — no shared state. */
function derivedEnvFor(harness: Harness, baseUrl: string, model: string): Record<string, string> {
  switch (harness) {
    case 'ccbox':
      return {
        ANTHROPIC_BASE_URL: stripTrailingV1(baseUrl),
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
 * shared env for one harness, given the two generic shared-env keys. Both
 * keys unset (neither present in `sharedEnv`) returns `{}` — the
 * "inference wiring is off" case (D3). Exactly one set, an invalid base
 * URL, an invalid model id, or a `sharedEnv` that already defines one of
 * this harness's derived keys, throws.
 */
export function deriveInferenceEnv(
  harness: Harness,
  sharedEnv: Record<string, string>,
): Record<string, string> {
  const baseUrl = sharedEnv[INFERENCE_BASE_URL_KEY];
  const model = sharedEnv[INFERENCE_MODEL_KEY];

  const baseUrlSet = baseUrl !== undefined && baseUrl !== '';
  const modelSet = model !== undefined && model !== '';

  if (!baseUrlSet && !modelSet) {
    return {};
  }
  if (baseUrlSet !== modelSet) {
    const missing = baseUrlSet ? INFERENCE_MODEL_KEY : INFERENCE_BASE_URL_KEY;
    throw new Error(`deriveInferenceEnv: ${missing} must be set together with its counterpart`);
  }
  if (!BASE_URL_PATTERN.test(baseUrl as string)) {
    throw new Error(`deriveInferenceEnv: ${INFERENCE_BASE_URL_KEY} is not a valid MaaS base URL`);
  }
  if (!MODEL_PATTERN.test(model as string)) {
    throw new Error(`deriveInferenceEnv: ${INFERENCE_MODEL_KEY} is not a valid model id`);
  }

  for (const key of derivedKeysFor(harness)) {
    if (Object.hasOwn(sharedEnv, key)) {
      throw new Error(
        `deriveInferenceEnv: shared env key ${key} is reserved for the inference wiring of ${harness}`,
      );
    }
  }

  return derivedEnvFor(harness, baseUrl as string, model as string);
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
