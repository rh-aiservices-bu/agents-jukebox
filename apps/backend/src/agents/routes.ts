// Agent API routes (#78): GET/POST /api/agents, GET/PATCH/DELETE
// /api/agents/:id, PUT /api/agents/:id/shares, POST /api/agents/:id/start,
// /stop, /recreate, /term/ticket (#81 — per-agent terminal ticket mint).
// #92 adds GET /api/shared-volumes (any session) and the per-agent
// GET/PUT /api/agents/:id/shared-providers attachment surface.
// Every by-id route calls `loadAgentForUser` before reading its body
// (invariant 8, ADR-011 amendment); see docs/architecture/api.md for the
// route contract.

import { randomUUID } from 'node:crypto';
import type {
  Agent,
  AgentChannelState,
  AgentConfig,
  AgentDetail,
  AgentListResponse,
  AgentPresence,
  AgentPrimaryInterface,
  AgentRole,
  AgentSetupResponse,
  AgentShare,
  AgentSharedProvidersResponse,
  AgentStatus,
  AgentSummary,
  Harness,
  HarnessCatalogEntry,
  KeepRunningResponse,
  SharedVolumeSummary,
  TermTicketResponse,
} from '@agents-jukebox/shared';
import {
  agentExposure,
  isChatCatalogDeclared,
  isExposureDeclared,
  memoryRemotePushEndpoint,
  wireChannelState,
  wireErrorCode,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HarnessStore, QuotasStore, SharedRegistryStore } from '../admin/index.js';
import { appPath as appPathFor } from '../apps/prefix.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { TicketStore } from '../auth/tickets.js';
import type { AppProxyConfig } from '../config.js';
import { type TeardownStep, teardownCredentialProvider } from '../credentials/teardown.js';
import {
  AgentLimitReachedError,
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  AgentSandboxNameTakenError,
  type LifecycleState,
  SharedProviderMissingError,
  SharedVolumeRegistryMissingError,
  type UserDirectory,
} from '../db/index.js';
import type { GatewayClient } from '../gateway/client.js';
import { composeEffectiveNetworkPolicy, NETWORK_POLICY_APPLY } from '../policy/network.js';
import { type NetworkCeilingProvider, resolveCeiling } from '../policy/network-ceiling.js';
import type { TermRevocation } from '../term/revocation.js';
import {
  ADMIN_METADATA_ONLY,
  AGENT_BUSY,
  AGENT_ENV_INVALID,
  AGENT_LIFECYCLE_OUTCOME_UNKNOWN,
  AGENT_LIMIT_REACHED,
  AGENT_NAME_TAKEN,
  AGENT_NOT_FOUND,
  AGENT_NOT_RUNNING,
  AGENT_RUNTIME_FAILED,
  AGENT_RUNTIME_FAILED_ON_DELETE,
  AGENT_RUNTIME_TIMEOUT,
  AGENT_RUNTIME_TIMEOUT_ON_DELETE,
  type AgentErrorBody,
  agentError,
  CREDENTIAL_ENV_VAR_CONFLICT,
  callerFromRequest,
  contentDeniedFor,
  HARNESS_DISABLED,
  INVALID_BODY,
  KEEP_RUNNING_FORBIDDEN,
  KEPT_VOLUME_LIMIT_REACHED,
  type LoadAgentForUser,
  RATE_LIMIT_BODY,
  routeErrorHandlerFor,
  SANDBOX_NAME_CONFLICT,
  SETUP_INCOMPLETE,
  SHARED_PROVIDER_NOT_REGISTERED,
  SHARED_REGISTRY_UNAVAILABLE,
  SHARED_VOLUME_NOT_REGISTERED,
  SHARED_VOLUME_PVC_MISSING,
  STORAGE_QUOTA_EXCEEDED,
  USER_LOOKUP_UNAVAILABLE,
  USER_NOT_FOUND,
} from './access.js';
import { AgentLockWaitTimeoutError, withAgentLock } from './agent-lock.js';
import { blockingSetupEntries } from './agent-setup.js';
import { registerApprovedRuleRoutes } from './approved-rules-routes.js';
import {
  canFundCredentialTeardown,
  DELETE_BUDGET_DEFAULT_MS,
  DELETE_CALL_BOUND_DEFAULT_MS,
} from './delete-budget.js';
import { registerKeptVolumeRoutes } from './kept-volume-routes.js';
import type { AgentLimits } from './limits.js';
import type { PendingNetworkRequestCounts } from './network-request-counts.js';
import { resolvePresence } from './presence/resolve.js';
import { healAgentPvc } from './pvc-heal.js';
import { type ComposedPolicy, createRecompose } from './recompose.js';
import { checkRunningCap } from './running-cap.js';
import {
  type AgentRuntime,
  AgentRuntimeError,
  DEFAULT_LIFECYCLE_STATE,
  projectAgentStatus,
} from './runtime.js';
import {
  checkSharedProviderAttach,
  SharedProviderAttachRefusal,
} from './shared-provider-attach.js';
import type { AgentStore } from './store.js';
import {
  parseCreateAgentBody,
  parseDeleteData,
  parseKeepRunningBody,
  parseListLimit,
  parseOwnerFilter,
  parseReplaceSharedProvidersBody,
  parseReplaceSharesBody,
  parseUpdateAgentBody,
  parseUpdateConfigBody,
  parseUsernameLookupQuery,
} from './validation.js';
import {
  AgentVolumeError,
  type AgentVolumes,
  agentVolumeName,
  agentVolumeErrorCode as codeOf,
  agentVolumeErrorDiagnostic as diagnosticOf,
  agentVolumeErrorStatus as statusOf,
} from './volumes.js';
export interface AgentRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  volumes: AgentVolumes;
  limits: AgentLimits;
  runtime: AgentRuntime;
  // #81 — possibly-undefined so a forgotten wiring is a compile error, not
  // a silently ticket-less deployment (the mint answers 503 when absent).
  tickets: TicketStore | undefined;
  // #86 — the admin ceiling for agent egress. Non-optional (deliberately
  // the opposite of `tickets`): a forgotten wiring is a compile error, not
  // a silently open ceiling in the effective-policy report.
  networkGlobalAllow: readonly string[];
  // #91 — the live ceiling source (the TTL provider over the admin-saved
  // `global_network_policy` row). Optional like `tickets`: absent = the
  // `networkGlobalAllow` fallback above, so the ~25 existing createApp call
  // sites stay unchanged and a DB-free app behaves exactly as before.
  networkCeiling?: NetworkCeilingProvider;
  // #111 — optional like `tickets` so the ~25 existing createApp call
  // sites stay unchanged; present = the list handler fills
  // `pendingNetworkRequests` (absent = no badge).
  pendingNetworkRequestCounts?: PendingNetworkRequestCounts;
  // #150 — optional like `tickets` too; present = a share replacement and
  // an agent deletion re-decide the agent's attached terminals. Absent =
  // no live revocation (the connect-time re-check still runs).
  revocation?: TermRevocation;
  // #368 r3 — the recorded offering-skill confirmations for a generation.
  // Absent = an agent with recorded skills never reports `running` after a
  // start (fail closed); production always wires it (index.ts).
  skillInstalls?: {
    listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  };
  /** #369 r2 — the full setup inspection (the same `GET /setup` computation).
   *  Present = a manual start refuses a blocking missing entry; absent = the
   *  pre-#369 behaviour (DB-free test apps). */
  inspectSetup?: (agent: Agent) => Promise<AgentSetupResponse>;
  /** #369 r6 — after a successful manual start, retry the first-task
   *  delivery when the setup is ready and a live executable host is
   *  connected (the callee writes nothing otherwise). */
  onStarted?: (agent: Agent) => Promise<void>;
  // #90 — optional like the rest of the block; present = `POST /api/agents`
  // refuses a harness the admin disabled (invariant 8's server-side half).
  // Absent = the pre-#90 behavior (every HARNESS_NAMES key is accepted) —
  // production always wires it (index.ts).
  harnessStore?: HarnessStore;
  /** #135 — the users table (exact username lookup + batched display
   *  names). Optional like the rest of the block so the ~40 DB-free
   *  createApp call sites keep compiling; production always wires it
   *  (index.ts). Absent = the lookup answers 503 and names are omitted. */
  users?: UserDirectory;
  // #92 — the shared registries. Present = `POST /api/agents` resolves a shared
  // storageMode against the registry, the user volume list and the two per-agent
  // shared-provider routes serve, and the effective-policy/PUT-config composers
  // admit the attached hosts. Absent = the pre-#92 behavior (shared storageMode
  // → 400 shared_volume_not_registered; the new routes answer 503).
  sharedRegistry?: SharedRegistryStore;
  // #177 — the relayed credentials' declared hosts for one agent (the
  // effective-policy report's source-'credential' provenance). Optional
  // like `sharedRegistry`: present = the report carries credential-host
  // provenance; absent = the pre-#177 report (no credential hosts).
  // Production always wires it (app.ts derives it through
  // `deriveCredentialHosts`).
  listCredentialHosts?: (agentId: string) => Promise<readonly string[]>;
  // #514 — the stored save-point remote (its push host/port). Optional like
  // `listCredentialHosts`: present = the effective-policy report explains
  // the push rule's provenance; absent = pre-#514.
  memoryRemote?: { get(agentId: string): Promise<{ url: string | null } | undefined> };
  // #342 (M30 30.3) — the agent's relayed credentials (name + env-var NAME
  // only): the shared-provider attachment guard refuses a candidate whose
  // variable an existing credential already uses. Optional like
  // `sharedRegistry`: absent = no credential source (the DB-free test apps
  // keep compiling); production wires it from the credential store through
  // `deriveCredentialEnvVars` (app.ts).
  listCredentialEnvVars?: (agentId: string) => Promise<readonly { name: string; envVar: string }[]>;
  // #342 — the configured platform provider per harness (`config.providers`;
  // the stock values live in `config.ts` DEFAULT_PROVIDERS). Optional:
  // absent = no platform source in the attachment guard. app.ts always
  // passes `options.agents.credentials?.platformProviders ??
  // DEFAULT_PROVIDERS`, so every deployment (and every createApp test app)
  // keeps the committed platform/harness tables as the authority.
  platformProviders?: Record<Harness, string>;
  // #342 r1 — every env-var NAME each named gateway provider INSTANCE
  // injects (instance name → its profile `type` → that live profile's
  // credential envVars): a custom platform provider can supply keys outside
  // the committed tables, and a multi-key instance injects all its
  // profile's keys, not just the registry row's one. Optional: absent = the
  // committed tables plus each row's `envVar` (DB-free test apps keep
  // compiling); production wires it from the credential gateway (app.ts).
  // A rejected promise fails the attachment closed (502, nothing written).
  providerEnvVars?: (
    providerNames: readonly string[],
  ) => Promise<readonly { providerName: string; envVars: readonly string[] }[]>;
  // #94 — the DB quotas singleton. Present = the create cap reads
  // `max_agents_per_user` from it and the start route enforces
  // `max_running_agents_per_user`; absent = the pre-#94 behavior (the env
  // loader's `limits.maxAgentsPerUser`, no running cap), which is what the
  // DB-free test apps keep. Production always wires it (index.ts).
  // #201 — the presence poll interval (the volatile window is 3× this,
  // Decision #6). Optional like the rest of the block; ABSENT = presence
  // reads are skipped entirely (DB-free test apps keep compiling; the
  // `presence` field stays absent). Production always wires it (index.ts).
  presencePollMs?: number;
  quotas?: QuotasStore;
  // #606 — the /apps proxy gate; off by default (the console origin risk).
  // Present = the detail/list gate the spec requires; absent = legacy test
  // apps behave as enabled.
  appProxy?: Pick<AppProxyConfig, 'enabled'>;

  // #179 — the per-agent lifecycle/config lock's bounded wait
  // (`AGENT_LOCK_WAIT_TIMEOUT_MS`). Optional-with-default (30000) — the
  // deliberate asymmetry vs the runtime's required field: ~40
  // `createApp({ agents: {...} })` literals in route tests omit it, and a
  // default keeps them compiling; production wires it explicitly
  // (index.ts).
  lockWaitMs?: number;
  // #236 — the DELETE's one time budget (see agents/delete-budget.ts):
  // `totalMs` is deriveDeleteBudgetMs over the lock/delete bounds, and
  // `callBoundMs` is GATEWAY_RPC_TIMEOUT_MS, the per-call gateway deadline
  // the per-row gate reserves twice. Optional-with-defaults like
  // `lockWaitMs` so the ~40 DB-free createApp call sites keep compiling;
  // absent = the compiled-in DELETE_BUDGET_DEFAULT_MS /
  // DELETE_CALL_BOUND_DEFAULT_MS (exactly the defaults' derivation).
  // `now` is a TEST seam only (the volumes.ts `deps.now` precedent);
  // production omits it (Date.now).
  deleteBudget?: {
    totalMs: number;
    callBoundMs: number;
    now?: () => number;
  };
  // #224 — the delete sequence's provider-cleanup seam (#176 consumes it): the
  // agent's credential provider names, loaded BEFORE runtime.remove so the
  // ON DELETE CASCADE (006-agent-config.sql:31) cannot hide what must be
  // deleted from the gateway. Optional like `sharedRegistry` so the ~25
  // DB-free createApp call sites keep compiling; production always wires it
  // (index.ts). Absent = no read (pre-#224 behavior).
  listCredentialProviderNames?: (agentId: string) => Promise<readonly string[]>;
  // #176 — the credential teardown's gateway half. The provider NAMES come
  // from `listCredentialProviderNames` above (resolved from the row ids at the
  // wiring point, since `AgentCredential` carries no providerName). Optional
  // like the rest of the block so the ~40 DB-free createApp call sites keep
  // compiling; ABSENT = the pre-#176 delete (the credential rows cascade and
  // the gateway state stays). Production always wires it (app.ts).
  credentials?: {
    gateway: Pick<
      GatewayClient,
      'detachSandboxProvider' | 'deleteProvider' | 'deleteProviderProfile'
    >;
  };
  // #354 — the console's public origin: the platform console-channel rule
  // (chat-declared harnesses), the compose-time console-host drop, and the
  // `400 console_host_reserved` refusals (agent config hosts, shared-provider
  // attach). Optional like the rest of the block: absent = pre-#354
  // composition. Production always wires it (app.ts from `options.auth`).
  sessionChannel?: { publicOrigin: string };
  /** #638 — the deployment configured a GitHub App: the agent carries the
   *  `aj-github-<agentId>` provider slot. Optional: absent = not reserved. */
  githubReserved?: boolean;
}

// #212 — the gateway refused a create because a credentialed host sat in an
// L4-only rule. Fixed copy naming the deploy-config remedy; the gateway's own
// message never reaches the body (invariant 3). No DELETE entry: only
// `createSandbox` classifies this code.
const CREDENTIAL_RULE_L4_ONLY: AgentErrorBody = agentError(
  'credential_rule_l4_only',
  'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host',
);

// #342 (M30 30.3) — a shared provider whose env var is already taken on the
// #80 — maps every AgentRuntimeError code to its fixed {code, message, httpStatus}
// body (never the gateway's own message, R7). A non-runtime error is
// rethrown so the route's errorHandler takes it (the existing 500 path).
const RUNTIME_ERROR_BODY: Record<AgentRuntimeError['code'], ReturnType<typeof agentError>> = {
  agent_busy: AGENT_BUSY,
  lifecycle_outcome_unknown: AGENT_LIFECYCLE_OUTCOME_UNKNOWN,
  sandbox_name_conflict: SANDBOX_NAME_CONFLICT,
  agent_runtime_failed: AGENT_RUNTIME_FAILED,
  agent_runtime_timeout: AGENT_RUNTIME_TIMEOUT,
  agent_env_invalid: AGENT_ENV_INVALID,
  // #401 — recorded as the row's `last_error` by the reconciler when the
  // agent claim does not bind after its sandbox exists; no route throws it
  // (the projection answers `error`), the map stays exhaustive.
  volume_provision_failed: agentError(
    'volume_provision_failed',
    'the agent volume could not be provisioned',
  ),
  credential_rule_l4_only: CREDENTIAL_RULE_L4_ONLY,
  credential_env_var_conflict: CREDENTIAL_ENV_VAR_CONFLICT,
  skill_install_failed: AGENT_RUNTIME_FAILED,
  skill_install_unsupported: AGENT_RUNTIME_FAILED,
  // #373 — the supervision bound's code; no route path throws it today (the
  // projection answers `error`), the map stays exhaustive.
  session_channel_unavailable: agentError(
    'session_channel_unavailable',
    'the agent started but its session service did not connect; try Recreate',
  ),
};

// D10/blueprint §3 wiring: DELETE's 502/504 specifically say "… the agent
// was not deleted" (the row and volume are kept, so the caller can retry)
// — every other code on DELETE (409s, 500) shares the generic body above.
const DELETE_RUNTIME_ERROR_BODY: Partial<Record<AgentRuntimeError['code'], AgentErrorBody>> = {
  agent_runtime_failed: AGENT_RUNTIME_FAILED_ON_DELETE,
  agent_runtime_timeout: AGENT_RUNTIME_TIMEOUT_ON_DELETE,
  // #224 — unreachable outside DELETE, so the generic map carries the same
  // constant; the entry keeps the DELETE-scoped body selection explicit.
  lifecycle_outcome_unknown: AGENT_LIFECYCLE_OUTCOME_UNKNOWN,
};

// #176 — the credential-teardown failure (502): the provider/profile deletion
// runs after the sandbox and before the volume; a failure keeps the row, the
// volume and the credential rows, so a retry converges (both gateway deletes
// are allowMissing). Body convention: the `volume_delete_failed` literal,
// hoisted because both catch sites answer it.
const CREDENTIAL_TEARDOWN_FAILED: AgentErrorBody = agentError(
  'credential_teardown_failed',
  "the agent's credential providers could not be released; the agent was not deleted",
);

// #248 — the detach arm is unreachable from this route (it passes no
// `sandboxName`: the sandbox is removed first), but the map is exhaustive so
// the union can never be mislabelled.
const AGENT_DELETE_TEARDOWN_MESSAGES: Record<TeardownStep, string> = {
  detach: 'agent delete failed: the credential provider could not be detached from the sandbox',
  provider: 'agent delete failed: the credential provider could not be deleted',
  profile: 'agent delete failed: the credential provider profile could not be deleted',
};

// #80 round-1 fix: log the runtime failure before answering the fixed body
// (blueprint §3 wiring, R7 — "gateway messages are logged and never
// echoed"). `err.cause` is the underlying gateway/SDK error
// (`runtime.ts:227-229`); pino's `err` serializer renders it (message +
// stack), and the fixed `RUNTIME_ERROR_BODY` reply never carries any of it.
// 409s (busy/conflict, routine contention) log at `warn`; everything else
// (502/500/504) logs at `error`. `forDelete` swaps in the
// "… the agent was not deleted" variant body for 502/504 (D10).
function sendRuntimeError(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  forDelete = false,
): FastifyReply {
  if (err instanceof AgentRuntimeError) {
    const level = err.httpStatus === 409 ? 'warn' : 'error';
    req.log[level]({ code: err.code, err: err.cause }, `agent runtime: ${err.code}`);
    const body =
      (forDelete ? DELETE_RUNTIME_ERROR_BODY[err.code] : undefined) ?? RUNTIME_ERROR_BODY[err.code];
    return reply.code(err.httpStatus).send(body);
  }
  throw err;
}

// #80/#372: status is the durable projection (ADR-018) — desired vs observed,
// never a gateway call in the read path. Every call site passes the status it
// already has (lifecycleStates for the list/cap, projectionOf for get/patch,
// the intent writes' own projection for create/start/stop/recreate).
// #373 — `errorCode` is the stored fixed code word behind a projected
// `error` (never text); the two aggregate reads pass it, the lifecycle
// answers omit it (the UI reads the page from GET).
// #374 — the idle-stop extras ride every projection-bearing response
// (`stopReason`, the warning deadline and the keep-running expiry).
type LifecycleExtras = Pick<
  LifecycleState,
  'desiredState' | 'stopReason' | 'idleStopAt' | 'keepRunningUntil'
>;

function toAgentSummary(
  agent: Agent,
  role: AgentRole,
  status: AgentStatus,
  extras?: LifecycleExtras,
  errorCode: string | null = null,
  names?: ReadonlyMap<string, string>,
): AgentSummary {
  const ownerName = names?.get(agent.ownerSub);
  return {
    ...agent,
    status,
    role,
    errorCode,
    ...(ownerName === undefined ? {} : { ownerName }),
    ...(extras === undefined
      ? {}
      : {
          // A stale deadline on a stopped row can never ride the wire.
          idleStopAt: extras.desiredState === 'running' ? extras.idleStopAt : null,
          stopReason: extras.stopReason,
          keepRunningUntil: extras.keepRunningUntil,
        }),
  };
}

/** #135 — user share principals get their display name; a group keeps its
 *  full path as the only display form (never expanded). */
function sharesWithNames(
  shares: readonly AgentShare[],
  names: ReadonlyMap<string, string> | undefined,
): AgentShare[] {
  if (names === undefined) return [...shares];
  return shares.map((share) => {
    if (share.principalType !== 'user') return share; // groups: full path only
    const principalName = names.get(share.principal);
    return principalName === undefined ? share : { ...share, principalName };
  });
}

function toAgentDetail(
  agent: Agent,
  role: AgentRole,
  shares: AgentDetail['shares'],
  status: AgentStatus,
  extras?: LifecycleExtras,
  errorCode: string | null = null,
  names?: ReadonlyMap<string, string>,
): AgentDetail {
  return {
    ...toAgentSummary(agent, role, status, extras, errorCode, names),
    shares: sharesWithNames(shares, names),
  };
}

/** #135 — every sub a detail response may name: the owner and the USER
 *  share principals. Groups are deliberately absent (never expanded);
 *  `grantedBy` is absent (no screen shows it). */
function namedSubsOf(agent: Agent, shares: readonly AgentShare[]): string[] {
  return [
    agent.ownerSub,
    ...shares.filter((s) => s.principalType === 'user').map((s) => s.principal),
  ];
}

/** One batch read; a failure omits names and keeps the response (the
 *  degraded-projection pattern — never fail a read because a name failed). */
async function loadDisplayNames(
  log: FastifyRequest['log'],
  users: UserDirectory | undefined,
  subs: readonly string[],
): Promise<ReadonlyMap<string, string> | undefined> {
  if (users === undefined) return undefined;
  try {
    return await users.namesForSubs(subs);
  } catch (err) {
    log.warn({ err }, 'display names: users read failed; omitting names');
    return undefined;
  }
}

/** #135 — the named form of every detail response. */
async function namedDetail(
  req: FastifyRequest,
  users: UserDirectory | undefined,
  agent: Agent,
  role: AgentRole,
  shares: AgentShare[],
  status: AgentStatus,
  extras?: LifecycleExtras,
  errorCode: string | null = null,
): Promise<AgentDetail> {
  const names = await loadDisplayNames(req.log, users, namedSubsOf(agent, shares));
  return toAgentDetail(agent, role, shares, status, extras, errorCode, names);
}

/** #380 — the surface the Agents home card's `Open` leads to. A recorded
 *  offering's primary is the authority, but the card must promise only what
 *  AgentPage will show: chat needs the harness row's session command, web
 *  needs a structurally valid recorded pair. Otherwise `terminal` is honest.
 *  A manual agent uses the catalog declaration (chat, else web, else
 *  terminal); an unknown row omits the field (the SPA falls back to the
 *  agent page). */
function primaryInterfaceOf(
  agent: Agent,
  catalogRow: HarnessCatalogEntry | undefined,
): AgentPrimaryInterface | undefined {
  if (agent.offering !== undefined) {
    const recorded = agent.offering.runtime.interface.primary;
    if (recorded === 'chat') {
      return catalogRow !== undefined && isChatCatalogDeclared(catalogRow) ? 'chat' : 'terminal';
    }
    if (recorded === 'web') {
      return agentExposure(agent, catalogRow) !== undefined ? 'web' : 'terminal';
    }
    return recorded;
  }
  if (catalogRow === undefined) {
    return undefined;
  }
  if (isChatCatalogDeclared(catalogRow)) {
    return 'chat';
  }
  if (isExposureDeclared(catalogRow)) {
    return 'web';
  }
  return 'terminal';
}

/** #372/#373/#374 — the durable projection, the idle-stop extras and the
 *  fixed failure code for one agent, from ONE row read; a failed read or a
 *  vanished row degrades to `error` with no extras and no code and logs a
 *  warn — never a 5xx for a read that has an honest degraded answer (the
 *  `statusOfOrDegraded` shape). `errorCode` is the stored fixed code word
 *  behind a projected `error` (`wireErrorCode` drops anything that is not
 *  one), so the page can render the actionable remedy. #508 — the resettable
 *  chat-channel phase rides the same read (`wireChannelState`: the five-word
 *  allow-list, else `null`), so the detail can show "connecting" before the
 *  channel is up. */
async function lifecycleOfOrDegraded(
  log: FastifyRequest['log'],
  runtime: Pick<AgentRuntime, 'lifecycleStateOf'>,
  agentId: string,
): Promise<{
  status: AgentStatus;
  state: LifecycleExtras | undefined;
  errorCode: string | null;
  channelState: AgentChannelState | null;
}> {
  try {
    const state = await runtime.lifecycleStateOf(agentId);
    return state === undefined
      ? { status: 'error', state: undefined, errorCode: null, channelState: null }
      : {
          status: projectAgentStatus(state),
          state,
          errorCode: wireErrorCode(state.lastError),
          channelState: wireChannelState(state.channelState),
        };
  } catch (err) {
    log.warn({ agentId, err }, 'agent status: lifecycle read failed; reporting error');
    return { status: 'error', state: undefined, errorCode: null, channelState: null };
  }
}

/** #374 — the idle-stop extras for a lifecycle response: the intent's own
 *  projection is the status; a failed extras read merely omits them. */
async function lifecycleExtrasOf(
  runtime: Pick<AgentRuntime, 'lifecycleStateOf'>,
  agentId: string,
): Promise<LifecycleExtras | undefined> {
  try {
    return await runtime.lifecycleStateOf(agentId);
  } catch {
    return undefined;
  }
}

/** #92 — the one `{ attached, available }` read pair the GET and PUT
 *  attachment routes both answer with (review r1 L8: the pair was
 *  duplicated verbatim; both must stay a fresh read so the UI re-renders
 *  from the response). */
async function readSharedProviders(
  registry: SharedRegistryStore,
  agent: Agent,
): Promise<AgentSharedProvidersResponse> {
  const [attached, available] = await Promise.all([
    registry.listAttachedSharedProviders(agent.id),
    registry.listAvailableSharedProviders(agent.id, agent.harness),
  ]);
  return { attached, available };
}

// #94/#372 — the max-running cap lives in `running-cap.ts` now: the start and
// recreate routes and #375's message wake share the one check.

const agent500 = routeErrorHandlerFor('agent', INVALID_BODY);

function agentRouteErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply): void {
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { statusCode?: unknown }).statusCode === 429 &&
    (err as { error?: unknown }).error !== undefined
  ) {
    // The limiter's thrown plain object (errorResponseBuilder result):
    // Fastify hands it to the route's errorHandler, not the serializer.
    reply.code(429).send(RATE_LIMIT_BODY);
    return;
  }
  agent500(err, req, reply);
}

export function registerAgentRoutes(app: FastifyInstance, deps: AgentRouteDeps): void {
  const {
    store,
    loadAgentForUser,
    adminGroup,
    volumes,
    limits,
    runtime,
    tickets,
    networkGlobalAllow,
    networkCeiling,
    pendingNetworkRequestCounts,
    revocation,
    harnessStore,
    users,
    quotas,
    sharedRegistry,
    listCredentialHosts,
    memoryRemote,
    listCredentialEnvVars,
    platformProviders,
    providerEnvVars,
    listCredentialProviderNames,
    credentials,
    presencePollMs,
    sessionChannel,
    skillInstalls,
    inspectSetup,
    onStarted,
    githubReserved,
  } = deps;
  /** #368 r3 — true while any recorded offering skill lacks a confirmation
   *  row for the agent's current generation. A missing seam fails closed. */
  async function skillsPending(agent: Agent): Promise<boolean> {
    const revisions = agent.offering?.skillRevisions ?? [];
    if (revisions.length === 0) return false;
    if (skillInstalls === undefined) return true;
    const confirmed = await skillInstalls.listConfirmed(agent.id, agent.generation);
    return revisions.some((revision) => confirmed.get(revision.id) !== revision.revision);
  }

  // #179 — one resolution for both locked routes (DELETE, config PUT);
  // the runtime resolves the same default in production (index.ts).
  const lockWaitMs = deps.lockWaitMs ?? 30_000;
  // #236 — the DELETE's budget, resolved once like `lockWaitMs` (production
  // always wires the derived values; absent = the compiled-in defaults).
  const deleteBudget = deps.deleteBudget ?? {
    totalMs: DELETE_BUDGET_DEFAULT_MS,
    callBoundMs: DELETE_CALL_BOUND_DEFAULT_MS,
  };
  const now = deleteBudget.now ?? Date.now;
  // #193 (G1) — the ONE live-apply composition expression, shared by the
  // config PUT below and the approved-rule revoke route (registered last).
  // `lockWaitMs` is the resolved bound so `andApply` waits exactly like the
  // route-layer spans (#192's future consumer; this PR's routes hold the
  // lock themselves and call `locked`).
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow,
    networkCeiling,
    sharedRegistry,
    // #514 — every live apply keeps the push endpoint (a config PUT replaces
    // the whole policy).
    ...(memoryRemote === undefined ? {} : { memoryRemote }),
    // #354 — the platform rule and the console-host drop must match the
    // create compose at every live-apply site.
    getHarness: harnessStore === undefined ? undefined : (h) => harnessStore.getHarness(h),
    sessionChannel: deps.sessionChannel,
    lockWaitMs,
  });
  // #224 — best-effort lifecycle-attempt stamp: `updatedAt` means the last
  // lifecycle mutation ATTEMPT (one that ran or was refused after queueing),
  // never a data-change indicator. A rejected write or a no-row write (the row
  // is gone) logs one warn and never changes the response status or body — the
  // `markConfigApplied` precedent (`runtime.ts`, `createSandbox`'s best-effort
  // marker write).
  async function stampUpdatedAt(req: FastifyRequest, agentId: string): Promise<void> {
    try {
      const stamped = await store.stampUpdatedAt(agentId);
      if (stamped === undefined) {
        req.log.warn({ agentId }, 'agent lifecycle: updatedAt stamp wrote no row');
      }
    } catch (err) {
      req.log.warn({ agentId, err }, 'agent lifecycle: updatedAt stamp failed');
    }
  }
  // #180 — the create-path cut healed: a rollout that killed the pod
  // between the agent row commit (the create route above) and the PVC
  // provision left a row whose claim can never bind. The next
  // start/recreate (and, since #375, the message wake) re-provisions the
  // agent's OWN claim before touching the runtime. The shared claim
  // (sharedVolumeName) is NEVER
  // re-provisioned here — creating a PVC under a shared registry name
  // would be a #214/#92-registry violation; its absence still fails
  // gateway admission as today. NOT wrapped in withAgentLock: lifecycle
  // routes acquire nothing since #372 (the reconciler's PostgreSQL lease
  // serializes the steps, agent-lock.ts) — only configuration writes and the
  // synchronous delete take the per-process lock, in their own route
  // closures. Locking here would
  // serialize this heal against them and protect nothing: the
  // concurrent-DELETE window noted at the start route is the accepted
  // residual, and the non-reentrant primitive (agent-lock.ts) would
  // deadlock any future caller that already holds the key.
  //
  // Returns TRUE when it has already replied (the caller must return
  // immediately), FALSE to proceed. The reply object itself is NOT
  // returned: a Fastify Reply is thenable and `await` unwraps it to
  // undefined (verified), which would make the caller's reply-check dead
  // code and let a failed lookup fall through to the runtime call.
  // The engine is `healAgentPvc` (pvc-heal.ts), shared with the #375
  // message wake; this closure owns only the HTTP mapping.
  async function ensureAgentPvc(
    req: FastifyRequest,
    reply: FastifyReply,
    agent: Agent,
  ): Promise<boolean> {
    const outcome = await healAgentPvc(agent, {
      volumes,
      ...(harnessStore === undefined
        ? {}
        : { getHarness: (h: Harness) => harnessStore.getHarness(h) }),
      log: req.log,
    });
    if (outcome.ok) return false; // proceed
    if (outcome.code === 'runtime_refused') {
      // #366 — the recorded offering release no longer validates: answer the
      // composer's sanitized 502 (the cause rides the log, never the body).
      sendRuntimeError(req, reply, new AgentRuntimeError('agent_runtime_failed', outcome.cause));
      return true;
    }
    if (outcome.status === 507) {
      reply.code(507).send(STORAGE_QUOTA_EXCEEDED);
      return true;
    }
    if (outcome.status === 502) {
      reply
        .code(502)
        .send(agentError('volume_provision_failed', 'the agent volume could not be provisioned'));
      return true;
    }
    reply.code(500).send(agentError('internal', 'internal error'));
    return true;
  }
  // 1. List — one `lifecycleStates()` read projects every agent's status
  // from the durable desired/observed state (#372, ADR-018); a failed
  // projection degrades every agent to `error` rather than failing the
  // list (the route still answers 200). #111: the pending
  // network-request counts ride the same list (one `countsFor(agents)`
  // sweep, never rejects — no try/catch); an agent without a map entry
  // (the dep absent, or the read failed) gets NO
  // `pendingNetworkRequests` field → no badge (the degraded-projection
  // philosophy above). #183: the response is the
  // `{ agents, total, truncated }` envelope behind the AGENTS_LIST_MAX
  // cap; visibility semantics unchanged.
  app.get('/api/agents', { errorHandler: agentRouteErrorHandler }, async (req, reply) => {
    const lv = parseListLimit(req.query);
    if (!lv.ok) {
      return reply.code(400).send(lv.body);
    }
    const caller = callerFromRequest(req, adminGroup);
    // #195/D4 — admin-only; a non-admin's `owner` is IGNORED, never 400: a 400
    // would confirm an admin-only shape, and this list already answers the
    // caller's own scope. Parsing on the admin branch alone is the enforcement.
    const ownerFilter = caller.admin ? parseOwnerFilter(req.query) : undefined;
    if (ownerFilter !== undefined && !ownerFilter.ok) {
      return reply.code(400).send(ownerFilter.body);
    }
    const ownerSub = ownerFilter?.ok === true ? ownerFilter.value : undefined;
    // The list and this count are two autocommit reads, not one snapshot
    // (boundary r1 LOW): a delete landing between them yields
    // `total < agents.length` on a capped list (transient, display-only —
    // the 5 s poll re-reads; a create flipping the other way merely shows
    // the notice on a complete list). The `truncated` flag is advisory by
    // design; a REPEATABLE READ wrapper was rejected as not worth it.
    let agents: Agent[];
    let total: number;
    if (!caller.admin) {
      agents = await store.listVisibleAgents(caller, lv.value);
      total = await store.countVisibleAgents(caller);
    } else if (ownerSub === undefined) {
      agents = await store.listAllAgents(lv.value);
      total = await store.countAllAgents();
    } else {
      agents = await store.listAgentsByOwner(ownerSub, lv.value);
      total = await store.countAgentsByOwner(ownerSub);
    }
    let states: Map<string, LifecycleState> | undefined;
    try {
      states = await runtime.lifecycleStates(agents.map((agent) => agent.id));
    } catch (err) {
      req.log.warn(
        { err },
        'agent list: status projection failed; reporting error for every agent',
      );
    }
    const statusOfAgent = (agent: Agent): AgentStatus =>
      states === undefined
        ? 'error'
        : projectAgentStatus(states.get(agent.id) ?? DEFAULT_LIFECYCLE_STATE);
    const pendingCounts =
      pendingNetworkRequestCounts === undefined
        ? undefined
        : await pendingNetworkRequestCounts.countsFor(agents);
    // #135 — ONE batch for the whole list; owners of listed agents are subs
    // the caller already reads, so naming them expands nothing new.
    const names = await loadDisplayNames(
      req.log,
      users,
      agents.map((a) => a.ownerSub),
    );
    const otherRole: AgentRole = caller.admin ? 'admin' : 'shared';
    // #380 — one catalog read per DISTINCT harness of the listed agents (never
    // per agent; ≤ catalog size). A failed read omits `primaryInterface`/
    // `appPath` everywhere and keeps the 200 (the degraded-projection pattern
    // above). `getHarness` returns a disabled row too: an existing agent stays
    // openable, and there is deliberately no enabled check here.
    let catalogByHarness: Map<string, HarnessCatalogEntry> | undefined;
    const harnessKeys = [...new Set(agents.map((a) => a.harness))];
    if (harnessStore !== undefined && harnessKeys.length > 0) {
      try {
        const rows = await Promise.all(harnessKeys.map((h) => harnessStore.getHarness(h)));
        catalogByHarness = new Map(
          rows.flatMap((row) => (row === undefined ? [] : [[row.key, row] as const])),
        );
      } catch (err) {
        req.log.warn({ err }, 'agent list: harness read failed; omitting primaryInterface');
      }
    }
    // #201 — one presence read for all listed agents, in ONE try/catch:
    // a failed read omits the field everywhere and keeps the 200 (the
    // degraded-projection pattern above). `presencePollMs` absent OR 0
    // = the presence layer is not wired / polling off ⇒ the field stays
    // absent (review r1 MED: 0 is documented "off", not "poll always").
    let presenceById: Map<string, AgentPresence | null> | undefined;
    if (presencePollMs !== undefined && presencePollMs > 0) {
      try {
        const now = new Date();
        const volatileMs = 3 * presencePollMs;
        const entries = await Promise.all(
          agents.map(async (agent) => {
            const status = statusOfAgent(agent);
            return [
              agent.id,
              resolvePresence(await store.getAgentStatus(agent.id), status, now, volatileMs),
            ] as const;
          }),
        );
        presenceById = new Map(entries);
      } catch (err) {
        req.log.warn({ err }, 'agent list: presence read failed; omitting presence');
      }
    }
    return reply.code(200).send({
      agents: agents.map((agent) => {
        const status = statusOfAgent(agent);
        const catalogRow = catalogByHarness?.get(agent.harness);
        const primaryInterface = primaryInterfaceOf(agent, catalogRow);
        const appsEnabled = deps.appProxy?.enabled;
        const hasWebExposure =
          primaryInterface === 'web' && agentExposure(agent, catalogRow) !== undefined;
        const appPath =
          appsEnabled === false ? undefined : hasWebExposure ? appPathFor(agent.id) : undefined;
        return {
          ...toAgentSummary(
            agent,
            agent.ownerSub === caller.sub ? 'owner' : otherRole,
            status,
            states?.get(agent.id),
            // #373 — the stored fixed code word behind a projected `error`
            // (never text; `wireErrorCode` drops anything that is not one).
            // A degraded projection read above already shows `error`; with
            // no state the code is null.
            wireErrorCode(states?.get(agent.id)?.lastError),
            names,
          ),
          // #508 — the resettable chat-channel phase from the same
          // `lifecycleStates` read (allow-listed; a degraded read has no
          // state, so `null`). Never text.
          channelState: wireChannelState(states?.get(agent.id)?.channelState),
          ...(primaryInterface !== undefined ? { primaryInterface } : {}),
          ...(appPath !== undefined ? { appPath } : {}),
          ...(pendingCounts?.has(agent.id)
            ? { pendingNetworkRequests: pendingCounts.get(agent.id) }
            : {}),
          ...(presenceById?.has(agent.id) ? { presence: presenceById.get(agent.id) } : {}),
        };
      }),
      total,
      truncated: total > agents.length,
    } satisfies AgentListResponse);
  });

  // 2. Create
  app.post<{ Body: unknown }>(
    '/api/agents',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const v = parseCreateAgentBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const fields = v.value;
      // #90 — the server-side mirror of the create modal's filter
      // (invariant 8): a row the admin disabled is refused, and so is a key
      // with no row at all (a deleted harness — the boot seed restores a
      // deleted key with `enabled` true, so a missing row must never create,
      // or a delete would silently un-disable). Existing agents on either
      // still start: the runtime read deliberately ignores `enabled` and
      // falls back to the compiled defaults when the row is missing. A
      // DB-free test app (no store wired) keeps the pre-#90 behavior.
      // #94 — the row's `volume_size` (admin-validated at the write, the
      // trusted-catalog-value level of the compiled defaults) overrides the
      // global `AGENT_VOLUME_SIZE` for this agent's PVC.
      let harnessVolumeSize: string | undefined;
      if (harnessStore !== undefined) {
        const row = await harnessStore.getHarness(fields.harness);
        if (row === undefined) {
          return reply.code(400).send(HARNESS_DISABLED);
        }
        if (!row.enabled) {
          return reply.code(400).send(HARNESS_DISABLED);
        }
        harnessVolumeSize = row.volumeSize ?? undefined;
      }
      if (fields.storageMode === 'shared') {
        // #92 — the registry lookup replaces the pre-#92 unconditional stub,
        // same code + message (D5: no wire churn). The agent PVC is still
        // provisioned unconditionally below (ADR-010: the agent volume is
        // HOME; a shared volume is additive — `agents.volume_name` stays
        // NOT NULL).
        const sharedVolumeName = fields.sharedVolumeName;
        const registered =
          sharedVolumeName !== null &&
          sharedRegistry !== undefined &&
          (await sharedRegistry.getSharedVolume(sharedVolumeName)) !== undefined;
        if (!registered) {
          return reply.code(400).send(SHARED_VOLUME_NOT_REGISTERED(sharedVolumeName ?? ''));
        }
        // #214 — the row's PVC must still exist: a claim deleted out-of-band
        // (e.g. an admin cleanup) left the row dangling and surfaced only as
        // a start-time gateway 502. Same lookup the registration route
        // performs (`AgentVolumes.getPvc`); fail-closed on lookup error —
        // never create an agent bound to storage whose existence is unknown.
        // Binding and the attachability labels stay deliberately unchecked
        // (ADR-010: the admin's promise; the gateway's start-time admission
        // owns the labels) and there is no polling: a claim deleted after
        // this answer still surfaces the start-time 502, which this check
        // only narrows to the milliseconds a create takes.
        let pvcExists: boolean;
        try {
          pvcExists = (await volumes.getPvc(sharedVolumeName)).exists;
        } catch (err) {
          req.log.error(
            { pvc: sharedVolumeName, err },
            'agent create: shared volume PVC lookup failed',
          );
          return reply.code(500).send(agentError('internal', 'internal error'));
        }
        if (!pvcExists) {
          return reply.code(400).send(SHARED_VOLUME_PVC_MISSING);
        }
      }
      let id = randomUUID();
      let volumeName = agentVolumeName(id);
      // #139: admins are exempt from the per-user cap (ADR-011 amendment,
      // "admins may do everything"); the namespace storage quota still
      // bounds everyone. cap === 0 disables the cap entirely.
      // #94 — the cap's source is the DB `quotas` singleton; the env loader
      // stays the seed/fallback for a DB-free app (no quotas store wired).
      // A failed read is a 500 (fail-closed), never an uncapped create. The
      // read sits INSIDE the non-admin branch (review r1 low): an exempt
      // admin create pays no DB round-trip and cannot 500 on a DB hiccup.
      const caller = callerFromRequest(req, adminGroup);
      let cap = 0;
      if (!caller.admin) {
        cap =
          quotas === undefined
            ? limits.maxAgentsPerUser
            : (await quotas.getQuotas()).maxAgentsPerUser;
      }
      let agent: Agent;
      // #80: `sandbox_name` is a generated, unique column derived from the
      // id (agentSandboxName — D1); a collision is astronomically rare
      // (a 13-hex-char UUID prefix) and caught at INSERT, before any PVC
      // exists. One retry with a freshly regenerated id covers it; a
      // second collision in a row is treated as a server fault.
      for (let attempt = 0; ; attempt += 1) {
        const createInput = {
          id,
          name: fields.name,
          description: fields.description,
          ownerSub: req.user.sub,
          harness: fields.harness,
          storageMode: fields.storageMode,
          volumeName,
          sharedVolumeName: fields.sharedVolumeName,
        };
        try {
          // #92 r1 M6: shared-mode creates go through the registry-locking
          // method (FOR SHARE held to COMMIT), so a concurrent admin volume
          // delete cannot land between the route's pre-check and the insert;
          // private-mode creates keep the plain path.
          agent =
            cap > 0
              ? await store.createAgentWithinLimit(createInput, cap)
              : fields.sharedVolumeName !== null
                ? await store.createAgentWithSharedVolume(createInput)
                : await store.createAgent(createInput);
          break;
        } catch (err) {
          if (err instanceof AgentSandboxNameTakenError) {
            if (attempt > 0) {
              req.log.error('agent create: sandbox name collided twice in a row');
              return reply.code(500).send(agentError('internal', 'internal error'));
            }
            id = randomUUID();
            volumeName = agentVolumeName(id);
            continue;
          }
          if (err instanceof AgentLimitReachedError) {
            req.log.info({ limit: err.limit }, 'agent create: per-user cap reached');
            return reply.code(409).send(AGENT_LIMIT_REACHED(err.limit));
          }
          if (err instanceof AgentNameTakenError) {
            return reply.code(409).send(AGENT_NAME_TAKEN);
          }
          // #92 r1 M6: the registry row vanished between the pre-check and
          // the insert — the same answer the pre-check gives, so the wire
          // code stays shared_volume_not_registered (D5: no new vocabulary).
          if (err instanceof SharedVolumeRegistryMissingError) {
            req.log.info(
              { pvc: err.pvcName },
              'agent create: shared volume deregistered mid-create',
            );
            return reply.code(400).send(SHARED_VOLUME_NOT_REGISTERED(err.pvcName));
          }
          if (err instanceof AgentOwnerUnknownError) {
            req.log.warn('agent create: session user has no users row');
            return reply
              .code(401)
              .send(agentError('unauthenticated', 'session user is unknown; sign in again'));
          }
          throw err;
        }
      }

      try {
        await volumes.provision({ agentId: id, volumeName, size: harnessVolumeSize });
      } catch (err) {
        // #139: a quota rejection is expected capacity exhaustion, not an
        // operational fault — log at warn, not error.
        const quota = err instanceof AgentVolumeError && err.code === 'quota_exceeded';
        req.log[quota ? 'warn' : 'error'](
          {
            agentId: id,
            volumeName,
            code: codeOf(err),
            httpStatus: statusOf(err),
            diagnostic: diagnosticOf(err),
          },
          'agent volume provisioning failed',
        );
        // #79 round-1 quality/security L1, boundary F3: a 409 on create
        // means the API server already answered that the name exists —
        // nothing was created by this request, so a rollback DELETE
        // would either 403/404 pointlessly or, in the UUID-collision
        // case, delete a PVC this request did not create. Skip it only
        // for that one case; every other provision failure still rolls
        // back (a create that merely timed out may have succeeded
        // server-side, and bind_* failures mean a real PVC was created).
        // #139: a quota rejection is likewise skipped — the ResourceQuota
        // admission check rejected the object before it was created, so
        // there is nothing to roll back either.
        const skipRollbackRemove =
          (err instanceof AgentVolumeError &&
            err.code === 'create_failed' &&
            err.httpStatus === 409) ||
          quota;
        if (!skipRollbackRemove) {
          await volumes
            .remove(volumeName)
            .catch((e) =>
              req.log.error(
                { agentId: id, code: codeOf(e), diagnostic: diagnosticOf(e) },
                'agent volume rollback failed',
              ),
            );
        }
        await store
          .deleteAgent(id, req.user.sub)
          .catch((e) => req.log.error({ agentId: id, err: e }, 'agent row rollback failed'));
        if (quota) {
          return reply.code(507).send(STORAGE_QUOTA_EXCEEDED);
        }
        return reply
          .code(502)
          .send(agentError('volume_provision_failed', 'the agent volume could not be provisioned'));
      }
      // #80 D3: create answers `off` with no gateway call — the sandbox
      // is created lazily on the first start.
      auditWrite(req, AUDIT_EVENTS.agentCreate, { agentId: agent.id, harness: agent.harness });
      return reply.code(201).send(await namedDetail(req, users, agent, 'owner', [], 'off'));
    },
  );

  // 3. Get by id — owner / admin / shared
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const {
        status,
        state: lifecycle,
        errorCode,
        channelState,
      } = await lifecycleOfOrDegraded(req.log, runtime, lookup.agent.id);
      // #201 — one presence read for the detail view; a failed read omits
      // the field and keeps the 200 (the list route's degradation
      // pattern). The three-state wire contract: object = live presence,
      // `null` = polled, nothing fresh; absent = the layer is unwired or
      // the read failed.
      let presence: AgentPresence | null | undefined;
      if (presencePollMs !== undefined && presencePollMs > 0) {
        try {
          presence = resolvePresence(
            await store.getAgentStatus(lookup.agent.id),
            status,
            new Date(),
            3 * presencePollMs,
          );
        } catch (err) {
          req.log.warn(
            { agentId: lookup.agent.id, err },
            'agent detail: presence read failed; omitting presence',
          );
        }
      }
      // #606 — when the /apps proxy is disabled the list never offers
      // an app path: the feature is off for everyone, so no button.
      // #113 — the "Open app" path is SERVER-owned: one catalog read here
      // (the detail route only) feeds the exposure decision, and `null` means
      // no web UI. #366 — an offering agent's recorded interface is the
      // authority, so it needs no catalog read; an old-way agent keeps the
      // catalog row's declaration. The other five `toAgentDetail` sites
      // (create, PATCH, start, stop, recreate) deliberately omit the field:
      // the SPA reads `view.agent` from this route, never from a lifecycle
      // response. `appPath` is decoration: a failed catalog read omits the
      // button (null), never the page — this route also carries the
      // terminal/share/lifecycle controls.
      let catalogRow: HarnessCatalogEntry | undefined;
      if (harnessStore !== undefined && lookup.agent.offering === undefined) {
        try {
          catalogRow = await harnessStore.getHarness(lookup.agent.harness);
        } catch (err) {
          req.log.warn(
            { agentId: lookup.agent.id, err },
            'agent detail: harness read failed; omitting appPath',
          );
        }
      }
      const appsEnabledForDetail = deps.appProxy?.enabled;
      const hasExposureForDetail = agentExposure(lookup.agent, catalogRow) !== undefined;
      const detailAppPath =
        appsEnabledForDetail === false
          ? null
          : hasExposureForDetail
            ? appPathFor(lookup.agent.id)
            : null;
      return reply.code(200).send({
        ...(await namedDetail(
          req,
          users,
          lookup.agent,
          lookup.role,
          lookup.shares,
          status,
          lifecycle,
          errorCode,
        )),
        // #508 — the resettable chat-channel phase from the same lifecycle
        // read (allow-listed; absent/null = no phase recorded).
        channelState,
        appPath: detailAppPath,
        ...(presence !== undefined ? { presence } : {}),
      });
    },
  );

  // 3b. Username lookup — owner / admin only (#135). Exact match, no listing:
  // this must never become a user directory (issue scope + 2026-10-27
  // decision). The agent lookup runs FIRST so a stranger's answer is the
  // same 404 agent_not_found for every username and for a missing agent.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/user-lookup',
    {
      errorHandler: agentRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // Every lookup answer is per-caller and transient: no shared cache may
      // keep a mapping past a login or a remove/add.
      reply.header('cache-control', 'no-store');
      const v = parseUsernameLookupQuery(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      // Empty after trim is a non-match, not a malformed request (spec).
      if (v.value === '') {
        return reply.code(404).send(USER_NOT_FOUND);
      }
      if (users === undefined) {
        return reply.code(503).send(USER_LOOKUP_UNAVAILABLE);
      }
      const matches = await users.findByUsername(v.value);
      const [match] = matches;
      if (match === undefined || matches.length !== 1) {
        // 0 and >1 are indistinguishable on purpose (recorded assumption).
        return reply.code(404).send(USER_NOT_FOUND);
      }
      return reply.code(200).send({ sub: match.sub, username: match.username });
    },
  );

  // 4. Effective network policy — owner / admin / shared (read-only report;
  //    no gateway call: what the console WOULD compose + provenance).
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/effective-policy',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const config = await deps.store.getConfig(lookup.agent.id);
      try {
        // #91 site 1 — the live ceiling (TTL provider over the admin-saved
        // row); a cold provider failure is a sanitized 502 below, never a
        // report composed against an unknown ceiling.
        const ceiling = await resolveCeiling(networkCeiling, networkGlobalAllow);
        // #354 — the catalog row decides the platform rule/drop.
        const row =
          harnessStore === undefined
            ? undefined
            : await harnessStore.getHarness(lookup.agent.harness);
        const composed = composeEffectiveNetworkPolicy({
          harness: lookup.agent.harness,
          agentHosts: config.allowedHosts,
          // #111: the stored approved rows (the console's copy of what the
          // gateway approved) — the report's provenance matches the
          // composed policy (#111 contract).
          approvedRules: await store.listApprovedNetworkRules(lookup.agent.id),
          // #92: the attached shared providers' declared hosts — the
          // composer's fourth source, provenance 'shared-provider' (D4). A
          // failed read is the try's sanitized 502 (the approvedRules
          // read's existing mapping).
          sharedHosts:
            sharedRegistry === undefined
              ? []
              : (await sharedRegistry.listAttachedSharedProviders(lookup.agent.id)).flatMap(
                  (provider) => provider.hosts,
                ),
          // #177 — the relayed credentials' declared hosts, source
          // 'credential': provenance + allowed/blockedByAdmin only, never
          // a composed rule (the composer's rule-emission condition
          // excludes it). A failed read is this try's sanitized 502, like
          // the sharedHosts read.
          credentialHosts:
            listCredentialHosts === undefined ? [] : await listCredentialHosts(lookup.agent.id),
          // #514 — the push endpoint named by the stored save-point remote,
          // with source 'memory-remote' provenance and its own binaries.
          pushHosts: await (async (): Promise<Array<{ host: string; port: number }>> => {
            const remote = await memoryRemote?.get(lookup.agent.id);
            const endpoint =
              remote?.url === null || remote?.url === undefined
                ? undefined
                : memoryRemotePushEndpoint(remote.url);
            return endpoint === undefined ? [] : [endpoint];
          })(),
          globalAllow: ceiling.globalAllow,
          globalBlock: ceiling.globalBlock,
          // #354 — platform console-channel rule for a chat-declared
          // harness; every non-platform console-host source is dropped.
          sessionChannel:
            sessionChannel === undefined
              ? undefined
              : {
                  publicOrigin: sessionChannel.publicOrigin,
                  chatDeclared: row !== undefined && isChatCatalogDeclared(row),
                },
          // #171: a stored row the composer cannot represent is dropped
          // with a warn (agent + host) instead of failing the report.
          onDroppedRule: (drop) =>
            req.log.warn(
              {
                agentId: lookup.agent.id,
                host: drop.host,
                port: drop.port,
                reason: drop.reason,
              },
              'agent effective-policy: network rule dropped',
            ),
        });
        return reply.code(200).send({
          ...composed,
          apply: NETWORK_POLICY_APPLY,
          // #91 — the provenance the pure composer cannot know: 'database'
          // when the admin policy is in effect, 'env' for the deployment
          // default. #93's admin-origin labels read this.
          network: { ...composed.network, globalAllowSource: ceiling.source },
        });
      } catch (err) {
        // A stored wildcard host (a pre-#86 row) is a sanitized 502, cause
        // logged — never the composition error in the body.
        req.log.error(
          { agentId: lookup.agent.id, err },
          'agent effective-policy: composition failed',
        );
        return reply.code(502).send(AGENT_RUNTIME_FAILED);
      }
    },
  );

  // 5. Update — owner / admin only
  app.patch<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseUpdateAgentBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      try {
        // #133 — the write is owner-scoped: the loaded row's ownerSub rides
        // the UPDATE's WHERE, so a row whose ownership changed after the
        // authorization read answers the same 404 as a vanished row.
        const agent = await store.updateAgent(req.params.id, v.value, lookup.agent.ownerSub);
        if (agent === undefined) {
          return reply.code(404).send(AGENT_NOT_FOUND);
        }
        const {
          status,
          state: lifecycle,
          errorCode,
        } = await lifecycleOfOrDegraded(req.log, runtime, agent.id);
        auditWrite(req, AUDIT_EVENTS.agentUpdate, {
          agentId: agent.id,
          fields: Object.keys(v.value),
        });
        return reply
          .code(200)
          .send(
            await namedDetail(
              req,
              users,
              agent,
              lookup.role,
              lookup.shares,
              status,
              lifecycle,
              errorCode,
            ),
          );
      } catch (err) {
        if (err instanceof AgentNameTakenError) {
          return reply.code(409).send(AGENT_NAME_TAKEN);
        }
        throw err;
      }
    },
  );
  // 6. Get config — owner / admin / shared (read is operable-adjacent, not management)
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/config',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const config = await store.getConfig(req.params.id);
      return reply.code(200).send(config);
    },
  );

  // 7. Replace config — owner / admin only. Authorization precedes validation
  // (ADR-011 amendment); the global Origin/Sec-Fetch-Site gate covers PUT.
  // #86 builds on the shipped semantics (hosts-only writes do not bump
  // `configVersion`, agent-config-store.ts CONFIG_CHANGED); the live apply
  // is the addition, ordered fail-closed:
  //   1. a `*.` wildcard host is rejected before composing as 400
  //      invalid_host with nothing written (the parser accepts `*.domain`
  //      but the sandbox policy cannot represent it); the compose itself
  //      runs in a try — a throw there is a server-side bug answered 502;
  //   2. `store.replaceConfig` (shipped, unchanged);
  //   3. a `running` sandbox gets `runtime.applyNetworkPolicy` (the same
  //      composed value — same hosts); success → `markConfigApplied` (the
  //      derived `restartRequired` flips false). Failure → log the cause,
  //      `bumpConfigVersion` (restartRequired true — the honest "a config
  //      change is pending" signal; hosts-only writes don't bump, so
  //      without this a failed live apply would leave restartRequired false
  //      while the sandbox runs old rules — a silent drift), then
  //      sendRuntimeError (502);
  //   4. a non-`running` status (off/stopped/starting/stopping/error)
  //      skips the live apply. A hosts change under a non-running status
  //      bumps `configVersion` so `restartRequired` stays true — the
  //      honest pending signal: a stopped sandbox is RESUMED by
  //      `start()` without recomposing (it keeps its create-time policy
  //      until a recreate), while an absent sandbox's next
  //      `createSandbox` composes the hosts and clears the flag via
  //      `markConfigApplied` (the bump is harmless there). A PUT landing
  //      while the sandbox is `starting` may miss the window; the next
  //      recreate picks it up (no live data on setPolicy during startup
  //      — S11 covers ready sandboxes only);
  //   5. the response body stays the shipped `AgentConfig` — no new field.
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/config',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseUpdateConfigBody(req.body, sessionChannel?.publicOrigin);
      if (!v.ok) {
        if (v.secretKeys !== undefined) {
          // One info line: keys only, never values (invariant 3).
          req.log.info(
            { agentId: req.params.id, keys: v.secretKeys },
            'agent config PUT: credential-shaped env entries rejected',
          );
        }
        return reply.code(400).send(v.body);
      }
      // Step 1a — a `*.` wildcard is representable to #85's parser (which
      // accepts `*.domain`) but unrepresentable in the sandbox policy —
      // the composer throws on it (S11 Q1 probes 4/5: a wildcard never
      // matches through the supervisor DNS-mapping path on 0.1.5).
      // Prechecked here so the client gets the accurate 400 at the
      // validation boundary, with nothing written, instead of a 502.
      if (v.value.allowedHosts.some((h) => h.trim().toLowerCase().startsWith('*.'))) {
        // #85's parser message advertises `*.domain` (which it accepts);
        // #86's composer rejects wildcards for the sandbox policy, so
        // this rejection needs its own accurate wording — never the
        // "or *.domain pattern" text that promises what it refuses.
        return reply
          .code(400)
          .send(
            agentError(
              'invalid_host',
              'allowedHosts entries in a sandbox network policy must be exact hostnames; *.domain wildcards are not supported',
            ),
          );
      }
      // Step 1b — compose BEFORE persisting (fail-closed at the validation
      // boundary). The wildcard case above is the only client error from
      // the composer; anything else it throws is a server-side bug.
      // #193 (G1) — the composition and the live apply live in
      // `agents/recompose.ts`, shared with the approved-rule revoke route.
      // This PUT keeps its ordering contract: compose (fresh ceiling,
      // approved rows, shared hosts — the replace-the-whole-policy
      // contract) → `replaceConfig` → `apply` (whose #179 D2-variant-b
      // drift loop re-composes through the same expression).
      // #179 — the whole read→compose→write→apply→stamp span holds the
      // per-agent lock (same rationale as the DELETE handler): two
      // overlapping PUTs can no longer interleave their compose/apply
      // halves, and the last writer's live apply matches the last
      // writer's row. Authorization already ran above (ADR-011 order
      // preserved); the in-lock re-check is the same existence liveness
      // check as DELETE's, NOT an auth re-run.
      try {
        return await withAgentLock(req.params.id, lockWaitMs, async () => {
          // Mandatory in-lock re-check (#179): the loadAgentForUser read
          // above may predate a concurrent operation's commit — re-verify
          // the row before composing/writing/applying (the pre-write
          // replaceConfig 404 below stays as the second net). The fresh
          // row (fix round 1, boundary L1) carries the current generation
          // for the stamp below and the status projection.
          const fresh = await store.getAgentWithShares(req.params.id);
          if (fresh === undefined) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          let composed: ComposedPolicy;
          try {
            composed = await recompose.compose(req.log, 'agent config PUT', fresh.agent, {
              allowedHosts: v.value.allowedHosts,
            });
          } catch (err) {
            // A ceiling invariant, a stored row predating #86, an over-limit
            // rule set — server-side states, never a client error: log the
            // cause (CWE-209: the fixed reply body never carries it) and
            // answer the fixed 502.
            req.log.error(
              { agentId: req.params.id, err },
              'agent config PUT: network policy composition failed',
            );
            return reply.code(502).send(AGENT_RUNTIME_FAILED);
          }
          // Read the pre-write row BEFORE replaceConfig. A fresh row (no
          // prior config) reads as the empty config, so a first hosts write
          // reports hostsChanged — but its insert leg already lands at
          // config_version 1 over applied 0 (restartRequired true), which IS
          // the honest pending signal; bumping again would double-count the
          // first PUT. The update leg is scoped by ROW EXISTENCE, not the
          // version (`before.updatedAt !== null`): EMPTY_CONFIG's updatedAt
          // is null while every real row carries the table's
          // `updated_at NOT NULL DEFAULT now()` — including the schema-
          // default v0 row `markAgentConfigApplied` inserts (a create→start
          // →stop leaves a real, applied row at config_version 0), which the
          // version gate would wrongly exclude.
          const before = await store.getConfig(req.params.id);
          // TOCTOU note: this config write is still keyed by id only (#133
          // scoped the PATCH/DELETE/shares writes, not this one); the stamp
          // gate below re-reads the row immediately before the write — the
          // cheap first-line guard — and the conditional write (issue #169)
          // stamps only the version this request wrote, closing the residual
          // window.
          const config = await store.replaceConfig(req.params.id, v.value);
          if (config === undefined) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          // Step 3 — the live apply, only for a running sandbox. A gateway
          // failure comes back as `apply-failed` (logged once inside
          // `apply`, never thrown); bump the version so `restartRequired`
          // stays the honest "pending" signal, then answer 502. The #179
          // D2-variant-b drift loop runs inside `apply` with the same
          // semantics the deleted local loop had (bounded at 2 re-applies,
          // re-composing through this same expression).
          const outcome = await recompose.apply(req.log, 'agent config PUT', fresh.agent, composed);
          if (outcome.kind === 'apply-failed') {
            await store.bumpConfigVersion(req.params.id).catch((bumpErr) => {
              req.log.error(
                { agentId: req.params.id, err: bumpErr },
                'agent config PUT: bumpConfigVersion after a failed live apply failed',
              );
            });
            // #263 — the stored write landed, the live half did not: one line
            // after the compensating bump and before the 502 (ADR-015
            // amendment 2026-11-27). Count only, never the hosts array.
            auditWrite(req, AUDIT_EVENTS.agentConfig, {
              agentId: req.params.id,
              allowedHosts: config.allowedHosts.length,
              outcome: 'live-apply-failed',
            });
            return sendRuntimeError(req, reply, outcome.error);
          }
          // #275 — exactly one `agent.config` line for the committed write,
          // never before it: the applied branch's re-read/stamp and the
          // response read run inside this one guard (the pending bump keeps
          // its own log-and-continue and cannot throw). A throw in the guard
          // emits the line with the committed host count already in hand
          // (`replaceConfig`'s RETURNING) and rethrows — the caller's answer
          // stays today's 500 — while the success path emits after the
          // guard, so no path can write the line twice.
          let current: AgentConfig;
          try {
            if (outcome.kind === 'applied') {
              // Success: stamp the config applied ONLY when the write left
              // nothing pending. #179 fix round 1 (boundary M3): the gate
              // re-reads the config row IMMEDIATELY before the stamp (#171's
              // re-check-before-write pattern, network-requests.ts) — the
              // replaceConfig snapshot above predates the live apply and the
              // drift loop (which add up to two extra apply RPCs to this
              // span). The re-read is the cheap first-line guard; #169's
              // conditional write closes the residual window: the stamp is a
              // compare-and-set on the version this request wrote
              // (replaceConfig's RETURNING), so a `config_version` bump
              // landing between the re-read and the stamp is refused —
              // nothing written, no compensating bump, `restartRequired`
              // stays true. The bumper that made the window real —
              // `PUT /api/agents/:id/shared-providers` — now joins this
              // lock (#342 r1); withAgentLock is per-process
              // (agent-lock.ts:106, the chart ships one replica), so the
              // CAS — not the lock — keeps the marker honest against any
              // out-of-process or future lockless bumper.
              const freshConfig = await store.getConfig(req.params.id);
              if (freshConfig.restartRequired === false) {
                const outcome = await store.markConfigApplied(
                  fresh.agent.id,
                  fresh.agent.generation,
                  config.configVersion,
                );
                if (outcome !== undefined && !outcome.applied) {
                  req.log.warn(
                    { agentId: req.params.id, composedVersion: config.configVersion },
                    'agent config PUT: applied marker skipped — the config version moved after the re-read; restartRequired stays true',
                  );
                }
              }
            } else {
              // The live apply did not happen (off/starting/stopping/error).
              // Order-insensitive hosts compare (the store canonicalizes to the
              // same sorted array): when the hosts did not change the stored row
              // already matches the sandbox's create-time policy and nothing is
              // pending. When they DID change, the honest pending signal must
              // fire: a stopped sandbox is RESUMED by `start()` via
              // `startSandbox`, NOT recreated, so it keeps its create-time
              // policy until a recreate — and `projectAgentStatus` maps phase
              // `stopped` to `'off'`, the same bucket as an absent sandbox (for
              // which the next start's `createSandbox` DOES compose the new
              // hosts and clears the flag via `markConfigApplied`, so the bump
              // is harmless there). A fresh row's first write is excluded (its
              // insert leg is version 1 over applied 0 — already pending).
              // Hosts-only writes do not bump on their own (CONFIG_CHANGED), so
              // without this a stopped sandbox would run old rules behind
              // `restartRequired: false` — a silent drift.
              // Sets, not arrays: a duplicated input would otherwise report a
              // change the store's de-dup will not record (the parser already
              // de-duplicates, so this mirrors its canonical shape). Both
              // sides are already normalized (lowercase) by the parser.
              const beforeSet = new Set(before.allowedHosts);
              const nextSet = new Set(v.value.allowedHosts);
              const hostsChanged =
                beforeSet.size !== nextSet.size || [...nextSet].some((h) => !beforeSet.has(h));
              if (hostsChanged && before.updatedAt !== null) {
                if (outcome.status === 'error') {
                  // The degraded-projection (gateway unreachable) and errored
                  // cases keep their own warning: the sandbox state is unknown.
                  req.log.warn(
                    { agentId: req.params.id },
                    'agent config PUT: status error (degraded projection or errored sandbox); marking the config change pending',
                  );
                } else {
                  req.log.warn(
                    { agentId: req.params.id, status: outcome.status },
                    'agent config PUT: hosts changed without a live apply (sandbox not running); marking the config change pending',
                  );
                }
                await store.bumpConfigVersion(req.params.id).catch((bumpErr) => {
                  req.log.error(
                    { agentId: req.params.id, err: bumpErr },
                    'agent config PUT: bumpConfigVersion after a non-running hosts change failed',
                  );
                });
              }
            }
            // Step 4/5 — not running (or the apply succeeded): the shipped body.
            current = await store.getConfig(req.params.id);
          } catch (err) {
            auditWrite(req, AUDIT_EVENTS.agentConfig, {
              agentId: req.params.id,
              allowedHosts: config.allowedHosts.length,
            });
            throw err;
          }
          auditWrite(req, AUDIT_EVENTS.agentConfig, {
            agentId: req.params.id,
            allowedHosts: current.allowedHosts.length,
          });
          return reply.code(200).send(current);
        });
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );

  // 8. Delete — owner / admin only
  app.delete<{ Params: { id: string }; Querystring: unknown }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      // #236 — the DELETE's one deadline, taken BEFORE the authz/DB reads
      // and the lock wait: those legs are inside the Route budget too.
      const deleteDeadlineMs = now() + deleteBudget.totalMs;
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseDeleteData(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      // #179 — the whole remove→credential-teardown→volume→row→revocation
      // span holds the per-agent lock, so it cannot interleave a config PUT
      // or a credential/approval operation on the same agent. Lifecycle no
      // longer takes it (#372): the reconciler's lease is the lifecycle
      // serialization, and a DELETE vs an already-claimed step is the
      // ADR-018 residual (the discard narrows the window). Authorization
      // already ran above (ADR-011 order preserved); the in-lock re-check
      // below is an existence liveness check, NOT an auth re-run (a
      // mid-request ownership change is refused by the owner-scoped row
      // write itself, #133).
      try {
        return await withAgentLock(req.params.id, lockWaitMs, async () => {
          // Mandatory in-lock re-check (#179) — unchanged.
          if ((await store.getAgentWithShares(req.params.id)) === undefined) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          // #143 — the kept-volume bound, checked BEFORE anything is
          // destroyed: inside the lock, after the existence re-check, before
          // the provider-name read / runtime.remove / credential teardown /
          // volume patch. Refusal is a 409 with no Kubernetes, no gateway and
          // no row write; a failed quotas or count read fails closed through
          // agentRouteErrorHandler (500) with nothing touched. The count
          // excludes the agent's OWN PVC: a retry after a later step failed
          // must not be refused by the ledger row its own failed attempt
          // wrote (that retry's insert is a no-op and the delete raises the
          // owner's count by nothing); a first attempt has no such row.
          if (!v.value) {
            const caller = callerFromRequest(req, adminGroup);
            const exempt = caller.admin && lookup.agent.ownerSub === caller.sub;
            if (!exempt) {
              const limit =
                quotas === undefined
                  ? limits.maxKeptVolumesPerUser
                  : (await quotas.getQuotas()).maxKeptVolumesPerUser;
              if (limit > 0) {
                const kept = await store.countKeptVolumes(
                  lookup.agent.ownerSub,
                  lookup.agent.volumeName,
                );
                if (kept >= limit) {
                  req.log.info(
                    { agentId: req.params.id, ownerSub: lookup.agent.ownerSub, limit },
                    'agent delete refused: the kept-volume bound is reached',
                  );
                  return reply.code(409).send(KEPT_VOLUME_LIMIT_REACHED(limit));
                }
              }
            }
          }
          // #224 — load the provider names BEFORE runtime.remove: this span
          // deletes the row, and the ON DELETE CASCADE (006-agent-config.sql:31)
          // would take the names with it. A rejected read propagates to
          // agentRouteErrorHandler (500) with nothing touched — fail closed,
          // the DB-failure convention.
          const credentialProviderNames =
            (await listCredentialProviderNames?.(req.params.id)) ?? [];
          // #372 — from the sandbox removal through the 204 the agent's
          // runtime row is cleared (after `remove` succeeds) so the
          // reconciler stops touching the agent; a later step's failure
          // restores it (observed `off`, desired as before). The refusals
          // above run before the remove and need no restore.
          let priorLifecycle: LifecycleState | undefined;
          let lifecycleDiscarded = false;
          let deleteCompleted = false;
          try {
            // D10: the sandbox is removed before the volume step — a sandbox
            // still referencing the volume would otherwise race the PVC
            // delete.
            try {
              await runtime.remove(lookup.agent);
            } catch (err) {
              // #224 — the attempt reached the runtime; stamp, then answer the
              // fixed body (now including the DELETE-scoped 409).
              await stampUpdatedAt(req, req.params.id);
              return sendRuntimeError(req, reply, err, true);
            }
            // #372 — clear the lifecycle row so the next reconcile tick no
            // longer schedules this agent. The prior state comes from the
            // discard's own RETURNING; absent = no restore needed.
            priorLifecycle = await runtime.discardLifecycleState(req.params.id);
            lifecycleDiscarded = priorLifecycle !== undefined;
            // #176 — release every relayed credential's gateway state BEFORE the
            // volume and the row: the row step cascades `agent_credentials`
            // (006-agent-config.sql:31), so a provider left now would be an
            // orphan holding the user's secret, invisible to the console
            // (invariants 3/6, ADR-012). #236 bounds the loop with the
            // request's one deadline: a row is ADMITTED only while the
            // remaining budget funds both of its gateway calls (provider →
            // profile via #235's helper, each `allowMissing` so a retry
            // converges) and still leaves the volume step its own reserve.
            // A refusal makes NEITHER call, keeps the row, the volume and
            // every credential row (already-released rows are no-ops on
            // retry), and answers the same fixed 502 — fail-closed, never a
            // mid-RPC cancel (requestId/outcome semantics). Released for BOTH
            // `deleteData` values: a credential is not storage. The refusal
            // logs ids and codes only (invariant 3): `providerName` is a
            // non-secret identifier.
            if (credentials !== undefined) {
              for (const providerName of credentialProviderNames) {
                const remainingMs = deleteDeadlineMs - now();
                if (!canFundCredentialTeardown(remainingMs, deleteBudget.callBoundMs)) {
                  await stampUpdatedAt(req, req.params.id);
                  req.log.warn(
                    {
                      agentId: req.params.id,
                      providerName,
                      reason: 'budget_exhausted',
                      budgetMs: deleteBudget.totalMs,
                      remainingMs,
                    },
                    'agent delete failed: the credential teardown ran out of the request budget',
                  );
                  return reply.code(502).send(CREDENTIAL_TEARDOWN_FAILED);
                }
                const failures = await teardownCredentialProvider(
                  credentials.gateway,
                  providerName,
                );
                if (failures.length > 0) {
                  await stampUpdatedAt(req, req.params.id);
                  for (const failure of failures) {
                    req.log.error(
                      {
                        agentId: req.params.id,
                        providerName,
                        step: failure.step,
                        code: failure.code,
                      },
                      AGENT_DELETE_TEARDOWN_MESSAGES[failure.step],
                    );
                  }
                  return reply.code(502).send(CREDENTIAL_TEARDOWN_FAILED);
                }
              }
              if (credentialProviderNames.length > 0) {
                req.log.info(
                  {
                    agentId: req.params.id,
                    credentialProviders: credentialProviderNames.length,
                  },
                  'agent delete: credential providers released',
                );
              }
            }
            const volumeName = lookup.agent.volumeName;
            // #92: a registered shared PVC is NEVER deleted or relabeled here —
            // it is other agents' storage too; only the agent's own `volume_name`
            // is touched (ADR-010 delete lifecycle). Pinned by a test in
            // agent-routes.test.ts.
            try {
              if (v.value) {
                await volumes.remove(volumeName);
              } else {
                await volumes.orphan(volumeName);
                req.log.info(
                  { agentId: req.params.id, volumeName },
                  'agent deleted with deleteData=false: volume kept and labeled orphaned',
                );
              }
            } catch (err) {
              await stampUpdatedAt(req, req.params.id);
              req.log.error(
                {
                  agentId: req.params.id,
                  volumeName,
                  code: codeOf(err),
                  httpStatus: statusOf(err),
                  diagnostic: diagnosticOf(err),
                },
                'agent volume delete failed',
              );
              return reply
                .code(502)
                .send(
                  agentError(
                    'volume_delete_failed',
                    'the agent volume could not be released; the agent was not deleted',
                  ),
                );
            }
            // #143 — K8s-first: the PVC is already orphan-labelled; record it
            // before the row delete. A ledger failure is a 500 with the agent
            // row intact and the PATCH idempotent, so a retried delete
            // converges (ON CONFLICT DO NOTHING). `store.deleteAgent` never
            // touches the ledger (no FK).
            if (!v.value) {
              try {
                await store.recordKeptVolume({
                  pvcName: volumeName,
                  ownerSub: lookup.agent.ownerSub,
                  agentId: lookup.agent.id,
                  agentName: lookup.agent.name,
                });
              } catch (err) {
                await stampUpdatedAt(req, req.params.id);
                req.log.error(
                  { agentId: req.params.id, pvcName: volumeName, code: codeOf(err) },
                  'agent delete failed: the kept-volume ledger row could not be written',
                );
                throw err; // → agentRouteErrorHandler: 500 `internal`, no leak
              }
            }
            // #133 — the row DELETE is owner-scoped: the pre-lock row's ownerSub
            // rides the WHERE, so a row whose ownership changed after the
            // authorization read (or vanished) answers the same 404.
            const deleted = await store.deleteAgent(req.params.id, lookup.agent.ownerSub);
            if (!deleted) {
              return reply.code(404).send(AGENT_NOT_FOUND);
            }
            // #183 — the row is gone; drop the agent's pending-network-request
            // count entry so no later sweep resurrects a count for a deleted
            // agent (mirrors the two decide handlers' invalidate calls).
            pendingNetworkRequestCounts?.invalidate(req.params.id);
            // #150 — the row is gone, so `decideAgentAccess` refuses every
            // principal: closing before the response means every attached socket
            // of this agent is cut inside the request (never throws; a failed
            // re-check logs one warn and leaves them — overview.md § Terminal
            // frame protocol).
            await revocation?.redecide(req.params.id);
            // #224/#176 — the names themselves were released above; the count
            // still proves the provider-name load ran for this delete.
            auditWrite(req, AUDIT_EVENTS.agentDelete, {
              agentId: req.params.id,
              deleteData: v.value,
              credentialProviders: credentialProviderNames.length,
            });
            deleteCompleted = true; // set just before the 204: only a
            // fully-committed delete keeps the runtime row discarded.
            return reply.code(204).send();
          } finally {
            if (lifecycleDiscarded && !deleteCompleted) {
              try {
                await runtime.restoreLifecycleState(priorLifecycle as LifecycleState);
              } catch (err) {
                req.log.warn(
                  { agentId: req.params.id, err },
                  'agent delete: lifecycle state restore failed',
                );
              }
            }
          }
        });
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          // #224 — the attempt reached the lock; stamp best-effort.
          await stampUpdatedAt(req, req.params.id);
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );

  // 9. Replace shares — owner / admin only
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/shares',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseReplaceSharesBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      try {
        // #133 — owner-scoped: the loaded row's ownerSub gates the share
        // DELETE and INSERT in one statement; a mismatch is the
        // AgentNotFoundError mapped to the 404 below.
        const shares = await store.replaceShares(
          req.params.id,
          v.value,
          req.user.sub,
          lookup.agent.ownerSub,
        );
        // #150 — every attached socket the new list no longer authorizes is
        // re-decided against a fresh row and closed with 4403 before this
        // response; a re-check failure logs one warn and leaves them
        // (fail-open, overview.md § Terminal frame protocol).
        await revocation?.redecide(req.params.id);
        auditWrite(req, AUDIT_EVENTS.agentShares, {
          agentId: req.params.id,
          userShares: shares.filter((s) => s.principalType === 'user').length,
          groupShares: shares.filter((s) => s.principalType === 'group').length,
        });
        // #135 — the sharing tab's `onSaved` replaces `agent.shares` from
        // this response; without names a tab switch would show subs until a
        // reload. Same one-batch helper, user principals only.
        const names = await loadDisplayNames(
          req.log,
          users,
          shares.filter((s) => s.principalType === 'user').map((s) => s.principal),
        );
        return reply.code(200).send({ shares: sharesWithNames(shares, names) });
      } catch (err) {
        if (err instanceof AgentNotFoundError) {
          return reply.code(404).send(AGENT_NOT_FOUND);
        }
        throw err;
      }
    },
  );

  // 10. Start — owner / admin / shared (Q4-A: requireOwner: false)
  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/start',
    // #184 — per-route sub-keyed bucket (per-user sub via keyGenerator).
    {
      errorHandler: agentRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #369 r2 — a manual start of an offering agent whose setup is
      // incomplete is refused before the cap, the PVC heal or the runtime:
      // the harness cannot run without its credentials. The missing entries
      // are names/kinds only (never a value); a recoverable typed start error
      // does not block the retry (a start is how it is retried), and the
      // provisioning/auto-start paths call the runtime directly, so their
      // semantics are unchanged.
      if (inspectSetup !== undefined) {
        const blocking = blockingSetupEntries(await inspectSetup(lookup.agent));
        if (blocking.length > 0) {
          req.log.info(
            { agentId: lookup.agent.id, missing: blocking.length },
            'agent start: setup incomplete',
          );
          return reply.code(409).send({ ...SETUP_INCOMPLETE, missing: blocking });
        }
      }
      // #94/#372 — the max-running cap, checked against the AGENT OWNER's
      // durable projection before the intent write (the route never calls
      // the gateway). `checkRunningCap` throws on a failed read (→ 500 via
      // the handler): fail-closed, never an uncapped start.
      if (quotas !== undefined) {
        const refusal = await checkRunningCap({
          agent: lookup.agent,
          caller: callerFromRequest(req, adminGroup),
          quotas,
          store,
          runtime,
        });
        if (refusal !== undefined) {
          req.log.info(
            { agentId: lookup.agent.id, ownerSub: lookup.agent.ownerSub },
            'agent start: running cap reached',
          );
          return reply.code(409).send(refusal);
        }
      }
      // #180 — heal a create cut between the row commit and the PVC
      // provision BEFORE the intent write (after the cap block: a capped
      // refusal must stay zero-volume). The ensure runs outside any lock, so
      // a concurrent DELETE can remove the volume between the ensure's
      // getPvc and its provision POST: the result is one orphan attachable
      // PVC with no agent row — it counts against the storage quota and no
      // sweep op exists to reclaim it. Accepted residual, the same class the
      // create path accepted (review-180-boundary-r1).
      const replied = await ensureAgentPvc(req, reply, lookup.agent);
      if (replied) return reply; // the ensure already answered (500/502/507)
      // #372 — write the intent and answer with the durable projection; the
      // reconciler converges the sandbox (ADR-018, bound: 0 ms). A row that
      // vanished between the auth read and the intent write answers 404.
      const status = await runtime.requestStart(lookup.agent, {
        type: 'user',
        sub: req.user.sub,
      });
      if (status === undefined) {
        return reply.code(404).send(AGENT_NOT_FOUND);
      }
      // #368 r3 — confirmation-only clear, one conditional UPDATE: it never
      // removes a typed skill failure, including one written concurrently
      // with this start. Only the channel's confirmation clears those.
      if (lookup.agent.offering !== undefined) {
        await store.clearOfferingStartError(lookup.agent.id).catch((err) => {
          req.log.warn({ agentId: lookup.agent.id, err }, 'agent start: start-error clear failed');
        });
      }
      // #224 — the attempt stamp, on the success path only now (there is no
      // synchronous attempt left to fail).
      await stampUpdatedAt(req, req.params.id);
      // #179 fix round 1 (boundary L4): answer the body from a post-write
      // re-read (a concurrent recreate may have bumped the generation),
      // falling back to the pre-write row only if the read fails.
      const detail =
        (await store.getAgentWithShares(req.params.id).catch((err) => {
          req.log.warn(
            { agentId: req.params.id, err },
            'agent start: post-write re-read failed; answering from the pre-write row',
          );
          return undefined;
        })) ?? lookup;
      // Until the `agent_skill_installs` row exists for the current
      // generation a start answers `starting`, never `running`; the same
      // holds while a typed skill failure is recorded.
      const pendingSkills = await skillsPending(detail.agent);
      const skillFailure =
        detail.agent.offeringStartError === 'skill_install_failed' ||
        detail.agent.offeringStartError === 'skill_install_unsupported';
      const reportedStatus =
        (pendingSkills || skillFailure) && status === 'running' ? 'starting' : status;
      auditWrite(req, AUDIT_EVENTS.agentStart, { agentId: req.params.id, status });
      // #369 r6 — readiness may have become true while a host is connected;
      // the callee requires a live executable channel and never fails the
      // start.
      await onStarted?.(detail.agent);
      return reply
        .code(200)
        .send(
          await namedDetail(
            req,
            users,
            detail.agent,
            lookup.role,
            detail.shares,
            reportedStatus,
            await lifecycleExtrasOf(runtime, req.params.id),
          ),
        );
    },
  );

  // 11. Stop — owner / admin / shared (Q4-A: requireOwner: false)
  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/stop',
    // #184 — per-route sub-keyed bucket (per-user sub via keyGenerator).
    {
      errorHandler: agentRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #372 — write the intent (desired stopped) and answer with the
      // durable projection; the reconciler stops the sandbox.
      const status = await runtime.requestStop(lookup.agent, {
        type: 'user',
        sub: req.user.sub,
      });
      if (status === undefined) {
        return reply.code(404).send(AGENT_NOT_FOUND);
      }
      // #224 — the attempt stamp, as start above.
      await stampUpdatedAt(req, req.params.id);
      // #179 fix round 1 (boundary L4): a post-write re-read, as start above
      // (the pre-write row may trail the generation).
      const detail =
        (await store.getAgentWithShares(req.params.id).catch((err) => {
          req.log.warn(
            { agentId: req.params.id, err },
            'agent stop: post-write re-read failed; answering from the pre-write row',
          );
          return undefined;
        })) ?? lookup;
      auditWrite(req, AUDIT_EVENTS.agentStop, { agentId: req.params.id, status });
      return reply
        .code(200)
        .send(
          await namedDetail(
            req,
            users,
            detail.agent,
            lookup.role,
            detail.shares,
            status,
            await lifecycleExtrasOf(runtime, req.params.id),
          ),
        );
    },
  );

  // 11b. Keep-running — owner / admin only (#374, D12). The owner switch
  // that suspends the idle stop up to the admin cap: `minutes = 0` off, a
  // positive value clamped to `quotas.maxKeepRunningMinutes`; a 0 cap
  // forbids the switch outright (403). Shared users are refused by
  // `requireOwner`; a stranger gets the usual 404. Registered only when the
  // quotas dep is present (the #94 route convention; production always
  // wires it).
  if (quotas !== undefined) {
    const quotasStore = quotas;
    app.put<{ Params: { id: string }; Body: unknown }>(
      '/api/agents/:id/keep-running',
      // #374 fix r1 — the same 10/60 s sub-keyed bucket as the lifecycle
      // siblings (#184): the switch is an intent write, not a read.
      {
        errorHandler: agentRouteErrorHandler,
        config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      },
      async (req, reply) => {
        const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
        if (!lookup.ok) {
          return reply.code(lookup.status).send(lookup.body);
        }
        const v = parseKeepRunningBody(req.body);
        if (!v.ok) {
          return reply.code(400).send(v.body);
        }
        const quotasRow = await quotasStore.getQuotas();
        const cap = quotasRow.maxKeepRunningMinutes;
        if (v.value.minutes > 0 && cap === 0) {
          return reply.code(403).send(KEEP_RUNNING_FORBIDDEN);
        }
        const effective = v.value.minutes > 0 ? Math.min(v.value.minutes, cap) : 0;
        const keepRunningUntil = await runtime.requestKeepRunning(lookup.agent, effective);
        if (keepRunningUntil === undefined) {
          return reply.code(404).send(AGENT_NOT_FOUND);
        }
        auditWrite(req, AUDIT_EVENTS.agentKeepRunning, {
          agentId: lookup.agent.id,
          minutes: effective,
          enabled: effective > 0,
        });
        const body: KeepRunningResponse = { keepRunningUntil, maxKeepRunningMinutes: cap };
        return reply.code(200).send(body);
      },
    );
  }

  // 12. Recreate — owner / admin / shared (Q4-A: requireOwner: false). The
  // route bumps the agent's generation atomically with the running intent
  // (the sandbox name is stable, Q1-B; the generation only changes the
  // create requestId) and the reconciler runs the delete-then-create step
  // (#372, ADR-018 D6); a row deleted concurrently answers 404 at the
  // intent write. #94 (review r1 M2): a recreate ends in a sandbox create
  // just like start, so the same running-cap check guards it — without it a
  // stopped agent's recreate is a cap bypass (start refuses, recreate runs).
  // The already-`running`/`starting` short-circuit inside `checkRunningCap`
  // keeps the legitimate running-agent recreate (the "restart to apply"
  // flow) unchanged: it occupies no new slot.
  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/recreate',
    // #184 — per-route sub-keyed bucket (per-user sub via keyGenerator).
    {
      errorHandler: agentRouteErrorHandler,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (quotas !== undefined) {
        const refusal = await checkRunningCap({
          agent: lookup.agent,
          caller: callerFromRequest(req, adminGroup),
          quotas,
          store,
          runtime,
        });
        if (refusal !== undefined) {
          req.log.info(
            { agentId: lookup.agent.id, ownerSub: lookup.agent.ownerSub },
            'agent recreate: running cap reached',
          );
          return reply.code(409).send(refusal);
        }
      }
      // #180 — the same heal as start above (after the cap block; the
      // start site's comment carries the shared out-of-lock race note).
      const replied = await ensureAgentPvc(req, reply, lookup.agent);
      if (replied) return reply; // the ensure already answered
      // #372 — the generation bump commits atomically with
      // `desired_state='running'` and a baseline one generation behind, so
      // the reconciler's step is a delete-then-create at the bumped
      // generation (ADR-018 D6). One audit line for the committed intent;
      // the reconciler emits none.
      const result = await runtime.requestRecreate(lookup.agent, {
        type: 'user',
        sub: req.user.sub,
      });
      if (result === undefined) {
        return reply.code(404).send(AGENT_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.agentRecreate, {
        agentId: req.params.id,
        generation: result.agent.generation,
        status: result.status,
      });
      return reply
        .code(200)
        .send(
          await namedDetail(
            req,
            users,
            result.agent,
            lookup.role,
            lookup.shares,
            result.status,
            await lifecycleExtrasOf(runtime, req.params.id),
          ),
        );
    },
  );

  // 13. Terminal ticket — owner or shared (requireOwner: false, ADR-011 #78
  // amendment); a non-owner administrator is refused as content access
  // (#581, ADR-011 amendment 2026-12-09). Authorization happens before
  // anything agent-dependent (D2): a stranger or malformed id never reaches
  // the runtime status call. The body is ignored (the SPA sends `{}`).
  app.post<{ Params: { id: string } }>(
    '/api/agents/:id/term/ticket',
    // #184 — per-route sub-keyed bucket (per-user sub via keyGenerator);
    // 30/min: mint is cheap but a flood would grow the shared ticket table
    // (each mint also purges expired rows).
    {
      errorHandler: agentRouteErrorHandler,
      // #105 — the body is ignored, but it must still be a JSON object (or
      // absent; Fastify validates an absent body as null, and the SPA sends
      // {}). This is the backend's ONLY route body schema — it is not a new
      // convention for the hand-parsed bodies elsewhere. With the app-level
      // Ajv `removeAdditional: false` (app.ts), an extra key is a 400
      // invalid_body, not silently stripped.
      schema: { body: { type: ['object', 'null'], additionalProperties: false } },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #581 — a non-owner administrator operates and reads metadata, never
      // content; the terminal is content (a shell in the sandbox).
      if (contentDeniedFor(lookup.role)) {
        return reply.code(403).send(ADMIN_METADATA_ONLY);
      }
      if (tickets === undefined) {
        return reply.code(503).send(agentError('auth_unavailable', 'ticket issuance unavailable'));
      }
      let status: AgentStatus;
      try {
        status = await runtime.statusOf(lookup.agent);
      } catch (err) {
        req.log.warn(
          { agentId: lookup.agent.id, err },
          'agent term ticket: status projection failed',
        );
        return reply.code(502).send(AGENT_RUNTIME_FAILED);
      }
      if (status !== 'running') {
        return reply.code(409).send(AGENT_NOT_RUNNING);
      }
      const principal = callerFromRequest(req, adminGroup);
      let issued: { ticket: string; expiresAt: number };
      try {
        issued = await tickets.issue({
          kind: 'agent',
          agentId: lookup.agent.id,
          principal: { sub: principal.sub, groups: [...principal.groups], admin: principal.admin },
        });
      } catch (err) {
        // #101 — a store outage is a transient auth dependency failure, not an
        // internal bug. The surrounding agentRouteErrorHandler would map an
        // unknown error to 500 `internal`, which misdescribes it and is not a
        // documented code. Log once: `err` may name the row's hash at most —
        // never the ticket (invariant 4), never the request target.
        req.log.error({ agentId: lookup.agent.id, err }, 'term ticket: store write failed');
        return reply.code(503).send(agentError('auth_unavailable', 'ticket issuance unavailable'));
      }
      const response: TermTicketResponse = {
        ticket: issued.ticket,
        expiresAt: new Date(issued.expiresAt).toISOString(),
      };
      return reply.code(200).send(response);
    },
  );

  // 14. Shared-volume list — any session (invariant 4 is the global gate;
  //     the `GET /api/harnesses` precedent): the create modal's storage
  //     picker reads the registry's summary projection only (no createdBy/
  //     createdAt). Unwired store → 503 `shared_registry_unavailable`.
  app.get('/api/shared-volumes', { errorHandler: agentRouteErrorHandler }, async (_req, reply) => {
    if (sharedRegistry === undefined) {
      return reply.code(503).send(SHARED_REGISTRY_UNAVAILABLE);
    }
    const rows: SharedVolumeSummary[] = await sharedRegistry.listSharedVolumesForUser();
    return reply.code(200).send(rows);
  });

  // 15. One agent's shared providers — owner / admin / shared (read is
  //     config-adjacent: `requireOwner: false`, the config-read matrix).
  //     `available` is registry ∧ harness-compatible ∧ not-attached (the
  //     store's SQL). Unwired store → 503.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/shared-providers',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (sharedRegistry === undefined) {
        return reply.code(503).send(SHARED_REGISTRY_UNAVAILABLE);
      }
      return reply.code(200).send(await readSharedProviders(sharedRegistry, lookup.agent));
    },
  );

  // 16. Replace one agent's shared providers — owner / admin only
  //     (`requireOwner: true`); authorization precedes validation (the
  //     PUT-config discipline). The validate→replace→audit→bump span holds
  //     the per-agent lock (the config PUT shape), so two replace-sets
  //     cannot interleave their transactions; a lock-wait timeout answers
  //     409 `agent_busy`. A credential create on the same agent serializes
  //     against it too (#235). The replace-set write is one transaction;
  //     the config version ALWAYS bumps after a successful write (the
  //     #172 discipline: a provider reference is a launch-composition
  //     input — providers attach at create/recreate, never live, exactly
  //     like the credential-routes.ts bump). The response body equals a
  //     fresh GET so the UI re-renders from it. Log line: agentId + count
  //     only — names/count, never a payload (invariant 3).
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/shared-providers',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (sharedRegistry === undefined) {
        return reply.code(503).send(SHARED_REGISTRY_UNAVAILABLE);
      }
      const v = parseReplaceSharedProvidersBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      // #342 r1 — the whole validate→replace→audit→bump span holds the
      // per-agent lock (the config PUT shape): two replace-sets that each
      // look collision-free against the PRE-write state must not both pass
      // the guard and then interleave their DELETE-then-INSERT transactions
      // (each deletes zero rows, both insert, and the agent ends up with two
      // colliding providers). The credential create joins the same lock
      // (#235), so its row/shared-provider guard and this write serialize
      // too. Authorization ran above; the in-lock re-check is an existence
      // liveness check, NOT an auth re-run (the #179 discipline).
      try {
        return await withAgentLock(lookup.agent.id, lockWaitMs, async () => {
          if ((await store.getAgentWithShares(lookup.agent.id)) === undefined) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          try {
            await checkSharedProviderAttach(
              {
                sharedRegistry,
                harnessStore,
                platformProviders,
                providerEnvVars,
                listCredentialEnvVars,
                store,
                sessionChannel,
                githubReserved,
                caller: {
                  sub: req.user.sub,
                  groups: req.user.groups ?? [],
                  admin: lookup.role === 'admin',
                },
                logError: (obj, message) => req.log.error(obj, message),
              },
              lookup.agent,
              v.value.providerNames,
            );
          } catch (err) {
            if (err instanceof SharedProviderAttachRefusal) {
              return reply.code(err.status).send(err.body);
            }
            throw err;
          }
          try {
            await sharedRegistry.replaceAgentSharedProviders(
              lookup.agent.id,
              v.value.providerNames,
            );
          } catch (err) {
            // The RESTRICT-FK race: a provider deleted between the validation
            // above and this write — the same 400 as the pre-check (D5).
            if (err instanceof SharedProviderMissingError) {
              return reply.code(400).send(SHARED_PROVIDER_NOT_REGISTERED);
            }
            throw err;
          }
          // #275 — the line follows the commit and precedes every remaining
          // step: the bump below can fail (the caller's 500 is unchanged),
          // but the committed replace is already recorded. Count only, never
          // the names (invariant 3). Exactly once: the refusal paths above
          // return before this line.
          auditWrite(req, AUDIT_EVENTS.agentSharedProviders, {
            agentId: lookup.agent.id,
            count: v.value.providerNames.length,
          });
          // ALWAYS bump (the #172 discipline): `restartRequired` becomes true
          // (derived config_version > applied_config_version); a fresh row's
          // insert leg lands at v1 over applied 0 — already pending, no
          // double-count (the PUT-config comment above).
          await store.bumpConfigVersion(lookup.agent.id);
          return reply.code(200).send(await readSharedProviders(sharedRegistry, lookup.agent));
        });
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );

  // 17. Approved network rules — the read (#193) and the owner/admin revoke
  //     that recomposes + live-applies through G1. Registered LAST (after
  //     the shared-providers PUT) per the extraction contract; `lockWaitMs`
  //     is the resolved bound the revoke's own `withAgentLock` span uses.
  registerApprovedRuleRoutes(app, { store, loadAgentForUser, recompose, lockWaitMs });

  // #143 — the three kept-volume routes (owner list/purge, admin list).
  // Registered last like the approved-rule module; `volumes` is the same
  // instance the delete uses, so purge is one PVC by name through the guard.
  registerKeptVolumeRoutes(app, { store, volumes, adminGroup });
}
