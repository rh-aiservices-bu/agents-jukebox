import {
  type ConnectOptions,
  type ExecInteractiveSessionControl,
  fromConnect,
  OpenShellClient,
  type SandboxPhaseName,
  SdkError,
} from '@nvidia/openshell-sdk';
import { SandboxRestartPolicy } from '@nvidia/openshell-sdk/raw';

// Re-exported so route modules can discriminate SdkError codes without
// importing the SDK (gateway/client.ts is the single runtime-SDK import
// point — ADR-006, invariant 3). `errorCode` returns the string code of
// any SdkError and parses the `[code]` message prefix of anything else.
export { errorCode } from '@nvidia/openshell-sdk';
// The numeric proto enum on the raw createSandbox path (drift §0.1): the
// curated `createFromTemplate` spec only knows the string name union, but
// the raw request field is `openshell_pb.d.ts:575` (the numeric enum).
export type { SandboxRestartPolicy } from '@nvidia/openshell-sdk/raw';

import type { BackendConfig } from '../config.js';
import type { LaunchPolicy } from '../policy.js';

/**
 * Raw-path restart policy. The raw createSandbox request field is the numeric
 * proto enum (`gen/openshell_pb.d.ts:575`); it is set explicitly so the gateway
 * never falls back to a default. Workers are not restarted — a launched worker
 * that exits is done (the lifecycle panel, #28, surfaces `exitCode`/`restartCount`).
 */
export const LAUNCH_RESTART_POLICY: SandboxRestartPolicy = SandboxRestartPolicy.NEVER;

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

/**
 * Structural request shape for the launch raw createSandbox RPC — the S6
 * overlay-only spec (providers/command/tty/restart_policy + the per-sandbox
 * filesystem policy; S6-template-composition.md:126-132: the gateway
 * hard-rejects template+inline composition of anything else; the policy is
 * part of the S2-settled per-create overlay, #26). Same TS2322 structural
 * rationale as `CloneCreateRequest`; `restartPolicy` is the numeric proto
 * enum on the raw path (drift §0.1).
 */
export interface LaunchCreateRequest {
  name: string;
  labels: Record<string, string>;
  spec: {
    providers: string[];
    command: string[];
    tty: boolean;
    restartPolicy: SandboxRestartPolicy;
    /** The per-sandbox filesystem policy (#26) — composed by
     *  `composePolicy` (src/policy.ts); the launch route composes and the
     *  raw createSandbox init shape accepts the plain structural literal. */
    policy: LaunchPolicy;
  };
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

/**
 * Structural subset of the SDK `SandboxRef` (`client.d.ts:101-118`) — the
 * fields the lifecycle panel (#28) needs. Kept structural (no `$typeName`)
 * so the facade stays the only SDK-shape import point.
 */
export interface SandboxSummary {
  id: string;
  name: string;
  workspace: string;
  phase: SandboxPhaseName;
  labels: Record<string, string>;
  exitCode?: number;
  createdFromWorkloadTemplate?: { name: string; resourceVersion: string };
  serviceUrls: Record<string, string>;
  restartCount: number;
}

/**
 * Structural template-create shape (mirrors the `repos-clone` fixture shape,
 * status.md:150-160). `driverConfig` stays loose (`Record<string, unknown>`)
 * and is cast once at the SDK boundary in `createTemplate`.
 */
export interface TemplateCreateRequest {
  metadata: { name: string };
  spec: {
    workload: {
      image: string;
      resources: { cpu: string; memory: string };
    };
    driverConfig: Record<string, unknown>;
  };
}

export interface GatewayClient {
  // --- #25 (this issue) ---------------------------------------------------
  createClone(req: CloneCreateRequest): Promise<CreateCloneResult>;
  createLaunch(req: LaunchCreateRequest): Promise<CreateCloneResult>;
  getStatus(sandboxName: string): Promise<SandboxStatus>;
  deleteAndWait(sandboxName: string, timeoutMs: number, expectedSandboxId?: string): Promise<void>;
  createTemplate(tpl: TemplateCreateRequest, workspace: string): Promise<void>;
  deleteTemplate(name: string, workspace: string): Promise<void>;
  listTemplates(workspace: string): Promise<string[]>;
  // --- Pre-declared, filled by #NN (wave 2/3 implement + tighten) ---------
  /** Filled by #28 (lifecycle panel) — all worker sandboxes in the workspace. */
  listSandboxes?(): Promise<SandboxSummary[]>;
  /** Filled by #27 (terminal bridge) — `ExecInteractiveSessionControl` is exported from the SDK main entry. */
  execInteractive?(
    name: string,
    command: string[],
    options?: unknown,
  ): Promise<ExecInteractiveSessionControl>;
  /** Filled by #28 — raw `stopSandbox` (its `StopSandboxRequest` carries a required `requestId`). */
  stop?(name: string): Promise<void>;
  /** Filled by #28 — raw `getSandboxLogs`; response = chronological log lines. */
  getLogs?(name: string, lines?: number): Promise<string[]>;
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
     * Raw createSandbox RPC for the launch flow — byte-for-byte the
     * `createClone` pattern. The S6 overlay (providers/command/tty/
     * restartPolicy) rides on the raw request; `awaitMainProcessAttachment`
     * exists on `CreateSandboxRequest` (`gen/openshell_pb.d.ts:1105-1110`)
     * but stays unset here — terminal attach is #27's concern (the hook is
     * noted so #27 knows it exists). Same raw-not-normalized rationale as
     * `createClone`: the whole body runs inside `fromConnect`.
     */
    async createLaunch(req) {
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

    /**
     * Template create. The single cast exists because `TemplateCreateRequest`'s
     * `driverConfig: Record<string, unknown>` is not assignable to the SDK init
     * type's `JsonObject` field, and importing `MessageInitShape`/`JsonObject`
     * from `@bufbuild/protobuf` directly is off-limits (not a declared
     * dependency of `@agents-jukebox/backend`); `Parameters<>` indexes the SDK
     * method's own parameter type, zero new imports.
     */
    async createTemplate(tpl, workspace) {
      // `tpl` is structurally the SDK init shape; the cast to the method's
      // own parameter type is the one boundary cast (see the doc comment).
      const template = tpl as Parameters<typeof client.sandboxTemplates.create>[0];
      await client.sandboxTemplates.create(template, { workspace });
    },

    /**
     * Template delete — `allowMissing: true` (same pattern as
     * `deleteAndWait`) turns a missing template into `already_absent`
     * instead of a `not_found` SdkError: the "tolerate not_found on
     * delete" requirement without try/catch.
     */
    async deleteTemplate(name, workspace) {
      await client.sandboxTemplates.delete(name, { workspace, allowMissing: true });
    },

    /**
     * Template list — returns template names for seed idempotence.
     */
    async listTemplates(workspace) {
      const all = await client.sandboxTemplates.listAll({ workspace });
      return all
        .map((t) => t.metadata?.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0);
    },
  };
}
