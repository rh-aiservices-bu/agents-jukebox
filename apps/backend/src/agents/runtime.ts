// Agent runtime lifecycle (#80, ADR-010 amendment): start/stop/recreate/
// remove/statusOf/statusMap over the gateway facade. The ONLY create path
// for an agent sandbox (invariant 2: the agent volume + filesystem policy
// always ride the inline spec, R1) — never a template.
//
// Status is projected live from the gateway, never stored (R5, D3). Every
// mutating gateway call carries a per-transition requestId (agentRequestId,
// D4) built from the observed sandbox's id + resourceVersion — a stop or
// start id derived only from (workspace, agentId, generation) would replay
// the PRIOR transition's success for 24 h (the gateway's at-most-once
// admission window, F2) and silently no-op the second stop/start of the
// same generation.

import { createHash, randomUUID } from 'node:crypto';
import type {
  Agent,
  AgentStatus,
  EffectivePolicy,
  Harness,
  HarnessCatalogEntry,
  NetworkPolicyRule,
} from '@agents-jukebox/shared';
import {
  agentExposure,
  channelUrlFor,
  isChatCatalogDeclared,
  isReservedAgentEnvName,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  SESSION_ENV_NAMES,
} from '@agents-jukebox/shared';
import type { AppExposure } from '../apps/exposure.js';
import { type HarnessRuntimeConfig, SESSION_PERMISSION_TIMEOUT_S_DEFAULT } from '../config.js';
import { AgentNotFoundError } from '../db/index.js';
import {
  AGENT_HOME_MOUNT_PATH,
  composeAgentDriverConfig,
  SHARED_MOUNT_ROOT,
} from '../driver-config.js';
import {
  AGENT_RESTART_POLICY,
  type AgentCreateRequest,
  composeNetworkPolicies,
  errorCode,
  type GatewayClient,
  isMutatingOutcomeUncertain,
  isWorkloadPodUidMismatch,
  type SandboxSummary,
  SERVICE_AUTHORIZATION_STRIP,
} from '../gateway/client.js';
import { harnessEnvironment } from '../launch/inference-env.js';
import { validateOfferingImage, validateOfferingRuntime } from '../offerings/accept.js';
import { DEFAULT_OFFERINGS_CONFIG } from '../offerings/types.js';
import { type AgentPolicy, composeAgentPolicy } from '../policy/filesystem.js';
import { adminCeilingAllows, composeEffectiveNetworkPolicy } from '../policy/network.js';
import {
  type CeilingState,
  type NetworkCeilingProvider,
  resolveCeiling,
} from '../policy/network-ceiling.js';
import { validateOfferingBaseline } from '../policy/offering-baseline.js';
import {
  overrideToAgentPolicy,
  type PolicyOverride,
  parsePolicyOverrideYaml,
} from '../policy/override.js';
import { type ChannelKeyStore, ensureChannelCredential } from '../sessions/index.js';
import { AgentLockWaitTimeoutError, withAgentLock } from './agent-lock.js';
import type { AgentStore } from './store.js';
import { AGENT_LABEL_KEY } from './volumes.js';

export { AGENT_LABEL_KEY };
export const AGENT_KIND_LABEL_KEY = 'agents-jukebox.io/kind';
export const AGENT_KIND_LABEL_VALUE = 'agent';

// #183 — the statusMap cache's TTL (decision 2026-11-12: 3000 ms, inside the
// issue's stated 2–5 s window; code constant, no Helm knob). The 5 s list
// poll, the collector's 5 s tick, checkRunningCap and GET /api/quotas then
// collapse to ≤1 gateway sweep per 3 s window.
const STATUS_MAP_TTL_MS = 3_000;

// --- loadAgentRuntimeConfig (AGENT_SANDBOX_DELETE_TIMEOUT_MS) --------------

export interface AgentRuntimeConfig {
  deleteTimeoutMs: number;
}

const DELETE_TIMEOUT_MS_DEFAULT = 45_000;
const DELETE_TIMEOUT_MS_MIN = 1000;
const DELETE_TIMEOUT_MS_MAX = 80_000;
// Matches a plain decimal integer of 4-5 digits (1000-99999); the range
// check below narrows it to the accepted 1000-80000 window. Exemplar:
// agents/limits.ts's AGENT_MAX_PER_USER_PATTERN.
const DELETE_TIMEOUT_MS_PATTERN = /^[1-9][0-9]{3,4}$/;

export function loadAgentRuntimeConfig(
  env: Record<string, string | undefined>,
): AgentRuntimeConfig {
  const raw = env.AGENT_SANDBOX_DELETE_TIMEOUT_MS;
  if (raw === undefined || raw === '') {
    return { deleteTimeoutMs: DELETE_TIMEOUT_MS_DEFAULT };
  }
  const value = Number(raw);
  if (
    !DELETE_TIMEOUT_MS_PATTERN.test(raw) ||
    value < DELETE_TIMEOUT_MS_MIN ||
    value > DELETE_TIMEOUT_MS_MAX
  ) {
    throw new Error(
      `AGENT_SANDBOX_DELETE_TIMEOUT_MS value ${raw} is not an integer between ${DELETE_TIMEOUT_MS_MIN} and ${DELETE_TIMEOUT_MS_MAX}`,
    );
  }
  return { deleteTimeoutMs: value };
}

// --- D3: status projection --------------------------------------------------

export function projectAgentStatus(
  sandbox: Pick<SandboxSummary, 'phase' | 'labels'> | null,
  agentId: string,
): AgentStatus {
  if (sandbox === null) {
    return 'off';
  }
  if (sandbox.labels[AGENT_LABEL_KEY] !== agentId) {
    return 'error';
  }
  switch (sandbox.phase) {
    case 'stopped':
    case 'completed':
    // 0.1.10 phase: a sandbox suspended out-of-band is frozen, not failed —
    // project it like `stopped` (and `start` can discard the frozen state).
    case 'suspended':
      return 'off';
    case 'provisioning':
    case 'starting':
      return 'starting';
    case 'ready':
      return 'running';
    case 'stopping':
    case 'deleting':
    // 0.1.10 phase: suspension in flight — a transient transition like stop.
    case 'suspending':
      return 'stopping';
    default:
      return 'error';
  }
}

/** #94 — the max-running cap's count: one projection per agent, `running` and
 *  `starting` occupy a slot (`off`/`stopping`/`error` do not — the status
 *  model, api.md § Status projection). Pure so the start route and the
 *  `GET /api/quotas` usage share one definition. */
export function countActiveAgents(
  agents: readonly Agent[],
  statusMap: Map<string, SandboxSummary>,
): number {
  let active = 0;
  for (const agent of agents) {
    const status = projectAgentStatus(statusMap.get(agent.sandboxName) ?? null, agent.id);
    if (status === 'running' || status === 'starting') {
      active += 1;
    }
  }
  return active;
}

// --- D4: per-transition requestId -------------------------------------------

export type AgentRequestOp = 'create' | 'start' | 'stop';

export interface AgentRequestIdInput {
  workspace: string;
  agentId: string;
  generation: number;
  op: AgentRequestOp;
  sandboxId?: string;
  resourceVersion?: string;
}

/**
 * UUIDv5-formatted sha256 over the op's payload (ADR-009 §2's recipe; the
 * caller's at-most-once `requestId` for `GatewayClient.stopSandbox`/
 * `startSandbox`). The `agent\n` domain prefix keeps these apart from
 * every other requestId domain in flight (the chunk-decision domain, the
 * facade's bumped retries). `start`/`stop` fold in the observed sandbox's
 * id + resourceVersion, so a retry of the SAME request in the SAME
 * observed state keeps the id (replays), while a phase change (which
 * bumps resourceVersion) gets a fresh identity — the F2 fix.
 */
export function agentRequestId(input: AgentRequestIdInput): string {
  if (
    (input.op === 'start' || input.op === 'stop') &&
    (input.sandboxId === undefined || input.resourceVersion === undefined)
  ) {
    throw new Error(`agentRequestId: op ${input.op} requires sandboxId and resourceVersion`);
  }
  const parts = ['agent', input.workspace, input.agentId, String(input.generation), input.op];
  if (input.op !== 'create') {
    parts.push(input.sandboxId as string, input.resourceVersion as string);
  }
  const bytes = Array.from(createHash('sha256').update(parts.join('\n')).digest().subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// --- D7: inline create shape -------------------------------------------------

/** #354 — the four non-secret session values `composeAgentEnvironment`
 *  writes. The token is the provider's env var (#353), never set here. */
export interface AgentSessionEnvironment {
  agentId: string;
  channelUrl: string;
  sessionCommand: readonly string[];
  permissionTimeoutS: number;
}

/** #354 — the composer's session input: the environment values plus the
 *  per-agent channel provider name appended to `spec.providers`. */
export interface AgentSessionComposition extends AgentSessionEnvironment {
  providerName: string;
}

/** Composed sandbox env, merged in a FIXED order (ADR-012 § Decision):
 *  admin shared env → agent env (wins key-for-key except reserved names)
 *  → derived inference env (wins over both; a collision still throws,
 *  inference-env.ts:149-155) → #354 session values (when given; the four
 *  non-secret keys only) → `HOME` forced last. `log` receives each
 *  dropped reserved key and the forced `HOME` — key names only, never
 *  values (invariant 3). The compose-time drop is defence in depth for
 *  agent_config rows that predate #85's PUT rejection; the API-level
 *  rejection (400 `reserved_env_name`) stays #85's (validation.ts:272). */
export function composeAgentEnvironment(
  harness: Harness,
  sharedEnv: Record<string, string>,
  agentEnv: Record<string, string> = {},
  log?: (key: string) => void,
  session?: AgentSessionEnvironment,
): Record<string, string> {
  const filteredAgentEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(agentEnv)) {
    if (isReservedAgentEnvName(key)) {
      log?.(key);
      continue;
    }
    filteredAgentEnv[key] = value;
  }
  const merged = harnessEnvironment(harness, { ...sharedEnv, ...filteredAgentEnv });
  // #354 — exactly four non-secret keys, no derived keys, no
  // `JUKEBOX_SESSION_HOST`, no `JUKEBOX_CHANNEL_TOKEN` (the provider's env
  // var). The session command rides as a JSON argv array, never a shell
  // string. With `session` absent nothing is added or overwritten.
  if (session !== undefined) {
    merged[SESSION_ENV_NAMES.channelUrl] = session.channelUrl;
    merged[SESSION_ENV_NAMES.agentId] = session.agentId;
    merged[SESSION_ENV_NAMES.sessionCommand] = JSON.stringify(session.sessionCommand);
    merged[SESSION_ENV_NAMES.permissionTimeout] = String(session.permissionTimeoutS);
  }
  if (Object.hasOwn(merged, 'HOME')) {
    log?.('HOME');
  }
  merged.HOME = AGENT_HOME_MOUNT_PATH;
  return merged;
}

/**
 * #92 r1 M4 — the shared-volume mount path must be granted in the
 * filesystem policy an override replaces: the driver config still mounts
 * `/sandbox/shared/<name>` (startup-only policy, invariant 2), so an
 * override whose `readWrite` omits it would launch a sandbox that gets
 * EACCES on storage the UI says is attached. Unions the mount into
 * `readWrite` (deduped) and applies the same name assertion
 * `composeAgentPolicy` does — a stored name outside NAME_PATTERN is a
 * server-side composition bug, not a client error.
 */
function withSharedMountGranted(policy: AgentPolicy, sharedName: string | undefined): AgentPolicy {
  if (sharedName === undefined) {
    return policy;
  }
  if (
    sharedName.length === 0 ||
    sharedName.length > NAME_MAX_LENGTH ||
    !NAME_PATTERN.test(sharedName)
  ) {
    throw new Error(
      `shared volume name violates the agent name pattern: ${JSON.stringify(sharedName)}`,
    );
  }
  const mount = `${SHARED_MOUNT_ROOT}/${sharedName}`;
  return {
    ...policy,
    filesystem: {
      ...policy.filesystem,
      readWrite: policy.filesystem.readWrite.includes(mount)
        ? policy.filesystem.readWrite
        : [...policy.filesystem.readWrite, mount],
    },
  };
}

/**
 * #366 — the runtime an agent's sandbox is created with. An agent that
 * recorded an offering release uses THAT image and resources on every create
 * and recreate; the recorded image is re-checked (digest pin, approved
 * registry), the recorded resource/interface block against the admin catalog
 * patterns, and the recorded baseline against the platform DEFAULT composer
 * (`composeAgentPolicy`, including the shared-volume grant). The
 * administrator's policy override (#93) is deliberately NOT part of that
 * comparison: it keeps its own precedence and authorization and never reaches
 * the offering path. A recorded value that no longer passes is a typed
 * `OfferingError` (wrapped as the sanitized `agent_runtime_failed` by the
 * create path), never a silent catalog substitution — so a later platform
 * policy change can only refuse (fail-closed), never silently weaken
 * invariant 2, and a catalog row that moved on can never change the release.
 * An agent created the old way resolves the catalog row exactly as before.
 */
export function resolveAgentRuntime(input: {
  agent: Pick<Agent, 'harness' | 'sharedVolumeName' | 'offering'>;
  catalog: HarnessRuntimeConfig | undefined;
  defaults: Record<Harness, HarnessRuntimeConfig>;
  approvedRegistries: readonly string[];
}): HarnessRuntimeConfig {
  const recorded = input.agent.offering;
  if (recorded === undefined) {
    return input.catalog === undefined
      ? input.defaults[input.agent.harness]
      : { image: input.catalog.image, cpu: input.catalog.cpu, memory: input.catalog.memory };
  }
  validateOfferingImage(recorded.image, input.approvedRegistries);
  validateOfferingRuntime(recorded.runtime);
  validateOfferingBaseline(
    recorded.policyBaseline,
    composeAgentPolicy({
      ...(input.agent.sharedVolumeName !== null
        ? { sharedName: input.agent.sharedVolumeName }
        : {}),
    }),
  );
  return { image: recorded.image, cpu: recorded.runtime.cpu, memory: recorded.runtime.memory };
}

export function composeAgentCreateRequest(input: {
  agent: Agent;
  workspace: string;
  runtime: HarnessRuntimeConfig;
  environment: Record<string, string>;
  providers: string[];
  // #86 — the composed network rules (baseline ∪ agent ∪ approved, ceiling
  // filtered); mapped to the proto network_policies by the gateway mapper.
  networkPolicy: readonly NetworkPolicyRule[];
  requestId: string;
  // #93 — the admin's stored policy override (fs/landlock/process only,
  // OQ1; already validated at the PUT boundary and re-validated
  // fail-closed by the caller). Absent = the composer's default policy,
  // byte-identical to pre-#93.
  policyOverride?: PolicyOverride;
  // #92 — the agent's registered shared volume (D6): mounted by
  // `composeAgentDriverConfig` at `/sandbox/shared/<name>` and granted in
  // the filesystem policy's `read_write` by `composeAgentPolicy`. Absent =
  // a private-mode agent, byte-identical to pre-#92.
  sharedVolumeName?: string;
  // #113 — the inline service exposure (the catalog row's declared pair):
  // the create publishes it, no second RPC. Absent = byte-identical to
  // pre-#113.
  serviceExposure?: { service: string; targetPort: number };
  // #354 — the session channel: appends the per-agent provider (deduped).
  // Absent = byte-identical to pre-#354. The four non-secret env values are
  // composed by `composeAgentEnvironment`; the token is the provider's env
  // var. `sessionCommand` never reaches `command`.
  session?: AgentSessionComposition;
}): AgentCreateRequest {
  const providers =
    input.session === undefined
      ? input.providers
      : [...new Set([...input.providers, input.session.providerName])];
  return {
    name: input.agent.sandboxName,
    labels: {
      [AGENT_LABEL_KEY]: input.agent.id,
      [AGENT_KIND_LABEL_KEY]: AGENT_KIND_LABEL_VALUE,
    },
    spec: {
      template: {
        image: input.runtime.image,
        resources: { limits: { cpu: input.runtime.cpu, memory: input.runtime.memory } },
        driverConfig: composeAgentDriverConfig({
          agentClaim: input.agent.volumeName,
          ...(input.sharedVolumeName !== undefined
            ? { shared: { name: input.sharedVolumeName, claimName: input.sharedVolumeName } }
            : {}),
        }),
      },
      environment: input.environment,
      // #93 — an override replaces the fs/landlock/process block only
      // (OQ1); the networkPolicies map is ALWAYS composer-owned.
      // #92 r1 M4 — the override must never silently drop the shared-volume
      // grant while `composeAgentDriverConfig` still mounts the claim: the
      // mount path is unioned into the override's readWrite (deduped; the
      // same NAME_PATTERN/length assertion composeAgentPolicy applies).
      policy: {
        ...(input.policyOverride !== undefined
          ? withSharedMountGranted(
              overrideToAgentPolicy(input.policyOverride),
              input.sharedVolumeName,
            )
          : composeAgentPolicy({ sharedName: input.sharedVolumeName })),
        networkPolicies: composeNetworkPolicies(input.networkPolicy),
      },
      providers,
      command: [],
      tty: true,
      restartPolicy: AGENT_RESTART_POLICY,
    },
    // #113 — the inline exposure rides the create at the TOP LEVEL: the proto
    // field is `CreateSandboxRequest.service_exposures = 9` and `SandboxSpec`
    // has none, so a `spec`-nested value would be dropped before the wire.
    // The non-atomic window (the proto registers endpoints after the sandbox
    // is persisted) is accepted and probed; the next start adopts either way.
    ...(input.serviceExposure !== undefined
      ? {
          serviceExposures: [
            {
              service: input.serviceExposure.service,
              targetPort: input.serviceExposure.targetPort,
              authorizationMode: SERVICE_AUTHORIZATION_STRIP,
            },
          ],
        }
      : {}),
    workspaceScope: { selection: { case: 'workspace', value: input.workspace } },
    requestId: input.requestId,
  };
}

// --- Errors ------------------------------------------------------------------

export type AgentRuntimeErrorCode =
  | 'agent_busy'
  | 'lifecycle_outcome_unknown' // #224 — DELETE-only: mutating deadline
  | 'sandbox_name_conflict'
  | 'agent_runtime_failed'
  | 'agent_runtime_timeout'
  | 'agent_env_invalid'
  | 'credential_rule_l4_only' // #212 — create legs only: start (absent) / recreate
  | 'credential_env_var_conflict' // #334 — create legs only: start (absent) / recreate
  | 'skill_install_failed' // #368 — a declared offering skill could not be delivered
  | 'skill_install_unsupported'; // #368 — the host/adapter has no skill directory

const HTTP_STATUS_BY_CODE: Record<AgentRuntimeErrorCode, 409 | 500 | 502 | 504> = {
  agent_busy: 409,
  lifecycle_outcome_unknown: 409,
  sandbox_name_conflict: 409,
  agent_runtime_failed: 502,
  agent_runtime_timeout: 504,
  agent_env_invalid: 500,
  credential_rule_l4_only: 502,
  credential_env_var_conflict: 502,
  skill_install_failed: 502,
  skill_install_unsupported: 502,
};

// Fixed, never the gateway/Kubernetes message (CWE-209, as in #79) — the
// route logs the cause via `req.log`, the body never carries it.
const MESSAGE_BY_CODE: Record<AgentRuntimeErrorCode, string> = {
  agent_busy:
    'an operation for this agent has not finished or its outcome is unresolved; retrying will not help until it resolves',
  lifecycle_outcome_unknown:
    'the lifecycle operation reached its deadline with an uncertain outcome',
  sandbox_name_conflict: 'the agent sandbox name is owned by another resource',
  agent_runtime_failed: 'the agent runtime operation failed',
  agent_runtime_timeout: 'the agent runtime operation timed out',
  agent_env_invalid: 'the agent environment could not be composed',
  credential_rule_l4_only:
    'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host',
  credential_env_var_conflict:
    'a credential uses an environment variable that the platform provider also provides; delete and recreate the credential with a different variable name',
  skill_install_failed:
    "a skill declared by this agent's offering could not be installed; the agent did not start and no prompt was delivered",
  skill_install_unsupported:
    "this agent's harness cannot accept offering skills; the agent did not start and no prompt was delivered",
};

export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode;
  readonly httpStatus: 409 | 500 | 502 | 504;

  constructor(code: AgentRuntimeErrorCode, cause?: unknown) {
    super(MESSAGE_BY_CODE[code]);
    this.name = 'AgentRuntimeError';
    this.code = code;
    this.httpStatus = HTTP_STATUS_BY_CODE[code];
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function isWaitDeletedTimeout(err: unknown): boolean {
  return err instanceof Error && /timed out waiting for sandbox '.*' to delete/.test(err.message);
}

/** #212 — the gateway's credentialed-L4-only refusal on the create legs. The
 *  gateway owns this text; SDK 0.1.5 formats it as `[rpc] <rawMessage>`
 *  (dist/errors.js:21,68), so the match is on the console-side SdkError. Both
 *  clauses are required — a reworded message degrades to the generic 502,
 *  never a guess. The text is never echoed (invariant 3): it rides err.cause
 *  into the request log only. */
function isCredentialRuleL4Only(err: unknown): boolean {
  return (
    errorCode(err) === 'rpc' &&
    err instanceof Error &&
    err.message.includes('uses L4-only') &&
    err.message.includes('allow_uninspected_credentials')
  );
}

/** #334 — the gateway's duplicate-env refusal when a relayed credential's
 *  env key is also supplied by the harness platform provider. The gateway
 *  owns this text; the SDK formats `[rpc] <rawMessage>`, so the match is on
 *  the console-side SdkError. Both clauses are required — a reworded
 *  message degrades to the generic 502, never a guess. The text is never
 *  echoed (invariant 3): it rides err.cause into the request log only. */
function isPlatformEnvCollision(err: unknown): boolean {
  return (
    errorCode(err) === 'rpc' &&
    err instanceof Error &&
    err.message.includes('credential env key') &&
    err.message.includes('is provided by both provider')
  );
}

/** Maps any thrown SDK/gateway error to an `AgentRuntimeError`. */
function mapError(err: unknown): AgentRuntimeError {
  // #181 first: a deadline abort on a mutating RPC (the facade's
  // 'aborted' marker) or an uncertain gateway outcome → 409 agent_busy.
  // Subsumes the old isRequestOutcomeUncertain check (one branch, no
  // behavior change for the old case).
  if (isMutatingOutcomeUncertain(err)) {
    return new AgentRuntimeError('agent_busy', err);
  }
  // #224 — a create colliding with a not-yet-reaped workload Pod from a
  // previous sandbox is transient lifecycle contention, not a runtime
  // failure: the controller finishes the reap and a retry converges. Reached
  // from createSandbox's both create attempts, so start AND recreate's create
  // leg are covered; the wire code is the shipped 409 `agent_busy` (no new
  // code outside DELETE).
  if (isWorkloadPodUidMismatch(err)) {
    return new AgentRuntimeError('agent_busy', err);
  }
  if (isWaitDeletedTimeout(err)) {
    return new AgentRuntimeError('agent_runtime_timeout', err);
  }
  return new AgentRuntimeError('agent_runtime_failed', err);
}

// --- Runtime -----------------------------------------------------------------

export type AgentRuntimeGateway = Pick<
  GatewayClient,
  | 'createAgentSandbox'
  | 'getSandbox'
  | 'listSandboxes'
  | 'startSandbox'
  | 'stopSandbox'
  | 'deleteAndWait'
  | 'updateNetworkPolicy'
  | 'listPlatformProfiles'
  | 'importPlatformProfiles'
  | 'updatePlatformProfile'
  | 'createProvider'
  | 'deleteProvider'
  | 'deleteProviderProfile'
  // #354 — the fixed-literal session-host start (tmux has-session || new-session).
  | 'execStream'
>;

export interface AgentRuntime {
  statusOf(agent: Agent): Promise<AgentStatus>;
  statusMap(): Promise<Map<string, SandboxSummary>>;
  start(agent: Agent): Promise<AgentStatus>;
  stop(agent: Agent): Promise<AgentStatus>;
  // #263 — the route's commit signal: invoked with the bumped generation
  // after the bump commits and before `createSandbox`. A pre-bump throw
  // (missing row, ownership, delete timeout, lock expiry) never calls it.
  recreate(
    agent: Agent,
    onCommitted?: (generation: number) => void,
  ): Promise<{ agent: Agent; status: AgentStatus }>;
  remove(agent: Agent): Promise<void>;
  // #86 — live-applies the composed network policy to the running sandbox
  // (S11 Q2: additions and removals apply live). Throws
  // AgentRuntimeError('agent_runtime_failed') on a gateway failure.
  applyNetworkPolicy(agent: Agent, rules: readonly NetworkPolicyRule[]): Promise<void>;
}

// --- #354: session host start ------------------------------------------------

// ONE compile-time literal: no catalog/agent/user value is ever interpolated
// into this shell text (the `HARNESS_CLI_SHIM` discipline, term/bootstrap.ts).
// `$HOME` and the log path are expanded by the SANDBOX shell only. The tmux
// `has-session` makes a second call a no-op (one host per sandbox); the
// harness argv reaches the host through `JUKEBOX_SESSION_COMMAND`, never the
// command line.
const SESSION_HOST_START_SCRIPT =
  'mkdir -p "$HOME/.jukebox/session-host"; ' +
  'tmux -L jukebox-session-host has-session -t host 2>/dev/null || ' +
  'tmux -L jukebox-session-host new-session -d -s host -- /usr/local/bin/jukebox-session-host ' +
  '>>"$HOME/.jukebox/session-host/tmux.log" 2>&1';
// The fire-and-forget start waits for `ready` this long, polling at this
// interval; the exec itself is bounded separately. Neither gates the HTTP
// response.
const SESSION_HOST_READY_TIMEOUT_MS = 30_000;
const SESSION_HOST_READY_POLL_MS = 1_000;
const SESSION_HOST_EXEC_TIMEOUT_MS = 5_000;
// Phases that will not become `ready` by themselves: stop polling.
const SESSION_HOST_ABORTED_PHASES: readonly string[] = [
  'stopped',
  'completed',
  'error',
  'stopping',
  'deleting',
  'suspended',
];

export function createAgentRuntime(deps: {
  gateway: AgentRuntimeGateway;
  store: Pick<
    AgentStore,
    | 'bumpGeneration'
    | 'getConfig'
    | 'markConfigApplied'
    | 'listApprovedNetworkRules'
    | 'getPolicyOverride'
    // #179 — the mandatory in-lock row re-check (start/stop/recreate).
    | 'getAgentWithShares'
  >;
  config: {
    workspace: string;
    harnessCatalog: Record<Harness, HarnessRuntimeConfig>;
    providers: Record<Harness, string>;
    // #86 — the admin ceiling for agent egress (BackendConfig
    // .networkGlobalAllow). Required — a forgotten wiring is a compile
    // error, not an open ceiling.
    networkGlobalAllow: readonly string[];
  };
  // #91 — the live ceiling source (the TTL provider over the admin-saved
  // row); absent = `config.networkGlobalAllow` above, so the create path
  // behaves exactly as before for a DB-free app. Deliberately NOT inside
  // `config`: that bag is plain data, this is an I/O source.
  networkCeiling?: NetworkCeilingProvider;
  readSharedEnv: () => Promise<Record<string, string>>;
  // #87 — the credential relay's rows for one agent, read at
  // create/recreate (attach by name; a credential added to a running
  // sandbox takes effect on the next recreate — exactly what
  // `restartRequired` communicates). #177: each row carries its declared
  // hosts — names feed the spec's providers array, hosts feed the #177
  // admin-ceiling attach filter (all-or-nothing per row). The provider
  // name is derived from the row id (credentialProviderName) because
  // AgentCredential deliberately carries no providerName. Faked by tests
  // like `readSharedEnv`.
  listCredentialProviders: (
    agentId: string,
  ) => Promise<Array<{ providerName: string; hosts: readonly string[] }>>;
  // #92 — the agent's attached shared providers: names feed the spec's
  // providers array, hosts feed the composer's fourth source. Read fail-loud
  // like listCredentialProviders: a failed read is `agent_runtime_failed`,
  // never a silent empty list. Optional so DB-free test apps stay unchanged;
  // production always wires it (index.ts).
  listSharedProviders?: (
    agentId: string,
  ) => Promise<Array<{ providerName: string; hosts: readonly string[] }>>;
  // #90 — the DB-backed harness catalog row for one harness: image and
  // resources come from the admin-curated row, `undefined` falls back to
  // `config.harnessCatalog` (the compiled defaults). Deliberately NOT
  // filtered on `enabled` here: disabling gates NEW creates (the route),
  // never an existing agent's start/recreate. Required — a forgotten
  // wiring is a compile error, not a silently stale image.
  getHarness: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  deleteTimeoutMs: number;
  // #179 — the per-agent lock's bounded wait (`AGENT_LOCK_WAIT_TIMEOUT_MS`,
  // loadAgentLockConfig). Required like `deleteTimeoutMs`: a forgotten
  // wiring is a compile error, not an unbounded queue.
  lockWaitMs: number;
  // #183 — the statusMap cache's TTL, test-injectable like
  // network-request-counts.ts's ttlMs. Optional with the compiled-in
  // 3000 default; production never passes it (index.ts unchanged).
  statusMapCacheMs?: number;
  // #353 — the session channel credential: one provider per agent,
  // minted/rotated in createSandbox before composition (#354 narrows the
  // attach and the host start to chat-declared harnesses). Optional so
  // DB-free tests and every existing call site stay unchanged.
  channel?: {
    keyStore: ChannelKeyStore;
    publicOrigin: string;
    // #354 — `JUKEBOX_PERMISSION_TIMEOUT_S`; absent = the compiled default.
    permissionTimeoutS?: number;
  };
  // #148 — optional injected warn sink; every site below passes one
  // preformatted message. The runtime is built before `createApp`
  // (index.ts), so it cannot take the Fastify logger directly: index.ts
  // passes a late-bound sink it repoints at `app.log.warn` once the app
  // exists. Default `console.warn` keeps DB-free tests and the existing
  // console-spy cases on the console.
  warn?: (message: string) => void;
  // #113 — the ONE exposure instance (index.ts builds it and passes the same
  // object to the proxy). The runtime only warms/adopts after a successful
  // start/recreate (after the per-agent lock, best-effort) and forgets the
  // cached decision on stop/delete/recreate. Optional so DB-free tests and
  // every existing `createAgentRuntime` call site stay unchanged.
  appExposure?: Pick<AppExposure, 'ensure' | 'forget'>;
  // #366 — the approved image registries an offering-pinned runtime may come
  // from (`config.offerings.approvedRegistries`). Optional with the compiled
  // shipped default so DB-free tests and old call sites stay unchanged;
  // production wires the operator's setting.
  approvedRegistries?: readonly string[];
}): AgentRuntime {
  const {
    gateway,
    store,
    config,
    networkCeiling,
    readSharedEnv,
    listCredentialProviders,
    listSharedProviders,
    getHarness,
    deleteTimeoutMs,
    lockWaitMs,
    statusMapCacheMs,
    channel,
    // Dereference `console.warn` per call, never capture it: a test that
    // installs its spy after the runtime is built must still see the
    // warnings (the ten console-spy cases depend on both orders).
    warn = (message: string): void => console.warn(message),
    appExposure,
    approvedRegistries = DEFAULT_OFFERINGS_CONFIG.approvedRegistries,
  } = deps;

  // #179 — the ONE lock wrapping site: a lock-wait expiry becomes the
  // shipped 409 `agent_busy` (mapError's first branch and sendRuntimeError
  // already render it); every other error passes through untouched.
  function withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    return withAgentLock(agentId, lockWaitMs, fn).catch((err) => {
      if (err instanceof AgentLockWaitTimeoutError) {
        throw new AgentRuntimeError('agent_busy', err);
      }
      throw err;
    });
  }

  async function getSandboxOrNull(name: string): Promise<SandboxSummary | null> {
    try {
      return await gateway.getSandbox(name);
    } catch (err) {
      if (errorCode(err) === 'not_found') {
        return null;
      }
      throw mapError(err);
    }
  }

  function assertOwnedByAgent(sandbox: SandboxSummary, agentId: string): void {
    if (sandbox.labels[AGENT_LABEL_KEY] !== agentId) {
      throw new AgentRuntimeError('sandbox_name_conflict');
    }
  }

  // #354 — after a create/start, if this harness declares chat, run ONE
  // fixed-literal tmux command that starts the session host (idempotent:
  // `has-session` makes a second call a no-op). Fire-and-forget by
  // contract: it never throws and it never gates the HTTP response; a
  // failure surfaces as "channel not connected" (#373 names the state).
  // Warn lines carry the agent id and a fixed code only — never gateway
  // text, never command output (invariant 3).
  async function maybeStartSessionHost(agent: Agent, row?: HarnessCatalogEntry): Promise<void> {
    if (channel === undefined) {
      return;
    }
    try {
      const catalogRow = row ?? (await getHarness(agent.harness));
      if (catalogRow === undefined || !isChatCatalogDeclared(catalogRow)) {
        return;
      }
      const deadline = Date.now() + SESSION_HOST_READY_TIMEOUT_MS;
      for (;;) {
        let sandbox: SandboxSummary | null;
        try {
          sandbox = await gateway.getSandbox(agent.sandboxName);
        } catch {
          // Absent (not_found) or unreadable: nothing to start a host in.
          return;
        }
        if (sandbox === null) {
          return;
        }
        if (sandbox.phase === 'ready') {
          break;
        }
        if (SESSION_HOST_ABORTED_PHASES.includes(sandbox.phase)) {
          return;
        }
        if (Date.now() >= deadline) {
          warn(`agent session host: ${agent.id}: not ready (session_host_not_ready)`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, SESSION_HOST_READY_POLL_MS));
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SESSION_HOST_EXEC_TIMEOUT_MS);
      let exitCode: number | null = null;
      try {
        for await (const event of gateway.execStream(
          agent.sandboxName,
          ['sh', '-c', SESSION_HOST_START_SCRIPT],
          { signal: controller.signal },
        )) {
          // Drain and discard every chunk: pane output stays in tmux.
          if ('type' in event) {
            exitCode = event.exitCode;
          }
        }
      } finally {
        clearTimeout(timer);
      }
      if (exitCode !== 0) {
        warn(`agent session host: ${agent.id}: start failed (session_host_exec_failed)`);
      }
    } catch {
      warn(`agent session host: ${agent.id}: start failed (session_host_exec_failed)`);
    }
  }

  // #179 — the caller always holds the per-agent lock (start and recreate
  // are the only call sites, both wrapped in `withLock`); no lock inside.
  async function createSandbox(agent: Agent): Promise<AgentStatus> {
    // The config read stays OUTSIDE the composition try: a database failure
    // is a 500 from the generic handler, never a misleading
    // `agent_env_invalid`. getConfig never returns undefined (#85): no row
    // yields the empty config.
    const agentConfig = await store.getConfig(agent.id);
    // #90/#354 — the catalog row is needed twice below (the chat
    // declaration for the env/network/platform rule AND the runtime
    // image/resources). One read, outside the composition try, like the
    // config read: a database failure is the generic 500.
    const catalogRow = await getHarness(agent.harness);
    const chatDeclared = catalogRow !== undefined && isChatCatalogDeclared(catalogRow);
    // #354 — the four non-secret session values, only for a chat-declared
    // harness with the channel wired. Absent = byte-identical env.
    const sessionEnv: AgentSessionEnvironment | undefined =
      channel !== undefined && catalogRow !== undefined && isChatCatalogDeclared(catalogRow)
        ? {
            agentId: agent.id,
            channelUrl: channelUrlFor(channel.publicOrigin, agent.id),
            sessionCommand: catalogRow.sessionCommand,
            permissionTimeoutS: channel.permissionTimeoutS ?? SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
          }
        : undefined;
    let environment: Record<string, string>;
    try {
      const sharedEnv = await readSharedEnv();
      environment = composeAgentEnvironment(
        agent.harness,
        sharedEnv,
        agentConfig.env,
        (key) => {
          // Key name only, never a value (invariant 3). Source-neutral: this
          // callback fires for a dropped agent env key AND for a shared-env
          // HOME caught by the forced-last branch.
          warn(`agent create: env key ${key} is reserved and was dropped`);
        },
        sessionEnv,
      );
    } catch (err) {
      throw new AgentRuntimeError('agent_env_invalid', err);
    }
    // #86: compose the effective network policy from the SAME config read
    // as the env above (policy and env stay consistent — the TOCTOU guard
    // at the applied-marker step is untouched). A typed wildcard host (a
    // pre-#86 config row) surfaces as a sanitized 502 with the cause logged —
    // fail-closed, never a silently unenforced host.
    // #92 — the attached shared providers' names and hosts, read BEFORE the
    // composition try with the `listCredentialProviders` try/catch shape
    // below: a failed read is `agent_runtime_failed`, never a silent empty
    // list (the hosts feed the composer's fourth source, the names the spec
    // providers array).
    let sharedProviderNames: string[] = [];
    let sharedHosts: string[] = [];
    if (listSharedProviders !== undefined) {
      try {
        const attached = await listSharedProviders(agent.id);
        sharedProviderNames = attached.map((p) => p.providerName);
        sharedHosts = attached.flatMap((p) => [...p.hosts]);
      } catch (err) {
        throw mapError(err);
      }
    }
    // #91 site 3 — the live ceiling (TTL provider over the admin-saved
    // row), resolved ONCE per create/recreate ABOVE the composition try
    // and shared by both consumers below: the composed rules and the #177
    // credential attach filter read the same `CeilingState`, so a ceiling
    // write landing mid-create cannot compose rules from one ceiling
    // while attaching credentials under another (r1 security S-2 — one
    // read, no skew window; nothing was hoisted INTO the composition try,
    // which stays #86/#92's). A cold read failure is the sanitized
    // `agent_runtime_failed`: fail-closed, nothing unenforced launches.
    let ceiling: CeilingState;
    try {
      ceiling = await resolveCeiling(networkCeiling, config.networkGlobalAllow);
    } catch (err) {
      throw new AgentRuntimeError('agent_runtime_failed', err);
    }
    let networkRules: readonly NetworkPolicyRule[];
    try {
      const effective: Omit<EffectivePolicy, 'harness' | 'apply'> & { harness: Harness } =
        composeEffectiveNetworkPolicy({
          harness: agent.harness,
          agentHosts: agentConfig.allowedHosts,
          // #111: the stored approved rows — the create spec carries the
          // FULL policy, so a create without them would drop every
          // approved rule (cross-issue contract, blueprint resolved
          // question 2). A failed read surfaces as
          // `agent_runtime_failed` (fail-closed, below).
          approvedRules: await store.listApprovedNetworkRules(agent.id),
          // #92: the attached shared providers' declared hosts — the
          // composer's fourth source, treated exactly like 'agent' (D4).
          sharedHosts,
          globalAllow: ceiling.globalAllow,
          globalBlock: ceiling.globalBlock,
          // #354 — endpoint exclusivity + the chat-declared platform rule
          // (one fixed console host, session-host binary only).
          sessionChannel:
            channel === undefined
              ? undefined
              : { publicOrigin: channel.publicOrigin, chatDeclared },
          // #171: a stored row the composer cannot represent is dropped
          // with a warn (the composeAgentEnvironment callback pattern
          // above) instead of failing the create.
          onDroppedRule: (drop) =>
            warn(
              `agent create: network rule for agent ${agent.id} dropped ` +
                `(host ${JSON.stringify(drop.host)}, port ${drop.port}, ` +
                `reason ${drop.reason})`,
            ),
        });
      networkRules = effective.network.rules;
    } catch (err) {
      throw new AgentRuntimeError('agent_runtime_failed', err);
    }
    // #90 — the admin-curated catalog row (read above) supplies
    // image/cpu/memory for an agent created the old way; a missing row falls
    // back to the compiled defaults (the catalog is a curation layer, never a
    // blocker for an existing agent).
    // #366 — an offering agent instead uses its RECORDED release on every
    // create/recreate: the recorded image is re-checked against the approved
    // registries and the recorded baseline against the platform policy, and a
    // refusal is the sanitized `agent_runtime_failed`, never a silent
    // catalog substitution.
    let runtime: HarnessRuntimeConfig;
    try {
      runtime = resolveAgentRuntime({
        agent,
        catalog:
          catalogRow === undefined
            ? undefined
            : { image: catalogRow.image, cpu: catalogRow.cpu, memory: catalogRow.memory },
        defaults: config.harnessCatalog,
        approvedRegistries,
      });
    } catch (err) {
      throw new AgentRuntimeError('agent_runtime_failed', err);
    }
    // #113/#366 — the exposure the create publishes inline: a recorded
    // offering's `web` interface wins over the catalog row, and an offering
    // that declares no web interface is never exposed through the catalog.
    const exposure = agentExposure(agent, catalogRow);
    const serviceExposure =
      exposure === undefined
        ? undefined
        : { service: exposure.serviceName, targetPort: exposure.targetPort };
    // The static per-harness MaaS provider (DEFAULT_PROVIDERS) stays
    // attached; the credential relay's provider names (#87) are additive.
    // Dedupe so a credential accidentally named like the static provider is
    // attached once. A failed credential read surfaces as
    // `agent_runtime_failed`, never a silent empty list.
    const staticProvider = config.providers[agent.harness];
    // A failed credential read surfaces as `agent_runtime_failed` (the
    // comment above + issue #87's spec): a silent empty list would launch
    // the sandbox without its authorized providers.
    let credentialRows: Array<{ providerName: string; hosts: readonly string[] }>;
    try {
      credentialRows = await listCredentialProviders(agent.id);
    } catch (err) {
      throw mapError(err);
    }
    // #177 — the admin ceiling gates credential attach, ALL-OR-NOTHING per
    // row: a provider profile carries one env var whose endpoints are the
    // row's hosts, so a partially-attached profile would advertise egress
    // it refuses. Dropped rows warn with the provider name + refused hosts
    // only (never a value — invariant 3). The verdicts read the SAME
    // `CeilingState` the composed rules used (resolved once above) — no
    // second read, no skew window (r1 security S-2). The static provider
    // is never filtered (it is not a credential row).
    let credentialProviders: string[] = credentialRows.map((row) => row.providerName);
    if (credentialRows.length > 0) {
      // The refused-host predicate is computed ONCE per row: the attach
      // verdict derives from the same `refused` list the warn names, so
      // the two cannot drift (r1 spec low).
      const verdicts = credentialRows.map((row) => ({
        row,
        refused: row.hosts.filter(
          (h) => !adminCeilingAllows(ceiling.globalAllow, h, ceiling.globalBlock),
        ),
      }));
      for (const { row, refused } of verdicts) {
        if (refused.length > 0) {
          warn(
            `agent create: credential provider ${row.providerName} for agent ${agent.id} ` +
              `not attached: host ${refused.join(', ')} is outside the administrator's ` +
              `network policy`,
          );
        }
      }
      credentialProviders = verdicts
        .filter(({ refused }) => refused.length === 0)
        .map(({ row }) => row.providerName);
    }
    // #353 — the channel provider exists only for a chat-declared harness
    // (#354 narrowed this from "every M23 agent"). The ensure is idempotent
    // by generation (0 gateway calls on a start) and fail-closed: a failed
    // provisioning aborts the create with the typed 502, never a sandbox
    // without its provider.
    let channelProvider: string | undefined;
    if (channel !== undefined && chatDeclared) {
      try {
        channelProvider = await ensureChannelCredential(
          {
            gateway,
            keyStore: channel.keyStore,
            publicOrigin: channel.publicOrigin,
            log: {
              warn: (obj, msg) => warn(`${msg} (${obj.code})`),
            },
          },
          agent,
        );
      } catch (err) {
        throw new AgentRuntimeError('agent_runtime_failed', err);
      }
    }
    const providers = [
      ...new Set([
        ...(staticProvider ? [staticProvider] : []),
        ...credentialProviders,
        ...sharedProviderNames,
      ]),
    ];
    // #93 — the admin's stored policy override (fs/landlock/process only,
    // OQ1). Applied at THIS create/recreate only (filesystem policy is
    // startup-only, S2 §6); the networkPolicies map stays composer-owned.
    // Fail-closed: a stored row is re-validated before it reaches the
    // sandbox — a row that slipped past the PUT boundary (or a dialect
    // change) surfaces as the sanitized `agent_runtime_failed`, never a
    // silently default-composed sandbox. The read sits OUTSIDE the
    // network composition try: a database failure is the generic 500,
    // never a misleading runtime code.
    const overrideRow = await store.getPolicyOverride(agent.id);
    let policyOverride: PolicyOverride | undefined;
    if (overrideRow !== undefined) {
      const parsed = parsePolicyOverrideYaml(overrideRow.rawYaml);
      if (!parsed.ok) {
        throw new AgentRuntimeError(
          'agent_runtime_failed',
          new Error(`stored policy override failed validation: ${parsed.reason}`),
        );
      }
      policyOverride = parsed.value;
    }
    const requestId = agentRequestId({
      workspace: config.workspace,
      agentId: agent.id,
      generation: agent.generation,
      op: 'create',
    });
    // #354 — the composer appends the channel provider (deduped) and the
    // env already carries the four non-secret values.
    const session =
      sessionEnv !== undefined && channelProvider !== undefined
        ? { ...sessionEnv, providerName: channelProvider }
        : undefined;
    const req = composeAgentCreateRequest({
      agent,
      workspace: config.workspace,
      runtime,
      environment,
      providers,
      networkPolicy: networkRules,
      policyOverride,
      // #92 — the registered shared volume (undefined = private mode): the
      // mount + policy grant survive recreate/start|stop via this same
      // composition path (D6).
      sharedVolumeName: agent.sharedVolumeName ?? undefined,
      requestId,
      ...(serviceExposure !== undefined ? { serviceExposure } : {}),
      ...(session !== undefined ? { session } : {}),
    });
    // Recreate deletes, bumps the generation, then calls
    // createSandbox(bumped) — the recreate path therefore reads the CURRENT
    // config version and marks it applied here, in one place; start on an
    // absent sandbox does the same. Nothing outside createSandbox may write
    // the applied marker. #179: createSandbox runs only inside the per-agent
    // lock (agent-lock.ts), so the D5 stale-replay retry below and this
    // marker write share the caller's locked scope — no separate lock here.
    let specApplied = false;
    // #224 — the create legs' one classification + observability point: the
    // leftover-workload-Pod class is warned (sandbox name + fixed class only,
    // never the gateway's text) and then mapped like any other error.
    // #212 — the gateway's credentialed-L4-only refusal is actionable (the
    // fixed copy names the deploy-config remedy), so it gets its own code
    // here and only here: `mapError` also serves stop/delete, whose bodies
    // must not adopt a create-leg class.
    const mapCreateError = (err: unknown): AgentRuntimeError => {
      if (isCredentialRuleL4Only(err)) {
        return new AgentRuntimeError('credential_rule_l4_only', err);
      }
      // #334 — a relayed credential colliding with the platform provider's
      // env key: actionable and create-leg-only, like #212.
      if (isPlatformEnvCollision(err)) {
        return new AgentRuntimeError('credential_env_var_conflict', err);
      }
      if (isWorkloadPodUidMismatch(err)) {
        warn(
          `agent create: ${agent.sandboxName}: a workload Pod from an earlier sandbox ` +
            `has not been reaped yet; the sandbox controller reaps it — answering 409 agent_busy`,
        );
      }
      return mapError(err);
    };
    try {
      await gateway.createAgentSandbox(req);
      specApplied = true;
    } catch (err) {
      if (errorCode(err) !== 'already_exists') {
        throw mapCreateError(err);
      }
      // already_exists: our composition was NOT what the gateway accepted —
      // leave the applied marker untouched; restartRequired stays true, the
      // safe direction.
    }
    // D5 stale-replay guard: a replayed create "success" for a sandbox
    // that was deleted out of band shows up as not_found right after.
    const after = await getSandboxOrNull(agent.sandboxName);
    if (after === null) {
      try {
        await gateway.createAgentSandbox({ ...req, requestId: randomUUID() });
        specApplied = true;
      } catch (err) {
        if (errorCode(err) !== 'already_exists') {
          throw mapCreateError(err);
        }
      }
    }
    if (specApplied) {
      // TOCTOU guard: the env above was composed from the config version
      // read at the top of this function. The re-read below narrows the
      // window; the conditional write (issue #169) closes it — the marker
      // stamps only the version this create composed. The per-agent lock is
      // per-process, so a lockless bumper (PUT /api/agents/:id/shared-
      // providers) can still land inside the window; the refused stamp, not
      // the lock, is what keeps the marker honest there.
      try {
        const current = await store.getConfig(agent.id);
        if (current.configVersion !== agentConfig.configVersion) {
          warn(
            `agent create: applied marker skipped for agent ${agent.id}: ` +
              `config version moved during create (composed v${agentConfig.configVersion}, ` +
              `now v${current.configVersion})`,
          );
        } else {
          try {
            const outcome = await store.markConfigApplied(
              agent.id,
              agent.generation,
              agentConfig.configVersion,
            );
            if (outcome === undefined) {
              // A no-op write (stale agent row) returns undefined without
              // throwing — warn so the under-report is visible;
              // restartRequired stays true, the safe direction.
              warn(`agent create: markConfigApplied wrote no row for agent ${agent.id}`);
            } else if (!outcome.applied) {
              warn(
                `agent create: applied marker skipped for agent ${agent.id}: ` +
                  `the config version moved between the staleness re-read and the write ` +
                  `(composed v${agentConfig.configVersion})`,
              );
            }
          } catch (err) {
            // Never fail the start the sandbox already got; the marker under-
            // reports (restartRequired stays true) which is the safe direction.
            warn(
              `agent create: markConfigApplied failed for agent ${agent.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      } catch (err) {
        // A failed staleness re-read must not fail the start either and is
        // NOT a markConfigApplied failure — warn with the error message only.
        warn(
          `agent create: applied marker not written for agent ${agent.id}: ` +
            `staleness re-read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // #354 — after the create attempts, the chat-declared harness gets its
    // one idempotent session-host exec. Fire-and-forget: the helper polls
    // readiness and never throws, so the HTTP answer is not gated and a
    // failure surfaces as "channel not connected", never a failed start.
    if (chatDeclared) {
      void maybeStartSessionHost(agent, catalogRow);
    }
    return 'starting';
  }

  // #179 — the whole body runs inside the per-agent lock; the FIRST
  // statement inside is the mandatory in-lock row re-check: the
  // loadAgentForUser read at the route may predate a concurrent DELETE's
  // commit, and creating a sandbox for a row that is (about to be) gone is
  // the orphan-sandbox hole the lock exists to close. Operate on
  // `fresh.agent` — it carries the current generation for the requestId and
  // the applied marker.
  async function start(agent: Agent): Promise<AgentStatus> {
    return withLock(agent.id, async () => {
      const fresh = await store.getAgentWithShares(agent.id);
      if (fresh === undefined) {
        throw new AgentNotFoundError();
      }
      const sandbox = await getSandboxOrNull(agent.sandboxName);
      if (sandbox === null) {
        return createSandbox(fresh.agent);
      }
      assertOwnedByAgent(sandbox, fresh.agent.id);
      switch (sandbox.phase) {
        case 'stopped':
        case 'completed':
        case 'error':
        case 'unknown':
        case 'unspecified':
        // 0.1.10 phase: StartSandbox on a suspended sandbox discards its
        // retained memory state (openshell_pb `SUSPENDED`); the console has
        // no resume operation, so start is the recovery from an out-of-band
        // suspend instead of a silent no-op `error`.
        case 'suspended': {
          const requestId = agentRequestId({
            workspace: config.workspace,
            agentId: fresh.agent.id,
            generation: fresh.agent.generation,
            op: 'start',
            sandboxId: sandbox.id,
            resourceVersion: sandbox.resourceVersion,
          });
          try {
            await gateway.startSandbox(agent.sandboxName, requestId);
          } catch (err) {
            throw mapError(err);
          }
          // #354 — idempotent, fire-and-forget: whatever path woke the
          // sandbox, a chat-declared harness gets its host start attempted.
          void maybeStartSessionHost(fresh.agent);
          return 'starting';
        }
        case 'provisioning':
        case 'starting':
          void maybeStartSessionHost(fresh.agent);
          return 'starting';
        case 'ready':
          // A second start adds no second host (tmux `has-session`).
          void maybeStartSessionHost(fresh.agent);
          return 'running';
        case 'stopping':
        case 'deleting':
        // 0.1.10 phase: suspension in flight — a transition, so retry later.
        case 'suspending':
          throw new AgentRuntimeError('agent_busy');
        default:
          return 'error';
      }
    });
  }

  // #179 — locked like start, but the re-check is SOFT: a row that
  // vanished mid-wait does NOT 404 — stop is idempotent (the phase
  // machine no-ops on a gone sandbox) and the operator flow "stop the
  // leftover sandbox of a deleted agent" (pre-#179 orphans) keeps
  // working. `row` feeds assertOwnedByAgent/requestId.
  async function stop(agent: Agent): Promise<AgentStatus> {
    return withLock(agent.id, async () => {
      const fresh = await store.getAgentWithShares(agent.id);
      const row = fresh?.agent ?? agent;
      const sandbox = await getSandboxOrNull(row.sandboxName);
      if (sandbox === null) {
        return 'off';
      }
      assertOwnedByAgent(sandbox, row.id);
      switch (sandbox.phase) {
        case 'stopped':
        case 'completed':
          return 'off';
        case 'stopping':
        case 'deleting':
          return 'stopping';
        default: {
          const requestId = agentRequestId({
            workspace: config.workspace,
            agentId: row.id,
            generation: row.generation,
            op: 'stop',
            sandboxId: sandbox.id,
            resourceVersion: sandbox.resourceVersion,
          });
          try {
            await gateway.stopSandbox(row.sandboxName, requestId);
          } catch (err) {
            throw mapError(err);
          }
          return 'stopping';
        }
      }
    });
  }

  // #179 — locked; the HARD re-check runs FIRST, before deleteAndWait
  // (deleting a sandbox whose row is gone is the orphan direction), and
  // the bump's own undefined → AgentNotFoundError stays as the second net.
  async function recreate(
    agent: Agent,
    onCommitted?: (generation: number) => void,
  ): Promise<{ agent: Agent; status: AgentStatus }> {
    return withLock(agent.id, async () => {
      const fresh = await store.getAgentWithShares(agent.id);
      if (fresh === undefined) {
        throw new AgentNotFoundError();
      }
      // #113 — the exposure (serviceName/host) can change with a recreate:
      // drop the cached decision BEFORE the old generation goes away, so
      // the proxy cannot serve the previous host from a stale hit.
      appExposure?.forget(agent.id);
      const sandbox = await getSandboxOrNull(agent.sandboxName);
      if (sandbox !== null) {
        assertOwnedByAgent(sandbox, agent.id);
      }
      try {
        await gateway.deleteAndWait(agent.sandboxName, deleteTimeoutMs, sandbox?.id);
      } catch (err) {
        // A delete timeout leaves the generation untouched (D6) — thrown
        // before the bump below.
        throw mapError(err);
      }
      const bumped = await store.bumpGeneration(agent.id);
      if (bumped === undefined) {
        throw new AgentNotFoundError();
      }
      onCommitted?.(bumped.generation);
      const status = await createSandbox(bumped);
      return { agent: bumped, status };
    });
  }

  // #179 — caller must hold the per-agent lock (`withAgentLock`, see
  // agent-lock.ts): the DELETE route's locked span wraps this; acquiring
  // here would self-deadlock (the primitive is non-reentrant).
  async function remove(agent: Agent): Promise<void> {
    // #80 round-1 security fix: `start`/`stop`/`recreate` all guard with
    // `assertOwnedByAgent` before touching the sandbox (D1/D6 "defence in
    // depth" against a label mismatch); `remove` skipped it and deleted by
    // name alone. A sandbox named `agent-<13hex>` that collides with this
    // agent's name but carries another agent's (or an out-of-band
    // `openshell sandbox create`'s) label would otherwise be deleted by
    // this agent's owner. `expectedSandboxId` additionally makes
    // `waitDeleted` exact on name reuse.
    const sandbox = await getSandboxOrNull(agent.sandboxName);
    if (sandbox !== null) {
      assertOwnedByAgent(sandbox, agent.id);
    }
    try {
      await gateway.deleteAndWait(agent.sandboxName, deleteTimeoutMs, sandbox?.id);
    } catch (err) {
      // #224 (DELETE-only): a mutating delete admission that hit its deadline
      // is outcome-unknown, not contention — the row and volume are still
      // here and the sandbox may or may not be gone. Scoped HERE so
      // start/stop/recreate keep the pinned 409 agent_busy
      // (deployment.md:144, overview.md:244, ADR-009:53).
      if (isMutatingOutcomeUncertain(err)) {
        throw new AgentRuntimeError('lifecycle_outcome_unknown', err);
      }
      throw mapError(err);
    }
  }

  // #86 — the PUT live-apply: gateway failure is a sanitized
  // agent_runtime_failed (the cause rides `err.cause` for the log), never
  // a raw SDK error to the route. Unlike start/stop/recreate/remove, no
  // `assertOwnedByAgent` runs here: the PUT route calls this only on a
  // `running` projection (`projectAgentStatus`, which is `'error'` on a
  // label mismatch), so the sandbox is agent-owned by construction.
  // #179 — the caller (the PUT route's locked span) must hold the per-agent
  // lock; acquiring here would self-deadlock (the primitive is
  // non-reentrant).
  async function applyNetworkPolicy(
    agent: Agent,
    rules: readonly NetworkPolicyRule[],
  ): Promise<void> {
    try {
      await gateway.updateNetworkPolicy(agent.sandboxName, rules);
    } catch (err) {
      throw new AgentRuntimeError('agent_runtime_failed', err);
    }
  }

  // #183 — single-flight short-TTL cache over the curated kind-selector
  // sweep. One entry + generation counter (the network-ceiling.ts pattern):
  // invalidate() keeps the value but expires it, and a read that started
  // before an invalidate is discarded rather than cached. Beyond the
  // exemplar: single-flight promise dedup — the WRAPPED promise (the
  // warm-failure stale-serve catch included, review r1 MED) is what
  // same-generation callers share, so a joiner of a failing sweep is
  // served the last-known map instead of the rejection — and a caller
  // arriving during a SUPERSEDED sweep starts a fresh one instead of
  // joining the stale promise (so checkRunningCap after a start never
  // joins a pre-start map).
  const statusMapTtlMs = statusMapCacheMs ?? STATUS_MAP_TTL_MS;
  let statusMapEntry: { value: Map<string, SandboxSummary>; expiresAt: number } | undefined;
  let statusMapGeneration = 0;
  let statusMapInFlight: Promise<Map<string, SandboxSummary>> | null = null;
  let statusMapInFlightGeneration = 0;

  function invalidateStatusMapCache(): void {
    statusMapGeneration += 1;
    // Keep the value, expire it (network-ceiling.ts invalidate): a transient
    // read failure right after a lifecycle mutation serves the last-known
    // map (warm failure) instead of a cold throw.
    if (statusMapEntry !== undefined) {
      statusMapEntry = { value: statusMapEntry.value, expiresAt: 0 };
    }
  }
  async function cachedStatusMap(): Promise<Map<string, SandboxSummary>> {
    const now = Date.now();
    const entry = statusMapEntry;
    if (entry !== undefined && entry.expiresAt > now) {
      return entry.value;
    }
    if (statusMapInFlight !== null && statusMapInFlightGeneration === statusMapGeneration) {
      return statusMapInFlight; // same-generation callers share one resolution
    }
    const startedAt = statusMapGeneration;
    // The WRAPPED promise goes in the single-flight slot (review r1 MED:
    // joiners of a failing sweep must share the warm-failure stale-serve,
    // not receive the raw rejection). The slot clear lives OUTSIDE the
    // body, attached to the settled promise AFTER the assignment (review
    // r2 LOW): a clear inside the body would run before the assignment
    // if listSandboxes ever threw synchronously, and the slot would keep
    // the permanently-rejected promise for the whole generation (every
    // later caller joins it; 500s until the next lifecycle mutation).
    const wrapped = (async (): Promise<Map<string, SandboxSummary>> => {
      try {
        const list = await gateway.listSandboxes({
          labelSelector: `${AGENT_KIND_LABEL_KEY}=${AGENT_KIND_LABEL_VALUE}`,
        });
        const value = new Map(list.map((s) => [s.name, s]));
        if (startedAt === statusMapGeneration) {
          statusMapEntry = { value, expiresAt: Date.now() + statusMapTtlMs };
        }
        // Superseded mid-flight: return the answer to THIS caller, never
        // cache it (the network-ceiling race rule) — the next caller sweeps.
        return value;
      } catch (err) {
        const prior = statusMapEntry;
        if (prior === undefined) {
          throw err; // cold failure — the list route's try/catch degrades to 'error' per agent
        }
        // Warm failure: serve the last-known map, one warn, never a throw
        // (the injected `warn` sink — createSandbox's warns share it; the
        // default is the process console, index.ts repoints it at app.log).
        warn(
          `agent statusMap refresh failed — serving the last-known map: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return prior.value;
      }
    })();
    statusMapInFlight = wrapped;
    statusMapInFlightGeneration = startedAt;
    // Identity-gated clear: a superseded sweep never clears a newer
    // sweep's slot. `.catch(() => {})` silences only the DERIVED promise
    // (unhandledRejection — the client.ts convention); real awaiters of
    // `wrapped` still receive the rejection.
    void wrapped
      .finally(() => {
        if (statusMapInFlightGeneration === startedAt) {
          statusMapInFlight = null;
        }
      })
      .catch(() => {});
    return wrapped;
  }

  // #113 — post-response best-effort: the start/create answer does not carry
  // the endpoint, so the warm-up must not add a gateway RPC to the locked
  // critical section (a concurrent DELETE would answer `agent_busy` where it
  // previously did not). A lost warm-up is NOT retried by the proxy: `decide`
  // is read-only (it adopts a listed endpoint but never calls `exposeService`),
  // so a failed warm-up answers 503 `app_unavailable` until the agent is
  // started or recreated again — the accepted non-fatal policy (blueprint §4):
  // the sandbox already exists and failing the start would strand it. A
  // failure warns once with the error CODE only (never the gateway's text).
  function warmExposure(agent: Agent, status: AgentStatus): void {
    if (appExposure === undefined || status === 'error') {
      return;
    }
    void appExposure.ensure(agent).catch((err: unknown) => {
      warn(
        `app exposure: warm-up failed for sandbox ${agent.sandboxName}: ${errorCode(err) ?? 'unknown'}`,
      );
    });
  }

  return {
    async statusOf(agent) {
      // #80 round-1 fix: no longer swallows the error here (it used to
      // `catch { return 'error' }` with no signal at all) — the caller
      // (the get/PATCH routes) logs a `warn` and degrades to `error`
      // itself, the same pattern `statusMap`'s caller already uses
      // (`routes.ts` list route).
      const sandbox = await getSandboxOrNull(agent.sandboxName);
      return projectAgentStatus(sandbox, agent.id);
    },
    statusMap: () => cachedStatusMap(),
    // #183 — every wrapper invalidates in a `finally` (boundary r1 LOW):
    // `start` can throw after the gateway created the sandbox and
    // `recreate` after deleteAndWait+bumpGeneration — the map must expire
    // on the failure path too, not only on success. Invalidate is cheap
    // and idempotent (over-invalidating costs one extra sweep at worst).
    start: async (agent) => {
      try {
        // `start` resolves only after the per-agent lock is released, so the
        // exposure warm-up never runs inside the critical section.
        const status = await start(agent);
        warmExposure(agent, status);
        return status;
      } finally {
        invalidateStatusMapCache();
      }
    },
    stop: async (agent) => {
      try {
        return await stop(agent);
      } finally {
        invalidateStatusMapCache();
        // Stop keeps the gateway endpoint (S12: it survives stop/start), but
        // a cached decision must not outlive the generation's running state.
        appExposure?.forget(agent.id);
      }
    },
    recreate: async (agent, onCommitted) => {
      try {
        const result = await recreate(agent, onCommitted);
        warmExposure(result.agent, result.status);
        return result;
      } finally {
        invalidateStatusMapCache();
      }
    },
    remove: async (agent) => {
      try {
        await remove(agent);
      } finally {
        invalidateStatusMapCache();
        appExposure?.forget(agent.id);
      }
    },
    applyNetworkPolicy,
  };
}
