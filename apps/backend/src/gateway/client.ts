import {
  type ConnectOptions,
  fromConnect,
  OpenShellClient,
  type SandboxPhaseName,
  SdkError,
} from '@nvidia/openshell-sdk';

// Re-exported so route modules can discriminate SdkError codes without
// importing the SDK (gateway/client.ts is the single runtime-SDK import
// point — ADR-006, invariant 3). `errorCode` returns the string code of
// any SdkError and parses the `[code]` message prefix of anything else.
export { errorCode } from '@nvidia/openshell-sdk';

import type { BackendConfig } from '../config.js';

/**
 * Structural request shape for the raw createSandbox RPC. Deliberately NOT
 * annotated as `CreateSandboxRequest` — the generated init type carries
 * `$typeName` on `workspaceScope`/`spec`, which a plain structural literal
 * cannot satisfy (TS2322). The raw method accepts the init shape.
 */
export interface CloneCreateRequest {
  name: string;
  labels: Record<string, string>;
  spec: { providers: string[]; command: string[]; tty: boolean };
  workloadTemplate: string;
  workspaceScope: { selection: { case: 'workspace'; value: string } };
  requestId: string;
}

export interface CreateCloneResult {
  sandboxId: string;
}

export interface SandboxStatus {
  phase: SandboxPhaseName;
  exitCode?: number;
}

export interface GatewayClient {
  createClone(req: CloneCreateRequest): Promise<CreateCloneResult>;
  getStatus(sandboxName: string): Promise<SandboxStatus>;
  deleteAndWait(sandboxName: string, timeoutMs: number, expectedSandboxId?: string): Promise<void>;
}

/**
 * The single runtime-SDK integration point (ADR-006, invariant 3).
 * `OpenShellClient.connect` is lazy — no network request until the first
 * RPC, so the dev port-forward may start after the backend.
 */
export async function createGatewayClient(config: BackendConfig): Promise<GatewayClient> {
  const options: ConnectOptions = {
    gateway: config.gateway,
    clientCert: config.clientCert,
    clientKey: config.clientKey,
  };
  if (config.caCert !== undefined) {
    options.caCert = config.caCert;
  }
  const client = await OpenShellClient.connect(options);
  const workspace = config.workspace;

  return {
    /**
     * Raw createSandbox RPC — the curated `createFromTemplate` has no
     * `requestId` in its spec, and at-most-once admission requires one.
     * The raw RPC is NOT normalized by the SDK, so real gateway failures
     * surface as connect-es `ConnectError` with a NUMERIC code; the whole
     * body runs inside `fromConnect` (the SDK's own curated-method
     * pattern), so the route always sees a `SdkError` with a string code.
     */
    async createClone(req) {
      try {
        const resp = await client.sandbox.raw.createSandbox(req);
        const id = resp.sandbox?.metadata?.id;
        if (id === undefined || id.length === 0) {
          // Success-shaped response without a sandbox id — treat as an RPC
          // failure so the route maps it to 502. `fromConnect` passes an
          // SdkError through unchanged, so this stays string-coded.
          throw new SdkError('rpc', 'createSandbox response did not contain a sandbox id');
        }
        return { sandboxId: id };
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * Curated get; `SdkError` (incl. `not_found`) is re-thrown as-is —
     * the route normalizes, this facade stays a thin transport.
     */
    async getStatus(sandboxName) {
      const ref = await client.sandbox.get(sandboxName, { workspace });
      const status: SandboxStatus = { phase: ref.phase };
      if (ref.exitCode !== undefined) {
        status.exitCode = ref.exitCode;
      }
      return status;
    },

    /**
     * Curated delete, then wait if the delete was only accepted. Same
     * workspace on both calls. Both callers are best-effort cleanup, so
     * the delete uses `allowMissing: true` — a failed create may mean no
     * sandbox was ever admitted (client.js:660 defaults it false, and
     * waitDeleted errors on a missing sandbox unless this is set).
     * `expectedSandboxId` is the name-reuse guard (README:46-65): the
     * STATUS path passes the registry's true sandbox id; the POST error
     * path omits it because create never returned one — without the
     * guard, `waitDeleted` polls until the name is absent, which is
     * strictly stronger.
     */
    async deleteAndWait(sandboxName, timeoutMs, expectedSandboxId) {
      const result = await client.sandbox.delete(sandboxName, { workspace, allowMissing: true });
      if (result.outcome === 'completed' || result.outcome === 'already_absent') {
        return;
      }
      await client.sandbox.waitDeleted(sandboxName, Math.ceil(timeoutMs / 1000), {
        workspace,
        expectedSandboxId,
      });
    },
  };
}
