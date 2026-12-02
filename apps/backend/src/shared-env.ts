import type { BackendConfig } from './config.js';
import {
  createKubernetesRequest,
  KUBERNETES_API_BASE_URL,
  readServiceAccountNamespace,
  SA_CA_PATH,
  SA_TOKEN_PATH,
} from './kube/request.js';

/**
 * Shared NON-SECRET env (ADR-006 channel 1): the backend reads the
 * shared-env ConfigMap via its own ServiceAccount credentials —
 * `GET /api/v1/namespaces/<ns>/configmaps/<name>` against
 * `https://kubernetes.default.svc`, bearer token from the pod's SA
 * mount. The entries are baked into the six workload templates at
 * create time (ADR-006:23-26 — "the console backend reads a ConfigMap
 * of shared non-secret env vars … and injects them into every sandbox
 * it launches").
 *
 * #80 (ADR-014 amended): there is no template anymore — every agent
 * sandbox is created inline, so `agents/runtime.ts`'s
 * `composeAgentEnvironment` reads this per CREATE call and merges it with
 * the agent env (#88) and the derived inference env, HOME applied last
 * (R2); the fixed order lives in `composeAgentEnvironment`'s docblock.
 *
 * Zero package dependencies: the request lives in `kube/request.ts`
 * (`node:https`, not `@kubernetes/client-node` — the M2 lockfile lesson).
 */

/** The one injectable seam — tests pass a fake capturing
 * `(url, ca, token)` (the two SA credential file paths); production uses
 * the default, whose file reads happen in the `kube/request.ts` client
 * (lazily, per call), so an injected fake touches no filesystem. */
export type SharedEnvRequest = (
  url: string,
  ca: string,
  token: string,
) => Promise<{ status: number; body: string }>;

const kube = createKubernetesRequest({
  timeoutMessage: ({ url }) => `shared env ConfigMap read timed out (GET ${url})`,
});

function defaultRequest(
  url: string,
  ca: string,
  token: string,
): Promise<{ status: number; body: string }> {
  return kube({ method: 'GET', url, caPath: ca, tokenPath: token });
}

/** Keys that look like credentials — channel 1 holds non-secret values
 * only (invariant 6; ADR-006 channel 2 = providers, #38). Found here, a
 * key is WARNED about and included anyway (channel-1 env is agent-readable
 * by design; the warn documents the misconfiguration — S6's
 * `warn_credential_env_vars` precedent). Never rejected, never copied
 * into a secret path. */
const CREDENTIAL_LOOKING_KEY = /(password|passwd|secret|token|api[_-]?key|credential)/i;

/** Reserved Object.prototype keys — a `env[key] = value` with one of
 * these (notably `__proto__`, where JSON.parse creates an own key the
 * literal syntax would not) would invoke the inherited accessor and
 * swap the record's [[Prototype]] instead of setting an own entry
 * (SEC-39-01). */
const RESERVED_ENV_KEYS: Record<string, boolean> = {
  __proto__: true,
  constructor: true,
  prototype: true,
};

/**
 * Read the shared-env ConfigMap's `data` as `Record<string, string>`.
 *
 * Semantics (ADR-006 channel 1 + the loadConfig fail-loud convention):
 * - 404 → `{}` + a warning (an absent ConfigMap must not fail seeding —
 *   "Empty ConfigMap → no env entries"; templates seed bare).
 * - any other non-200 → THROW (a miswired Role must not silently seed
 *   bare templates — 403 = the Role/RoleBinding is not wired).
 * - 200 → the ConfigMap's string `data` (never `binaryData` — channel-1
 *   env values are strings).
 *
 * Namespace: `config.sharedEnvNamespace`, else the SA's own namespace
 * file (the chart templates the ConfigMap into the backend's namespace,
 * so the SA-namespace fallback is correct by construction). Neither set
 * nor readable → throw (do not seed bare templates silently).
 *
 * #302: `options.requireConfigMap` turns the 404 arm into a throw. The
 * credential-path composition cannot tell "no inference wiring" from "the
 * ConfigMap the chart should have created is missing", and guessing wrong
 * composes the wrong provider path (an ops repair would even rewrite live
 * `/maas/v1/**` profiles back to `/v1/**`), so the console boot read and
 * `ops/cli.js credential-profiles` pass it. The sandbox-env read keeps the
 * documented 404 → `{}` (an absent ConfigMap seeds bare templates).
 */
export interface SharedEnvReadOptions {
  requireConfigMap?: boolean;
}

export async function readSharedEnv(
  config: BackendConfig,
  request: SharedEnvRequest = defaultRequest,
  options: SharedEnvReadOptions = {},
): Promise<Record<string, string>> {
  const namespace =
    config.sharedEnvNamespace ?? readSaNamespaceFileOrThrow(config.sharedEnvConfigMap);
  const url = `${KUBERNETES_API_BASE_URL}/api/v1/namespaces/${encodeURIComponent(
    namespace,
  )}/configmaps/${encodeURIComponent(config.sharedEnvConfigMap)}`;

  const res = await request(url, SA_CA_PATH, SA_TOKEN_PATH);

  if (res.status === 404) {
    if (options.requireConfigMap) {
      throw new Error(
        `SHARED_ENV_CONFIGMAP ${config.sharedEnvConfigMap} not found in namespace ${namespace}`,
      );
    }
    console.warn(
      `shared env ConfigMap ${config.sharedEnvConfigMap} not found in namespace ${namespace} — agent sandboxes will see no shared env`,
    );
    return {};
  }
  if (res.status !== 200) {
    throw new Error(
      `SHARED_ENV_CONFIGMAP ${config.sharedEnvConfigMap} read failed with HTTP ${res.status} in namespace ${namespace}`,
    );
  }

  let parsed: { data?: Record<string, string | null> };
  try {
    parsed = JSON.parse(res.body) as { data?: Record<string, string | null> };
  } catch {
    // 200 with a non-JSON body (captive proxy page, misrouted response) —
    // same fail-loud shape as the non-200 arm, so the ConfigMap name and
    // namespace are in every failure message an operator greps for.
    throw new Error(
      `SHARED_ENV_CONFIGMAP ${config.sharedEnvConfigMap} read failed: unparseable body (HTTP 200) in namespace ${namespace}`,
    );
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.data ?? {})) {
    if (value === null || value === undefined) {
      continue;
    }
    // SEC-39-01: `__proto__`/`constructor`/`prototype` would hit the
    // inherited accessors on assignment; JSON numbers/bools/objects are
    // not env strings — skip both (a conformant ConfigMap is unaffected).
    if (Object.hasOwn(RESERVED_ENV_KEYS, key) || typeof value !== 'string') {
      continue;
    }
    if (CREDENTIAL_LOOKING_KEY.test(key)) {
      console.warn(
        `shared env key "${key}" looks like a credential — included anyway (channel 1 env is agent-readable by design; secrets belong to provider channel 2)`,
      );
    }
    env[key] = value;
  }
  return env;
}

function readSaNamespaceFileOrThrow(configMapName: string): string {
  return readServiceAccountNamespace({
    unreadable: (cause) =>
      `sharedEnv namespace is not configured (SHARED_ENV_NAMESPACE) and the ServiceAccount namespace file is not readable: ${cause}`,
    empty: () =>
      `sharedEnv namespace is not configured (SHARED_ENV_NAMESPACE) and the ServiceAccount namespace file is empty — ${configMapName} cannot be read`,
  });
}
