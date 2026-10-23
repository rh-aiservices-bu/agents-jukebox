import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  type ConnectOptions,
  clientCredentials,
  type ExecInteractiveSessionControl,
  errorCode,
  fromConnect,
  OpenShellClient,
  type SandboxPhaseName,
  SdkError,
} from '@nvidia/openshell-sdk';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type ProviderProfile,
  ProviderProfileCategory,
  type ProviderProfileDiagnostic,
  SandboxPhase,
  SandboxRestartPolicy,
} from '@nvidia/openshell-sdk/raw';

// The numeric proto enum on the raw createSandbox path (drift §0.1): the
// curated `createFromTemplate` spec only knows the string name union, but
// the raw request field is `openshell_pb.d.ts:575` (the numeric enum).
export type { SandboxRestartPolicy } from '@nvidia/openshell-sdk/raw';
// `errorCode` is re-exported so route modules can discriminate SdkError
// codes without importing the SDK (gateway/client.ts is the single
// runtime-SDK import point — ADR-006, invariant 3); it returns the string
// code of any SdkError and parses the `[code]` message prefix of anything
// else. The enums alongside it are #118 (dev-install ops CLI) value
// re-exports (not `export type`): the converter in `ops/profiles.ts`
// builds raw enum VALUES (e.g. `ProviderProfileCategory.SOURCE_CONTROL`)
// when mapping the CLI YAML shape to the init shape, so it needs the enum
// objects at runtime, not only their types. Re-exporting the
// already-imported values keeps the `@nvidia/openshell-sdk/raw` import
// itself confined to this file (ADR-006, invariant 3) — `ops/profiles.ts`
// imports these from `../gateway/client.js`, never from the SDK package.
export {
  errorCode,
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
};

import type { BackendConfig } from '../config.js';
import type { LaunchPolicy } from '../policy.js';
import { DELETE_TIMEOUT_MS } from '../repos/clone.js';

/**
 * Raw-path restart policy. The raw createSandbox request field is the numeric
 * proto enum (`gen/openshell_pb.d.ts:575`); it is set explicitly so the gateway
 * never falls back to a default. Workers are not restarted — a launched worker
 * that exits is done (the lifecycle panel, #28, surfaces `exitCode`/`restartCount`).
 */
export const LAUNCH_RESTART_POLICY: SandboxRestartPolicy = SandboxRestartPolicy.NEVER;

// Raw ListSandboxes returns the numeric proto enum (gen SandboxPhase,
// openshell_pb.d.ts:7777-7821); the facade normalizes to the string union
// route modules know. Mirrors the SDK's internal PHASE_NAMES
// (client.js:54-65), which the package root does not re-export.
const RAW_PHASE_NAMES: Record<SandboxPhase, SandboxPhaseName> = {
  [SandboxPhase.UNSPECIFIED]: 'unspecified',
  [SandboxPhase.PROVISIONING]: 'provisioning',
  [SandboxPhase.READY]: 'ready',
  [SandboxPhase.ERROR]: 'error',
  [SandboxPhase.DELETING]: 'deleting',
  [SandboxPhase.UNKNOWN]: 'unknown',
  [SandboxPhase.STOPPING]: 'stopping',
  [SandboxPhase.STOPPED]: 'stopped',
  [SandboxPhase.STARTING]: 'starting',
  [SandboxPhase.COMPLETED]: 'completed',
};

// #31 raw-pagination defense-in-depth cap: the `listCloneSweepCandidates`
// loop is otherwise bounded only by the gateway's `nextPageToken`; a
// non-conformant gateway could loop a sweep tick forever. The SDK's
// curated Pager guards the same class with a continuation-token budget
// (client.js:413-435); 100 pages × the gateway-default page size (100) =
// 10 000 sandboxes — far beyond any realistic workspace.
const SWEEP_MAX_PAGES = 100;

// #118 (dev-install ops CLI) — same defense-in-depth cap as
// `SWEEP_MAX_PAGES`, for `listPlatformProfiles`'s raw-pagination loop.
const PROFILE_LIST_MAX_PAGES = 100;

/**
 * #118 — raw `ProviderProfile` (`openshell_pb.d.ts:4247-4300`) projected to
 * the structural `ProfileLive`, field-for-field: strips `$typeName` and the
 * server-only fields `annotations`/`source`/`scope`/`files` that
 * `ensurePlatformProfiles` never compares or sends back.
 */
function mapProfileLive(profile: ProviderProfile): ProfileLive {
  return {
    id: profile.id,
    displayName: profile.displayName,
    description: profile.description,
    category: profile.category,
    credentials: profile.credentials.map((c) => ({
      name: c.name,
      description: c.description,
      envVars: [...c.envVars],
      required: c.required,
      authStyle: c.authStyle,
      headerName: c.headerName,
      queryParam: c.queryParam,
      pathTemplate: c.pathTemplate,
    })),
    endpoints: profile.endpoints.map((e) => ({
      host: e.host,
      port: e.port,
      protocol: e.protocol,
      tls: e.tls,
      enforcement: e.enforcement,
      access: e.access,
      path: e.path,
      allowUninspectedCredentials: e.allowUninspectedCredentials,
    })),
    binaries: profile.binaries.map((b) => ({ path: b.path })),
    inferenceCapable: profile.inferenceCapable,
    discovery: { credentials: [...(profile.discovery?.credentials ?? [])] },
    resourceVersion: profile.resourceVersion,
  };
}

/** #118 — raw `ProviderProfileDiagnostic` projected to the structural
 * `ProfileDiagnostic` (strips `$typeName`). */
function mapProfileDiagnostic(diagnostic: ProviderProfileDiagnostic): ProfileDiagnostic {
  return {
    source: diagnostic.source,
    profileId: diagnostic.profileId,
    field: diagnostic.field,
    message: diagnostic.message,
    severity: diagnostic.severity,
  };
}

/**
 * Deterministic stop requestId (#28): sha256 over `<workspace>\n<name>`,
 * formatted as UUIDv5 (version nibble 5, variant bits from the digest) —
 * the same pattern as `deterministicCloneRequestId` (repos/clone.ts:68-77).
 * A separate helper rather than a reuse of the clone function: the clone id's
 * payload is `<workspace>\n<name>\n<url>`; a stop has no url, and a sentinel
 * third argument would corrupt the payload domain (a stop id and a clone id
 * for the same workspace+name would collide in the 24 h replay window if the
 * gateway ever routed both). The replay semantics are identical: a re-stop
 * inside the window replays the original result (openshell_pb.d.ts:1613-1619).
 */
export function deterministicStopRequestId(workspace: string, name: string): string {
  const bytes = Array.from(
    createHash('sha256').update(`${workspace}\n${name}`).digest().subarray(0, 16),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic start requestId (#64): sha256 over `<workspace>\nstart-<name>`,
 * formatted as UUIDv5 — the same pattern as `deterministicStopRequestId`
 * (client.d.ts:73). A separate payload domain from the stop id: the stop id's
 * payload is `<workspace>\n<name>`; a sentinel reuse would collide in the
 * 24 h replay window if the gateway ever routed a start and a stop of the
 * same workspace+name. Replay semantics identical: a re-start inside the
 * window replays the original result (openshell_pb.d.ts:1643-1647).
 */
export function deterministicStartRequestId(workspace: string, name: string): string {
  const bytes = Array.from(
    createHash('sha256').update(`${workspace}\nstart-${name}`).digest().subarray(0, 16),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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
 * #28 (lifecycle panel) — full ref projection for the detail view:
 * `SandboxSummary` plus the restart/provenance timestamps the detail
 * tab shows (`SandboxRef.nextRestartAtMs` /
 * `mainProcessStartedAtMs`, client.d.ts:101-119).
 */
export interface SandboxDetail extends SandboxSummary {
  nextRestartAtMs?: number;
  mainProcessStartedAtMs?: number;
}

/**
 * #31 (orphan sweeper) — one clone-labeled sandbox from the raw
 * ListSandboxes response, with the raw creation timestamp the curated
 * projection lacks (SandboxRef has no createdAt, client.d.ts:107-124;
 * ObjectMeta.createdTime does, datamodel_pb.d.ts:78-84). `sandboxId` is
 * `''` when the gateway omitted metadata.id — the sweeper passes it as
 * `undefined` then (waitDeleted polls until the name is absent, the
 * documented no-guard semantics, clone.ts:201-205).
 */
export interface CloneSweepCandidate {
  name: string;
  sandboxId: string;
  phase: SandboxPhaseName;
  labels: Record<string, string>;
  createdAtMs?: number;
}

/**
 * #28 (lifecycle panel) — structural log line: the raw `SandboxLogLine`
 * (openshell_pb.d.ts:3173-3209) with `eventTime` converted to ISO 8601
 * (the wire field is a `google.protobuf.Timestamp`, `seconds` bigint).
 */
export interface LogLine {
  eventTime?: string;
  level: string;
  target: string;
  message: string;
  source: string;
  fields: Record<string, string>;
}

/**
 * Structural template-create shape (mirrors the `repos-clone` fixture shape,
 * status.md:150-160). `driverConfig` stays loose (`Record<string, unknown>`)
 * and is cast once at the SDK boundary in `createTemplate`. `environment`
 * is the template-owned shared env (ADR-006 channel 1), baked at template
 * create; per-launch `spec.environment` is hard-rejected on the template
 * path (S6:126-132) and `composeLaunchCreateRequest` stays untouched.
 */
export interface TemplateCreateRequest {
  metadata: { name: string };
  spec: {
    workload: {
      image: string;
      environment?: Record<string, string>;
      resources: { cpu: string; memory: string };
    };
    driverConfig: Record<string, unknown>;
  };
}

/**
 * #118 (dev-install ops CLI) — structural read projection of
 * `SandboxWorkloadTemplate` (`gen/openshell_pb.d.ts:711-730`), the fields
 * `ensureHarnessTemplates` (`launch/templates.ts`) compares against the
 * composed `TemplateCreateRequest` to decide unchanged/drifted. Mirrors the
 * `TemplateCreateRequest` field names exactly (no `environment`/`driverConfig`
 * optionality on read — the gateway always returns the map, empty or not).
 */
export interface TemplateDetail {
  name: string;
  image: string;
  environment: Record<string, string>;
  resources: { cpu: string; memory: string };
  driverConfig: Record<string, unknown>;
}

/**
 * #118 (dev-install ops CLI) — structural init shape for
 * `openshell.v1.ProviderProfile` (`gen/openshell_pb.d.ts:4247-4300`), the
 * fields the CLI YAML profile shape maps onto (`ops/profiles.ts`
 * `toProfileInit`). Server-only fields (`resourceVersion`, `annotations`,
 * `source`, `scope`, `files`) are deliberately absent — those never ride on
 * an import/update payload (the proto doc comments on `source`/`scope` say
 * so explicitly). Kept structural (no `$typeName`) like `TemplateCreateRequest`
 * — the one boundary cast lives in `createGatewayClient`.
 */
export interface ProfileCredentialInit {
  name: string;
  description: string;
  envVars: string[];
  required: boolean;
  authStyle: string;
  headerName: string;
  queryParam: string;
  pathTemplate: string;
}

/** #118 — structural init shape for `openshell.sandbox.v1.NetworkEndpoint`
 * (`gen/sandbox_pb.d.ts:259-345`), the subset the CLI YAML endpoint shape
 * sets. */
export interface ProfileEndpointInit {
  host: string;
  port: number;
  protocol: string;
  tls: NetworkTlsMode;
  enforcement: NetworkEnforcementMode;
  access: NetworkAccessPreset;
  path: string;
  allowUninspectedCredentials: boolean;
}

/** #118 — structural init shape for `openshell.sandbox.v1.NetworkBinary`
 * (`gen/sandbox_pb.d.ts:746-751`). */
export interface ProfileBinaryInit {
  path: string;
}

export interface ProfileInit {
  id: string;
  displayName: string;
  description: string;
  category: ProviderProfileCategory;
  credentials: ProfileCredentialInit[];
  endpoints: ProfileEndpointInit[];
  binaries: ProfileBinaryInit[];
  inferenceCapable: boolean;
  discovery: { credentials: string[] };
}

/** #118 — `ProfileInit` plus the server-set fields `ensurePlatformProfiles`
 * needs to decide drift (`resourceVersion`, for the optimistic-concurrency
 * update) — the read projection of a live platform `ProviderProfile`. */
export interface ProfileLive extends ProfileInit {
  resourceVersion: bigint;
}

/** #118 — one entry of an `importProviderProfiles` call
 * (`openshell.v1.ProviderProfileImportItem`, `gen/openshell_pb.d.ts:4432-4449`). */
export interface ProfileImportItem {
  profile: ProfileInit;
  source: string;
}

/** #118 — one `openshell.v1.ProviderProfileDiagnostic`
 * (`gen/openshell_pb.d.ts:3618-3637`). `severity` is a gateway-owned string
 * ("error"/"warning"); `ensurePlatformProfiles` treats "error" as fatal. */
export interface ProfileDiagnostic {
  source: string;
  profileId: string;
  field: string;
  message: string;
  severity: string;
}

export interface ProfileImportResult {
  diagnostics: ProfileDiagnostic[];
  profiles: ProfileLive[];
  imported: boolean;
}

export interface ProfileUpdateResult {
  diagnostics: ProfileDiagnostic[];
  profile?: ProfileLive;
  updated: boolean;
}

/**
 * #27 (terminal bridge) — structural exec-stream mirror types. term.ts
 * imports these and never SDK types (single runtime-SDK import point,
 * ADR-006 invariant 3). Shapes mirror the SDK 0.1.3 dist verbatim
 * (unchanged in 0.1.5; line refs are 0.1.3's):
 * `ExecStreamChunk`/`ExecExitEvent` (client.d.ts:184-193) and
 * `ExecInteractiveSessionControl` (:222-229, without the base session's
 * `close()` — `closeInput` is the control-plane spelling the bridge uses).
 */
export interface TermStreamChunk {
  stream: 'stdout' | 'stderr';
  data: Buffer;
}
export interface TermExitEvent {
  type: 'exit';
  exitCode: number;
}
export type TermStreamEvent = TermStreamChunk | TermExitEvent;
/**
 * Mirrors SDK ExecInteractiveOptions (client.d.ts:194-211) — the fields the
 * bridge sets. SDK-only fields the bridge never sets (workdir/environment/
 * timeoutSecs) are omitted; `workspace` is injected by the facade like
 * getStatus below.
 */
export interface TermExecOptions {
  tty?: boolean;
  cols?: number;
  rows?: number;
  noLoginShell?: boolean;
  signal?: AbortSignal;
}
/** Mirrors SDK ExecInteractiveSessionControl (client.d.ts:222-229), errors pre-normalized. */
export interface TermSessionControl {
  output: AsyncIterable<TermStreamEvent>;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  closeInput(): void;
  cancel(): void;
  done: Promise<number>;
  readonly exitCode: number | undefined;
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
  /**
   * #118 (dev-install ops CLI) — curated get, projected to `TemplateDetail`.
   * Re-throws `SdkError` (incl. `not_found`) as-is, the `getStatus` pattern:
   * this facade stays a thin transport, `ensureHarnessTemplates` decides
   * missing-vs-drifted via `errorCode`.
   */
  getTemplate(name: string, workspace: string): Promise<TemplateDetail>;
  // --- #118 (dev-install ops CLI): platform provider profiles ------------
  /**
   * Platform-scoped `listProviderProfiles` (no `workspaceScope` — platform
   * scope, `openshell_pb.d.ts:3544-3554`). Auto-paginates (the raw RPC does
   * not) and projects each `ProviderProfile` to `ProfileLive`.
   */
  listPlatformProfiles(): Promise<ProfileLive[]>;
  /**
   * Platform-scoped `importProviderProfiles` (no `workspaceScope`). Create-only:
   * importing an id that already exists returns a conflict diagnostic rather
   * than updating it — `ensurePlatformProfiles` routes drift through
   * `updatePlatformProfile` instead.
   */
  importPlatformProfiles(profiles: ProfileImportItem[]): Promise<ProfileImportResult>;
  /**
   * Platform-scoped `updateProviderProfiles` (no `workspaceScope`), one
   * profile per call (the RPC's `profile` field is singular, not repeated).
   * `expectedResourceVersion` is optimistic concurrency — the server rejects
   * a stale version rather than silently overwriting a newer definition.
   */
  updatePlatformProfile(
    id: string,
    profile: ProfileInit,
    resourceVersion: bigint,
  ): Promise<ProfileUpdateResult>;
  // --- #28 (lifecycle panel): pre-declared by #25, filled + tightened here --
  /** #28 (lifecycle panel) — all worker sandboxes in the workspace. */
  listSandboxes(): Promise<SandboxSummary[]>;
  /** #28 (lifecycle panel) — full ref projection for the detail view. */
  getSandbox(name: string): Promise<SandboxDetail>;
  /**
   * #27 (terminal bridge) — interactive exec session over the gateway's
   * `ExecSandboxInteractive` (the gRPC exec stream; gateway 0.1.3 exposes
   * NO Connect/WebSocket RPC endpoints, S3). The facade injects
   * `workspace` and normalizes BOTH phases through fromConnect: the
   * connect RPC (gateway down → ConnectError numeric codes) and the
   * post-connect stream (a mid-stream drop rejects the output iterator /
   * `done`). term.ts therefore sees only string-coded SdkError, never a
   * raw ConnectError or an SDK-internal rejection.
   */
  execInteractive(
    name: string,
    command: string[],
    options?: TermExecOptions,
  ): Promise<TermSessionControl>;
  /**
   * #27 — one-shot exec stream (drain-to-exit) for the bridge's
   * tmux-ensure bootstrap (`tmux -L <socket> ls`, the setsid recipe).
   * No options parameter: the bootstrap recipe needs none (additive later
   * if ever required). The facade injects `workspace` like getStatus /
   * execInteractive — passing the SDK a null options object would scope
   * the preflight `get` to `default`, 404-ing non-default workspaces.
   */
  execStream(name: string, command: string[]): AsyncGenerator<TermStreamEvent, void, void>;
  /**
   * #28 (lifecycle panel) — raw `stopSandbox` (client.d.ts:443-447; its
   * `StopSandboxRequest` carries the required at-most-once `requestId`,
   * openshell_pb.d.ts:1600-1627). The facade injects `workspace` and the
   * deterministic UUIDv5 `requestId` (re-click within the 24 h replay
   * window replays the original result).
   */
  stopSandbox(name: string): Promise<void>;
  /**
   * #64 (sandbox resume) — raw `startSandbox` (client.d.ts:448/878; the
   * `StartSandboxRequest` carries the required at-most-once `requestId`,
   * openshell_pb.d.ts:1629-1651). The facade injects `workspace` and the
   * deterministic UUIDv5 `requestId` (re-click within the 24 h replay
   * window replays the original result; the #60 bump-once pattern covers
   * a poisoned identity).
   */
  startSandbox(name: string): Promise<void>;
  /**
   * #28 (lifecycle panel) — raw `getSandboxLogs` (client.d.ts:628-632);
   * `lines` 0 = gateway default 2000 (openshell_pb.d.ts:5426-5430).
   * Response = chronological log lines + the gateway's buffered total.
   */
  getSandboxLogs(name: string, lines?: number): Promise<{ lines: LogLine[]; bufferTotal: number }>;
  /**
   * #28 (lifecycle panel) — curated delete + wait (the `deleteAndWait`
   * body sans the clone's `expectedSandboxId` guard: the panel has no
   * registry to guard against name reuse — without the id, `waitDeleted`
   * polls until the name is absent, strictly stronger).
   */
  deleteSandbox(name: string): Promise<void>;

  // --- #31 (orphan sweeper) -------------------------------------------------
  /**
   * #31 — clone-labeled sandboxes in the workspace, raw-path: the age filter
   * needs a creation timestamp, which only the raw ListSandboxes response
   * carries (`metadata.createdTime`). Server-side label-selector filtered.
   */
  listCloneSweepCandidates(): Promise<CloneSweepCandidate[]>;
}

/**
 * The single runtime-SDK integration point (ADR-006, invariant 3).
 * `OpenShellClient.connect` is lazy — no network request until the first
 * RPC, so the dev port-forward may start after the backend. An
 * oidc-configured client is lazy the same way: the bearer provider defers
 * discovery + token exchange to the first authorized RPC (getToken inside
 * the transport interceptor, oidc.js:93-101), so a dead port still
 * surfaces as a string-coded `SdkError` from the transport, not from
 * connect.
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
  if (config.oidcIssuer !== undefined) {
    // loadConfig's triple guard guarantees clientId + secretPath are set
    // whenever the issuer is; the throw below keeps a malformed config
    // (constructed bypassing loadConfig) failing loud at first RPC instead
    // of silently dropping the bearer credential.
    const oidcClientId = config.oidcClientId;
    const oidcClientSecretPath = config.oidcClientSecretPath;
    if (oidcClientId === undefined || oidcClientSecretPath === undefined) {
      throw new Error(
        'OIDC config is incomplete: oidcIssuer is set but oidcClientId or ' +
          'oidcClientSecretPath is unset (the partial-set guard at load should have caught this).',
      );
    }
    // Bearer + mTLS coexist: mTLS authenticates the CALLER transport, the
    // bearer authenticates the gateway's OIDC mode (S1 §3 — post-enable,
    // mTLS-only is rejected). The secret is read lazily per exchange
    // (oidc.js #secret()), never at boot (invariant 6: the env carries a
    // PATH, not the material).
    options.oidcTokenProvider = clientCredentials({
      issuer: config.oidcIssuer,
      clientId: oidcClientId,
      audience: config.oidcAudience,
      clientSecret: () => readFileSync(oidcClientSecretPath, 'utf8'),
    });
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

    /**
     * #118 (dev-install ops CLI) — curated get, mapped to the structural
     * `TemplateDetail` field-for-field (the `getStatus`/`getSandbox`
     * curated-mapped style). `SdkError` (incl. `not_found`) is re-thrown
     * as-is — `ensureHarnessTemplates` decides missing-vs-drifted.
     */
    async getTemplate(name, workspace) {
      const tpl = await client.sandboxTemplates.get(name, { workspace });
      const workload = tpl.spec?.workload;
      const resources = workload?.resources;
      return {
        name: tpl.metadata?.name ?? name,
        image: workload?.image ?? '',
        environment: { ...(workload?.environment ?? {}) },
        resources: { cpu: resources?.cpu ?? '', memory: resources?.memory ?? '' },
        driverConfig: { ...(tpl.spec?.driverConfig ?? {}) } as Record<string, unknown>,
      };
    },

    /**
     * #118 — platform `listProviderProfiles`. The raw RPC does NOT
     * auto-paginate (same rationale as `listCloneSweepCandidates` above);
     * `PROFILE_LIST_MAX_PAGES` is defense-in-depth against a non-conformant
     * gateway looping the continuation token.
     */
    async listPlatformProfiles() {
      try {
        const out: ProfileLive[] = [];
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= PROFILE_LIST_MAX_PAGES) {
            throw new Error(`platform profile list exceeded ${PROFILE_LIST_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('platform profile list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.raw.listProviderProfiles({ pageSize: 0, pageToken });
          out.push(...resp.profiles.map(mapProfileLive));
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #118 — platform `importProviderProfiles`. No `workspaceScope` —
     * omitting it is what makes the import platform-scoped
     * (`openshell_pb.d.ts:4402-4421`).
     */
    async importPlatformProfiles(profiles) {
      try {
        const resp = await client.raw.importProviderProfiles({
          profiles: profiles as Parameters<typeof client.raw.importProviderProfiles>[0]['profiles'],
          requestId: randomUUID(),
        });
        return {
          diagnostics: resp.diagnostics.map(mapProfileDiagnostic),
          profiles: resp.profiles.map(mapProfileLive),
          imported: resp.imported,
        };
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #118 — platform `updateProviderProfiles`, one profile per call (the
     * RPC's `profile` field is singular). No `workspaceScope` — platform
     * scope, matching `importPlatformProfiles` above.
     */
    async updatePlatformProfile(id, profile, resourceVersion) {
      try {
        const resp = await client.raw.updateProviderProfiles({
          id,
          expectedResourceVersion: resourceVersion,
          profile: { profile, source: 'dev-install' } as Parameters<
            typeof client.raw.updateProviderProfiles
          >[0]['profile'],
          requestId: randomUUID(),
        });
        const result: ProfileUpdateResult = {
          diagnostics: resp.diagnostics.map(mapProfileDiagnostic),
          updated: resp.updated,
        };
        if (resp.profile !== undefined) {
          result.profile = mapProfileLive(resp.profile);
        }
        return result;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #27 (terminal bridge) — interactive exec over
     * `ExecSandboxInteractive`, two-phase fromConnect (ADR-008:44-54
     * streaming form):
     *
     * CONNECT phase — the RPC `await` sits inside try/catch, byte-for-byte
     * the raw-RPC pattern above; `workspace` is injected the way getStatus
     * does. Gateway down → ConnectError numeric codes → string codes.
     *
     * STREAM phase — the promise resolves with a control object, not a
     * unary response, so post-connect errors (mid-stream drop) land in
     * the SDK's output queue / `done`. The facade ADAPTS the control:
     * `output` is a wrapper whose iterator rethrows `fromConnect(err)`,
     * `done` is re-rejected through `fromConnect`, and the rest are
     * pass-throughs. A `cancel()` surfaces as `SdkError('canceled', 'exec
     * cancelled')` on the in-flight output pull (the SDK ends its output
     * queue with the error) — that rejection passes `fromConnect` through
     * unchanged, so term.ts attaches its catch to the iterator, not only
     * `done`.
     */
    async execInteractive(name, command, options) {
      let session: ExecInteractiveSessionControl;
      try {
        session = await client.sandbox.execInteractive(name, command, {
          ...options,
          workspace,
        });
      } catch (err) {
        throw fromConnect(err);
      }
      const done = session.done.catch((err: unknown) => {
        throw fromConnect(err);
      });
      // The SDK guards its internal `done` the same way: `done` may settle
      // with the cancel error before (or without) the bridge awaiting it —
      // a lone handler keeps an unobserved rejection from surfacing as an
      // unhandledRejection; real awaiters still receive it.
      void done.catch(() => {});
      return {
        output: {
          async *[Symbol.asyncIterator]() {
            try {
              for await (const event of session.output) {
                yield event;
              }
            } catch (err) {
              throw fromConnect(err);
            }
          },
        },
        // The five pass-throughs below are `TermSessionControl`'s DI
        // boundary — kept as one-expression bodies per the ts-no-tiny-functions
        // rule's DI-boundary allowance: spreading the SDK control instead would
        // leak its `close()`, which the mirror type deliberately omits.
        write: (data: Buffer) => session.write(data),
        resize: (cols: number, rows: number) => session.resize(cols, rows),
        closeInput: () => session.closeInput(),
        cancel: () => session.cancel(),
        get exitCode() {
          return session.exitCode;
        },
        done,
      };
    },

    /**
     * #27 (terminal bridge) — one-shot exec stream for the bootstrap's
     * tmux-ensure. The SDK generator backpressures while the caller drains
     * (S3:58-60); the whole loop runs inside fromConnect so any stream
     * failure (ConnectError numeric, SDK SdkError) surfaces to the bridge
     * as a string-coded SdkError. `workspace` is injected the way
     * getStatus does: a `null` options object would let the SDK's
     * `workspaceName` fall through to `default`, scoping the preflight
     * lookup (client.js:741-743) to the wrong workspace.
     */
    async *execStream(name, command) {
      try {
        for await (const event of client.sandbox.execStream(name, command, {
          workspace,
        })) {
          yield event;
        }
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #28 (lifecycle panel) — curated list, mapped to the structural
     * `SandboxSummary` field-for-field (the curated-mapped style, exemplar
     * `getStatus` above): the panel displays exactly the summary's fields,
     * nothing more. `SdkError` re-thrown as-is — the route normalizes.
     */
    async listSandboxes() {
      const refs = await client.sandbox.listAll({ workspace });
      return refs.map((ref) => {
        const summary: SandboxSummary = {
          id: ref.id,
          name: ref.name,
          workspace: ref.workspace,
          phase: ref.phase,
          labels: { ...ref.labels },
          serviceUrls: { ...ref.serviceUrls },
          restartCount: ref.restartCount,
        };
        if (ref.exitCode !== undefined) {
          summary.exitCode = ref.exitCode;
        }
        if (ref.createdFromWorkloadTemplate !== undefined) {
          summary.createdFromWorkloadTemplate = {
            name: ref.createdFromWorkloadTemplate.name,
            resourceVersion: ref.createdFromWorkloadTemplate.resourceVersion,
          };
        }
        return summary;
      });
    },

    /**
     * #31 (orphan sweeper) — raw `listSandboxes` with the clone-label
     * selector, same raw-inside-`fromConnect` rationale as `getSandboxLogs`
     * below. `pageSize: 0` = gateway default 100/call; the raw path does NOT
     * auto-paginate (the curated `listAll` Pager does), hence the loop on
     * `nextPageToken`.
     */
    async listCloneSweepCandidates() {
      try {
        const out: CloneSweepCandidate[] = [];
        // Defense-in-depth against a non-conformant gateway: the loop is
        // otherwise bounded only by `nextPageToken`, and a gateway
        // pagination bug could loop a sweep tick forever. Ports the SDK
        // Pager's repeated-token check (client.js:405-435) and adds the
        // page-count cap above; the throws are safe because `sweepOnce`
        // is catch-all (the next tick retries).
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= SWEEP_MAX_PAGES) {
            throw new Error(`clone sweep list exceeded ${SWEEP_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('clone sweep list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.sandbox.raw.listSandboxes({
            workspaceScope: { selection: { case: 'workspace', value: workspace } },
            pageSize: 0,
            pageToken,
            // The gateway's list RPC requires a `key=value` selector — a bare
            // key is rejected `invalid_argument` (live finding, M3 end-of-wave
            // validation). `key=` matches the literal-empty value only (the
            // gateway has no existence-selector form — live: the aged orphan
            // with a non-empty label value returned 0 candidates), so no
            // selector expresses "any value". The sweep therefore lists with
            // NO server-side selector and re-checks the label client-side
            // (sweeper.ts) — the pagination cap still bounds the loop.
            labelSelector: '',
          });
          for (const sandbox of resp.sandboxes) {
            const meta = sandbox.metadata;
            const phase = sandbox.status?.phase;
            // Fail-safe (ADR-003's fail-closed spirit): a sandbox the gateway
            // shipped without identity or status can never be sweep-judged.
            if (meta === undefined || meta.name.length === 0 || phase === undefined) {
              continue;
            }
            const candidate: CloneSweepCandidate = {
              name: meta.name,
              sandboxId: meta.id,
              phase: RAW_PHASE_NAMES[phase] ?? 'unspecified',
              labels: { ...meta.labels },
            };
            if (meta.createdTime !== undefined) {
              candidate.createdAtMs =
                Number(meta.createdTime.seconds) * 1000 + Math.floor(meta.createdTime.nanos / 1e6);
            }
            out.push(candidate);
          }
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #28 (lifecycle panel) — curated get, mapped to `SandboxDetail`
     * (the summary fields plus the two optional restart/provenance
     * timestamps when present). Same call as `getStatus` (kept — the
     * launch status route consumes it), projected wider.
     */
    async getSandbox(name) {
      const ref = await client.sandbox.get(name, { workspace });
      const detail: SandboxDetail = {
        id: ref.id,
        name: ref.name,
        workspace: ref.workspace,
        phase: ref.phase,
        labels: { ...ref.labels },
        serviceUrls: { ...ref.serviceUrls },
        restartCount: ref.restartCount,
      };
      if (ref.exitCode !== undefined) {
        detail.exitCode = ref.exitCode;
      }
      if (ref.createdFromWorkloadTemplate !== undefined) {
        detail.createdFromWorkloadTemplate = {
          name: ref.createdFromWorkloadTemplate.name,
          resourceVersion: ref.createdFromWorkloadTemplate.resourceVersion,
        };
      }
      if (ref.nextRestartAtMs !== undefined) {
        detail.nextRestartAtMs = ref.nextRestartAtMs;
      }
      if (ref.mainProcessStartedAtMs !== undefined) {
        detail.mainProcessStartedAtMs = ref.mainProcessStartedAtMs;
      }
      return detail;
    },

    /**
     * #28 (lifecycle panel) — raw `getSandboxLogs` RPC (NOT SDK-normalized:
     * unwrapped, real gateway failures surface as connect-es `ConnectError`
     * with a NUMERIC code that dead-codes the route's string-code mapping —
     * ADR-008:49-54), so the whole body runs inside `fromConnect`, the
     * `createClone` pattern above. `eventTime` is the wire Timestamp
     * (`seconds` bigint) — converted to ISO 8601 via structural access,
     * zero @bufbuild/protobuf imports.
     */
    async getSandboxLogs(name, lines) {
      try {
        const resp = await client.sandbox.raw.getSandboxLogs({
          sandbox: name,
          lines: lines ?? 0, // 0 = gateway default 2000 (openshell_pb.d.ts:5426-5430)
          sinceTime: undefined,
          sources: [],
          minLevel: '',
          workspaceScope: { selection: { case: 'workspace', value: workspace } },
        });
        return {
          lines: resp.logs.map((l) => {
            const line: LogLine = {
              level: l.level,
              target: l.target,
              message: l.message,
              source: l.source,
              fields: { ...l.fields },
            };
            if (l.eventTime !== undefined) {
              const ms = Number(l.eventTime.seconds) * 1000 + Math.floor(l.eventTime.nanos / 1e6);
              line.eventTime = new Date(ms).toISOString();
            }
            return line;
          }),
          bufferTotal: resp.bufferTotal,
        };
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #28 (lifecycle panel) — raw `stopSandbox` RPC, same
     * raw-inside-fromConnect rationale as `getSandboxLogs` above. The
     * `requestId` is the deterministic UUIDv5 over `workspace\nname` —
     * at-most-once admission (24 h replay window, openshell_pb.d.ts:
     * 1613-1619): a re-stop inside the window replays the original
     * result; past the window the gateway re-runs the stop (or the
     * sandbox is gone and the route maps not_found to 404).
     *
     * #60: a poisoned stop identity (a previous stop under the same
     * workspace\nname whose conflict aged past the gateway's resolution
     * window) is permanently consumed for the 24 h TTL — the gateway
     * rejects every retry with `no longer replayable` and derives the
     * verdict at RPC time (verified live 2026-10-21, the launch-route
     * twin of this fix). The retry below forks ONLY the poisoned case:
     * one bumped non-deterministic requestId lets the gateway execute
     * the stop, while the deterministic identity stays for the normal
     * replay window (a re-stop inside the window still replays).
     */
    async stopSandbox(name) {
      const buildReq = (rid: string) => ({
        name,
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        await client.sandbox.raw.stopSandbox(buildReq(deterministicStopRequestId(workspace, name)));
      } catch (err) {
        const mapped = fromConnect(err);
        if (
          errorCode(mapped) === 'rpc' &&
          mapped instanceof Error &&
          mapped.message.includes('no longer replayable')
        ) {
          await client.sandbox.raw.stopSandbox(buildReq(randomUUID()));
        } else {
          throw mapped;
        }
      }
    },

    /**
     * #64 (sandbox resume) — raw `startSandbox` RPC (client.d.ts:448/878;
     * `StartSandboxRequest` = workspaceScope + name + the required
     * at-most-once `requestId`, openshell_pb.d.ts:1629-1651). The facade
     * injects `workspace` and the deterministic UUIDv5 `requestId` over
     * `workspace\\nstart-<name>` — a separate payload domain from the stop
     * id (a sentinel reuse would collide in the 24 h replay window), so a
     * re-start inside the window replays the original result.
     *
     * #60: the bump-once pattern (the launch/stop twin) — a poisoned
     * start identity is permanently consumed for the 24 h TTL; the retry
     * below forks ONLY the poisoned case with a fresh non-deterministic
     * requestId.
     */
    async startSandbox(name) {
      const buildReq = (rid: string) => ({
        name,
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        await client.sandbox.raw.startSandbox(
          buildReq(deterministicStartRequestId(workspace, name)),
        );
      } catch (err) {
        const mapped = fromConnect(err);
        if (
          errorCode(mapped) === 'rpc' &&
          mapped instanceof Error &&
          mapped.message.includes('no longer replayable')
        ) {
          await client.sandbox.raw.startSandbox(buildReq(randomUUID()));
        } else {
          throw mapped;
        }
      }
    },

    /**
     * #28 (lifecycle panel) — curated delete + wait, the `deleteAndWait`
     * body inline sans the id guard (the `this`-forward is unavailable in
     * an object literal; inline keeps the two calls co-located). NO
     * `expectedSandboxId`: the panel has no registry to guard against name
     * reuse — without the id, `waitDeleted` polls until the name is absent
     * (strictly stronger, `deleteAndWait` doc above). `allowMissing: true`
     * makes an absent target success-shaped (`already_absent`).
     */
    async deleteSandbox(name) {
      const result = await client.sandbox.delete(name, { workspace, allowMissing: true });
      if (result.outcome === 'completed' || result.outcome === 'already_absent') {
        return;
      }
      await client.sandbox.waitDeleted(name, Math.ceil(DELETE_TIMEOUT_MS / 1000), {
        workspace,
      });
    },
  };
}
