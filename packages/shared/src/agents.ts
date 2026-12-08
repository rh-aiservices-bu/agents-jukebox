// Agent entity (ADR-010) and shares (ADR-011), #77. Wire shapes shared by the
// backend agent store/API and the frontend; dates are ISO-8601 strings.
// The string lists mirror the CHECK constraints in
// apps/backend/src/db/migrations/004-agents.sql — change both together.

import { type HarnessCatalogEntry, isExposureDeclared } from './harness-catalog.js';
import type { Harness } from './index.js';
import type { AgentOfferingRelease } from './offerings.js';

export const STORAGE_MODES = ['private', 'shared'] as const;
export type StorageMode = (typeof STORAGE_MODES)[number];

export const PRINCIPAL_TYPES = ['user', 'group'] as const;
export type PrincipalType = (typeof PRINCIPAL_TYPES)[number];

// Runtime status projected onto an agent by 8.4; never stored.
export const AGENT_STATUSES = ['off', 'starting', 'running', 'stopping', 'error'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

// Harness OSC 7501 state (M12 #201); a different axis from AGENT_STATUSES
// (pod phase) — never merged, never stored as an agent column.
export const AGENT_PRESENCE_STATES = ['idle', 'working', 'done', 'blocked', 'error'] as const;
export type AgentPresenceState = (typeof AGENT_PRESENCE_STATES)[number];
export type AgentPresenceKind = 'permission' | 'question' | 'auth';

export interface AgentPresence {
  state: AgentPresenceState;
  kind?: AgentPresenceKind; // blocked only
  msg?: string; // the harness's own line; UI sanitizes (12.4)
  progress?: number; // working/blocked only, 0-100
  // ISO — the 12.5 state-word-change stamp (`agent_status.last_activity_at`,
  // CASE-guarded in BOTH tier writers, each on its own state word:
  // `upsertReported` on the reported word, `upsertManifest` on the
  // manifest one): how long the CURRENT state has held — exact when the
  // projected tier's word was the most recent state-word change; across
  // a tier hand-off (a later word change on the OTHER tier moved the
  // shared stamp) it is a lower bound on that age, never an overstatement
  // — #204's card age and long-turn pulse read this. NOT the tier's
  // report time (`reported_at`/`manifest_at`): volatile aging is keyed on
  // that report freshness in the resolver; a tier's report time is a
  // DEFENSIVE fallback only, unreachable by construction in the shipped
  // code — migration 013 shipped the column together with the reported
  // writer's stamp, both writers stamp a first write, and a `clear`
  // keeps the stamp and nulls the report time (Decision #10) — so no
  // writer ever produces a tier state with a NULL stamp.
  lastActivityAt: string;
  // Display-only, RESERVED: no shipped path emits it yet. The reported
  // tier resolves a stale volatile state to `null` (plan :255-259,
  // "unknown, not falsely idle"), never to a stale object, and the
  // manifest tier's projection (resolve.ts) does not set the field —
  // Decision #15 reserves the serialization for a future
  // manifest-tier presentation; the UI handles it defensively.
  stale?: boolean;
}

// Canonical lowercase UUID (crypto.randomUUID output): keeps agent-<id> a
// valid Kubernetes name and lets callers reject malformed ids before SQL.
export const AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** #135 — a Keycloak user `sub` (canonical UUID). Case-insensitive shape
 *  check only: the UI uses it to decide "this is a sub, add it directly"
 *  vs "this is a username, look it up". The server never shape-checks a
 *  sub; the workspace stores subs verbatim. */
export const USER_SUB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Agent {
  id: string;
  name: string;
  description: string;
  ownerSub: string;
  harness: Harness;
  storageMode: StorageMode;
  volumeName: string;
  sharedVolumeName: string | null;
  generation: number;
  // The gateway sandbox name (#80, ADR-010 amendment), <= 19 chars — a
  // generated DB column (migration 005), never written by the app.
  sandboxName: string;
  // #366 — the offering release this agent was created from, if any. Absent
  // = an agent created the old way: its image/resources still come from the
  // harness catalog. Present = the recorded image and resources are the
  // runtime on every create/recreate; the catalog never substitutes.
  offering?: AgentOfferingRelease;
  // #367 (round 1) — the offering's allowed hosts the admin ceiling refused
  // at provision time (recorded, never composed) and the last start failure
  // code for an offering agent. Both are provisioning state, not policy:
  // the composer still filters every host and the setup read names them.
  offeringPendingOpenings?: string[];
  offeringStartError?: string;
  /** #367 r5 — a recorded provider-attach failure the next same-key request
   *  resumes (names + typed code only). */
  offeringAttachFailure?: { code: string; providers: string[] };
  /** #367 r6 — the offering's allowed hosts and a host-write failure the
   *  next same-key request resumes. */
  offeringAllowedHosts?: string[];
  offeringHostsError?: string;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

/** #366 — the service pair an agent publishes through the proxied-app
 *  surface. A recorded offering's `web` interface wins; an offering that
 *  declares no web interface is never exposed through the harness catalog's
 *  pair (owner decision 2026-12-03). An agent created the old way keeps the
 *  catalog row's declaration unchanged. */
export interface AgentExposure {
  serviceName: string;
  targetPort: number;
}

export function agentExposure(
  agent: Pick<Agent, 'offering'>,
  catalogRow: Pick<HarnessCatalogEntry, 'exposedPort' | 'serviceName'> | undefined,
): AgentExposure | undefined {
  if (agent.offering !== undefined) {
    // A corrupted stored release must degrade to "no exposure" on read paths,
    // never throw: the recorded pair is used only when it is structurally
    // sound (the composer answers the typed refusal on create/recreate). The
    // optional chains and the `web !== null` guard cover a hand-edited row
    // (`runtime`/`interface`/`web` may be JSON null).
    const web = agent.offering.runtime?.interface?.web;
    if (
      web !== null &&
      typeof web === 'object' &&
      typeof web.serviceName === 'string' &&
      typeof web.port === 'number'
    ) {
      return { serviceName: web.serviceName, targetPort: web.port };
    }
    return undefined;
  }
  if (
    catalogRow === undefined ||
    catalogRow.exposedPort === null ||
    catalogRow.exposedPort === undefined ||
    catalogRow.serviceName === null ||
    catalogRow.serviceName === undefined ||
    !isExposureDeclared(catalogRow)
  ) {
    return undefined;
  }
  return { serviceName: catalogRow.serviceName, targetPort: catalogRow.exposedPort };
}

// #80: `agent-` + the first 13 hex digits of the uuid (no hyphens) = 19
// chars, matching the gateway's DNS-1123 sandbox-name cap
// (openshell-server grpc/mod.rs:149, v0.1.5: 19 + 2 + 19 + 2 + 19 = 61 for
// `<workspace>--<sandbox>--<service>`, under the 63-char DNS label limit).
export const AGENT_SANDBOX_NAME_PATTERN = /^agent-[0-9a-f]{13}$/;
export const SANDBOX_NAME_MAX_LENGTH = 19;

/** Mirrors the SQL generated column (migration 005) for the in-memory
 *  store and tests — SQL is authoritative, this is a pinned duplicate. */
export function agentSandboxName(agentId: string): string {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new Error(
      `agentSandboxName: agentId is not a canonical UUID: ${JSON.stringify(agentId)}`,
    );
  }
  return `agent-${agentId.replaceAll('-', '').slice(0, 13)}`;
}

export interface AgentShare {
  principalType: PrincipalType;
  principal: string; // a user `sub` or a full Keycloak group path (/devs)
  grantedBy: string; // sub of the owner or admin who granted it
  createdAt: string; // ISO
  /** #135 — `users.username` for a user principal whose row exists. Never
   *  set for a group (the full path is the display form) and never for a
   *  user with no row. Decorated on read projections and on the shares PUT;
   *  the store never writes it. */
  principalName?: string;
}

// Agent API (#78). Role of the caller on one agent; precedence owner > admin
// > shared. A caller with no role never sees the agent (404, ADR-011 amendment).
export type AgentRole = 'owner' | 'admin' | 'shared';

// Input bounds enforced by the API (the DB columns are unbounded text).
export const AGENT_DESCRIPTION_MAX_LENGTH = 500;
export const AGENT_PRINCIPAL_MAX_LENGTH = 255;
export const AGENT_SHARES_MAX = 100;

/**
 * A Keycloak full group path: `/name` or `/parent/child`. Shape only — the
 * length bound stays AGENT_PRINCIPAL_MAX_LENGTH at the call sites (#196).
 */
export function isFullGroupPath(value: string): boolean {
  if (value.length < 2 || !value.startsWith('/') || value.endsWith('/')) {
    return false;
  }
  if (value.includes('//') || value !== value.trim()) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

// #183 — the hard cap on GET /api/agents results (decision 2026-11-12):
// a load bound, not a browsing surface — no offset, no second page.
// The default `limit` IS this cap; larger values clamp to it.
export const AGENTS_LIST_MAX = 500;

/** #380 — the surface `Open` leads to on the Agents home card. */
export type AgentPrimaryInterface = 'chat' | 'terminal' | 'web';

// #508 (M37) — the resettable chat-channel supervision phase the reconciler
// records (`agent_runtime.channel_state`, written at
// `apps/backend/src/reconciler/loop.ts`): NULL = an absence just began (the
// 20 s grace is running), `connecting` = the grace elapsed / an ensure is
// due, `connected` = a live channel was recorded, `disconnected` = an ensure
// ran and a recheck is due, `unavailable` = the supervision bound, `none` =
// not a chat composition. The wire carries these five words only.
export const AGENT_CHANNEL_STATES = [
  'connecting',
  'connected',
  'disconnected',
  'unavailable',
  'none',
] as const;
export type AgentChannelState = (typeof AGENT_CHANNEL_STATES)[number];

/** #508 — the only `channel_state` shape that may ride the agent wire (the
 *  `wireErrorCode` rule): one of the five words, else `null`. A stored value
 *  outside the allow-list is dropped, so no text and no future phase word
 *  reaches the SPA; `null` (the DB's "absence just began") stays `null`. */
export function wireChannelState(value: string | null | undefined): AgentChannelState | null {
  return typeof value === 'string' && (AGENT_CHANNEL_STATES as readonly string[]).includes(value)
    ? (value as AgentChannelState)
    : null;
}

export interface AgentSummary extends Agent {
  status: AgentStatus;
  role: AgentRole;
  /** #135 — the owner's `users.username` (the Keycloak preferred_username
   *  snapshot at last login). Present only when the caller may read this
   *  agent (which every listed agent satisfies) and the owner's users row
   *  exists; absent = never signed in / name read failed, and the UI falls
   *  back to `ownerSub`. Never an email. */
  ownerName?: string;
  /** #380 — the surface `Open` leads to, computed by the LIST route from the
   *  recorded offering primary or the harness catalog declaration. Absent =
   *  not computed/degraded; the SPA falls back to the agent page. */
  primaryInterface?: AgentPrimaryInterface;
  // #373 — the durable failure code behind the projected `error` (the
  // `agent_runtime.last_error` word, e.g. `session_channel_unavailable`), so
  // the UI can show the actionable remedy instead of a bare "Error". A fixed
  // code ONLY — never gateway text, never a path or a secret. Absent = no
  // recorded failure.
  errorCode?: string | null;
  // #508 (M37) — the reconciler's chat-channel phase, so the SPA can show a
  // "connecting" chat state between `running` and the channel being ready
  // (S23: the 20 s grace is otherwise invisible). Set on the two aggregate
  // reads (`GET /api/agents` and `GET /api/agents/:id`) beside `errorCode`
  // and allow-listed on read (`wireChannelState`); the lifecycle answers
  // omit it, like `errorCode`. Absent/null = no phase recorded (an absence
  // just began, or the read degraded) — never text.
  channelState?: AgentChannelState | null;
  // #374 — the idle-stop projection. All optional/additive so old fixtures
  // and call sites compile: `stopReason` = `'idle'` after a platform idle
  // stop (the UI word is "Sleeping"); `idleStopAt` = the warning deadline
  // (only while the desired state is `running`); `keepRunningUntil` = the
  // owner switch's expiry (absent = off).
  stopReason?: 'idle' | null;
  idleStopAt?: string | null;
  keepRunningUntil?: string | null;
  // #111 — pending network requests badge count. Optional: absent = no
  // badge (the counts dep is not wired or the read failed).
  pendingNetworkRequests?: number;
  // #201 — live presence from the OSC 7501 tap (M12 12.2). Optional,
  // three-state like `pendingNetworkRequests` above: absent = the
  // presence layer is not wired or its read failed; `null` = polled, no
  // live presence (pod not running / no session / nothing fresh);
  // object = live presence.
  presence?: AgentPresence | null;
  // #113 — the console proxy path of the agent's exposed web UI
  // (`/apps/<id>/`). Optional: absent = not computed. The DETAIL route
  // sets it (`null` = this agent's harness declares no exposure); the
  // LIST route sets it only when `primaryInterface === 'web'` (#380); the
  // lifecycle responses still omit it — the rule lives server-side
  // (`isExposureDeclared`), the SPA never derives it.
  appPath?: string | null;
}

/** #373 — the only `last_error` shape that may ride the agent wire: one
 *  lowercase code word. Anything else (a legacy text row, a gateway message
 *  that escaped its map) is dropped to `null` by the read routes, so the
 *  wire can never carry content even if the column is corrupted. */
export function wireErrorCode(lastError: string | null | undefined): string | null {
  return typeof lastError === 'string' && /^[a-z][a-z0-9_]*$/.test(lastError) ? lastError : null;
}

// #183 — the GET /api/agents envelope (decision 2026-11-12): `agents` is
// the same per-item shape as before (AgentSummary[]); `total` is the
// untruncated count of agents the caller may see (SELECT COUNT over the
// same visibility predicate); `truncated` = total > agents.length.
export interface AgentListResponse {
  agents: AgentSummary[];
  total: number;
  truncated: boolean;
}

export interface AgentDetail extends AgentSummary {
  shares: AgentShare[];
}

// #374 — `PUT /api/agents/:id/keep-running` (owner/admin): `0` turns the
// switch off; a positive value is clamped to `maxKeepRunningMinutes`.
export interface KeepRunningRequest {
  minutes: number;
}

export interface KeepRunningResponse {
  keepRunningUntil: string | null; // ISO; null = off
  maxKeepRunningMinutes: number; // 0 = forbidden (the write answers 403)
}

/** `PUT` — the owner keep-running switch. */
export function agentKeepRunningPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/keep-running`;
}

/** #143 — one PVC kept by `DELETE /api/agents/:id?deleteData=false`. No
 *  size: `agents` never carried one (`004-agents.sql:6-22`) and a size
 *  re-derived at delete time would be a guess that drifts. */
export interface KeptVolume {
  pvcName: string; // `agent-<uuid>`; the only identifier purge accepts
  agentId: string; // the deleted agent's id (historical)
  agentName: string; // the name at deletion — a LABEL, not a key
  ownerSub: string; // who owns the kept data
  keptAt: string; // ISO
}

export interface KeptVolumeListResponse {
  volumes: KeptVolume[];
  /** true when more rows exist than fit in one list (`?limit=`, both lists). */
  truncated: boolean;
}

/** `GET` — the caller's own kept volumes (any session). */
export function keptVolumesPath(): string {
  return '/api/kept-volumes';
}

/** `DELETE` — purge one kept PVC by name (owner or admin). */
export function keptVolumePath(pvcName: string): string {
  return `/api/kept-volumes/${encodeURIComponent(pvcName)}`;
}

/** `GET` — every owner's kept volumes (`requireAdmin`). */
export function adminKeptVolumesPath(): string {
  return '/api/admin/kept-volumes';
}

export interface CreateAgentRequest {
  name: string;
  description?: string; // default ''
  harness: Harness;
  storageMode?: StorageMode; // default 'private'
  sharedVolumeName?: string | null; // only with storageMode 'shared'
}

export interface UpdateAgentRequest {
  name?: string;
  description?: string;
}

export interface ShareGrantRequest {
  principalType: PrincipalType;
  principal: string; // a user `sub` or a full Keycloak group path (/devs)
}

export interface ReplaceSharesRequest {
  shares: ShareGrantRequest[];
}

export interface ReplaceSharesResponse {
  shares: AgentShare[];
}

/** #135 — `GET /api/agents/:id/user-lookup?username=` (owner/admin). */
export interface UserLookupResponse {
  sub: string;
  username: string; // the stored preferred_username, echoed
}
export const USER_NOT_FOUND_CODE = 'user_not_found';
export const USER_LOOKUP_UNAVAILABLE_CODE = 'user_lookup_unavailable';

/** #135 — the one path literal, shared by the route, the SPA client and
 *  the docs. The username is a query value (never a path segment) so an
 *  arbitrary username cannot create a second route shape. */
export function agentUserLookupPath(agentId: string, username: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/user-lookup?username=${encodeURIComponent(username)}`;
}

// Credential relay wire shapes (#87, ADR-012): the SPA's read surface for
// one agent's relayed credentials. There is deliberately no providerName
// and no value field in AgentCredential: the gateway-side reference stays
// server-side, and `value` is write-only in the POST request (never in any
// response type). Pinned by a unit test (JSON.stringify of a response
// contains no `value` key).
export interface AgentCredential {
  id: string; // uuid; the DELETE key
  name: string; // user label, unique per agent
  envVar: string; // placeholder env var the harness sees
  hosts: string[]; // exact hostnames, lowercase
  createdAt: string; // ISO
  /** #455 — the offering connection this credential satisfies, when linked.
   *  Absent for a row created before migration 040 or an unlinked one (the
   *  setup computation then keeps the name-equals-connection-id convention
   *  as the fallback). */
  connectionId?: string;
  /** #191 — present on the LIST response when the derivation ran: `true` = the
   *  live platform profile no longer matches the current regeneration (drifted
   *  or missing), so the credential cannot work and the user must replace it
   *  (or an operator converges). `false` = in sync. Absent when the derivation
   *  did not run (the create response, or the platform-profile / catalog read
   *  failed and the rows came back unmarked). */
  needsReEntry?: boolean;
}

export interface CreateCredentialRequest {
  name: string;
  envVar: string;
  hosts: string[];
  value: string; // write-only; never in any response type
  /** #455 — optional explicit link to a declared user connection of the
   *  agent's offering. The route refuses an unknown or organization
   *  connection (`invalid_connection_link`). */
  connectionId?: string;
}
