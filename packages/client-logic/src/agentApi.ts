/**
 * Typed agent API routes (#82) plus form-error mapping. Wire types come
 * only from `@agents-jukebox/shared` — see `docs/architecture/api.md` for
 * the route contracts this mirrors.
 */
import {
  type AgentApprovedRule,
  type AgentApprovedRulesResponse,
  type AgentConfig,
  type AgentCredential,
  type AgentDetail,
  type AgentListResponse,
  type AgentPolicyReport,
  type AgentSetupResponse,
  type AgentShare,
  type AgentSharedProvidersResponse,
  adminKeptVolumesPath,
  adminQuotasPath,
  agentApprovedRuleRevokePath,
  agentApprovedRulesPath,
  agentFilesExportPath,
  agentFilesImportPath,
  agentGithubAccessRequestsPath,
  agentGithubGrantRemovePath,
  agentGithubGrantsPath,
  agentKeepRunningPath,
  agentMemoryRemotePath,
  agentMemoryRemotePushPath,
  agentNetworkRequestDecisionPath,
  agentNetworkRequestsPath,
  agentPolicyOverridePath,
  agentPolicyPath,
  agentSavePointRevertPath,
  agentSavePointsPath,
  agentSavePointTagPath,
  agentSharedProvidersPath,
  agentTermTicketPath,
  agentUserLookupPath,
  type CreateAgentRequest,
  type CreateCredentialRequest,
  type CreateGithubGrantRequest,
  type CreateGithubGrantResponse,
  type EffectivePolicy,
  type FromOfferingRequest,
  type GithubGrant,
  type GithubGrantsResponse,
  type GithubInstallationsResponse,
  type GithubPendingRequest,
  type GithubPendingRequestsResponse,
  githubInstallationsPath,
  type KeepRunningRequest,
  type KeepRunningResponse,
  type KeptVolumeListResponse,
  keptVolumePath,
  keptVolumesPath,
  type MemoryRemote,
  type MemoryRemoteInput,
  type NetworkRequestDecisionResponse,
  type NetworkRequestsResponse,
  type ProvisionAgentResponse,
  type PutPolicyOverrideResponse,
  type QuotasSettings,
  type QuotasUsage,
  quotasPath,
  type RejectNetworkRequestBody,
  type ReplaceSharedProvidersRequest,
  type ReplaceSharesResponse,
  type RevokeApprovedRuleResponse,
  type SavePoint,
  type SavePointList,
  SESSION_CHANNEL_UNAVAILABLE_CODE,
  type SharedVolumeSummary,
  type ShareGrantRequest,
  sharedVolumesPath,
  type TermTicketResponse,
  type UpdateAgentConfigRequest,
  type UpdateAgentRequest,
  type UpdateQuotasRequest,
  USER_LOOKUP_UNAVAILABLE_CODE,
  USER_NOT_FOUND_CODE,
  type UserLookupResponse,
} from '@agents-jukebox/shared';
import { ApiError, apiFetch, apiJson, jsonRequest } from './api';

// #195 — `owner` is the admin-only exact-sub filter; non-admins' value is
// ignored by the backend (the UI only renders the control for admins).
export function listAgents(owner?: string): Promise<AgentListResponse> {
  const query = owner === undefined ? '' : `?owner=${encodeURIComponent(owner)}`;
  return apiJson<AgentListResponse>(`/api/agents${query}`);
}

// #94 — the caller's quotas: the singleton's two limits plus this caller's
// own owned/running usage (the Agents header count and the admin section's
// initial values). Through `apiJson`, so a 401 still ends the SPA session.
export function getQuotas(): Promise<QuotasUsage> {
  return apiJson<QuotasUsage>(quotasPath());
}

// #94 — the admin write (the backend's `requireAdmin` is the gate; the
// Administration route guard only hides the form).
export function updateQuotas(req: UpdateQuotasRequest): Promise<QuotasSettings> {
  return apiJson<QuotasSettings>(adminQuotasPath(), jsonRequest('PUT', req));
}

export function getAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(`/api/agents/${encodeURIComponent(id)}`);
}

export function createAgent(req: CreateAgentRequest): Promise<AgentDetail> {
  return apiJson<AgentDetail>('/api/agents', jsonRequest('POST', req));
}

// #369 — the offering setup status (`GET /api/agents/:id/setup`): names and
// ids only, never a credential value. The setup page reads this and the
// agent detail (the connection declarations).
export function getAgentSetup(id: string): Promise<AgentSetupResponse> {
  return apiJson<AgentSetupResponse>(`/api/agents/${encodeURIComponent(id)}/setup`);
}

// #370 — provision from an offering document (YAML/JSON text). The
// idempotency key is generated once per confirmed creation in the modal and
// reused on a retry; a 422 carries the refused rule names on
// `ApiError.requirements`. A replay of the same key answers 200 with the same
// agent, which the modal treats as success.
export function createAgentFromOffering(req: FromOfferingRequest): Promise<ProvisionAgentResponse> {
  return apiJson<ProvisionAgentResponse>('/api/agents/from-offering', jsonRequest('POST', req));
}

export function updateAgent(id: string, req: UpdateAgentRequest): Promise<AgentDetail> {
  return apiJson<AgentDetail>(`/api/agents/${encodeURIComponent(id)}`, jsonRequest('PATCH', req));
}

export async function deleteAgent(id: string, deleteData: boolean): Promise<void> {
  await apiFetch(
    `/api/agents/${encodeURIComponent(id)}?deleteData=${deleteData ? 'true' : 'false'}`,
    {
      method: 'DELETE',
    },
  );
}

// #143 — kept volumes: the caller's own list (any session), the admin list
// across owners, and the by-name purge (owner or admin; the backend gate).
// Both lists are bounded by the backend (`?limit=`, default AGENTS_LIST_MAX)
// and carry `truncated: true` when more rows exist than fit (#251).
export function getKeptVolumes(): Promise<KeptVolumeListResponse> {
  return apiJson<KeptVolumeListResponse>(keptVolumesPath());
}

export function getAdminKeptVolumes(): Promise<KeptVolumeListResponse> {
  return apiJson<KeptVolumeListResponse>(adminKeptVolumesPath());
}

export async function deleteKeptVolume(pvcName: string): Promise<void> {
  await apiFetch(keptVolumePath(pvcName), { method: 'DELETE' });
}

// #80/#372 — agent runtime lifecycle. All three write the intent and answer
// 200 with the durable projected `AgentDetail` (ADR-018: the route never
// waits for the gateway — the store's 500 ms poll picks up the transition);
// the body is always `{}` (no payload).
export function startAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/start`,
    jsonRequest('POST', {}),
  );
}

export function stopAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/stop`,
    jsonRequest('POST', {}),
  );
}

export function recreateAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/recreate`,
    jsonRequest('POST', {}),
  );
}

// #374 — the owner keep-running switch (owner/admin; the backend clamps to
// the admin cap and answers 403 keep_running_forbidden at a 0 cap).
export function putKeepRunning(id: string, minutes: number): Promise<KeepRunningResponse> {
  const req: KeepRunningRequest = { minutes };
  return apiJson<KeepRunningResponse>(agentKeepRunningPath(id), jsonRequest('PUT', req));
}

// #89 — the Configuration tab's read/write surfaces (#85 config, #86
// effective policy, #87 credential relay). All through `apiJson`/`apiFetch`
// so a 401 still ends the SPA session (`lib/api.ts`).
export function getAgentConfig(id: string): Promise<AgentConfig> {
  return apiJson<AgentConfig>(`/api/agents/${encodeURIComponent(id)}/config`);
}

export function putAgentConfig(id: string, req: UpdateAgentConfigRequest): Promise<AgentConfig> {
  return apiJson<AgentConfig>(
    `/api/agents/${encodeURIComponent(id)}/config`,
    jsonRequest('PUT', req),
  );
}

export function getAgentEffectivePolicy(id: string): Promise<EffectivePolicy> {
  return apiJson<EffectivePolicy>(`/api/agents/${encodeURIComponent(id)}/effective-policy`);
}

// #93 — the admin advanced policy panel. All through `apiJson` so a 401
// still ends the SPA session; the PUT body carries the raw YAML string.
export function getAgentPolicy(id: string): Promise<AgentPolicyReport> {
  return apiJson<AgentPolicyReport>(agentPolicyPath(id));
}

export function putAgentPolicyOverride(
  id: string,
  yaml: string,
): Promise<PutPolicyOverrideResponse> {
  return apiJson<PutPolicyOverrideResponse>(
    agentPolicyOverridePath(id),
    jsonRequest('PUT', { yaml }),
  );
}

export function listAgentCredentials(id: string): Promise<AgentCredential[]> {
  return apiJson<AgentCredential[]>(`/api/agents/${encodeURIComponent(id)}/credentials`);
}

export function createAgentCredential(
  id: string,
  req: CreateCredentialRequest,
): Promise<AgentCredential> {
  return apiJson<AgentCredential>(
    `/api/agents/${encodeURIComponent(id)}/credentials`,
    jsonRequest('POST', req),
  );
}

// Bare init: a DELETE must NOT carry `Content-Type` (Fastify 400 with that
// header + an empty body — `lib/api.ts`), and the 204's empty body must be
// read with `apiFetch`, never `apiJson`.
export async function deleteAgentCredential(id: string, credId: string): Promise<void> {
  await apiFetch(
    `/api/agents/${encodeURIComponent(id)}/credentials/${encodeURIComponent(credId)}`,
    {
      method: 'DELETE',
    },
  );
}

// #193 — the Configuration tab's approved-rule show/revoke surface. The GET
// answer is unwrapped to its `rules` (the `replaceShares` precedent); the
// revoke answers the new status the tab reports (`live` | `pending`) — the
// backend's fixed 502 must not read as "nothing happened", so the tab's
// error copy says the rule was removed and a restart applies it.
export async function listAgentApprovedRules(id: string): Promise<AgentApprovedRule[]> {
  const res = await apiJson<AgentApprovedRulesResponse>(agentApprovedRulesPath(id));
  return res.rules;
}

// A bare DELETE init (no Content-Type — see `deleteAgentCredential`).
export function revokeApprovedRule(
  id: string,
  host: string,
  port: number,
): Promise<RevokeApprovedRuleResponse> {
  return apiJson<RevokeApprovedRuleResponse>(agentApprovedRuleRevokePath(id, host, port), {
    method: 'DELETE',
  });
}

// #81 — mints the per-agent terminal ticket through `apiJson`: a 401 here
// also ends the SPA session via `auth:unauthorized`.
export function getAgentTermTicket(id: string): Promise<TermTicketResponse> {
  return apiJson<TermTicketResponse>(agentTermTicketPath(id), jsonRequest('POST', {}));
}

// #111 — pending network-request review (#89's Configuration tab). All
// through `apiJson`/`jsonRequest` so a 401 still ends the SPA session;
// the approve body is ignored (`{}`, the term/ticket precedent) and the
// reject carries the optional reason.
export function listNetworkRequests(id: string): Promise<NetworkRequestsResponse> {
  return apiJson<NetworkRequestsResponse>(agentNetworkRequestsPath(id));
}

export function approveNetworkRequest(
  id: string,
  chunkId: string,
): Promise<NetworkRequestDecisionResponse> {
  return apiJson<NetworkRequestDecisionResponse>(
    agentNetworkRequestDecisionPath(id, chunkId, 'approve'),
    jsonRequest('POST', {}),
  );
}

export function rejectNetworkRequest(
  id: string,
  chunkId: string,
  reason?: string,
): Promise<NetworkRequestDecisionResponse> {
  const body: RejectNetworkRequestBody = reason === undefined ? {} : { reason };
  return apiJson<NetworkRequestDecisionResponse>(
    agentNetworkRequestDecisionPath(id, chunkId, 'reject'),
    jsonRequest('POST', body),
  );
}

export async function replaceShares(
  id: string,
  shares: ShareGrantRequest[],
): Promise<AgentShare[]> {
  const res = await apiJson<ReplaceSharesResponse>(
    `/api/agents/${encodeURIComponent(id)}/shares`,
    jsonRequest('PUT', { shares }),
  );
  return res.shares;
}

// #135 — the exact-match lookup (owner/admin of the agent). The response is
// a principal, never a directory page.
export function lookupUser(agentId: string, username: string): Promise<UserLookupResponse> {
  return apiJson<UserLookupResponse>(agentUserLookupPath(agentId, username));
}

export interface UserLookupFailure {
  message: string;
  /** true = "add the typed value as a sub" stays a valid escape hatch. */
  offerSub: boolean;
}

export const USER_NOT_FOUND_MESSAGE =
  'No unique account matches this username. The person may not have signed in yet, or more than one account uses this username. Ask them to sign in first, or add their Keycloak sub instead.';
export const USER_LOOKUP_UNAVAILABLE_MESSAGE =
  "Username lookup is unavailable right now. Add the person's Keycloak sub instead.";
export const USER_LOOKUP_FORBIDDEN_MESSAGE =
  'Only the owner or an administrator can look up users.';
export const USER_LOOKUP_RATE_LIMITED_MESSAGE =
  'Too many username lookups. Wait a minute, or add the Keycloak sub.';
export const USER_LOOKUP_FAILED_MESSAGE = 'Unexpected error. Try again, or add the Keycloak sub.';

export function mapUserLookupError(err: unknown): UserLookupFailure {
  if (err instanceof ApiError) {
    if (err.code === USER_NOT_FOUND_CODE) {
      return { message: USER_NOT_FOUND_MESSAGE, offerSub: true };
    }
    if (err.code === USER_LOOKUP_UNAVAILABLE_CODE) {
      return { message: USER_LOOKUP_UNAVAILABLE_MESSAGE, offerSub: true };
    }
    if (err.code === 'rate_limited') {
      return { message: USER_LOOKUP_RATE_LIMITED_MESSAGE, offerSub: true };
    }
    if (err.code === 'agent_owner_required') {
      return { message: USER_LOOKUP_FORBIDDEN_MESSAGE, offerSub: false };
    }
    if (err.code === 'agent_not_found') {
      return { message: AGENT_GONE_MESSAGE, offerSub: false };
    }
  }
  return { message: USER_LOOKUP_FAILED_MESSAGE, offerSub: true };
}

export interface AgentFormErrors {
  name?: string;
  description?: string;
  harness?: string;
  sharedVolume?: string;
  form?: string;
}

export const NAME_TAKEN_MESSAGE = 'An agent with this name already exists for this owner.';
export const OWNER_REQUIRED_MESSAGE = 'Only the owner or an administrator can change this agent.';
export const AGENT_GONE_MESSAGE = 'This agent no longer exists.';
export const UNEXPECTED_ERROR_MESSAGE = 'Unexpected error. Try again.';
// #80 — start/stop lifecycle error mapping (AgentLifecycleActions). The copy
// must not promise a retry window: an admitted-but-unresolved operation
// (ADR-009) never expires, so the client waits for it, not "a moment" (#148).
export const AGENT_BUSY_MESSAGE =
  'The agent is busy. An earlier operation has not finished or its outcome is unresolved; retrying will not help until it resolves.';
// #81 — per-agent terminal status banners (term/Terminal.tsx).
export const AGENT_NOT_RUNNING_MESSAGE = 'The agent is not running.';
// #87 — credential rotation conflict, surfaced on the modal's name field.
export const CREDENTIAL_NAME_TAKEN_MESSAGE =
  'A credential with this name already exists for this agent.';
// #92 — the shared registries (the create modal's volume picker and the
// Configuration tab's attach surface). Never a submitted value (invariant 3).
// The per-attach refusal mapping lives in `sharedProviderErrors.ts`.
export const SHARED_VOLUME_GONE_MESSAGE =
  'The selected shared volume is no longer registered. Pick another.';

// #111 — pending network-request review constants + error mapping. The
// reload copy serves both a stale token (409) and a decided-elsewhere or
// vanished request (404 `network_request_not_found`): the remedy is the
// same — reload the live inputs and review again.
// Round 1 (security L1): the 403 no longer promises an admin remedy
// unconditionally — a chunk that is ALSO flagged (`unapprovableFields`
// non-empty) is refused for every caller, admins included, and the UI's
// reason precedence already shows the cannot-be-approved copy first for
// such a row, so the blocked copy must not claim approval is possible.
export const NETWORK_REQUEST_BLOCKED_MESSAGE =
  'This host is blocked by the administrator\u2019s network policy.';
export const NETWORK_REQUEST_STALE_MESSAGE =
  'The request changed since it was loaded. Reload the list and review again.';
// #178 — the every-caller refusal for a proposal carrying fields the
// console cannot represent; reachable only via a racing decision (the UI
// disables Approve on flagged rows). The cannot-be-approved reason also
// wins the row's tooltip precedence over the blocked-host copy (security
// L1: no caller can approve such a chunk).
export const NETWORK_REQUEST_UNAPPROVED_MESSAGE =
  'This request cannot be approved: its proposal carries network-policy fields the console cannot represent.';

// #373 — the reconcile bound for a chat agent whose session service never
// connected. No lifecycle route returns it today (the route answers the
// projected `error` status); the mapping keeps the actionable copy ready for
// any surface that does, and pins the backend's fixed message.
export const SESSION_CHANNEL_UNAVAILABLE_MESSAGE =
  'The agent started, but its session service did not connect. Try Recreate.';

export function mapLifecycleError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) {
      return AGENT_GONE_MESSAGE;
    }
    if (err.status === 409 && err.code === 'agent_busy') {
      return AGENT_BUSY_MESSAGE;
    }
    // #373 — a supervision-bound answer on any lifecycle surface.
    if (err.status === 502 && err.code === SESSION_CHANNEL_UNAVAILABLE_CODE) {
      return SESSION_CHANNEL_UNAVAILABLE_MESSAGE;
    }
    // #94 — the max-running cap: the backend's fixed copy names the limit and
    // the remedy (stop an agent); it also covers a shared user's start, which
    // consumes the OWNER's slots. Server copy only, never a submitted value.
    if (err.status === 409 && err.code === 'running_limit_reached') {
      return err.message;
    }
    // #212/#334 — create-leg refusals whose fixed backend copy names the
    // remedy; surface the server copy (never a submitted value —
    // invariant 3). Every other 502 keeps the generic text below.
    if (
      err.status === 502 &&
      (err.code === 'credential_rule_l4_only' || err.code === 'credential_env_var_conflict')
    ) {
      return err.message;
    }
  }
  return UNEXPECTED_ERROR_MESSAGE;
}

// #111 — the review list's error mapping (NetworkRequestsList): the ceiling
// refusal and the stale token get fixed copy, a 404 `network_request_not_found`
// (decided elsewhere, or the sandbox vanished) gets the reload copy, a missing
// agent gets the gone copy, and any other `ApiError` falls back to the
// server's own fixed message (the backend never echoes a submitted value —
// invariant 3).
export function mapNetworkRequestError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'network_request_blocked_by_policy':
        return NETWORK_REQUEST_BLOCKED_MESSAGE;
      case 'network_request_unapproved_field':
        return NETWORK_REQUEST_UNAPPROVED_MESSAGE;
      case 'network_request_stale':
        return NETWORK_REQUEST_STALE_MESSAGE;
      case 'network_request_not_found':
        return NETWORK_REQUEST_STALE_MESSAGE;
      case 'agent_not_found':
        return AGENT_GONE_MESSAGE;
      default:
        return err.message;
    }
  }
  return UNEXPECTED_ERROR_MESSAGE;
}

// #193 — the approved-rule section's error mapping. A 403
// `agent_owner_required` means the session lost owner/admin rights
// mid-flight (the backend re-decides on every call, invariant 8) and an
// unkeyed 403 keeps that copy; the global CSRF gate's 403
// `origin_mismatch` (a browser/origin failure, `auth/plugin.ts`) gets its
// own copy so it never sends the user to an admin. A 409 `agent_busy` is
// the lock bound; an `agent_runtime_failed` 502 means the row WAS REMOVED
// and the live policy apply failed — the one place that state is explained
// (the backend's fixed body stays generic, CWE-209). Other `ApiError`s
// surface the server's fixed message (never a submitted value — invariant
// 3).
export const APPROVED_RULE_FORBIDDEN_MESSAGE =
  'Only the owner or an administrator can revoke an approved rule.';
export const APPROVED_RULE_BUSY_MESSAGE =
  'Another operation for this agent has not finished or its outcome is unresolved; retrying will not help until it resolves.';
export const APPROVED_RULE_REMOVED_NOT_APPLIED_MESSAGE =
  'The rule was removed, but the policy could not be applied to the running sandbox; restart the agent to apply it.';
export const APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE =
  'The request was blocked by the browser origin check. Reload the page and try again.';

export function mapApprovedRuleError(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return UNEXPECTED_ERROR_MESSAGE;
  }
  switch (err.code) {
    case 'agent_owner_required':
      return APPROVED_RULE_FORBIDDEN_MESSAGE;
    case 'origin_mismatch':
      return APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE;
    case 'agent_busy':
      return APPROVED_RULE_BUSY_MESSAGE;
    case 'agent_runtime_failed':
      return APPROVED_RULE_REMOVED_NOT_APPLIED_MESSAGE;
    default:
      return err.status === 403 ? APPROVED_RULE_FORBIDDEN_MESSAGE : err.message;
  }
}

// #93 — the admin policy panel's error mapping. A 400 `invalid_policy_override`
// carries the backend's fixed validator reason (never a submitted value);
// 403 means the session lost its admin rights mid-flight (the backend
// re-decides on every call, invariant 8); a missing agent gets the gone copy.
export const POLICY_FORBIDDEN_MESSAGE =
  'Only administrators can view or change the policy override.';
export function mapPolicyAdminError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return POLICY_FORBIDDEN_MESSAGE;
    }
    if (err.status === 404 && err.code === 'agent_not_found') {
      return AGENT_GONE_MESSAGE;
    }
    return err.message;
  }
  return UNEXPECTED_ERROR_MESSAGE;
}

export function mapAgentFormError(err: unknown): AgentFormErrors {
  if (!(err instanceof ApiError)) {
    return { form: UNEXPECTED_ERROR_MESSAGE };
  }
  switch (err.code) {
    case 'agent_name_taken':
      return { name: NAME_TAKEN_MESSAGE };
    case 'invalid_name':
      return { name: err.message };
    case 'invalid_description':
      return { description: err.message };
    case 'invalid_harness':
      return { harness: err.message };
    case 'agent_owner_required':
      return { form: OWNER_REQUIRED_MESSAGE };
    case 'agent_not_found':
      return { form: AGENT_GONE_MESSAGE };
    case 'shared_volume_not_registered':
      return { sharedVolume: SHARED_VOLUME_GONE_MESSAGE };
    default:
      return { form: err.message };
  }
}

// #89 — the Configuration tab's error surfaces. Every mapped string is a
// constant or `err.message` from the backend, whose messages name env keys,
// indices or bounds only — never a submitted value (invariant 3).
export interface AgentConfigErrors {
  host?: string;
  env?: string;
  form?: string;
}

export function mapConfigError(err: unknown): AgentConfigErrors {
  if (!(err instanceof ApiError)) {
    return { form: UNEXPECTED_ERROR_MESSAGE };
  }
  switch (err.code) {
    case 'invalid_host':
      return { host: err.message };
    case 'invalid_env_name':
    case 'reserved_env_name':
    case 'invalid_env_value':
    case 'secret_value_rejected':
      return { env: err.message };
    case 'invalid_body':
      return { form: err.message };
    case 'agent_owner_required':
      return { form: OWNER_REQUIRED_MESSAGE };
    case 'agent_not_found':
      return { form: AGENT_GONE_MESSAGE };
    default:
      return { form: err.message };
  }
}

export interface CredentialErrors {
  name?: string;
  envVar?: string;
  hosts?: string;
  value?: string;
  form?: string;
}

export function mapCredentialError(err: unknown): CredentialErrors {
  if (!(err instanceof ApiError)) {
    return { form: UNEXPECTED_ERROR_MESSAGE };
  }
  switch (err.code) {
    case 'invalid_credential_name':
      return { name: err.message };
    case 'credential_name_taken':
      return { name: CREDENTIAL_NAME_TAKEN_MESSAGE };
    case 'invalid_env_var':
    case 'reserved_env_var':
      return { envVar: err.message };
    case 'invalid_hosts':
    case 'invalid_host':
      return { hosts: err.message };
    // The backend's message carries the bounds only — safe to surface.
    case 'invalid_value':
      return { value: err.message };
    // #334 — the body names the env var and the platform provider (both
    // non-secret); point the form at the env-var field.
    case 'credential_env_var_conflict':
      return { envVar: err.message };
    // #334 — the profile read failed before any write; fixed retry copy.
    case 'credential_env_check_unavailable':
      return { form: err.message };
    case 'credential_provider_failed':
    case 'credential_delete_failed':
      return { form: err.message };
    // Both call sites special-case this 404 (already-gone / tolerated before a
    // re-create); the mapper still names it for any future consumer.
    case 'credential_not_found':
      return { form: 'This credential no longer exists.' };
    case 'agent_owner_required':
      return { form: OWNER_REQUIRED_MESSAGE };
    case 'agent_not_found':
      return { form: AGENT_GONE_MESSAGE };
    default:
      return { form: err.message };
  }
}

// #92 — the shared-volume list for the create modal (any session) and the
// per-agent attachment surface (read shared-visible, write owner/admin).
export function listSharedVolumes(): Promise<SharedVolumeSummary[]> {
  return apiJson<SharedVolumeSummary[]>(sharedVolumesPath());
}

export function getAgentSharedProviders(id: string): Promise<AgentSharedProvidersResponse> {
  return apiJson<AgentSharedProvidersResponse>(agentSharedProvidersPath(id));
}

export function putAgentSharedProviders(
  id: string,
  providerNames: string[],
): Promise<AgentSharedProvidersResponse> {
  const req: ReplaceSharedProvidersRequest = { providerNames };
  return apiJson<AgentSharedProvidersResponse>(
    agentSharedProvidersPath(id),
    jsonRequest('PUT', req),
  );
}

// #381 — save points, the memory remote and archive transfer. The list is
// readable by the owner and every principal the agent is shared with; every
// write is owner-only server-side (the UI only hides the control).
export interface SavePointOperationReply {
  commit: string;
  savePoint?: SavePoint;
}

export function listSavePoints(id: string): Promise<SavePointList> {
  return apiJson<SavePointList>(agentSavePointsPath(id));
}

export function revertSavePoint(id: string, commit: string): Promise<SavePointOperationReply> {
  return apiJson<SavePointOperationReply>(
    agentSavePointRevertPath(id, commit),
    jsonRequest('POST', {}),
  );
}

export function tagSavePoint(
  id: string,
  commit: string,
  name: string,
): Promise<SavePointOperationReply & { tag?: string }> {
  return apiJson<SavePointOperationReply & { tag?: string }>(
    agentSavePointTagPath(id, commit),
    jsonRequest('POST', { name }),
  );
}

export function getMemoryRemote(id: string): Promise<MemoryRemote> {
  return apiJson<MemoryRemote>(agentMemoryRemotePath(id));
}

export function putMemoryRemote(id: string, input: MemoryRemoteInput): Promise<MemoryRemote> {
  return apiJson<MemoryRemote>(agentMemoryRemotePath(id), jsonRequest('PUT', input));
}

export function pushMemoryRemote(id: string): Promise<{ pushed: true }> {
  return apiJson<{ pushed: true }>(agentMemoryRemotePushPath(id), jsonRequest('POST', {}));
}

export interface ArchiveImportReply {
  dir: string;
  bytes: number;
  entries: number;
  sha256: string;
}

export async function downloadArchive(id: string, dir: string): Promise<Blob> {
  const response = await apiFetch(agentFilesExportPath(id, dir));
  return response.blob();
}

export function uploadArchive(id: string, dir: string, body: Blob): Promise<ArchiveImportReply> {
  return apiJson<ArchiveImportReply>(agentFilesImportPath(id, dir), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body,
  });
}

// ── #640 — GitHub access on demand (grants, installations, pending requests).
// Reads are for the card and the settings list; the write is the one-click
// grant. Never a token, never GitHub's body text (the backend answers with
// fixed codes; `mapGithubGrantError` names them).
export function listGithubInstallations(): Promise<GithubInstallationsResponse> {
  return apiJson<GithubInstallationsResponse>(githubInstallationsPath());
}

export function listAgentGithubGrants(id: string): Promise<GithubGrant[]> {
  return apiJson<GithubGrantsResponse>(agentGithubGrantsPath(id)).then((res) => res.grants);
}

export function createAgentGithubGrant(
  id: string,
  req: CreateGithubGrantRequest,
): Promise<GithubGrant> {
  return apiJson<CreateGithubGrantResponse>(
    agentGithubGrantsPath(id),
    jsonRequest('POST', req),
  ).then((res) => res.grant);
}

/** A bare DELETE init (no Content-Type — see `deleteAgentCredential`). The
 *  answer is `{ removed: true }`; callers refresh rather than trust it. */
export async function deleteAgentGithubGrant(id: string, repositoryId: string): Promise<void> {
  await apiFetch(agentGithubGrantRemovePath(id, repositoryId), { method: 'DELETE' });
}

export function listAgentGithubAccessRequests(id: string): Promise<GithubPendingRequest[]> {
  return apiJson<GithubPendingRequestsResponse>(agentGithubAccessRequestsPath(id)).then(
    (res) => res.requests,
  );
}

/** Fixed-copy fallbacks. The card renders the mapped text; anything
 *  unlisted falls through to the backend's fixed copy. */
export const GITHUB_GRANT_ERROR_COPY: Record<string, string> = {
  ambiguous_installation:
    'More than one of your GitHub installations covers that repository. Open the App installation page and grant it there.',
  unresolved_repository:
    'This installation covers the repository, but the console does not know its numeric id. Reconnect the installation on the App page, or use a personal access token.',
  not_in_installation:
    'That repository is not in the installation. Open the installation page to add it, or use a personal access token.',
  github_app_not_configured:
    'This deployment has no GitHub App configured. Ask your administrator, or use a personal access token.',
  installation_not_found:
    'No GitHub installation is recorded for your user. Open the installation page first.',
};

export function mapGithubGrantError(err: unknown): string {
  if (err instanceof ApiError) {
    return GITHUB_GRANT_ERROR_COPY[err.code] ?? err.message;
  }
  return 'Failed to grant the repository. Try again.';
}
