import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';

import type { BackendConfig } from './config.js';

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
 * Zero package dependencies: a `node:https` request, not
 * `@kubernetes/client-node` (the M2 lockfile lesson — no new deps).
 */

/** In-cluster SA mount — the pod's own credentials (the chart never
 * templates them; the SA token automount is the pod default). The
 * `ca`/`token` seam parameters are these file PATHS — the reads happen
 * in `defaultRequest` only, so an injected test fake touches no
 * filesystem. */
const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const SA_NAMESPACE_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

/** The one injectable seam — tests pass a fake capturing
 * `(url, ca, token)` (the two SA credential file paths); production
 * uses the default (raw SA-token fetch). */
export type SharedEnvRequest = (
  url: string,
  ca: string,
  token: string,
) => Promise<{ status: number; body: string }>;

// The project's ES2022 lib has no es2024.promise typings for
// Promise.withResolvers (see term.ts:132-137) — a typed local equivalent
// keeps the default request linear: the callback nesting is the https
// response-body accumulation, nothing more.
function withResolvers<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function defaultRequest(
  url: string,
  ca: string,
  token: string,
): Promise<{ status: number; body: string }> {
  const { promise, resolve, reject } = withResolvers<{ status: number; body: string }>();
  // The SA credential reads live HERE — the production-only default
  // path (the namespace fallback in readSharedEnv is the other, config-
  // gated, file touch).
  const caPem = readFileSync(ca, 'utf8');
  const tokenValue = readFileSync(token, 'utf8');
  const req = request(
    url,
    { ca: caPem, rejectUnauthorized: true, headers: { Authorization: `Bearer ${tokenValue}` } },
    (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
      res.on('error', reject);
    },
  );
  req.on('error', reject);
  // Fail loud on a hung API — seeding must never hang. The URL carries
  // the ConfigMap name + namespace, so the timeout message is greppable
  // like its sibling failures.
  req.setTimeout(10_000, () =>
    req.destroy(new Error(`shared env ConfigMap read timed out (GET ${url})`)),
  );
  req.end();
  return promise;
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
 */
export async function readSharedEnv(
  config: BackendConfig,
  request: SharedEnvRequest = defaultRequest,
): Promise<Record<string, string>> {
  const namespace =
    config.sharedEnvNamespace ?? readSaNamespaceFileOrThrow(config.sharedEnvConfigMap);
  const url = `https://kubernetes.default.svc/api/v1/namespaces/${encodeURIComponent(
    namespace,
  )}/configmaps/${encodeURIComponent(config.sharedEnvConfigMap)}`;

  const res = await request(url, SA_CA_PATH, SA_TOKEN_PATH);

  if (res.status === 404) {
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
  let content: string;
  try {
    content = readFileSync(SA_NAMESPACE_PATH, 'utf8').trim();
  } catch (err) {
    throw new Error(
      `sharedEnv namespace is not configured (SHARED_ENV_NAMESPACE) and the ServiceAccount namespace file is not readable: ${(err as Error).message}`,
    );
  }
  if (content.length === 0) {
    throw new Error(
      `sharedEnv namespace is not configured (SHARED_ENV_NAMESPACE) and the ServiceAccount namespace file is empty — ${configMapName} cannot be read`,
    );
  }
  return content;
}
