import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { AGENT_ID_PATTERN, HARNESS_VOLUME_SIZE_PATTERN } from '@agents-jukebox/shared';
import { positiveIntEnv } from '../config.js';

/**
 * Per-agent PVC lifecycle (#79): a `agent-<id>` RWX PersistentVolumeClaim
 * created on `POST /api/agents` (waited for Bound before the route
 * answers), deleted on `deleteData=true`, otherwise relabeled orphaned on
 * `deleteData=false`.
 *
 * Zero package dependencies: a `node:https` request, not
 * `@kubernetes/client-node` (the M2 lockfile lesson — no new deps). The
 * Kubernetes REST seam duplicates the shape of `shared-env.ts`'s SA
 * request/namespace plumbing (that module is retired in M8; duplication
 * accepted here rather than coupling the two).
 */

export const AGENT_LABEL_KEY = 'agents-jukebox.io/agent';
export const ORPHANED_LABEL_KEY = 'agents-jukebox.io/orphaned';
export const ATTACHABLE_LABEL_KEY = 'openshell.ai/sandbox-attachable';
export const ATTACHABLE_WORKSPACE_LABEL_KEY = 'openshell.ai/sandbox-attachable-workspace';

const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const SA_NAMESPACE_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

export interface AgentVolumeConfig {
  // AGENT_VOLUME_STORAGE_CLASS, default '' = omit storageClassName (the
  // cluster's own default class). #79 round-1 boundary F2: on this
  // cluster the cluster-default class is WaitForFirstConsumer/RWO, which
  // never binds without a pod — every POST would wait the full
  // `bindTimeoutMs` and then 502. The chart (`agentVolumes.storageClass`)
  // and dev-install both always set this to the Immediate RWX class, so
  // the trap only bites a backend run started outside the chart (e.g.
  // `pnpm dev` against a real cluster without the env set). Left as a
  // non-required env (not a boot-time failure) because unit tests and
  // most local runs use a fake `KubeRequest` and never reach a real
  // storage class at all.
  storageClass: string;
  size: string; // AGENT_VOLUME_SIZE, default '10Gi', must match HARNESS_VOLUME_SIZE_PATTERN
  bindTimeoutMs: number; // AGENT_VOLUME_BIND_TIMEOUT_MS, default 60000
  // AGENT_VOLUME_NAMESPACE, optional; unset/'' = SA namespace file, read
  // lazily at first call. #79 round-1 boundary F5: this MUST equal the
  // gateway's sandbox namespace (the admission check and the RBAC Role
  // both assume it) — the chart never sets it, so in practice it is
  // always the console's own ServiceAccount namespace. Documented, not
  // wired to a chart value, until a multi-namespace need exists.
  namespace?: string;
}

export function loadAgentVolumeConfig(env: Record<string, string | undefined>): AgentVolumeConfig {
  const size = env.AGENT_VOLUME_SIZE ?? '10Gi';
  if (!HARNESS_VOLUME_SIZE_PATTERN.test(size)) {
    throw new Error(`AGENT_VOLUME_SIZE value ${size} is not a valid size (e.g. 10Gi)`);
  }
  return {
    storageClass: env.AGENT_VOLUME_STORAGE_CLASS ?? '',
    size,
    bindTimeoutMs: positiveIntEnv(env, 'AGENT_VOLUME_BIND_TIMEOUT_MS', 60_000),
    namespace: env.AGENT_VOLUME_NAMESPACE || undefined,
  };
}

export type KubeRequest = (req: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string; // e.g. /api/v1/namespaces/<ns>/persistentvolumeclaims/<name>
  body?: unknown; // JSON-serialised by the default request
  contentType?: string; // 'application/json' | 'application/merge-patch+json'
}) => Promise<{ status: number; body: string }>;

// The project's ES2022 lib has no es2024.promise typings for
// Promise.withResolvers (see shared-env.ts) — a typed local equivalent.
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

function defaultRequest(req: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  contentType?: string;
}): Promise<{ status: number; body: string }> {
  const { promise, resolve, reject } = withResolvers<{ status: number; body: string }>();
  const ca = readFileSync(SA_CA_PATH, 'utf8');
  const token = readFileSync(SA_TOKEN_PATH, 'utf8');
  const bodyStr = req.body !== undefined ? JSON.stringify(req.body) : undefined;
  const httpReq = request(
    `https://kubernetes.default.svc${req.path}`,
    {
      method: req.method,
      ca,
      rejectUnauthorized: true,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(bodyStr !== undefined ? { 'Content-Type': req.contentType ?? 'application/json' } : {}),
        Accept: 'application/json',
      },
    },
    (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
      res.on('error', reject);
    },
  );
  httpReq.on('error', reject);
  httpReq.setTimeout(10_000, () =>
    httpReq.destroy(new Error(`agent volume ${req.method} ${req.path} timed out`)),
  );
  if (bodyStr !== undefined) {
    httpReq.write(bodyStr);
  }
  httpReq.end();
  return promise;
}

function readSaNamespaceFileOrThrow(): string {
  let content: string;
  try {
    content = readFileSync(SA_NAMESPACE_PATH, 'utf8').trim();
  } catch (err) {
    throw new Error(
      `AGENT_VOLUME_NAMESPACE is not configured and the ServiceAccount namespace file is not readable: ${(err as Error).message}`,
    );
  }
  if (content.length === 0) {
    throw new Error(
      'AGENT_VOLUME_NAMESPACE is not configured and the ServiceAccount namespace file is empty',
    );
  }
  return content;
}

export function agentVolumeName(agentId: string): string {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new Error(`agentId is not a canonical UUID: ${JSON.stringify(agentId)}`);
  }
  return `agent-${agentId}`;
}

// #79 round-1 security M1: `remove`/`orphan` take a bare `volumeName`
// string (no `agentId` to re-derive it from), so this is the only guard
// between a corrupted/mismatched caller value and a DELETE/PATCH against
// an arbitrary PVC name in the namespace the console's Role covers
// (which also holds the gateway's and the database's own PVCs). Built
// from `AGENT_ID_PATTERN` so it accepts exactly what `agentVolumeName`
// produces and nothing else.
const AGENT_VOLUME_NAME_PATTERN = new RegExp(`^agent-${AGENT_ID_PATTERN.source.slice(1)}`);

/** #143 — the boolean twin of the guard, so a route param can be refused
 *  without a thrown error (the kept-volume purge's first barrier). */
export function isAgentVolumeName(name: string): boolean {
  return AGENT_VOLUME_NAME_PATTERN.test(name);
}

function assertAgentVolumeName(volumeName: string): void {
  if (!isAgentVolumeName(volumeName)) {
    throw new Error(
      `volumeName is not a canonical agent-<uuid> name: ${JSON.stringify(volumeName)}`,
    );
  }
}

/** Pure PVC manifest (#79). `workspace` is the gateway's sandbox-attach
 *  workspace (`BackendConfig.workspace`, OPENSHELL_WORKSPACE) — the
 *  attachable-workspace label the gateway's admission matches against. */
export function composeAgentPvc(input: {
  agentId: string;
  workspace: string;
  storageClass: string;
  size: string;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: agentVolumeName(input.agentId),
      labels: {
        [ATTACHABLE_LABEL_KEY]: 'true',
        [ATTACHABLE_WORKSPACE_LABEL_KEY]: input.workspace,
        [AGENT_LABEL_KEY]: input.agentId,
      },
    },
    spec: {
      accessModes: ['ReadWriteMany'],
      resources: { requests: { storage: input.size } },
      ...(input.storageClass ? { storageClassName: input.storageClass } : {}),
    },
  };
}

export type AgentVolumeErrorCode =
  | 'create_failed'
  | 'bind_failed'
  | 'bind_timeout'
  | 'delete_failed'
  | 'orphan_failed'
  | 'quota_exceeded'
  | 'pvc_lookup_failed';

// #139: distinguishes a namespace ResourceQuota admission rejection from
// an RBAC 403 ("cannot create resource ...") or any other 403 body. Pure
// and defensive — the body is Kubernetes API server text, inspected only,
// never copied into a thrown message or a log line (CWE-209).
export function isQuotaExceeded(body: string): boolean {
  let parsed: { kind?: unknown; reason?: unknown; message?: unknown };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return false;
  }
  return (
    parsed.kind === 'Status' &&
    parsed.reason === 'Forbidden' &&
    typeof parsed.message === 'string' &&
    parsed.message.includes('exceeded quota')
  );
}

export class AgentVolumeError extends Error {
  constructor(
    readonly code: AgentVolumeErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'AgentVolumeError';
  }
}

export interface AgentVolumes {
  /** #94: `size` overrides the global `AGENT_VOLUME_SIZE` (a harness catalog
   *  row's admin-validated `volume_size`); absent = `config.size`. */
  provision(input: { agentId: string; volumeName: string; size?: string }): Promise<void>;
  remove(volumeName: string): Promise<void>;
  orphan(volumeName: string): Promise<void>;
  /** #92 — the admin shared-volume registration check (D3): a GET through the
   *  same KubeRequest seam and namespace resolution as provision/remove.
   *  `attachable` = metadata.labels[ATTACHABLE_LABEL_KEY] === 'true'. Binding
   *  is deliberately NOT checked (D3: registering an unbound PVC is allowed —
   *  the claim is the admin's promise). Throws AgentVolumeError('pvc_lookup_failed')
   *  on any non-200/404 response or request failure (CWE-209: the path/status
   *  only, never the body — the remove() convention).
   *  #92 r1 M3 — the full admission shape the registration route needs:
   *  `workspaceLabel` (the gateway also requires it), `accessModes`
   *  (RWX only is registrable) and `agentLabel` (an agent-owned claim is
   *  never registrable). */
  getPvc(name: string): Promise<PvcSnapshot>;
}

/** The single-GET read of one PVC's admission-relevant fields (#92 r1 M3):
 *  everything the shared-volume registration route decides from, in one
 *  Kubernetes response. */
export interface PvcSnapshot {
  exists: boolean;
  attachable: boolean;
  /** metadata.labels[ATTACHABLE_WORKSPACE_LABEL_KEY]; undefined = absent. */
  workspaceLabel: string | undefined;
  /** spec.accessModes; empty when the body omits it. */
  accessModes: string[];
  /** metadata.labels[AGENT_LABEL_KEY]; undefined = not agent-owned. */
  agentLabel: string | undefined;
}

const BIND_POLL_MS = 1000;

function pvcPath(namespace: string, name: string): string {
  return `/api/v1/namespaces/${encodeURIComponent(namespace)}/persistentvolumeclaims/${encodeURIComponent(name)}`;
}

export function createAgentVolumes(deps: {
  config: AgentVolumeConfig;
  workspace: string;
  request?: KubeRequest;
  readNamespace?: () => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): AgentVolumes {
  const sendRequest = deps.request ?? defaultRequest;
  const readNamespace = deps.readNamespace ?? readSaNamespaceFileOrThrow;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());

  function namespace(): string {
    return deps.config.namespace ?? readNamespace();
  }

  return {
    async provision(input) {
      // #79 round-1 quality/conformance L2: `agentId` and `volumeName`
      // are a redundant pair (the route always derives both the same
      // way); assert they agree rather than trust a mismatched caller —
      // a mismatch would otherwise create a PVC under one name and poll
      // Bound on another, timing out while the real PVC leaks.
      const expectedVolumeName = agentVolumeName(input.agentId);
      if (input.volumeName !== expectedVolumeName) {
        throw new Error(
          `provision: volumeName ${JSON.stringify(input.volumeName)} does not match the name derived from agentId (${JSON.stringify(expectedVolumeName)})`,
        );
      }
      const ns = namespace();
      // #94 — the per-harness `volume_size` override (validated at the admin
      // write) wins over the global `AGENT_VOLUME_SIZE`. The effective value
      // is re-validated here so a row that slipped past the write path (a
      // hand-edited table) fails loudly instead of rendering an invalid PVC
      // spec — the same class of guard as the volumeName assertion above.
      const size = input.size ?? deps.config.size;
      if (!HARNESS_VOLUME_SIZE_PATTERN.test(size)) {
        throw new Error(
          `provision: volume size ${JSON.stringify(size)} is not a valid size (e.g. 10Gi)`,
        );
      }
      const createPath = `/api/v1/namespaces/${encodeURIComponent(ns)}/persistentvolumeclaims`;
      const createRes = await sendRequest({
        method: 'POST',
        path: createPath,
        body: composeAgentPvc({
          agentId: input.agentId,
          workspace: deps.workspace,
          storageClass: deps.config.storageClass,
          size,
        }),
        contentType: 'application/json',
      });
      if (createRes.status !== 201) {
        // #139: a namespace ResourceQuota admission rejection is a
        // distinct, non-retryable condition (507 storage_quota_exceeded,
        // not the generic 502 volume_provision_failed). Checked before
        // the generic create_failed throw; the body is only inspected
        // (isQuotaExceeded), never copied into the message (CWE-209).
        if (createRes.status === 403 && isQuotaExceeded(createRes.body)) {
          throw new AgentVolumeError(
            'quota_exceeded',
            `agent volume create rejected by a namespace ResourceQuota: POST ${createPath} returned HTTP 403`,
            403,
          );
        }
        // #79 round-1 quality L3: the message now names the path that was
        // actually requested (the collection path), not the item path.
        throw new AgentVolumeError(
          'create_failed',
          `agent volume create failed: POST ${createPath} returned HTTP ${createRes.status}`,
          createRes.status,
        );
      }

      const deadline = now() + deps.config.bindTimeoutMs;
      const path = pvcPath(ns, input.volumeName);
      // #79 round-2 quality L3: the status/message of the last transient
      // GET (request-level error, 429/5xx, or a 200 with an unparseable /
      // non-object body) seen during the wait, so an all-transient timeout
      // names its cause instead of just "did not reach Bound". Only ever a
      // status code, an Error#message from our own request layer, or the
      // fixed unparseable-body phrase (never the response body), so it is
      // safe to surface in an error message and log line (no CWE-209 concern).
      let lastTransient: string | undefined;
      for (;;) {
        // #79 round-1 quality M1 / #140 (B2): a transient non-200 (429/5xx),
        // a request-level error (socket timeout, ECONNREFUSED, …), or a 200
        // whose body is not a PVC object (a truncated body, a proxy HTML
        // page, the JSON literal `null`) during the Bound wait must not
        // abort provisioning — only a definite Lost/4xx does. All three are
        // tolerated until the deadline, same as a plain "still Pending" poll.
        let getRes: { status: number; body: string } | undefined;
        try {
          getRes = await sendRequest({ method: 'GET', path });
        } catch (err) {
          getRes = undefined;
          lastTransient = `GET ${path} failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (getRes !== undefined) {
          if (getRes.status === 200) {
            // #140 (B2): a 200 whose body cannot be read as a PVC object —
            // a truncated body, a proxy HTML page, the JSON literal `null` —
            // is a platform hiccup like a 429/5xx, not a volume failure.
            // Record only the phrase (never the body; CWE-209 note above)
            // and keep polling to the deadline.
            let phase: string | undefined;
            let bodyUnusable = false;
            try {
              const parsed: unknown = JSON.parse(getRes.body);
              if (parsed === null || typeof parsed !== 'object') {
                bodyUnusable = true;
              } else if (
                'status' in parsed &&
                parsed.status !== null &&
                typeof parsed.status === 'object' &&
                'phase' in parsed.status &&
                typeof parsed.status.phase === 'string'
              ) {
                phase = parsed.status.phase;
              }
            } catch {
              bodyUnusable = true;
            }
            if (bodyUnusable) {
              lastTransient = `GET ${path} returned an unparseable 200 body`;
            } else if (phase === 'Bound') {
              return;
            } else if (phase === 'Lost') {
              throw new AgentVolumeError(
                'bind_failed',
                `agent volume bind failed: GET ${path} reported phase Lost`,
              );
            }
            // Pending, no phase yet, or unparseable: fall through to the
            // deadline/sleep below.
          } else if (getRes.status === 429 || getRes.status >= 500) {
            // Transient API-server response — keep polling within the deadline.
            lastTransient = `GET ${path} returned HTTP ${getRes.status}`;
          } else {
            throw new AgentVolumeError(
              'bind_failed',
              `agent volume bind check failed: GET ${path} returned HTTP ${getRes.status}`,
              getRes.status,
            );
          }
        }
        if (now() >= deadline) {
          throw new AgentVolumeError(
            'bind_timeout',
            `agent volume did not reach Bound within ${deps.config.bindTimeoutMs}ms: GET ${path}` +
              (lastTransient ? ` (last transient response: ${lastTransient})` : ''),
          );
        }
        await sleep(BIND_POLL_MS);
      }
    },

    async remove(volumeName) {
      // #79 round-1 security M1: refuse any name that is not exactly
      // `agent-<uuid>` before any Kubernetes call — see
      // `assertAgentVolumeName`.
      assertAgentVolumeName(volumeName);
      const ns = namespace();
      const path = pvcPath(ns, volumeName);
      const res = await sendRequest({ method: 'DELETE', path });
      if (res.status === 200 || res.status === 202 || res.status === 404) {
        return;
      }
      throw new AgentVolumeError(
        'delete_failed',
        `agent volume delete failed: DELETE ${path} returned HTTP ${res.status}`,
        res.status,
      );
    },

    async orphan(volumeName) {
      // #79 round-1 security M1: same guard as `remove`.
      assertAgentVolumeName(volumeName);
      const ns = namespace();
      const path = pvcPath(ns, volumeName);
      const res = await sendRequest({
        method: 'PATCH',
        path,
        body: {
          metadata: {
            labels: { [ORPHANED_LABEL_KEY]: 'true', [ATTACHABLE_LABEL_KEY]: null },
          },
        },
        contentType: 'application/merge-patch+json',
      });
      if (res.status === 200 || res.status === 404) {
        return;
      }
      throw new AgentVolumeError(
        'orphan_failed',
        `agent volume orphan failed: PATCH ${path} returned HTTP ${res.status}`,
        res.status,
      );
    },

    // #92 — the admin shared-volume registration check (D3): existence +
    // the attachable label only, binding deliberately unchecked (an unbound
    // claim is the admin's promise; the create path is where a missing
    // claim fails). No `assertAgentVolumeName` here — shared claims are not
    // `agent-<uuid>`; the route validated the name against NAME_PATTERN and
    // `pvcPath` encodes it. Any non-200/404 response or parse failure throws
    // `pvc_lookup_failed` fail-closed (the route maps it to 500 `internal` —
    // never register a volume whose existence is unknown).
    async getPvc(name) {
      const ns = namespace();
      const path = pvcPath(ns, name);
      let res: { status: number; body: string };
      try {
        res = await sendRequest({ method: 'GET', path });
      } catch (err) {
        throw new AgentVolumeError(
          'pvc_lookup_failed',
          `shared volume check failed: GET ${path} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (res.status === 404) {
        return {
          exists: false,
          attachable: false,
          workspaceLabel: undefined,
          accessModes: [],
          agentLabel: undefined,
        };
      }
      if (res.status !== 200) {
        throw new AgentVolumeError(
          'pvc_lookup_failed',
          `shared volume check failed: GET ${path} returned HTTP ${res.status}`,
          res.status,
        );
      }
      let parsed: {
        metadata?: { labels?: Record<string, unknown> };
        spec?: { accessModes?: unknown };
      };
      try {
        parsed = JSON.parse(res.body) as typeof parsed;
      } catch {
        throw new AgentVolumeError(
          'pvc_lookup_failed',
          `shared volume check failed: GET ${path} returned an unparseable body`,
          res.status,
        );
      }
      const labels = parsed.metadata?.labels;
      const accessModes = Array.isArray(parsed.spec?.accessModes)
        ? parsed.spec.accessModes.filter((mode): mode is string => typeof mode === 'string')
        : [];
      return {
        exists: true,
        attachable: labels?.[ATTACHABLE_LABEL_KEY] === 'true',
        workspaceLabel:
          typeof labels?.[ATTACHABLE_WORKSPACE_LABEL_KEY] === 'string'
            ? labels[ATTACHABLE_WORKSPACE_LABEL_KEY]
            : undefined,
        accessModes,
        agentLabel:
          typeof labels?.[AGENT_LABEL_KEY] === 'string' ? labels[AGENT_LABEL_KEY] : undefined,
      };
    },
  };
}
