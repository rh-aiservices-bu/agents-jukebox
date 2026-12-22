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
  agentSandboxName,
  channelUrlFor,
  isChatCatalogDeclared,
  isReservedAgentEnvName,
  JUKEBOX_GITHUB_AUTH_ENV,
  memoryRemotePushEndpoint,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  SESSION_CHANNEL_UNAVAILABLE_CODE,
  SESSION_ENV_NAMES,
  SESSION_HOST_MAIN_PATH,
} from '@agents-jukebox/shared';
import type { AppExposure } from '../apps/exposure.js';
import { type HarnessRuntimeConfig, SESSION_PERMISSION_TIMEOUT_S_DEFAULT } from '../config.js';
import { AgentNotFoundError } from '../db/index.js';
import type {
  AgentRuntimeStore,
  LifecycleActor,
  LifecycleState,
  SessionHostStart,
} from '../db/stores/agent-runtime-store.js';
import {
  AGENT_HOME_MOUNT_PATH,
  composeAgentDriverConfig,
  SHARED_MOUNT_ROOT,
} from '../driver-config.js';
import { POD_REAP_RETRY_MS } from '../gateway/bounds.js';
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
import {
  type ChannelKeyStore,
  ensureChannelCredential,
  ensureGithubProvider,
  githubProviderName as githubProviderNameFor,
  type GithubProviderStore,
} from '../sessions/index.js';
import type { AgentStore } from './store.js';
import { AGENT_LABEL_KEY, type AgentVolumes } from './volumes.js';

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

/** The observed sandbox phase bucket (#372, ADR-018): the same five words as
 *  `AgentStatus`, straight from one sandbox read. No intent, no generation. */
export function observedStateOf(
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

// #372 — the projection and its attempt bound live in a pure module so a DB
// store can project rows it read under a row lock without importing this
// gateway-facing file; re-exported here for the existing importers.
import { projectAgentStatus, RECONCILE_MAX_ATTEMPTS } from './lifecycle-projection.js';

export {
  type AgentStatusProjectionInput,
  projectAgentStatus,
  RECONCILE_MAX_ATTEMPTS,
} from './lifecycle-projection.js';

/** A synthetic `stopped`/`off` state for an agent with no `agent_runtime`
 *  row (a fresh create, or a row this process has not read): projects
 *  `off`, so it occupies no running slot and answers `off` on every read. */
export const DEFAULT_LIFECYCLE_STATE: LifecycleState = {
  agentId: '',
  desiredState: 'stopped',
  observedState: 'off',
  appliedGeneration: null,
  generation: 0,
  attempts: 0,
  lastError: null,
  chatComposed: false,
  channelState: null,
  stopReason: null,
  idleStopAt: null,
  keepRunningUntil: null,
};

/** #94/#372 — does this row occupy a running slot? A slot is occupied while
 *  the projected status is `running`/`starting` (a pending create included)
 *  OR the observed sandbox state is `running`/`starting`. The second arm is
 *  what keeps a display `error` from releasing a physical slot: the #373
 *  session-channel bound and the attempt bound both project `error` while
 *  the sandbox keeps running, and `error` is a UI word, never a capacity
 *  fact. A row that is neither projected nor observed running/starting (a
 *  genuinely stopped or errored sandbox) occupies nothing. Pure so the
 *  start/recreate routes and the `GET /api/quotas` usage share one
 *  definition (api.md § Status projection). */
export function occupiesRunningSlot(state: LifecycleState): boolean {
  const status = projectAgentStatus(state);
  if (status === 'running' || status === 'starting') {
    return true;
  }
  return state.observedState === 'running' || state.observedState === 'starting';
}

/** #94 — the max-running cap's count: one durable projection per agent,
 *  `running` and `starting` occupy a slot, plus any observed-running/starting
 *  sandbox the display projection calls `error` or `stopping`
 *  (`occupiesRunningSlot`; api.md § Status projection). */
export function countActiveAgents(
  agents: readonly Agent[],
  states: ReadonlyMap<string, LifecycleState>,
): number {
  let active = 0;
  for (const agent of agents) {
    if (occupiesRunningSlot(states.get(agent.id) ?? DEFAULT_LIFECYCLE_STATE)) {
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

/** #638 (M43) — the non-secret GitHub slot value `composeAgentEnvironment`
 *  writes when the deployment configures a GitHub App. The provider
 *  declares `GITHUB_TOKEN` in its profile's `env_vars`, so the supervisor
 *  injects `openshell:resolve:env:…​_GITHUB_TOKEN` itself (like #353's
 *  `JUKEBOX_CHANNEL_TOKEN`); the console composes ONLY this mode fact,
 *  non-secret. */
export interface AgentGithubEnvironment {
  authMode: 'app' | 'pat';
}

/** #354 — the composer's session input: the environment values plus the
 *  per-agent channel provider name appended to `spec.providers`. */
export interface AgentSessionComposition extends AgentSessionEnvironment {
  providerName: string;
}

/** #638 (M43) — the agent's GitHub provider slot. `providerName` is
 *  `aj-<agentId>`-shaped `aj-github-<agentId>` and the sentinel value is
 *  composed by `composeAgentEnvironment`; a later grant changes only the
 *  value via `updateProvider`. Absent = the deployment has no GitHub App
 *  configured. */
export interface AgentGithubComposition {
  providerName: string;
}

/** #378 — Hermes's state directory, on the agent volume. The same path
 *  `HARNESS_STATE_DIRS.hmbox` records (packages/shared/src/index.ts) and the
 *  `$HOME/.hermes` the hmbox image wrappers (`hmbox-init`, `hmbox-session`)
 *  derive; `composeAgentEnvironment` forces it for hmbox and the term shim
 *  (`term/bootstrap.ts`) forces it per Terminal invocation. */
const HERMES_HOME_PATH = `${AGENT_HOME_MOUNT_PATH}/.hermes`;

/** Composed sandbox env, merged in a FIXED order (ADR-012 § Decision):
 *  admin shared env → agent env (wins key-for-key except reserved names)
 *  → derived inference env (wins over both; a collision still throws,
 *  inference-env.ts:149-155) → #354/#378 session values (when given; the
 *  five non-secret keys only, the harness key from the `harness` argument)
 *  → `HOME` forced last → `HERMES_HOME` (#378: forced to the agent volume
 *  for hmbox, dropped for every harness when a caller set it). `log`
 *  receives each dropped reserved key and the forced/dropped home keys —
 *  key names only, never values (invariant 3). The compose-time drop is
 *  defence in depth for agent_config rows that predate #85's PUT rejection;
 *  the API-level rejection (400 `reserved_env_name`) stays #85's
 *  (validation.ts:272). */
export function composeAgentEnvironment(
  harness: Harness,
  sharedEnv: Record<string, string>,
  agentEnv: Record<string, string> = {},
  log?: (key: string) => void,
  session?: AgentSessionEnvironment,
  github?: AgentGithubEnvironment,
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
  // #354 — the non-secret session values, no derived keys, no
  // `JUKEBOX_SESSION_HOST`, no `JUKEBOX_CHANNEL_TOKEN` (the provider's env
  // var). The session command rides as a JSON argv array, never a shell
  // string. With `session` absent nothing is added or overwritten.
  // #378 — `JUKEBOX_HARNESS` comes from the composer's `harness` argument
  // (not a caller field) so one session host binary can select its adapter;
  // a pre-#378 console never sets it and the host stays on ocbox.
  if (session !== undefined) {
    merged[SESSION_ENV_NAMES.channelUrl] = session.channelUrl;
    merged[SESSION_ENV_NAMES.agentId] = session.agentId;
    merged[SESSION_ENV_NAMES.sessionCommand] = JSON.stringify(session.sessionCommand);
    merged[SESSION_ENV_NAMES.permissionTimeout] = String(session.permissionTimeoutS);
    merged[SESSION_ENV_NAMES.harnessKey] = harness;
  }
  // #638 (M43) — the GitHub slot's non-secret env. The placeholder is a
  // `openshell:resolve:env:` reference the supervisor substitutes at
  // github.com/api.github.com (invariant 3 — never a value); `JUKEBOX_GITHUB_AUTH`
  // is the #639 co-author hook's mode fact (non-secret). Absent = absent.
  if (github !== undefined) {
    merged[JUKEBOX_GITHUB_AUTH_ENV] = github.authMode;
  }
  if (Object.hasOwn(merged, 'HOME')) {
    log?.('HOME');
  }
  merged.HOME = AGENT_HOME_MOUNT_PATH;
  // #378 — the Hermes state dir is platform-set, never caller-set: a shared
  // env (or pre-#85 agent config) value is dropped and, for hmbox, replaced
  // with the canonical agent-volume path. Non-Hermes harnesses get no key, so
  // their env stays byte-identical. The term shim forces the same value per
  // Terminal invocation.
  if (Object.hasOwn(merged, 'HERMES_HOME')) {
    log?.('HERMES_HOME');
    delete merged.HERMES_HOME;
  }
  if (harness === 'hmbox') {
    merged.HERMES_HOME = HERMES_HOME_PATH;
  }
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
  // #638 (M43) — the GitHub provider slot. Absent = byte-identical to
  // pre-#638 (no provider). Present = the slot is attached to
  // `spec.providers`; the two egress rules are composed by the network
  // composer (see `githubAccess` in the caller).
  github?: AgentGithubComposition;
  // #505 — the canonical main process (`spec.command`): `'image'` composes
  // the fixed image wrapper argv, so the session host starts with the
  // sandbox (ADR-016 §7); `'exec'` or absent keeps `command: []`
  // byte-identical to pre-#505, where the reconciler's post-grace exec is
  // the only start.
  hostStart?: SessionHostStart;
}): AgentCreateRequest {
  const withGithub =
    input.github === undefined ? input.providers : [...input.providers, input.github.providerName];
  const providers =
    input.session === undefined
      ? withGithub
      : [...new Set([...withGithub, input.session.providerName])];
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
      // #505 — only the frozen module literal reaches `command` (the
      // SESSION_HOST_START_SCRIPT discipline): no catalog, agent, user or
      // env value is interpolated. The wrapper holds the sandbox when the
      // image predates it, so an old image degrades to the exec path
      // instead of failing provisioning.
      command: input.hostStart === 'image' ? [...SESSION_HOST_MAIN_COMMAND] : [],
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
  | 'volume_provision_failed' // #401 — the agent's claim did not reach Bound after its sandbox existed
  | 'credential_rule_l4_only' // #212 — create legs only: start (absent) / recreate
  | 'credential_env_var_conflict' // #334 — create legs only: start (absent) / recreate
  | 'skill_install_failed' // #368 — a declared offering skill could not be delivered
  | 'skill_install_unsupported' // #368 — the host/adapter has no skill directory
  | 'session_channel_unavailable'; // #373 — the supervision bound: the session service never connected

const HTTP_STATUS_BY_CODE: Record<AgentRuntimeErrorCode, 409 | 500 | 502 | 504> = {
  agent_busy: 409,
  lifecycle_outcome_unknown: 409,
  sandbox_name_conflict: 409,
  agent_runtime_failed: 502,
  agent_runtime_timeout: 504,
  agent_env_invalid: 500,
  volume_provision_failed: 502,
  credential_rule_l4_only: 502,
  credential_env_var_conflict: 502,
  skill_install_failed: 502,
  skill_install_unsupported: 502,
  session_channel_unavailable: 502,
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
  volume_provision_failed:
    'the agent volume could not be provisioned; the claim did not bind and the sandbox was rolled back',
  credential_rule_l4_only:
    'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host',
  credential_env_var_conflict:
    'a credential uses an environment variable that the platform provider also provides; delete and recreate the credential with a different variable name',
  skill_install_failed:
    "a skill declared by this agent's offering could not be installed; the agent did not start and no prompt was delivered",
  skill_install_unsupported:
    "this agent's harness cannot accept offering skills; the agent did not start and no prompt was delivered",
  session_channel_unavailable:
    'the agent started but its session service did not connect; try Recreate',
};

/** #373 — the named `last_error` at the supervision bound. The fixed message
 *  above is the copy the frontend mirrors; the code word also rides the
 *  agent read wire as `AgentSummary.errorCode`. */
export const SESSION_CHANNEL_UNAVAILABLE: AgentRuntimeErrorCode = SESSION_CHANNEL_UNAVAILABLE_CODE;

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

/** #462 — the reconciler's stop step distinguishes a failure BEFORE the
 *  gateway dispatch from a dispatch whose outcome is unknown. A pre-dispatch
 *  failure leaves the old session host as the only executor: a prompt the
 *  stop claim held back can drain now. An unknown dispatch may have started
 *  the sandbox teardown, so draining then could cut the turn being delivered.
 *  Only the reconciler loop reads this marker; the routes never see it. */
export class AgentStopError extends AgentRuntimeError {
  readonly dispatched: boolean;

  constructor(code: AgentRuntimeErrorCode, dispatched: boolean, cause?: unknown) {
    super(code, cause);
    this.name = 'AgentStopError';
    this.dispatched = dispatched;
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
  // #638 (M43) — the GitHub provider slot ensures against the same facade.
  | 'getProvider'
  | 'updateProvider'
  // #354 — the fixed-literal session-host start (tmux has-session || new-session).
  | 'execStream'
>;

/** #375 — one wake call's outcome. `wrote` is false for the burst guard's
 *  no-op (the intent was already current and the budget intact), so the
 *  session route cannot claim a transition it did not commit. #374 (fix r10)
 *  — `stopClaimed` reports a live reconciler lease on the runtime row: the
 *  old host may be retiring with the claimed stop, so the accept must not
 *  drain into it. */
export interface WakeIntent {
  status: AgentStatus;
  wrote: boolean;
  stopClaimed: boolean;
}

export interface AgentRuntime {
  // reads (existing meanings)
  statusOf(agent: Agent): Promise<AgentStatus>; // live observed phase
  statusMap(): Promise<Map<string, SandboxSummary>>; // cached sweep (apps proxy/presence)
  // #372 — one live getSandbox → the observed phase bucket (the loop's read).
  observe(agent: Agent): Promise<AgentStatus>;
  // #372 — the durable projection for one agent; undefined = no agent row.
  projectionOf(agentId: string): Promise<AgentStatus | undefined>;
  // #372 — the durable projection inputs for the list/cap/quotas read path.
  lifecycleStates(agentIds: readonly string[]): Promise<Map<string, LifecycleState>>;
  // #373 — the reconciler's supervision input. The sandbox's composition is
  // the durable `agent_runtime.chat_composed` the create/recreate step
  // brackets its gateway call with (`markCompositionUnknown` before,
  // `setComposition` after the accept, atomically with the runtime status),
  // never re-derived from the live catalog row. A replacement whose record
  // did not commit stays fail-closed (not chat): no exec.
  // `channel_state` beside it is the resettable phase; an intent resets the
  // phase only, so a Start on an existing chat sandbox stays supervised.
  // #374 — the idle class: one catalog read, cached per sweep by the caller.
  idleClass(harness: Harness): Promise<AgentIdleClass>;
  // #374 — ONE bounded read of the agent-side hold; undefined = no hold.
  readIdleHold(agentId: string): Promise<Date | undefined>;
  // #374 — the whole durable state for the detail/list projection extras.
  lifecycleStateOf(agentId: string): Promise<LifecycleState | undefined>;
  // #374 — the owner keep-running switch's store write (the route calls
  // this; the runtime never calls the gateway for it). undefined = no agent
  // row.
  requestKeepRunning(agent: Agent, minutes: number): Promise<string | null | undefined>;
  // #373 — ONE bounded ensure-running exec in a running sandbox (see the
  // implementation comment). true = exit 0, false = the sandbox is gone,
  // throws AgentRuntimeError on any other failure.
  ensureSessionHost(agent: Agent): Promise<boolean>;
  // #373 — the durable failure code for the read wire: the stored
  // `last_error` (a fixed code word, never gateway text) or null. One row
  // read; the detail route projects status and code from the same table.
  errorCodeOf(agentId: string): Promise<string | null>;
  // #372 — intents: written by the routes, signalled to the reconciler. The
  // routes never call the gateway; 0 ms is the only wait (ADR-018 D5).
  requestStart(agent: Agent, actor: LifecycleActor): Promise<AgentStatus | undefined>;
  // #375 — the message wake: idempotent running intent (see
  // AgentRuntimeStore.ensureRunning). Returns the durable projection and
  // whether THIS call wrote the intent (the audit marker); undefined = the
  // agent row vanished.
  requestWake(agent: Agent, actor: LifecycleActor): Promise<WakeIntent | undefined>;
  requestStop(agent: Agent, actor: LifecycleActor): Promise<AgentStatus | undefined>;
  requestRecreate(
    agent: Agent,
    actor: LifecycleActor,
  ): Promise<{ agent: Agent; status: AgentStatus } | undefined>;
  // #372 — DELETE clears the runtime row after the sandbox is removed and
  // restores it if a later delete step fails.
  discardLifecycleState(agentId: string): Promise<LifecycleState | undefined>;
  restoreLifecycleState(state: LifecycleState): Promise<void>;
  // #372 — the steps: called by the reconciler, never by a route. No
  // in-process lock: the PostgreSQL lease is the cross-replica serialization;
  // the fresh-row read is the deleted-row guard.
  start(agent: Agent): Promise<AgentStatus>;
  stop(agent: Agent): Promise<AgentStatus>;
  recreate(agent: Agent): Promise<{ agent: Agent; status: AgentStatus }>;
  remove(agent: Agent): Promise<void>;
  // #86 — live-applies the composed network policy to the running sandbox
  // (S11 Q2: additions and removals apply live). Throws
  // AgentRuntimeError('agent_runtime_failed') on a gateway failure.
  applyNetworkPolicy(agent: Agent, rules: readonly NetworkPolicyRule[]): Promise<void>;
}

// #374 — the idle class (D3): `chat`/`terminal` may stop, `web` never does.
export type AgentIdleClass = 'chat' | 'terminal' | 'web';

// #374 — the agent-side hold (`aj-hold` in the ocbox image). ONE fixed
// literal: no catalog/agent/user value is ever interpolated (the
// SESSION_HOST_START_SCRIPT discipline). The file is one epoch-seconds line;
// the console reads it only when the deadline is due.
const IDLE_HOLD_READ_SCRIPT = 'cat "$HOME/.jukebox/idle-hold" 2>/dev/null || true';
const IDLE_HOLD_EXEC_TIMEOUT_MS = 5_000;
/** A hand-written far-future file cannot hold: > 24 h ahead is no hold. */
export const IDLE_HOLD_MAX_MS = 24 * 60 * 60 * 1000;
const IDLE_HOLD_OUTPUT_MAX_BYTES = 32;

// --- #354: session host start ------------------------------------------------

// ONE compile-time literal: no catalog/agent/user value is ever interpolated
// into this shell text (the `HARNESS_CLI_SHIM` discipline, term/bootstrap.ts).
// `$HOME` and the log path are expanded by the SANDBOX shell only. The tmux
// `has-session` makes a second call a no-op (one host per sandbox); the
// harness argv reaches the host through `JUKEBOX_SESSION_COMMAND`, never the
// command line. #373 — the reconciler's one supervised start: the create
// path and the lifecycle steps never exec it.
const SESSION_HOST_START_SCRIPT =
  'mkdir -p "$HOME/.jukebox/session-host"; ' +
  'tmux -L jukebox-session-host has-session -t host 2>/dev/null || ' +
  'tmux -L jukebox-session-host new-session -d -s host -- /usr/local/bin/jukebox-session-host ' +
  '>>"$HOME/.jukebox/session-host/tmux.log" 2>&1';

// #505 — the canonical main process of a chat-composed sandbox (ADR-016 §7):
// the image wrapper starts the host exactly like the ensure literal above,
// then holds the sandbox for its lifetime. ONE compile-time literal: the
// only value interpolated is the frozen module constant
// `SESSION_HOST_MAIN_PATH`, never a catalog/agent/user/env value. `/bin/sh`
// is the POSIX shell every image has (entry 6 guarantees `/bin/bash`; the
// Stream base's `/bin/sh` is bash). An image without the wrapper (older, or
// swapped third-party) holds the sandbox with `sleep` instead of failing
// provisioning: the reconciler's existing idempotent exec is the fallback.
export const SESSION_HOST_MAIN_SCRIPT =
  `if [ -x ${SESSION_HOST_MAIN_PATH} ]; then exec ${SESSION_HOST_MAIN_PATH}; ` +
  'else exec sleep 2147483647; fi';
export const SESSION_HOST_MAIN_COMMAND: readonly string[] = [
  '/bin/sh',
  '-c',
  SESSION_HOST_MAIN_SCRIPT,
];
// #373 — bounds ONE supervision exec. It never gates an HTTP answer: the
// loop's observation is the readiness signal, so there is no poll here.
const SESSION_HOST_EXEC_TIMEOUT_MS = 5_000;

export function createAgentRuntime(deps: {
  gateway: AgentRuntimeGateway;
  store: Pick<
    AgentStore,
    | 'getConfig'
    | 'markConfigApplied'
    | 'listApprovedNetworkRules'
    | 'getPolicyOverride'
    // #179/#372 — the step's fresh-row re-check (the deleted-row guard).
    | 'getAgentWithShares'
  >;
  // #372 — the intent/runtime-row seam (ADR-018): the routes write the
  // intent through these methods; the reconciler's lease lives beside it.
  runtimeStore: Pick<
    AgentRuntimeStore,
    | 'get'
    | 'list'
    | 'setDesiredState'
    | 'setKeepRunningUntil'
    | 'ensureRunning'
    | 'requestRecreate'
    | 'discard'
    | 'restore'
    // #373 — the create step brackets the gateway create with the fail-closed
    // marker and the accepted-request record (see the store's composition
    // rule); the lifecycle intents never write the composition.
    | 'markCompositionUnknown'
    | 'setComposition'
    // #585 — start-timing stamps (telemetry only; never a lifecycle gate).
    | 'stampStartIntent'
    | 'markStartAccepted'
    | 'clearStartIntent'
  >;
  // #372 — the loop's wake signal, late-bound in index.ts (the #148
  // `runtimeWarn` late-binding pattern: the runtime exists before the loop).
  notify: () => void;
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
  // #401 — the agent's own claim: `awaitBound` re-checks (one GET) an
  // Immediate claim and owns the wait for a `WaitForFirstConsumer` claim,
  // which binds only once its first pod schedules. Required: a forgotten
  // wiring must be a compile error, not a silently skipped wait that leaves
  // a pod pending forever (the silent state this issue removes). The same
  // `deleteTimeoutMs` above bounds the create retry while the gateway reports
  // the previous sandbox's workload Pod still holds the volume.
  volumes: Pick<AgentVolumes, 'awaitBound'>;
  // #183 — the statusMap cache's TTL, test-injectable like
  // network-request-counts.ts's ttlMs. Optional with the compiled-in
  // 3000 default; production never passes it (index.ts unchanged).
  statusMapCacheMs?: number;
  // #353 — the session channel credential: one provider per agent,
  // minted/rotated in createSandbox before composition (#354 narrows the
  // attach to chat-declared harnesses; #373 owns the supervised host start).
  // Optional so DB-free tests and every existing call site stay unchanged.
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
  // start/recreate step (best-effort) and forgets the cached decision on
  // stop/delete/recreate. Optional so DB-free tests and every existing
  // `createAgentRuntime` call site stay unchanged.
  appExposure?: Pick<AppExposure, 'ensure' | 'forget'>;
  // #366 — the approved image registries an offering-pinned runtime may come
  // from (`config.offerings.approvedRegistries`). Optional with the compiled
  // shipped default so DB-free tests and old call sites stay unchanged;
  // production wires the operator's setting.
  approvedRegistries?: readonly string[];
  // #514 — the stored save-point remote (the push endpoint the composed
  // policy must allow git's HTTPS helper to reach). Optional: a DB-free test
  // or a pre-#514 call site composes no push rule; a failed read never fails
  // the create (the push is secondary and the next live apply converges).
  memoryRemote?: { get(agentId: string): Promise<{ url: string | null } | undefined> };
  // #638 (M43) — the deployment's GitHub App. Present = every agent gets
  // the `aj-github-<agentId>` provider slot (sentinel value) and the two
  // egress rules, so a later grant changes only the value.
  githubApp?: { appId: string; appSlug: string; clientId: string };
  /** #638 — the generation-keyed slot store; absent = zero gateway calls on
   *  a same-generation start would be lost, so the slot store is expected in
   *  production (migration 050's ``github_agent_provider``). */
  githubProviderStore?: GithubProviderStore;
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
    volumes,
    runtimeStore,
    notify,
    statusMapCacheMs,
    channel,
    // Dereference `console.warn` per call, never capture it: a test that
    // installs its spy after the runtime is built must still see the
    // warnings (the ten console-spy cases depend on both orders).
    warn = (message: string): void => console.warn(message),
    appExposure,
    approvedRegistries = DEFAULT_OFFERINGS_CONFIG.approvedRegistries,
    memoryRemote,
    githubApp,
    githubProviderStore,
  } = deps;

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

  // #401 — the create leg waits (bounded by the delete budget) while the
  // gateway reports that the previous sandbox's workload Pod still owns the
  // volume. That precondition is the only pod-level signal the console has:
  // its namespaced Role cannot read Pods, and the sandbox name being absent
  // (deleteAndWait) does not prove the Pod was reaped (#224). Each wait is
  // followed by a create under a FRESH requestId — replaying the failed id
  // answers the recorded outcome — and the loop stops at the bound, where
  // the existing 409 `agent_busy` classification is the named error.
  // `already_exists` is never retried: the attempt may already have created
  // the sandbox, and the caller's replay/attribution guard owns that case.
  async function createSandboxWaitingForPodReap(
    req: AgentCreateRequest,
    sandboxName: string,
  ): Promise<{ sandboxId: string }> {
    const deadline = Date.now() + deleteTimeoutMs;
    let attempt = 0;
    for (;;) {
      try {
        return await gateway.createAgentSandbox(req);
      } catch (err) {
        if (!isWorkloadPodUidMismatch(err) || Date.now() >= deadline) {
          throw err;
        }
        attempt += 1;
        const wait = Math.min(POD_REAP_RETRY_MS, Math.max(0, deadline - Date.now()));
        warn(
          `agent create: ${sandboxName}: a workload Pod from an earlier sandbox still holds the volume; ` +
            `waiting ${wait}ms for it to be reaped (retry ${attempt})`,
        );
        await new Promise((resolve) => setTimeout(resolve, wait));
        // The deadline bounds the RETRIES, not the create RPC: never issue a
        // fresh create after the delete window has closed (a short configured
        // delete timeout must not be stretched to one full retry interval).
        if (Date.now() >= deadline) {
          throw err;
        }
        req = { ...req, requestId: randomUUID() };
      }
    }
  }

  // #401 — the claim must be Bound before a create/start step reports the
  // sandbox as starting. With `WaitForFirstConsumer` this is the first moment
  // it can bind (its first pod exists); with `Immediate` it is already Bound
  // and this is one GET. A claim that does not bind is the volume-specific
  // failure (the pod cannot schedule), reported as the named
  // `volume_provision_failed` — never a silent `starting`.
  async function awaitVolumeBound(agent: Agent): Promise<void> {
    try {
      await volumes.awaitBound(agent.volumeName);
    } catch (err) {
      throw new AgentRuntimeError('volume_provision_failed', err);
    }
  }

  // #373 — the reconciler's supervision step. ONE fixed-literal, idempotent
  // ensure-running exec: the caller (the loop) owns the when — observed
  // ready, chat-capable, channel absent past its grace. No readiness poll:
  // the loop's observation is the readiness signal, so a slow first start
  // (cold pull, >30 s provisioning) never burns an attempt. No second
  // ownership read either: the loop's `observedStateOf` maps a label mismatch
  // to `error`, which routes to the lifecycle step, so a row reaching this
  // call has already proved the sandbox is this agent's. `true` = the exec
  // completed (exit 0); `false` = the sandbox vanished (not_found — nothing
  // to start; the lifecycle step owns it); any other failure throws a mapped
  // AgentRuntimeError. The tmux `has-session` makes a redundant call a no-op.
  async function ensureSessionHost(agent: Agent): Promise<boolean> {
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
    } catch (err) {
      if (errorCode(err) === 'not_found') {
        return false;
      }
      throw mapError(err);
    } finally {
      clearTimeout(timer);
    }
    if (exitCode !== 0) {
      throw new AgentRuntimeError('agent_runtime_failed');
    }
    return true;
  }

  // #373 — the durable failure code for the detail/read wire. `last_error`
  // is written only as a fixed code word (#372 `codeOf`/the named bound), so
  // exposing it as `errorCode` carries no content: no gateway text, no
  // request target, no secret. null = no row or no recorded failure.
  async function errorCodeOf(agentId: string): Promise<string | null> {
    const state = await runtimeStore.get(agentId);
    return state?.lastError ?? null;
  }

  // #374 — the idle class (D3). A missing catalog row, an unknown interface
  // list or a chat-declared row without the channel dep degrades to `web`
  // (never stop). One catalog read per harness; the sweeper caches it.
  async function idleClass(harness: Harness): Promise<AgentIdleClass> {
    const row = await getHarness(harness);
    if (row === undefined) {
      return 'web';
    }
    if (channel !== undefined && isChatCatalogDeclared(row)) {
      return 'chat';
    }
    return row.interfaces.includes('terminal') ? 'terminal' : 'web';
  }

  // #374 — ONE bounded read of the agent-side hold (`$HOME/.jukebox/idle-hold`,
  // one epoch-seconds line, written by `aj-hold`). The caller reads only when
  // the deadline is due. Exit != 0, empty, unparsable, past or more than
  // IDLE_HOLD_MAX_MS ahead => no hold. A vanished sandbox => no hold; any
  // other failure throws a mapped AgentRuntimeError (the sweep defers — the
  // read fails closed for the stop). The value is never logged (invariant 9).
  async function readIdleHold(agentId: string): Promise<Date | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IDLE_HOLD_EXEC_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exitCode: number | null = null;
    try {
      for await (const event of gateway.execStream(
        agentSandboxName(agentId),
        ['sh', '-c', IDLE_HOLD_READ_SCRIPT],
        { signal: controller.signal },
      )) {
        if ('type' in event) {
          exitCode = event.exitCode;
          continue;
        }
        if (event.stream !== 'stdout' || bytes >= IDLE_HOLD_OUTPUT_MAX_BYTES) {
          continue;
        }
        const room = IDLE_HOLD_OUTPUT_MAX_BYTES - bytes;
        const chunk = event.data.length > room ? event.data.subarray(0, room) : event.data;
        chunks.push(chunk);
        bytes += chunk.length;
      }
    } catch (err) {
      if (errorCode(err) === 'not_found') {
        return undefined;
      }
      throw mapError(err);
    } finally {
      clearTimeout(timer);
    }
    if (exitCode !== 0) {
      return undefined;
    }
    const text = Buffer.concat(chunks, bytes).toString('utf8').trim();
    if (!/^[0-9]{1,12}$/.test(text)) {
      return undefined;
    }
    const untilMs = Number.parseInt(text, 10) * 1000;
    const now = Date.now();
    if (untilMs <= now) {
      return undefined;
    }
    if (untilMs - now > IDLE_HOLD_MAX_MS) {
      // Code only — never the value or the file content.
      warn(`idle stop: invalid hold for agent ${agentId} (idle_hold_invalid)`);
      return undefined;
    }
    return new Date(untilMs);
  }

  // #372 — the reconciler's lease serializes lifecycle across replicas; no
  // in-process lock here. The caller is the reconciler's `start`/`recreate`
  // step (a route never calls this): the conditional `markConfigApplied`
  // write below is the honest-marker guard, not a lock.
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
    // #638 (M43) — the GitHub env fact: `JUKEBOX_GITHUB_AUTH=app`. Non-secret
    // and always composed when an App is configured (the provider slot is
    // ensured below, after the env is assembled — its absence from env is
    // what `composeAgentCreateRequest` expects; the key is written here).
    const githubEnv: AgentGithubEnvironment | undefined =
      githubApp === undefined ? undefined : { authMode: 'app' };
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
        githubEnv,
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
    // #514 — the save-point push endpoint from the stored remote (http(s)
    // only). Read beside the other policy sources; a read failure warns and
    // composes no push rule rather than failing a create over a secondary
    // feature.
    let pushHosts: Array<{ host: string; port: number }> = [];
    if (memoryRemote !== undefined) {
      try {
        const remote = await memoryRemote.get(agent.id);
        const endpoint =
          remote?.url === null || remote?.url === undefined
            ? undefined
            : memoryRemotePushEndpoint(remote.url);
        if (endpoint !== undefined) {
          pushHosts = [endpoint];
        }
      } catch {
        warn(
          `agent create: memory remote read failed for agent ${agent.id}; no push rule composed`,
        );
      }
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
          // #514 — the owner's save-point push endpoint.
          pushHosts,
          globalAllow: ceiling.globalAllow,
          globalBlock: ceiling.globalBlock,
          // #354 — endpoint exclusivity + the chat-declared platform rule
          // (one fixed console host, session-host binary only).
          sessionChannel:
            channel === undefined
              ? undefined
              : { publicOrigin: channel.publicOrigin, chatDeclared },
          // #638 (M43) — the deployment's App composes the github.com /
          // api.github.com rules. Off by default.
          ...(githubApp === undefined ? {} : { githubAccess: true }),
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
    // #638 (M43) — the agent's GitHub provider slot, when the deployment
    // configured an App. Idempotent per generation; fail-closed on the
    // first ensure only (a leftover row from a prior generation is rotated,
    // never reused — the sentinel is replaced on every recreate).
    let githubProvider: string | undefined;
    if (githubApp !== undefined) {
      try {
        githubProvider = githubProviderNameFor(agent.id);
        await ensureGithubProvider(
          { gateway, store: githubProviderStore },
          { id: agent.id, generation: agent.generation },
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
        ...(githubProvider === undefined ? [] : [githubProvider]),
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
    // #505 — the canonical main process is composed only for a chat sandbox
    // (a chat-declared harness with the channel wired): the image wrapper
    // starts the host with the sandbox. Terminal-only sandboxes keep
    // `command: []` and are byte-identical to pre-#505. The value rides the
    // accepted composition record below (migration 044).
    const hostStart: SessionHostStart = session !== undefined ? 'image' : 'exec';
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
      ...(githubProvider === undefined
        ? {}
        : { github: { providerName: githubProvider } }),
      hostStart,
    });
    // Recreate deletes the old sandbox then calls createSandbox(fresh) — the
    // generation was bumped by the route's intent write before the step — so
    // the recreate path reads the CURRENT config version and marks it applied
    // here, in one place; start on an absent sandbox does the same. Nothing
    // outside createSandbox may write the applied marker. #372: the
    // reconciler's PostgreSQL lease serializes lifecycle, so the D5
    // stale-replay retry below and this marker write share the step's scope —
    // no in-process lock here.
    //
    // #373 round 4 — the ACCEPTED create's sandbox id, and nothing weaker,
    // decides whether this operation may record a composition: the gateway
    // replays an old success for the same requestId (ADR-009), so a replay
    // alone proves nothing about the sandbox that now exists. Null = no
    // accepted create attributable to the observed sandbox — the pre-create
    // marker's fail-closed (non-chat/unsupervised) record stands until the
    // next create/recreate records one.
    let acceptedSandboxId: string | null = null;
    // #585 — the accepted create's time (the start-timing line's 'start'
    // phase). Set beside every accepted id; NULL when no create was
    // attributable.
    let acceptedAt: Date | undefined;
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
    // #373 — fail-closed pre-create marker, BEFORE the first create RPC: a
    // replacement must never keep the previous sandbox's chat composition
    // while its own request is not recorded. From here until the accepted
    // record below (or the next accepted create), the row reads non-chat, so
    // a crash, a console exit or a failed record can only under-claim chat —
    // supervision can never exec into a terminal-only replacement. A failed
    // marker fails the step before any gateway mutation: nothing is created
    // for a row whose composition could not be invalidated.
    try {
      await runtimeStore.markCompositionUnknown(agent.id);
    } catch (err) {
      throw new AgentRuntimeError('agent_runtime_failed', err);
    }
    try {
      acceptedSandboxId = (await createSandboxWaitingForPodReap(req, agent.sandboxName)).sandboxId;
      acceptedAt = new Date();
    } catch (err) {
      if (errorCode(err) !== 'already_exists') {
        throw mapCreateError(err);
      }
      // already_exists: our composition was NOT what the gateway accepted —
      // leave the applied marker untouched; restartRequired stays true, the
      // safe direction. No accepted id: whatever sandbox exists is not ours.
    }
    // D5 stale-replay guard: a replayed create "success" for a sandbox
    // that was deleted out of band shows up as not_found right after.
    const after = await getSandboxOrNull(agent.sandboxName);
    if (after === null) {
      try {
        // #373 r4 — a fresh requestId cannot be replayed, so an ACCEPT here
        // is attributable to the sandbox this operation created.
        acceptedSandboxId = (
          await createSandboxWaitingForPodReap(
            { ...req, requestId: randomUUID() },
            agent.sandboxName,
          )
        ).sandboxId;
        acceptedAt = new Date();
      } catch (err) {
        if (errorCode(err) !== 'already_exists') {
          throw mapCreateError(err);
        }
        // #373 r4 — the retry collided with a sandbox this operation did
        // not create (e.g. a same-generation terminal-only replacement
        // whose own create's outcome was uncertain while the first
        // "success" above was a REPLAY of an older create). There is no
        // accepted id for the sandbox that now exists: fail closed.
        acceptedSandboxId = null;
      }
    } else if (after.id !== acceptedSandboxId) {
      // #373 r4 — the sandbox that exists is not the one this operation's
      // create was accepted for (the replay returned another sandbox's id,
      // or another actor created the replacement): its composition is
      // unknown here and must not be claimed.
      acceptedSandboxId = null;
    }
    // #401 — the claim must be Bound before this step reports the sandbox as
    // starting. With `WaitForFirstConsumer` the first pod exists only now, so
    // this is the first moment the claim can bind; with `Immediate` it is
    // already Bound (one GET). A claim that never binds — the pod cannot
    // schedule for the volume — fails with the route's named 502
    // `volume_provision_failed`, so the row reaches `error` at the attempt
    // bound instead of a silent indefinite starting (design 4). Recovery is
    // NON-DESTRUCTIVE (owner decision 2026-12-07): the pinned gateway's
    // `DeleteSandbox` admits by sandbox NAME only (no id precondition), so
    // an automatic rollback could delete a sandbox that replaced this one's
    // name during the bind wait. The sandbox is left in place: Stop only
    // halts its workload and Start reuses it (its composition marker stays
    // fail-closed because the catch precedes setComposition), so the
    // operator's Recreate replaces it — or the agent Delete discards it.
    try {
      await volumes.awaitBound(agent.volumeName);
    } catch (err) {
      throw new AgentRuntimeError('volume_provision_failed', err);
    }
    if (acceptedSandboxId !== null) {
      // #373 — record what this create ACTUALLY composed, in the same
      // statement as the accepted create's runtime status (observed
      // `starting`): `chatComposed` true with a NULL phase when the chat
      // channel env/provider was composed (an absence, so supervision
      // settles before the first ensure), false with `none` for a
      // terminal-only sandbox. #505 — `hostStart` records whether that
      // composition also set the canonical main process to the image
      // wrapper ('image': the host starts with the sandbox, so supervision's
      // fresh absence spends the short settle) or left it empty ('exec': the
      // pre-#505 grace + exec path). Both are durable and the lifecycle
      // intents never reset them, so a Start on this sandbox keeps
      // supervision armed; the phase beside them is resettable. Supervision
      // decides from this record, never the live catalog, so a later admin
      // edit (enabling Chat) can never exec the host into a sandbox that was
      // created without it — the edit applies to the next create/recreate.
      // Only a create the gateway ACCEPTED for the sandbox that is observed
      // to exist records a composition (`already_exists` and an id mismatch
      // above leave the fail-closed pre-create marker: the sandbox may be
      // foreign). A failed record fails the step and leaves that marker in
      // place (unknown/not-chat/exec): under-claiming the new sandbox is the
      // only safe direction — the old composition was already replaced, so
      // supervision can never exec into this replacement until a later
      // accepted create/recreate records one.
      try {
        await runtimeStore.setComposition(agent.id, {
          chatComposed: session !== undefined,
          hostStart,
          channelState: session !== undefined ? null : 'none',
          // #585 — the accept captured beside the accepted id. Absent is
          // recorded as absent (the store's fail-closed default), never a
          // wall-clock guess.
          ...(acceptedAt === undefined ? {} : { acceptedAt }),
        });
      } catch (err) {
        throw new AgentRuntimeError('agent_runtime_failed', err);
      }
      // TOCTOU guard: the env above was composed from the config version
      // read at the top of this function. The re-read below narrows the
      // window; the conditional write (issue #169) closes it — the marker
      // stamps only the version this create composed. The config PUT's
      // per-agent lock is per-process, so a lockless bumper (PUT
      // /api/agents/:id/shared-providers) can still land inside the window;
      // the refused stamp, not the lock, is what keeps the marker honest.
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
    // #373 — the session host is the reconciler's supervision step: the
    // create path only asks the gateway for the sandbox.
    return 'starting';
  }

  // #372 — called by the reconciler; no in-process lock — the DB lease is
  // the cross-replica serialization. The fresh-row read is the deleted-row
  // guard: creating a sandbox for a row that is (about to be) gone is the
  // orphan direction. Operate on `fresh.agent` — it carries the current
  // generation for the requestId and the applied marker.
  async function start(agent: Agent): Promise<AgentStatus> {
    const fresh = await store.getAgentWithShares(agent.id);
    if (fresh === undefined) {
      throw new AgentNotFoundError();
    }
    const sandbox = await getSandboxOrNull(agent.sandboxName);
    if (sandbox === null) {
      return createSandbox(fresh.agent);
    }
    assertOwnedByAgent(sandbox, fresh.agent.id);
    // #373 — the session host is the reconciler's supervision step; the
    // start path only moves the sandbox.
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
        // #585 — the accepted start RPC is the 'start' phase for an existing
        // sandbox; telemetry only, never a start failure.
        await runtimeStore.markStartAccepted(fresh.agent.id).catch((err: unknown) => {
          warn(
            `agent start: accept stamp failed for ${fresh.agent.id} (${errorCode(err) ?? 'unknown'})`,
          );
        });
        return 'starting';
      }
      case 'provisioning':
      case 'starting': {
        // #401 — an existing sandbox is still provisioning/starting, but its
        // claim may not have bound yet (a WaitForFirstConsumer pod that
        // cannot schedule for the volume). Re-check here so a later attempt
        // re-waits and fails with the named code instead of answering a
        // silent `starting` forever; an Immediate claim returns on one GET.
        await awaitVolumeBound(fresh.agent);
        return 'starting';
      }
      case 'ready':
        return 'running';
      case 'stopping':
      case 'deleting':
      // 0.1.10 phase: suspension in flight — a transition, so retry later.
      case 'suspending':
        throw new AgentRuntimeError('agent_busy');
      default:
        return 'error';
    }
  }

  // #372 — called by the reconciler (no lock, the lease serializes). The
  // fresh-row re-check is SOFT: a row that vanished mid-step does NOT 404 —
  // stop is idempotent (the phase machine no-ops on a gone sandbox) and the
  // operator flow "stop the leftover sandbox of a deleted agent" keeps
  // working. `row` feeds assertOwnedByAgent/requestId.
  async function stop(agent: Agent): Promise<AgentStatus> {
    let row: Agent = agent;
    let sandbox: SandboxSummary | null;
    try {
      const fresh = await store.getAgentWithShares(agent.id);
      row = fresh?.agent ?? agent;
      sandbox = await getSandboxOrNull(row.sandboxName);
    } catch (err) {
      // #462 — nothing reached the gateway: the old session host is still the
      // only executor, so the loop may drain a prompt the claim held back.
      const mapped = mapError(err);
      throw new AgentStopError(mapped.code, false, err);
    }
    if (sandbox === null) {
      return 'off';
    }
    try {
      assertOwnedByAgent(sandbox, row.id);
    } catch (err) {
      throw new AgentStopError('sandbox_name_conflict', false, err);
    }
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
          // #462 — the admission may have been accepted before the error
          // surfaced. A not_found is definitive (the sandbox is gone); an
          // uncertain outcome is retried ONCE with the SAME requestId, which
          // the gateway dedupes, so a lost success is replayed instead of
          // leaving an unknown dispatch behind. A second failure is the
          // residual unknown: never drain into it.
          if (errorCode(err) === 'not_found') {
            return 'off';
          }
          if (isMutatingOutcomeUncertain(err)) {
            try {
              await gateway.stopSandbox(row.sandboxName, requestId);
              return 'stopping';
            } catch (retryErr) {
              const mapped = mapError(retryErr);
              throw new AgentStopError(mapped.code, true, retryErr);
            }
          }
          const mapped = mapError(err);
          throw new AgentStopError(mapped.code, true, err);
        }
        return 'stopping';
      }
    }
  }

  // #372 — called by the reconciler (no lock, the lease serializes). The
  // HARD fresh-row re-check runs FIRST, before deleteAndWait (deleting a
  // sandbox whose row is gone is the orphan direction). The generation was
  // already bumped by the route's `requestRecreate` BEFORE this step, so the
  // create requestId folds the bumped generation — byte-identical to the
  // pre-#372 id (ADR-009).
  async function recreate(agent: Agent): Promise<{ agent: Agent; status: AgentStatus }> {
    const fresh = await store.getAgentWithShares(agent.id);
    if (fresh === undefined) {
      throw new AgentNotFoundError();
    }
    // #113 — the exposure (serviceName/host) can change with a recreate:
    // drop the cached decision BEFORE the old generation goes away, so the
    // proxy cannot serve the previous host from a stale hit.
    appExposure?.forget(agent.id);
    const sandbox = await getSandboxOrNull(agent.sandboxName);
    if (sandbox !== null) {
      assertOwnedByAgent(sandbox, agent.id);
    }
    try {
      await gateway.deleteAndWait(agent.sandboxName, deleteTimeoutMs, sandbox?.id);
    } catch (err) {
      throw mapError(err);
    }
    const status = await createSandbox(fresh.agent);
    return { agent: fresh.agent, status };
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

  async function observe(agent: Agent): Promise<AgentStatus> {
    const sandbox = await getSandboxOrNull(agent.sandboxName);
    return observedStateOf(sandbox, agent.id);
  }

  // #372 — every intent write signals the loop, so a stale no-op converges
  // in one gateway read and the UI's poll picks it up (ADR-018 D5: the route
  // waits 0 ms and never calls the gateway).
  async function requestStart(
    agent: Agent,
    actor: LifecycleActor,
  ): Promise<AgentStatus | undefined> {
    const state = await runtimeStore.setDesiredState(agent.id, 'running', actor);
    if (state === undefined) {
      return undefined;
    }
    // #585 — start-timing only: the intent's clock. A failed stamp must not
    // fail a committed intent; the line still emits with the accept/run
    // phases when it can.
    await runtimeStore.stampStartIntent(agent.id, 'manual').catch((err: unknown) => {
      warn(`agent start: intent stamp failed for ${agent.id} (${errorCode(err) ?? 'unknown'})`);
    });
    notify();
    return projectAgentStatus(state);
  }

  // #375 — the message wake. Unlike requestStart this never resets an
  // already-current intent (the store's guard): a burst of messages wakes
  // once. `notify()` is unconditional so a message that lands while the
  // loop is mid-tick still reschedules it.
  async function requestWake(agent: Agent, actor: LifecycleActor): Promise<WakeIntent | undefined> {
    const intent = await runtimeStore.ensureRunning(agent.id, actor, {
      attemptBound: RECONCILE_MAX_ATTEMPTS,
    });
    if (intent === undefined) {
      return undefined;
    }
    // #585 — only a wake that actually WROTE the intent starts a new clock;
    // a burst's no-write keeps the existing stamp.
    if (intent.wrote) {
      await runtimeStore.stampStartIntent(agent.id, 'wake').catch((err: unknown) => {
        warn(`agent start: intent stamp failed for ${agent.id} (${errorCode(err) ?? 'unknown'})`);
      });
    }
    notify();
    return {
      status: projectAgentStatus(intent.state),
      wrote: intent.wrote,
      stopClaimed: intent.stopClaimed,
    };
  }

  async function requestStop(
    agent: Agent,
    actor: LifecycleActor,
  ): Promise<AgentStatus | undefined> {
    const state = await runtimeStore.setDesiredState(agent.id, 'stopped', actor);
    if (state === undefined) {
      return undefined;
    }
    notify();
    return projectAgentStatus(state);
  }

  async function requestRecreate(
    agent: Agent,
    actor: LifecycleActor,
  ): Promise<{ agent: Agent; status: AgentStatus } | undefined> {
    const result = await runtimeStore.requestRecreate(agent.id, actor);
    if (result === undefined) {
      return undefined;
    }
    // #585 — a recreate starts a NEW sandbox; any failed start's stamps must
    // not leak into it (the loop classifies it as a reconciler-timed start).
    await runtimeStore.clearStartIntent(agent.id).catch((err: unknown) => {
      warn(`agent start: intent clear failed for ${agent.id} (${errorCode(err) ?? 'unknown'})`);
    });
    notify();
    return { agent: result.agent, status: projectAgentStatus(result.state) };
  }

  return {
    async statusOf(agent) {
      // #80 round-1 fix: no longer swallows the error here (it used to
      // `catch { return 'error' }` with no signal at all) — the caller
      // (the get/PATCH routes) logs a `warn` and degrades to `error`
      // itself, the same pattern `statusMap`'s caller already uses
      // (`routes.ts` list route).
      return observe(agent);
    },
    observe,
    statusMap: () => cachedStatusMap(),
    async projectionOf(agentId) {
      const state = await runtimeStore.get(agentId);
      return state === undefined ? undefined : projectAgentStatus(state);
    },
    lifecycleStates: (agentIds) => runtimeStore.list(agentIds),
    idleClass,
    readIdleHold,
    lifecycleStateOf: (agentId) => runtimeStore.get(agentId),
    requestKeepRunning: (agent, minutes) => runtimeStore.setKeepRunningUntil(agent.id, minutes),
    ensureSessionHost,
    errorCodeOf,
    requestStart,
    requestWake,
    requestStop,
    requestRecreate,
    discardLifecycleState: (agentId) => runtimeStore.discard(agentId),
    restoreLifecycleState: (state) => runtimeStore.restore(state),
    // #183 — every wrapper invalidates in a `finally` (boundary r1 LOW):
    // `start` can throw after the gateway created the sandbox and
    // `recreate` after deleteAndWait — the map must expire on the failure
    // path too, not only on success. Invalidate is cheap and idempotent
    // (over-invalidating costs one extra sweep at worst).
    start: async (agent) => {
      try {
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
    recreate: async (agent) => {
      try {
        const result = await recreate(agent);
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
