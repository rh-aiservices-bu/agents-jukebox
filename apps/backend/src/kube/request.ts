// The one Kubernetes REST client (#185): the console Pod talks to the API
// server with its own ServiceAccount — bearer token from the pod's SA mount,
// the cluster CA, `https://kubernetes.default.svc`. Two callers share it:
// `shared-env.ts` (one ConfigMap GET, ADR-006 channel 1) and
// `agents/volumes.ts` (the per-agent PVC lifecycle, #79).
//
// Zero package dependencies: `node:https` + `node:fs`, not
// `@kubernetes/client-node` (the M2 lockfile lesson — no new deps).
//
// The invariants here, each a deliberate decision:
// - The CA is cached per client instance (the pod lifetime): the CA file is
//   static, so each caller module reads it at most once. The SA token is
//   re-read on EVERY request — a rotated projected token is picked up on the
//   next call (no 401-retry path).
// - Nothing is read at module load or at `createKubernetesRequest` time: the
//   reads happen inside the call, so an injected test fake touches no
//   filesystem.
// - A 10 s timeout fails loud — a hung API server must never hang seeding or
//   a PVC provision. It is a WALL-CLOCK deadline over the whole request (a
//   timer from call start to settle), not only the socket-inactivity
//   `setTimeout`: a response that trickles below the byte cap can otherwise
//   outlive any per-step budget (the reconciler lease prices this call as a
//   fixed 10 s bound). The timeout text is per caller (greppable).
// - The response body is capped at 4 MiB (etcd caps one object at 1 MiB, so
//   a max-size ConfigMap fits; 4 MiB is generous) — an unbounded read of a
//   misrouted response is not an option.
// - `db/connection.ts` keeps its own `withResolvers`: that copy is a
//   deliberate DB-boundary exception (its `/api/ready` SELECT-vs-timer
//   readiness race is not a Kubernetes request).

import { readFileSync } from 'node:fs';
import { request } from 'node:https';

export const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
export const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const SA_NAMESPACE_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';
export const KUBERNETES_API_BASE_URL = 'https://kubernetes.default.svc';
export const KUBERNETES_TIMEOUT_MS = 10_000;
/** etcd caps one object at 1 MiB (a max-size ConfigMap); 4 MiB is generous. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface KubernetesRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Absolute: `KUBERNETES_API_BASE_URL` + path, or the shared-env seam URL. */
  url: string;
  /** JSON.stringify'd when present. */
  body?: unknown;
  /** With a body; default 'application/json'. */
  contentType?: string;
  /** Per-call override (the shared-env seam). */
  caPath?: string;
  tokenPath?: string;
}

// Structural seams for the test fake: narrower than the node:https overloads,
// which cannot be implemented by a fake without a cast. `IncomingMessage`
// satisfies `KubeResponse` and `ClientRequest` satisfies `KubeClientRequest`,
// so the production default is the bare `request`.
export interface KubeResponse {
  statusCode?: number;
  on(event: 'data', listener: (chunk: Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  destroy(error?: Error): void;
}

export interface KubeClientRequest {
  on(event: 'error', listener: (err: Error) => void): void;
  setTimeout(ms: number, callback: () => void): void;
  write(chunk: string): void;
  end(): void;
  destroy(error?: Error): void;
}

export type KubeTransport = (
  url: string,
  options: {
    method: string;
    ca: string;
    rejectUnauthorized: boolean;
    headers: Record<string, string>;
  },
  onResponse: (res: KubeResponse) => void,
) => KubeClientRequest;

// The project's ES2022 lib has no es2024.promise typings for
// Promise.withResolvers (the precedent comments at agents/agent-lock.ts:176-179
// and term/term.ts:174-177) — a typed local equivalent keeps the request
// linear: the callback nesting is the https response-body accumulation,
// nothing more. `db/connection.ts` keeps its own copy (see the header).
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

/** Build one client. The CA cache is per instance, so two caller modules may
 *  each read the CA once — the accepted total cost, not a per-request read. */
export function createKubernetesRequest(options: {
  /** Greppable timeout text per caller; `pathname` is `new URL(url).pathname`. */
  timeoutMessage: (req: { method: string; url: string; pathname: string }) => string;
  maxResponseBytes?: number;
  caPath?: string;
  tokenPath?: string;
  /** Test seams only; production omits both. */
  readFile?: (path: string) => string;
  transport?: KubeTransport;
}): (req: KubernetesRequest) => Promise<{ status: number; body: string }> {
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const defaultCaPath = options.caPath ?? SA_CA_PATH;
  const defaultTokenPath = options.tokenPath ?? SA_TOKEN_PATH;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const transport: KubeTransport = options.transport ?? request;
  const caCache = new Map<string, string>();

  return (req) => {
    const { promise, resolve, reject } = withResolvers<{ status: number; body: string }>();
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    let response: KubeResponse | undefined;
    const clearDeadline = (): void => {
      if (deadline !== undefined) {
        clearTimeout(deadline);
        deadline = undefined;
      }
    };
    const succeed = (value: { status: number; body: string }): void => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(value);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(err);
    };

    // The credential reads live HERE — inside the call, never at module
    // load: the CA once per instance, the (rotatable) token every time.
    const caPath = req.caPath ?? defaultCaPath;
    let ca = caCache.get(caPath);
    if (ca === undefined) {
      ca = readFile(caPath);
      caCache.set(caPath, ca);
    }
    const token = readFile(req.tokenPath ?? defaultTokenPath);

    const bodyStr = req.body !== undefined ? JSON.stringify(req.body) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (bodyStr !== undefined) {
      headers['Content-Type'] = req.contentType ?? 'application/json';
    }

    const pathname = new URL(req.url).pathname;
    const clientReq = transport(
      req.url,
      { method: req.method, ca, rejectUnauthorized: true, headers },
      (res) => {
        response = res;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxResponseBytes) {
            const err = new Error(
              `Kubernetes API ${req.method} ${pathname} response exceeded ${maxResponseBytes} bytes`,
            );
            fail(err);
            res.destroy(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          succeed({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (err: Error) => fail(err));
      },
    );
    clientReq.on('error', (err: Error) => fail(err));
    // Fail loud on a hung API — seeding and PVC provisioning must never
    // hang. The caller supplies the text (ConfigMap name/URL, or PVC
    // method/path) so every timeout is greppable like its sibling failures.
    // Two bounds, both 10 s: the socket-inactivity `setTimeout` (a dead
    // peer) and the WALL-CLOCK timer below (a peer that keeps trickling
    // below the byte cap). The wall clock is what the reconciler lease
    // prices; without it a slow response could outlive the whole step.
    clientReq.setTimeout(KUBERNETES_TIMEOUT_MS, () => {
      const err = new Error(options.timeoutMessage({ method: req.method, url: req.url, pathname }));
      fail(err);
      clientReq.destroy(err);
    });
    if (!settled) {
      deadline = setTimeout(() => {
        const err = new Error(
          options.timeoutMessage({ method: req.method, url: req.url, pathname }),
        );
        fail(err);
        clientReq.destroy(err);
        response?.destroy(err);
      }, KUBERNETES_TIMEOUT_MS);
    }
    if (bodyStr !== undefined) {
      clientReq.write(bodyStr);
    }
    clientReq.end();
    return promise;
  };
}

/** The one ServiceAccount-namespace reader: the message text stays
 *  caller-supplied (the two call sites' sentences are not unified). */
export function readServiceAccountNamespace(messages: {
  unreadable: (cause: string) => string;
  empty: () => string;
}): string {
  let content: string;
  try {
    content = readFileSync(SA_NAMESPACE_PATH, 'utf8').trim();
  } catch (err) {
    throw new Error(messages.unreadable((err as Error).message));
  }
  if (content.length === 0) {
    throw new Error(messages.empty());
  }
  return content;
}
