// Shared provider/volume registries wire shapes (#92, 10.3; ADR-010 +
// ADR-012 amendments 2026-11-06): the `shared_providers` and
// `shared_volumes` rows as the API emits them, the per-agent attachment
// surface, the admin create bodies, and the frontend path builders.
// Change `apps/backend/src/db/migrations/012-shared-registries.sql`, this
// module and the shared-registry route sections of
// `docs/architecture/api.md` together.
//
// Registry keys (D1): `shared_volumes.pvc_name` is the registry primary key
// AND the handle everywhere — the create body's `sharedVolumeName`,
// `agents.shared_volume_name`, and the mount-path suffix
// `/sandbox/shared/<pvc_name>` (ADR-010's `<name>`), so `pvcName` must
// match `NAME_PATTERN`/`NAME_MAX_LENGTH` (what `isValidAgentName` uses).
// `provider_name` is likewise the key of a shared provider: the gateway
// provider INSTANCE name (e.g. `github` for a `--name github --type
// github-https` provider); the profile is resolved from the instance's
// `type`. `display_name` is presentation only (unique). The wire carries
// the key; the UI shows the display name.
//
// Invariant 3 (ADR-012): a shared provider is METADATA over a gateway
// provider that already exists — names, exact endpoint hosts and the
// env-var NAME only. No credential value exists in any type here, in
// `ProfileLive`, or in the registration flow (the console never creates a
// provider in this issue); pinned by a unit test (the
// `AgentCredential` no-value precedent, agents.ts:110).

import type { Harness } from './index.js';

/** `providerName` is a gateway provider instance name: bounded text,
 *  not a pattern. */
export const SHARED_REGISTRY_TEXT_MAX_LENGTH = 255;

/** `PUT /api/agents/:id/shared-providers` (#92): the replace-set array
 *  bound, matching the sibling array bounds (`AGENT_SHARES_MAX`,
 *  `AGENT_HOSTS_MAX`). One attached provider may declare up to
 *  `AGENT_HOSTS_MAX` hosts, so the bound also keeps the composed
 *  allowlist projection and the `unnest` parameter array bounded. */
export const SHARED_PROVIDERS_MAX = 50;

/** #209 — the hard row cap of every shared-registry listing (the registry
 *  is admin-curated: a handful of PVCs and provider instances, so the
 *  listings carry no pagination and no envelope). It bounds the
 *  any-session `GET /api/shared-volumes` read and the admin lists without
 *  a wire change; rows beyond the cap become visible as earlier rows are
 *  deleted, and the cap is raised here, never per call site. */
export const SHARED_REGISTRY_LIST_MAX = 100;

/** One attached/available shared provider as the per-agent surface and the
 *  admin list emit it. No `value` field — never (invariant 3). */
export interface SharedProviderSummary {
  providerName: string;
  displayName: string;
  harness: Harness | null; // null = available for any harness
  hosts: string[]; // exact lowercase hostnames, no wildcards
  envVar: string; // the provider's credential env-var NAME (never a value)
  // #342 — the harnesses whose platform/harness-consumed credential env
  // table contains `envVar` (`platformEnvConflicts`), never stored. A
  // non-empty list is a registration warning: an agent of that harness
  // cannot attach this provider (the attachment is refused with
  // `shared_provider_env_var_conflict`), because its platform provider
  // already supplies the name.
  platformEnvConflicts: Harness[];
  /** #454 — the offering logical binding names this registration answers
   *  (`bindingRef` resolution tries them before `providerName`). Empty for a
   *  row registered before migration 041. */
  bindingRefs: string[];
}

export interface SharedProvider extends SharedProviderSummary {
  createdBy: string; // the registering admin's Keycloak sub
  createdAt: string; // ISO
}

export interface SharedVolumeSummary {
  pvcName: string;
  displayName: string;
  description: string;
}

export interface SharedVolume extends SharedVolumeSummary {
  createdBy: string;
  createdAt: string;
}

/** `GET /api/admin/shared-volumes`: the row plus how many agents use it. */
export interface SharedVolumeWithUsage extends SharedVolume {
  attachedAgents: number;
}

/** `GET /api/admin/shared-providers/available` — one live gateway provider
 *  INSTANCE projected for the registration modal, joined to its platform
 *  profile via the instance's `type`. `providerName` is the instance name
 *  AND the submitted registry key; `displayName`/`category`/`hosts`/
 *  `envVars` come from the resolved profile (fallbacks: `providerName`,
 *  `'unspecified'`, `[]`, `[]`). Hosts and env-var NAMES are non-secret
 *  (ADR-012); no credential value exists anywhere in `ProfileLive`.
 *  `profileFound: false` = no live profile of that type — the instance is
 *  still listed (unregistrable, with a reason) so the picker never
 *  silently hides a provider. */
export interface AvailableProviderProfile {
  /** The gateway provider instance name — the submitted registry key. */
  providerName: string;
  /** The instance's profile type, resolved against the live profiles. */
  type: string;
  displayName: string;
  category: string; // the proto enum's snake_case spelling, default 'unspecified'
  hosts: string[]; // deduped-sorted endpoint hosts of the resolved profile
  envVars: string[]; // the resolved profile's union of credential envVars
  /** No live profile of `type` exists — registration is refused. */
  profileFound: boolean;
  registered: boolean; // already a registry row (keyed on the instance name)
}

export interface CreateSharedProviderRequest {
  providerName: string;
  displayName: string;
  harness?: Harness | null; // absent/null = any harness
  hosts: string[];
  envVar: string;
  /** #454 — optional logical binding names this registration answers (1–8,
   *  unique across the registry). */
  bindingRefs?: string[];
}

export interface CreateSharedVolumeRequest {
  pvcName: string;
  displayName: string;
  description?: string;
}

/** `PUT /api/agents/:id/shared-providers`: the replace-set body. */
export interface ReplaceSharedProvidersRequest {
  providerNames: string[];
}

/** `GET /api/agents/:id/shared-providers`: attached first, then what the
 *  picker may still attach (registered, harness-compatible, not attached). */
export interface AgentSharedProvidersResponse {
  attached: SharedProviderSummary[];
  available: SharedProviderSummary[];
}

/** `GET /api/shared-volumes` — the create modal's list (any session). */
export function sharedVolumesPath(): string {
  return '/api/shared-volumes';
}

/** The per-agent attachment surface (read shared-visible, write owner/admin). */
export function agentSharedProvidersPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/shared-providers`;
}

/** `GET` (registry rows) and `POST` (register) admin route. */
export function adminSharedProvidersPath(): string {
  return '/api/admin/shared-providers';
}

/** `GET` — the live platform profiles the registration modal picks from. */
export function adminSharedProvidersAvailablePath(): string {
  return '/api/admin/shared-providers/available';
}

/** `DELETE` admin route for one shared provider (the provider name is the key). */
export function adminSharedProviderPath(providerName: string): string {
  return `/api/admin/shared-providers/${encodeURIComponent(providerName)}`;
}

/** `GET` + `POST` admin route over the shared-volume registry. */
export function adminSharedVolumesPath(): string {
  return '/api/admin/shared-volumes';
}

/** `DELETE` admin route for one shared volume (the PVC name is the key). */
export function adminSharedVolumePath(pvcName: string): string {
  return `/api/admin/shared-volumes/${encodeURIComponent(pvcName)}`;
}
