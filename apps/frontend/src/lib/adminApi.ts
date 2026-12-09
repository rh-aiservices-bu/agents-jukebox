/**
 * Admin harness-catalog API (#90) plus the enabled-only read the create
 * modal uses. Wire types and paths come only from `@agents-jukebox/shared`;
 * every call goes through `apiJson`/`apiFetch`, so a mid-session 401 still
 * ends the SPA session (`lib/api.ts`).
 */

import { ApiError, apiFetch, apiJson, jsonRequest } from '@agents-jukebox/client-logic/api';
import {
  type AvailableProviderProfile,
  adminHarnessesPath,
  adminHarnessPath,
  adminNetworkPolicyPath,
  adminSharedProviderPath,
  adminSharedProvidersAvailablePath,
  adminSharedProvidersPath,
  adminSharedVolumePath,
  adminSharedVolumesPath,
  adminUsagePath,
  type CreateHarnessRequest,
  type CreateSharedProviderRequest,
  type CreateSharedVolumeRequest,
  type GlobalNetworkPolicy,
  type Harness,
  type HarnessCatalogEntry,
  harnessesPath,
  type SharedProvider,
  type SharedVolume,
  type SharedVolumeWithUsage,
  type UpdateGlobalNetworkPolicyRequest,
  type UpdateHarnessRequest,
  type UsageGroupBy,
  type UsageResponse,
} from '@agents-jukebox/shared';

/** The enabled catalog — the create modal's harness list (any session). */
export function listEnabledHarnesses(): Promise<HarnessCatalogEntry[]> {
  return apiJson<HarnessCatalogEntry[]>(harnessesPath());
}

/** Every row, disabled included (admin only; the backend enforces it). */
export function listAllHarnesses(): Promise<HarnessCatalogEntry[]> {
  return apiJson<HarnessCatalogEntry[]>(adminHarnessesPath());
}

export function createHarness(req: CreateHarnessRequest): Promise<HarnessCatalogEntry> {
  return apiJson<HarnessCatalogEntry>(adminHarnessesPath(), jsonRequest('POST', req));
}

export function updateHarness(
  key: Harness,
  req: UpdateHarnessRequest,
): Promise<HarnessCatalogEntry> {
  return apiJson<HarnessCatalogEntry>(adminHarnessPath(key), jsonRequest('PUT', req));
}

export async function deleteHarness(key: Harness): Promise<void> {
  await apiFetch(adminHarnessPath(key), { method: 'DELETE' });
}

// #189 — the harness form's server-refusal routing. The modal's single
// `errors.form` catch-all became one alert per failed save; a 400 carries a
// code naming exactly one field (`apps/backend/src/admin/validation.ts`), so
// the message belongs under that field. Mirrors `agentApi.ts`'s
// `mapAgentFormError` (a code → field switch): a field slot keeps the
// backend's fixed bound sentence, while the codes with no field of their own
// (`harness_exists` — a raced re-create, `harness_in_use` — a delete guard)
// and anything unclassified land on the form alert with our own copy.
export interface HarnessFormErrors {
  displayName?: string;
  image?: string;
  tag?: string;
  digest?: string;
  cpu?: string;
  memory?: string;
  volumeSize?: string;
  defaultCommand?: string;
  profileTemplate?: string;
  // #113 — the exposed-service pair.
  exposedPort?: string;
  serviceName?: string;
  // #354 — the session-layer declaration.
  interfaces?: string;
  sessionCommand?: string;
  sessionResume?: string;
  form?: string;
}

/** Create mode is a re-create: the boot seed owns the first insert, so a
 *  raced (or stale-list) POST is a 409 the admin resolves by editing the row
 *  that now exists. */
export const HARNESS_EXISTS_MESSAGE =
  'A catalog row for this harness already exists. Close this dialog to see and edit it.';
export const HARNESS_IN_USE_MESSAGE =
  'Agents still reference this harness. Delete them or disable the harness, then try again.';
/** The fallback for anything the mapper does not classify: the server detail
 *  never becomes the form's headline. */
export const HARNESS_SAVE_FAILED_MESSAGE =
  'The harness could not be saved. Check the values and try again.';

export function mapHarnessFormError(err: unknown): HarnessFormErrors {
  if (!(err instanceof ApiError)) {
    return { form: HARNESS_SAVE_FAILED_MESSAGE };
  }
  switch (err.code) {
    case 'invalid_image':
      return { image: err.message };
    case 'invalid_tag':
      return { tag: err.message };
    case 'invalid_digest':
      return { digest: err.message };
    case 'invalid_cpu':
      return { cpu: err.message };
    case 'invalid_memory':
      return { memory: err.message };
    case 'invalid_volume_size':
      return { volumeSize: err.message };
    case 'invalid_default_command':
      return { defaultCommand: err.message };
    case 'invalid_profile_template':
      return { profileTemplate: err.message };
    case 'invalid_display_name':
      return { displayName: err.message };
    case 'invalid_exposed_port':
      return { exposedPort: err.message };
    case 'invalid_service_name':
      return { serviceName: err.message };
    case 'invalid_interfaces':
      return { interfaces: err.message };
    case 'invalid_session_command':
      return { sessionCommand: err.message };
    case 'invalid_session_resume':
      return { sessionResume: err.message };
    case 'harness_exists':
      return { form: HARNESS_EXISTS_MESSAGE };
    case 'harness_in_use':
      return { form: HARNESS_IN_USE_MESSAGE };
    default:
      return { form: HARNESS_SAVE_FAILED_MESSAGE };
  }
}

/** #91 — the effective admin ceiling (the stored row, or the deployment
 *  default while no admin has saved one). */
export function getGlobalNetworkPolicy(): Promise<GlobalNetworkPolicy> {
  return apiJson<GlobalNetworkPolicy>(adminNetworkPolicyPath());
}

// #192 — the save's live-push report. Route-local on purpose (no shared
// contract, no agent-API field): the backend source is
// `apps/backend/src/admin/policy-push.ts`; keep the field names identical.
// `push` is optional — a pre-#192 backend yields none.
export type PolicyPushOutcome = 'applied' | 'failed' | 'busy' | 'gone' | 'not_running' | 'skipped';

export interface PolicyPushAgentOutcome {
  id: string;
  name: string;
  outcome: PolicyPushOutcome;
  code?: 'compose' | 'apply' | 'cap' | 'budget';
}

export interface PolicyPushReport {
  status: 'complete' | 'partial' | 'unavailable';
  candidates: number;
  applied: number;
  notApplied: number;
  truncated: boolean;
  agents: PolicyPushAgentOutcome[];
}

/** #91 — replace the ceiling (the whole document; last write wins).
 *  #192 — the 200 carries the per-agent live-push report. */
export function saveGlobalNetworkPolicy(
  req: UpdateGlobalNetworkPolicyRequest,
): Promise<GlobalNetworkPolicy & { push?: PolicyPushReport }> {
  return apiJson<GlobalNetworkPolicy & { push?: PolicyPushReport }>(
    adminNetworkPolicyPath(),
    jsonRequest('PUT', req),
  );
}

// #92 — the shared provider/volume registries (admin only; the backend
// enforces `requireAdmin`). All through `apiJson`/`apiFetch` so a
// mid-session 401 still ends the SPA session.

/** Every shared provider registry row, display-name order. */
export function listSharedProviders(): Promise<SharedProvider[]> {
  return apiJson<SharedProvider[]>(adminSharedProvidersPath());
}

/** The live gateway provider instances the registration modal picks from,
 *  each joined to its resolved platform profile and flagged with whether
 *  it is already registered. */
export function listAvailableProviderProfiles(): Promise<AvailableProviderProfile[]> {
  return apiJson<AvailableProviderProfile[]>(adminSharedProvidersAvailablePath());
}

export function createSharedProvider(req: CreateSharedProviderRequest): Promise<SharedProvider> {
  return apiJson<SharedProvider>(adminSharedProvidersPath(), jsonRequest('POST', req));
}

export async function deleteSharedProvider(providerName: string): Promise<void> {
  await apiFetch(adminSharedProviderPath(providerName), { method: 'DELETE' });
}

/** Every shared volume row plus the attachedAgents count. */
export function listSharedVolumesAdmin(): Promise<SharedVolumeWithUsage[]> {
  return apiJson<SharedVolumeWithUsage[]>(adminSharedVolumesPath());
}

export function createSharedVolume(req: CreateSharedVolumeRequest): Promise<SharedVolume> {
  return apiJson<SharedVolume>(adminSharedVolumesPath(), jsonRequest('POST', req));
}

export async function deleteSharedVolume(pvcName: string): Promise<void> {
  await apiFetch(adminSharedVolumePath(pvcName), { method: 'DELETE' });
}

// #388 — the Administration Usage section's one read (admin only; the
// backend enforces `requireAdmin`). Wire types and the path come only from
// shared; every call goes through `apiJson` (a mid-session 401 still ends the
// SPA session). No own-usage client: the UI never calls that route.
/** GET /api/admin/usage — the Administration Usage section (admin only). */
export function getAdminUsage(query: {
  from: string;
  to: string;
  groupBy: UsageGroupBy;
}): Promise<UsageResponse> {
  return apiJson<UsageResponse>(adminUsagePath(query));
}
