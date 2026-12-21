// Agent authorization helper (#78). Every agent route (now and later: 8.4,
// 8.5, M9) resolves the agent and the caller's role through
// `loadAgentForUser(req, id, { requireOwner })` before it reads the request
// body, and sends `lookup.body` with `lookup.status` unchanged on a
// not-ok result. See the behavior table in docs/architecture/api.md §
// Roles and the ADR-011 amendment
// (docs/architecture/adrs/ADR-011-users-ownership-sharing-admin.md).
import type { Agent, AgentRole, AgentShare } from '@agents-jukebox/shared';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { isAdmin } from '../auth/session.js';
import { type AgentPrincipal, type AgentWithShares, resolveAgentAccess } from '../db/index.js';
import type { AgentStore } from './store.js';

export interface AgentErrorBody {
  error: { code: string; message: string };
}

export function agentError(code: string, message: string): AgentErrorBody {
  return { error: { code, message } };
}

// #185 — the one 4xx body of the agent / network-request / approved-rule /
// kept-volume / admin route families (credentials keeps its own
// field-naming message). Extracted from five byte-identical copies.
export const INVALID_BODY: AgentErrorBody = agentError(
  'invalid_body',
  'request body must be a JSON object within the size limit',
);

// #355 — the one 429 body of the route families that install a per-route
// limiter: the plugin's thrown plain object (statusCode 429 + an `error`
// key) is answered with this through the family's error handler
// (`agentRouteErrorHandler`, `sessionRouteErrorHandler`). Moved here from
// agents/routes.ts so the two handlers cannot drift.
export const RATE_LIMIT_BODY: AgentErrorBody = agentError(
  'rate_limited',
  'too many requests; retry later',
);

// #355 — the session API's administrator boundary: an admin who is not the
// agent's owner sees metadata (the session list) and nothing else.
export const ADMIN_METADATA_ONLY: AgentErrorBody = agentError(
  'admin_metadata_only',
  'administrators can see session metadata only',
);

/** #581 — the content boundary's one spelling. A non-owner administrator is
 *  metadata-only (#355), so every surface that exposes an agent's content —
 *  the session API, the `/term` terminal and the `/apps` proxied UI — refuses
 *  role `admin`. Operating routes (start/stop/recreate, config, credentials,
 *  network decisions) keep `requireOwner: false`. */
export function contentDeniedFor(role: AgentRole): boolean {
  return role === 'admin';
}

/** #185 — the one route error handler: 4xx → the family's `invalidBody`,
 *  everything else → logged with the cause and answered as the fixed
 *  `internal` body (never the message).
 *
 *  Deliberately NOT the agents' whole handler: the rate limiter's thrown
 *  plain object (statusCode 429 + an `error` key, app.ts:196-210) must be
 *  answered with `rate_limited`, so `agentRouteErrorHandler` recognizes it
 *  first and delegates only the 4xx/500 tail here (#184).
 *
 *  Lives here, next to `agentError`, because every handler module already
 *  imports its error vocabulary from this file — and because it is outside
 *  `agents/routes.ts`, the modules `routes.ts` registers can import it
 *  without the circular import their old twins warned about. */
export function routeErrorHandlerFor(
  label: string,
  invalidBody: AgentErrorBody,
): (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => void {
  return (err, req, reply) => {
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      reply.code(err.statusCode).send(invalidBody);
      return;
    }
    req.log.error({ err }, `${label} route failed`);
    reply.code(500).send(agentError('internal', 'internal error'));
  };
}

// One constant body for "no such agent" and "not yours": a stranger can't
// tell the two apart (ADR-011 amendment, #78).
export const AGENT_NOT_FOUND: AgentErrorBody = agentError('agent_not_found', 'agent not found');
// #354 — the console's own host is the session channel's endpoint: provider
// substitution is endpoint-scoped (S18), so ANY non-platform rule admitting
// it would hand the channel bearer to every binary. Every write boundary
// refuses it with this one code and message.
export const CONSOLE_HOST_RESERVED_MESSAGE =
  "the console's own host is reserved for the session channel; it cannot be added to an agent, an approved rule or a shared provider";
export const CONSOLE_HOST_RESERVED: AgentErrorBody = agentError(
  'console_host_reserved',
  CONSOLE_HOST_RESERVED_MESSAGE,
);
export const AGENT_OWNER_REQUIRED: AgentErrorBody = agentError(
  'agent_owner_required',
  'only the agent owner or an administrator can do this',
);
// #135 — ONE body for "no such username" and "more than one account uses
// it": the caller cannot distinguish the two (recorded assumption), and the
// message names both remedies without confirming either.
export const USER_NOT_FOUND: AgentErrorBody = agentError(
  'user_not_found',
  'no unique account matches this username; the person may not have signed in yet, or more than one account uses this username',
);
// #135 — the users directory is not wired (DB-free app) or the read failed:
// distinct from a 404 so the UI can tell the caller to enter the sub.
export const USER_LOOKUP_UNAVAILABLE: AgentErrorBody = agentError(
  'user_lookup_unavailable',
  'user lookup is unavailable; enter the Keycloak sub instead',
);
// #374 — the admin cap is 0: the keep-running switch is forbidden.
export const KEEP_RUNNING_FORBIDDEN: AgentErrorBody = agentError(
  'keep_running_forbidden',
  'an administrator has forbidden the keep-running switch',
);
// One constant body for both name-collision sites (create, rename): #78.
export const AGENT_NAME_TAKEN: AgentErrorBody = agentError(
  'agent_name_taken',
  'an agent with this name already exists',
);
// #139: per-user cap (409, the caller can resolve it by deleting an agent)
// and namespace storage quota (507, the caller cannot fix it alone).
export const AGENT_LIMIT_REACHED = (limit: number): AgentErrorBody =>
  agentError(
    'agent_limit_reached',
    `you already own the maximum of ${limit} agents; delete one to create another`,
  );
// #94 — the max-running cap (409, its own code per the plan's error-code
// discipline: `quota_exceeded` stays PVC-ResourceQuota-only and
// `agent_limit_reached` stays the count cap). Counts the AGENT OWNER's live
// running agents, so a shared user's start is refused the same way — hence
// "the agent owner", not "you" — and the remedy is stopping an agent.
export const RUNNING_LIMIT_REACHED = (limit: number): AgentErrorBody =>
  agentError(
    'running_limit_reached',
    `the agent owner has the maximum of ${limit} agents running; stop one to start another`,
  );
// #369 r2 — a manual start of an offering agent whose setup is incomplete
// (409): the missing entries ride the body as names/kinds only, never a
// value. A recoverable typed start failure and a recorded network opening do
// not block a retry (the page and the gate agree on that list).
export const SETUP_INCOMPLETE: AgentErrorBody = agentError(
  'setup_incomplete',
  'the agent setup is incomplete; finish the missing entries before starting it',
);
// #143 — the kept-volume bound: 409, owner-scoped, self-resolvable by
// purging a kept volume or deleting this agent's data. Owner wording mirrors
// RUNNING_LIMIT_REACHED: an admin deleting someone else's agent is refused
// against the OWNER's bound.
export const KEPT_VOLUME_LIMIT_REACHED = (limit: number): AgentErrorBody =>
  agentError(
    'kept_volume_limit_reached',
    `the agent owner already keeps the maximum of ${limit} volumes; purge a kept volume or delete this agent's data instead`,
  );

// Purge: one body for "not yours", "unknown" and "malformed" — the
// agent_not_found convention (:24).
export const KEPT_VOLUME_NOT_FOUND: AgentErrorBody = agentError(
  'kept_volume_not_found',
  'kept volume not found',
);

// Deliberately NOT `volume_delete_failed`: that code's message says "the
// agent was not deleted", which is false here (api.md keeps one meaning per
// code).
export const KEPT_VOLUME_DELETE_FAILED: AgentErrorBody = agentError(
  'kept_volume_delete_failed',
  'the kept volume could not be deleted; it is still listed',
);
// #90 — the create-path mirror of the admin's `enabled` curation (invariant
// 8: the UI hides a disabled harness AND the backend refuses it). Existing
// agents on a disabled harness still start; only new creates are refused.
export const HARNESS_DISABLED: AgentErrorBody = agentError(
  'harness_disabled',
  'this harness is disabled by an administrator',
);
export const STORAGE_QUOTA_EXCEEDED: AgentErrorBody = agentError(
  'storage_quota_exceeded',
  'the platform storage quota is full; ask an administrator',
);
// #80 — agent runtime lifecycle error bodies (AgentRuntimeError.code).
export const AGENT_BUSY: AgentErrorBody = agentError(
  'agent_busy',
  'an operation for this agent has not finished or its outcome is unresolved; retrying will not help until it resolves',
);
export const SANDBOX_NAME_CONFLICT: AgentErrorBody = agentError(
  'sandbox_name_conflict',
  'the agent sandbox name is owned by another resource',
);
export const AGENT_RUNTIME_FAILED: AgentErrorBody = agentError(
  'agent_runtime_failed',
  'the agent runtime operation failed',
);
export const AGENT_RUNTIME_TIMEOUT: AgentErrorBody = agentError(
  'agent_runtime_timeout',
  'the agent runtime operation timed out',
);
// #334 — the gateway refused a sandbox create because a relayed
// credential's env key is also supplied by the agent harness's platform
// provider. Fixed remedy copy (create-legs only); the gateway's own text
// (which names the credential/profile ids) rides err.cause into the
// request log only (invariant 3/CWE-209).
export const CREDENTIAL_ENV_VAR_CONFLICT: AgentErrorBody = agentError(
  'credential_env_var_conflict',
  'a credential uses an environment variable that the platform provider also provides; delete and recreate the credential with a different variable name',
);
// #80 round-1 fix: D10/blueprint §3 wiring calls for "… the agent was not
// deleted" on DELETE's 502/504 specifically (the row and volume are kept,
// so the caller can retry) — the shared bodies above are generic across
// start/stop/recreate/delete and never said so. Mirrors the
// `volume_delete_failed` body's own "the agent was not deleted" phrasing
// a few lines below in `routes.ts`.
export const AGENT_RUNTIME_FAILED_ON_DELETE: AgentErrorBody = agentError(
  'agent_runtime_failed',
  'the agent runtime operation failed; the agent was not deleted',
);
export const AGENT_RUNTIME_TIMEOUT_ON_DELETE: AgentErrorBody = agentError(
  'agent_runtime_timeout',
  'the agent runtime operation timed out; the agent was not deleted',
);
// #224 — DELETE-only: the sandbox-removal admission reached the mutating-RPC
// deadline, so whether the sandbox is gone is unknown. Says "not deleted" like
// its 502/504 siblings and names the correct remedy (a blind retry cannot be
// trusted — observe first); the gateway's own text rides `err.cause` into the
// request log only (CWE-209).
export const AGENT_LIFECYCLE_OUTCOME_UNKNOWN: AgentErrorBody = agentError(
  'lifecycle_outcome_unknown',
  'the agent was not deleted: the sandbox removal reached its deadline and its outcome is uncertain; reload the agent before retrying',
);
export const AGENT_ENV_INVALID: AgentErrorBody = agentError(
  'agent_env_invalid',
  'the agent environment could not be composed',
);
// #81 — terminal ticket mint: the agent is authorized but not running.
export const AGENT_NOT_RUNNING: AgentErrorBody = agentError(
  'agent_not_running',
  'the agent is not running; start it first',
);
// #111 — pending network-request review: not-found (unknown/malformed
// chunk id or vanished sandbox — one body, the ADR-011 rule), the
// non-admin ceiling refusal (403), the stale review token (409) and the
// gateway-unavailable 502.
export const NETWORK_REQUEST_NOT_FOUND: AgentErrorBody = agentError(
  'network_request_not_found',
  'pending network request not found',
);
export const NETWORK_REQUEST_BLOCKED_BY_POLICY: AgentErrorBody = agentError(
  'network_request_blocked_by_policy',
  "this host is blocked by the administrator's network policy",
);
export const NETWORK_REQUEST_STALE: AgentErrorBody = agentError(
  'network_request_stale',
  'the request changed since it was loaded; reload and review again',
);
// #111 round-1 fix (host poisoning): an endpoint host the #86 composer
// refuses — an IP literal, a `*.wildcard`, an endpoint without a host
// name, anything `normalizeAgentHost` rejects — cannot be approved by ANY
// caller (admins included): the row would break every composition path
// for the agent until someone revoked it (the #193 hard delete is
// incident response, not a substitute for refusing here — a bad row must
// never land). 400 — the caller asked the console to store something it
// cannot represent; not a policy verdict. The copy states the real
// constraint: no ceiling value makes such a host representable, so it
// must not send the user to an administrator.
export const NETWORK_REQUEST_UNSUPPORTED_HOST: AgentErrorBody = agentError(
  'network_request_unsupported_host',
  'this request cannot be approved: its host cannot be represented in a network policy (a network policy needs a hostname, not an IP address, a wildcard or an unnamed endpoint)',
);
// #178 — a proposal carrying fields the console cannot represent in a
// composed policy is refused: the verdict is an ALLOWLIST of the
// composer's emitted shape (client.ts composeNetworkPolicies doc) —
// non-empty allowedIps (replaces the SSRF internal-IP check — S11 probe
// 9), enforcement ≠ ENFORCE, except `UNSPECIFIED` on a `protocol ''`
// endpoint (the L4 plain host:port draft shape — #249; unset is
// log-and-allow only where L7 is inspected — S11 probe 10), tls
// ≠ UNSPECIFIED, an access preset, L7 rules, a non-empty protocol, and
// ANY other populated proto field outside that shape (credential binding,
// SigV4 signing, the uninspected-credential escape hatch, deny rules, L7
// path/query controls, …). Approving one would record a row that
// breaks every composition path until it is revoked (#193's hard delete
// is the incident-response remedy, never the first line) and merge a live
// rule the console cannot model. Refused for
// EVERY caller, admins included, BEFORE the decision RPC — the same
// every-caller shape as the unsupported-host refusal above. 400: the
// caller asked the console to store something it cannot represent. Field
// NAMES are derived from the gateway's proto fields, not caller input —
// echoing them is safe (invariant 3).
export const NETWORK_REQUEST_UNAPPROVED_FIELD = (fields: readonly string[]): AgentErrorBody =>
  agentError(
    'network_request_unapproved_field',
    `this request cannot be approved: the proposal carries ${fields.join(', ')}, which the console cannot represent in a network policy`,
  );
// #171 — the approval budget: the composed policy's `MAX_RULES` budget is
// a capacity invariant, not an authorization grant, so the refusal binds
// every caller, admins included (the ceiling bypass is an authorization
// grant; an over-budget approval would brick the very agent it approves
// for — the effective-policy report, the PUT live apply and every
// recreate would 502). 409 — a state conflict with the same "you already
// own the maximum" semantics as `AGENT_LIMIT_REACHED`; a distinct code
// per the plan's error-code discipline. The copy states the real
// constraint (the composed policy's 512-rule budget) and the remedy the
// caller can act on (removing typed allowed hosts makes room).
export const NETWORK_REQUEST_RULE_BUDGET_EXCEEDED: AgentErrorBody = agentError(
  'network_request_rule_budget_exceeded',
  'this request cannot be approved: the composed network policy would exceed its 512-rule budget; removing allowed hosts on the configuration makes room',
);
export const NETWORK_REQUESTS_UNAVAILABLE: AgentErrorBody = agentError(
  'network_requests_unavailable',
  'pending network requests are unavailable',
);
// #193 — the approved-rule revoke's input bound: an endpoint is an exact
// hostname plus a port 1–65535 (the only shape `recordApprovedNetworkRule`
// stores and the composer can represent). The fixed copy names the
// constraint and never echoes the submitted values (invariant 3).
export const APPROVED_RULE_INVALID: AgentErrorBody = agentError(
  'invalid_approved_rule',
  'an approved network rule is identified by an exact hostname and a port between 1 and 65535',
);

// #92 — the shared registries (10.3). The create path keeps the pre-#92 code
// `shared_volume_not_registered` (D5: no wire churn) — it now means "not in
// the registry" instead of "always".
export const SHARED_VOLUME_NOT_REGISTERED = (name: string): AgentErrorBody =>
  agentError(
    'shared_volume_not_registered',
    `shared volume ${name} is not registered by an administrator`,
  );
// #214 — the create path verifies a registered shared volume's claim still
// exists (after the registry-row check passes). Same code + message the
// registration route answers; a failed lookup is the route's fail-closed
// 500, never this body.
export const SHARED_VOLUME_PVC_MISSING: AgentErrorBody = agentError(
  'shared_volume_pvc_missing',
  'no PersistentVolumeClaim with this name exists in the sandbox namespace',
);
export const SHARED_PROVIDER_NOT_REGISTERED: AgentErrorBody = agentError(
  'shared_provider_not_registered',
  'this shared provider is not registered by an administrator',
);
export const SHARED_PROVIDER_HARNESS_MISMATCH: AgentErrorBody = agentError(
  'shared_provider_harness_mismatch',
  'this shared provider is not available for this agent\u2019s harness',
);
export const SHARED_REGISTRY_UNAVAILABLE: AgentErrorBody = agentError(
  'shared_registry_unavailable',
  'the shared registries are unavailable',
);
// #92 r1 M5 — the attachment PUT's rule-budget guard: the same capacity
// invariant the #171 approve guard enforces (the composer's MAX_RULES
// budget binds every caller), at the other surface that grows the composed
// allowlist. 409 — the caller can shrink the set (detach providers or
// remove typed hosts); a distinct code per the plan's error-code
// discipline (`quota_exceeded` stays PVC-ResourceQuota-only).
export const SHARED_PROVIDER_RULE_BUDGET_EXCEEDED: AgentErrorBody = agentError(
  'shared_provider_rule_budget_exceeded',
  'attaching this set would exceed the composed network policy\u2019s 512-rule budget; attach fewer shared providers or remove allowed hosts on the configuration',
);

export interface AgentCaller extends AgentPrincipal {
  admin: boolean;
}

export interface AgentAccessOptions {
  requireOwner: boolean;
}

export type AgentLookup =
  | { ok: true; agent: Agent; shares: AgentShare[]; role: AgentRole }
  | { ok: false; status: 403 | 404; body: AgentErrorBody };

/** Pure decision table (unit-tested in agent-access.test.ts). */
export function decideAgentAccess(
  found: AgentWithShares | undefined,
  caller: AgentCaller,
  opts: AgentAccessOptions,
): AgentLookup {
  if (found === undefined) {
    return { ok: false, status: 404, body: AGENT_NOT_FOUND };
  }
  const access = resolveAgentAccess(found.agent, found.shares, caller);
  const role: AgentRole | 'none' =
    access === 'owner' ? 'owner' : caller.admin ? 'admin' : access === 'shared' ? 'shared' : 'none';
  if (role === 'none') {
    return { ok: false, status: 404, body: AGENT_NOT_FOUND };
  }
  if (role === 'shared' && opts.requireOwner) {
    return { ok: false, status: 403, body: AGENT_OWNER_REQUIRED };
  }
  return { ok: true, agent: found.agent, shares: found.shares, role };
}

export function callerFromRequest(
  req: FastifyRequest,
  adminGroup: string | undefined,
): AgentCaller {
  return {
    sub: req.user.sub,
    groups: req.user.groups,
    admin: adminGroup !== undefined && isAdmin(req.user, { adminGroup }),
  };
}

export type LoadAgentForUser = (
  req: FastifyRequest,
  id: string,
  opts: AgentAccessOptions,
) => Promise<AgentLookup>;

export function createAgentAccess(deps: {
  store: AgentStore;
  adminGroup: string | undefined;
}): LoadAgentForUser {
  return async (req, id, opts) =>
    decideAgentAccess(
      await deps.store.getAgentWithShares(id),
      callerFromRequest(req, deps.adminGroup),
      opts,
    );
}
