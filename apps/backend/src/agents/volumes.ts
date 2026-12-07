import { AGENT_ID_PATTERN, HARNESS_VOLUME_SIZE_PATTERN } from '@agents-jukebox/shared';
import { positiveIntEnv } from '../config.js';
import {
  createKubernetesRequest,
  KUBERNETES_API_BASE_URL,
  readServiceAccountNamespace,
} from '../kube/request.js';

/**
 * Per-agent PVC lifecycle (#79): an `agent-<id>` PersistentVolumeClaim
 * created on `POST /api/agents`, deleted on `deleteData=true`, otherwise
 * relabeled orphaned on `deleteData=false`.
 *
 * #401 — an agent's home is only ever mounted by its own pod, so
 * single-attach storage is the normal case: `AGENT_VOLUME_ACCESS_MODE`
 * defaults to `ReadWriteOnce` and `AGENT_VOLUME_BINDING_MODE` says whether
 * the configured class binds `Immediate` (the create waits for Bound, #79's
 * behaviour) or `WaitForFirstConsumer` (the claim binds only once the first
 * pod schedules, so the wait moves to the first start — `awaitBound`, called
 * by `agents/runtime.ts` after the sandbox exists). Both are settings because
 * the console's namespaced Role cannot read the cluster-scoped storage class
 * (owner decision 2026-12-03: a Helm setting, no ClusterRole).
 *
 * Zero package dependencies: requests and the SA namespace read go through
 * `kube/request.ts` (`node:https`, not `@kubernetes/client-node` — the
 * M2 lockfile lesson). This module owns the PVC paths and labels.
 */

export const AGENT_LABEL_KEY = 'agents-jukebox.io/agent';
export const ORPHANED_LABEL_KEY = 'agents-jukebox.io/orphaned';
export const ATTACHABLE_LABEL_KEY = 'openshell.ai/sandbox-attachable';
export const ATTACHABLE_WORKSPACE_LABEL_KEY = 'openshell.ai/sandbox-attachable-workspace';

/** #401 — the two access modes Kubernetes offers for a per-agent home. */
export const AGENT_VOLUME_ACCESS_MODES = ['ReadWriteOnce', 'ReadWriteMany'] as const;
export type AgentVolumeAccessMode = (typeof AGENT_VOLUME_ACCESS_MODES)[number];

/** #401 — the class's `volumeBindingMode`, as a deployment setting (the
 *  console's Role cannot read StorageClass objects). */
export const AGENT_VOLUME_BINDING_MODES = ['Immediate', 'WaitForFirstConsumer'] as const;
export type AgentVolumeBindingMode = (typeof AGENT_VOLUME_BINDING_MODES)[number];

export interface AgentVolumeConfig {
  // AGENT_VOLUME_STORAGE_CLASS, default '' = omit storageClassName (the
  // cluster's own default class). With the default binding mode `Immediate`
  // a `WaitForFirstConsumer` class would make every POST wait the full
  // `bindTimeoutMs` and then 502, so an installation on such a class must
  // set AGENT_VOLUME_BINDING_MODE=WaitForFirstConsumer (the chart's
  // `agentVolumes.bindingMode`; dev-install writes both).
  storageClass: string;
  // AGENT_VOLUME_ACCESS_MODE, default 'ReadWriteOnce' (#401): one pod mounts
  // an agent's home, so single-attach storage is enough. 'ReadWriteMany'
  // stays reachable for an installation already running on a shared class —
  // the existing claims keep whatever mode they were created with.
  accessMode: AgentVolumeAccessMode;
  // AGENT_VOLUME_BINDING_MODE, default 'Immediate' (#401): the binding mode
  // of the configured class. 'Immediate' keeps #79's create-time Bound wait;
  // 'WaitForFirstConsumer' creates the claim without waiting and lets the
  // first start wait for Bound after the sandbox exists (`awaitBound`).
  bindingMode: AgentVolumeBindingMode;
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

function isAccessMode(value: string): value is AgentVolumeAccessMode {
  return (AGENT_VOLUME_ACCESS_MODES as readonly string[]).includes(value);
}

function isBindingMode(value: string): value is AgentVolumeBindingMode {
  return (AGENT_VOLUME_BINDING_MODES as readonly string[]).includes(value);
}

export function loadAgentVolumeConfig(env: Record<string, string | undefined>): AgentVolumeConfig {
  const size = env.AGENT_VOLUME_SIZE ?? '10Gi';
  if (!HARNESS_VOLUME_SIZE_PATTERN.test(size)) {
    throw new Error(`AGENT_VOLUME_SIZE value ${size} is not a valid size (e.g. 10Gi)`);
  }
  // #401 — both are deployment settings whose exact spelling reaches the
  // Kubernetes API, so an unknown value fails at boot instead of rendering a
  // claim the API server rejects (or silently keeping #79's RWX/Immediate
  // behaviour on a class that cannot provide it).
  const accessMode = env.AGENT_VOLUME_ACCESS_MODE ?? 'ReadWriteOnce';
  if (!isAccessMode(accessMode)) {
    throw new Error(
      `AGENT_VOLUME_ACCESS_MODE value ${accessMode} is not one of ${AGENT_VOLUME_ACCESS_MODES.join(', ')}`,
    );
  }
  const bindingMode = env.AGENT_VOLUME_BINDING_MODE ?? 'Immediate';
  if (!isBindingMode(bindingMode)) {
    throw new Error(
      `AGENT_VOLUME_BINDING_MODE value ${bindingMode} is not one of ${AGENT_VOLUME_BINDING_MODES.join(', ')}`,
    );
  }
  return {
    storageClass: env.AGENT_VOLUME_STORAGE_CLASS ?? '',
    accessMode,
    bindingMode,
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
// Promise.withResolvers — the client in `kube/request.ts` carries the
// typed local equivalent for this module's request shape.
type KubeRequestInit = Parameters<KubeRequest>[0];

const kube = createKubernetesRequest({
  timeoutMessage: ({ method, pathname }) => `agent volume ${method} ${pathname} timed out`,
});

function defaultRequest(req: KubeRequestInit): Promise<{ status: number; body: string }> {
  return kube({
    method: req.method,
    url: `${KUBERNETES_API_BASE_URL}${req.path}`,
    body: req.body,
    contentType: req.contentType,
  });
}

function readSaNamespaceFileOrThrow(): string {
  return readServiceAccountNamespace({
    unreadable: (cause) =>
      `AGENT_VOLUME_NAMESPACE is not configured and the ServiceAccount namespace file is not readable: ${cause}`,
    empty: () =>
      'AGENT_VOLUME_NAMESPACE is not configured and the ServiceAccount namespace file is empty',
  });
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
 *  attachable-workspace label the gateway's admission matches against.
 *  #401 — `accessMode` is the deployment setting; one pod mounts the claim. */
export function composeAgentPvc(input: {
  agentId: string;
  workspace: string;
  storageClass: string;
  accessMode: AgentVolumeAccessMode;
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
      accessModes: [input.accessMode],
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

// #79: AgentVolumeError carries a code + optional HTTP status; never log the
// raw Kubernetes response body (CWE-209), only these fields.
export function agentVolumeErrorCode(err: unknown): AgentVolumeErrorCode | undefined {
  return err instanceof AgentVolumeError ? err.code : undefined;
}

export function agentVolumeErrorStatus(err: unknown): number | undefined {
  return err instanceof AgentVolumeError ? err.httpStatus : undefined;
}

// #79 round-1 quality/conformance M2: the code/status helpers are undefined
// for anything that is not an `AgentVolumeError` (socket timeout,
// ECONNREFUSED/ENOTFOUND, an unreadable SA token/namespace file,
// `agentVolumeName` throwing). `AgentVolumeError.message` already excludes
// the Kubernetes response body by construction (CWE-209), so logging
// `message`/`name` for the non-`AgentVolumeError` case leaks nothing and
// restores diagnosability — never log the raw `err` object, which could carry
// request internals.
//
// #79 round-2 quality L3: `AgentVolumeError.message` is just as safe (no raw
// body, ever) and for `bind_timeout` now carries the last transient GET
// status/error seen during the Bound wait — without this, an all-transient
// timeout logged only `code: 'bind_timeout'` with no cause at all, since
// `httpStatus` is unset for that code. Include the message for every
// `AgentVolumeError` rather than special-casing one code.
export function agentVolumeErrorDiagnostic(err: unknown): string | undefined {
  if (err instanceof AgentVolumeError) {
    return err.message;
  }
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

export interface AgentVolumes {
  /** #94: `size` overrides the global `AGENT_VOLUME_SIZE` (a harness catalog
   *  row's admin-validated `volume_size`); absent = `config.size`.
   *  #401: with `bindingMode: 'WaitForFirstConsumer'` this resolves once the
   *  claim is CREATED (a Pending claim that only the first pod can bind);
   *  `awaitBound` owns the wait after that pod exists. With `'Immediate'`
   *  it keeps #79's behaviour and waits for Bound before resolving. */
  provision(input: { agentId: string; volumeName: string; size?: string }): Promise<void>;
  /** #401 — wait until the claim reports Bound within `bindTimeoutMs`
   *  (poll interval 1 s). Throws the same `AgentVolumeError` codes as the
   *  provision wait: `bind_failed` on a definite failure (Lost, a 4xx) and
   *  `bind_timeout` when the deadline passes. Called by `agents/runtime.ts`
   *  after the sandbox exists — the only moment a `WaitForFirstConsumer`
   *  claim can bind — and harmlessly re-checks an `Immediate` claim (one
   *  GET when it is already Bound). */
  awaitBound(volumeName: string): Promise<void>;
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

/** #401 — the Bound-wait poll interval. Exported so the reconciler's lease
 *  envelope prices the wait's last sleep exactly (`reconciler/lease.ts`). */
export const BIND_POLL_MS = 1000;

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

  /** #79's Bound wait, shared by `provision`'s Immediate path and
   *  `awaitBound` (#401 — the first start's wait after the sandbox exists). */
  async function waitForBound(ns: string, volumeName: string): Promise<void> {
    const deadline = now() + deps.config.bindTimeoutMs;
    const path = pvcPath(ns, volumeName);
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
          accessMode: deps.config.accessMode,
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

      if (deps.config.bindingMode === 'WaitForFirstConsumer') {
        // #401 — a WaitForFirstConsumer claim binds only once a pod is
        // scheduled; waiting here would burn the whole timeout and 502 a
        // create whose claim is fine. The first start waits after the
        // sandbox exists (`awaitBound`) with the same timeout and codes.
        return;
      }
      await waitForBound(ns, input.volumeName);
    },

    async awaitBound(volumeName) {
      // The name guard matches remove/orphan: this is a GET against the
      // console's namespace-wide PVC read, and only agent claims belong here.
      assertAgentVolumeName(volumeName);
      await waitForBound(namespace(), volumeName);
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
