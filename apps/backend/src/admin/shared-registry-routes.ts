// Admin shared provider/volume registry routes (#92, 10.3; ADR-010 +
// ADR-012 amendments 2026-11-06). Every route carries
// `preHandler: app.requireAdmin` (the #90 decorator convention — 403
// `forbidden` BEFORE any lookup) plus the module error handler; the global
// session gate (invariant 4) and the unsafe-method Origin/Sec-Fetch-Site
// check run before these handlers.
//
// D3 — registration is METADATA over something that already exists: a
// shared provider must name a live gateway provider INSTANCE whose type
// resolves to a live platform profile (the console never creates a provider
// here — the value would have to reach it, which invariant 3 forbids), and
// a shared volume must be an existing PVC
// carrying `openshell.ai/sandbox-attachable: 'true'` (binding deliberately
// unchecked — an unbound claim is the admin's promise; the create path is
// where a missing claim fails). The checks read live gateway/Kubernetes
// state through the route deps; a failed check fails closed (500 — never
// register something whose state is unknown).
//
// Log lines carry the provider/volume name and the changed field names,
// never a payload (invariant 3).
import type {
  AvailableProviderProfile,
  SharedProvider,
  SharedVolume,
} from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';

import { callerFromRequest, SHARED_VOLUME_PVC_MISSING } from '../agents/access.js';
import { type AgentVolumes, ATTACHABLE_WORKSPACE_LABEL_KEY } from '../agents/volumes.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import { SharedBindingTakenError, SharedRegistryConflictError } from '../db/index.js';
import type { GatewayClient, ProfileLive, ProviderProfileCategory } from '../gateway/client.js';
import { PROFILE_CATEGORY_MAP } from '../ops/profiles.js';
import { adminRouteErrorHandlerFor } from './routes.js';
import type { SharedRegistryStore } from './store.js';
import {
  parseCreateSharedProviderBody,
  parseCreateSharedVolumeBody,
  parseUpdateSharedProviderBody,
} from './validation.js';

const ERROR_HANDLER = adminRouteErrorHandlerFor('admin shared registry');

export interface SharedRegistryRouteDeps {
  store: SharedRegistryStore;
  // D3 — the registration validations read live gateway state. The console
  // never creates providers here (invariant 3: the value would have to reach
  // it); an admin can only publish exposure the gateway already grants.
  // #92 r1 M2 / r2 — `getProvider` is the IDENTITY check and the profile
  // RESOLVER: the registry key is a provider INSTANCE name (the attach
  // composes `spec.providers` with it), the instance's `type` is the
  // profile id the instance was created from, and `listPlatformProfiles`
  // resolves it (they only coincide for the MaaS profiles — the `github`
  // instance is created from the `github-https` profile,
  // infra/dev-install/providers.md). Metadata only; never
  // `GetProviderCredentials` (invariant 3).
  gateway: Pick<GatewayClient, 'listPlatformProfiles' | 'listProviders' | 'getProvider'>;
  // D3 — the PVC existence/label check (volumes.getPvc, the existing seam).
  volumes: Pick<AgentVolumes, 'getPvc'>;
  // #92 r1 M3 — the console's workspace (`BackendConfig.workspace`): the
  // registration requires the PVC's `sandbox-attachable-workspace` label to
  // equal it (the gateway's resource admission rejects anything else).
  configWorkspace: string;
  // The admin group for `callerFromRequest` (the module convention —
  // network-policy-routes.ts passes it; review r1 L3).
  adminGroup: string | undefined;
  // #354 — the console's public origin: a `hosts` entry naming the console
  // host is refused (`400 console_host_reserved`; endpoint exclusivity,
  // S18). Optional like the other wiring: absent = no refusal.
  sessionChannel?: { publicOrigin: string };
}

// The proto enum's snake_case spellings are DERIVED from
// `PROFILE_CATEGORY_MAP` (ops/profiles.ts — the one spelling source; review
// r1 L2): inverting the map means a future proto enum member added there
// renders correctly here instead of silently falling back to
// 'unspecified'. The fallback stays the enum's zero value for anything
// unmapped.
const CATEGORY_TO_SNAKE_CASE: ReadonlyMap<ProviderProfileCategory, string> = new Map(
  Object.entries(PROFILE_CATEGORY_MAP).map(([spelling, value]) => [value, spelling]),
);

// #208 — the available-profiles listing's platform-profile cache window. The
// listing is UNCHANGED between a page load and its reload, so a reload inside
// the window costs no gateway round-trip; 30 s keeps the modal responsive
// after a profile edit in ANOTHER module (the credentials import writes
// profiles and has no wire into this one — its result surfaces within the
// TTL). Only the READ path caches: the registration POST resolves its
// profile LIVE, so a profile imported a second ago is registrable
// immediately (a cached read would 409 `shared_provider_unknown`).
const PLATFORM_PROFILES_TTL_MS = 30_000;

interface PlatformProfileCache {
  list(): Promise<ProfileLive[]>;
  invalidate(): void;
}

/**
 * #208 — a short-TTL, single-flight cache of the platform-profile listing
 * (the `agents/network-request-counts.ts` TTL shape). `list()` hands every
 * caller inside the window the SAME promise, so concurrent page loads
 * collapse into one gateway call; a REJECTED read is never cached (the
 * identity-guarded catch clears the slot), keeping a gateway failure
 * fail-closed per request rather than sticky for the TTL.
 */
function createPlatformProfileCache(
  gateway: Pick<GatewayClient, 'listPlatformProfiles'>,
  ttlMs: number = PLATFORM_PROFILES_TTL_MS,
): PlatformProfileCache {
  let entry: { value: Promise<ProfileLive[]>; expiresAt: number } | undefined;
  return {
    list() {
      const now = Date.now();
      if (entry !== undefined && entry.expiresAt > now) {
        return entry.value;
      }
      const value = gateway.listPlatformProfiles();
      const slot = { value, expiresAt: now + ttlMs };
      entry = slot;
      value.catch(() => {
        if (entry === slot) {
          entry = undefined;
        }
      });
      return value;
    },
    invalidate() {
      entry = undefined;
    },
  };
}

const SHARED_PROVIDER_UNKNOWN = {
  error: {
    code: 'shared_provider_unknown',
    message:
      'no live platform profile matches this provider instance; the profile the instance was created from may have been deleted or renamed',
  },
} as const;
// #92 r1 M2 / r2 — the identity check's distinct body: the registry key is
// the provider INSTANCE name; no instance carries it. The advice names the
// exact gateway command shape from `infra/dev-install/providers.md`.
const SHARED_PROVIDER_NO_INSTANCE = {
  error: {
    code: 'invalid_shared_provider',
    message:
      'no provider instance with this name exists on the gateway (the registry key is the provider instance name, e.g. `github`, not the type profile id, e.g. `github-https`; create the instance with `openshell provider create --name <registry key> --type <profile id>`)',
  },
} as const;
const SHARED_PROVIDER_EXISTS = {
  error: {
    code: 'shared_provider_exists',
    message: 'a shared provider with this name or display name already exists',
  },
} as const;
// #454 — a logical binding name is unique across the registry.
const SHARED_PROVIDER_BINDING_TAKEN = {
  error: {
    code: 'binding_ref_taken',
    message: 'a registration already answers this logical binding name',
  },
} as const;
const SHARED_PROVIDER_NOT_FOUND = {
  error: { code: 'shared_provider_not_found', message: 'shared provider not found' },
} as const;
const SHARED_VOLUME_EXISTS = {
  error: {
    code: 'shared_volume_exists',
    message: 'a shared volume with this name or display name already exists',
  },
} as const;
const SHARED_VOLUME_NOT_FOUND = {
  error: { code: 'shared_volume_not_found', message: 'shared volume not found' },
} as const;

export function registerSharedRegistryRoutes(
  app: FastifyInstance,
  deps: SharedRegistryRouteDeps,
): void {
  const { store, gateway, volumes, configWorkspace } = deps;
  // #208 — one cache per app instance: the available listing's profile read
  // is shared, the registration POST reads live and drops the window after a
  // successful insert.
  const platformProfiles = createPlatformProfileCache(gateway);

  // 1. Admin provider list — every registry row, display-name order (the
  //    store's order).
  app.get(
    '/api/admin/shared-providers',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (_req, reply) => {
      return reply.code(200).send(await store.listSharedProviders());
    },
  );

  // 2. Available — the gateway's provider INSTANCES projected for the
  //    registration modal (r2: the picker must offer the INSTANCE name —
  //    what the POST validates and the attach composes — not the profile
  //    id; `github` from `github-https` must be registrable). Each row
  //    joins the instance's profile through `instance.type`; an instance
  //    whose type matches no live profile stays LISTED with
  //    `profileFound: false` and profile-derived fallbacks — hidden rows
  //    would leave the admin with a 400 and nothing explaining it. Hosts +
  //    env-var NAMES are non-secret (ADR-012); no credential value exists
  //    anywhere in the projection. A gateway failure is the handler's 500
  //    `internal` with the cause logged (honest: the section shows its
  //    load-failure alert; the POST re-validates against the live state,
  //    fail-safe). #208 — the profile listing rides the 30 s single-flight
  //    cache (a reload inside the window costs no gateway round-trip; a
  //    rejected read is never cached), while the instance list and the
  //    registry rows are read live on every request.
  app.get(
    '/api/admin/shared-providers/available',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (_req, reply) => {
      const [instances, profiles, registered] = await Promise.all([
        gateway.listProviders(),
        // #208 — the profile listing is cached for PLATFORM_PROFILES_TTL_MS
        // (30 s, single-flight): an Administration page reload inside the
        // window costs no gateway round-trip. The instance list and the
        // registry rows stay live, so `registered` is never stale.
        platformProfiles.list(),
        store.listSharedProviders(),
      ]);
      const registeredNames = new Set(registered.map((row) => row.providerName));
      const byProfileId = new Map(profiles.map((profile) => [profile.id, profile]));
      const available: AvailableProviderProfile[] = instances.map((instance) => {
        const profile = byProfileId.get(instance.type);
        return {
          providerName: instance.name,
          type: instance.type,
          displayName: profile?.displayName ?? instance.name,
          category: profile
            ? (CATEGORY_TO_SNAKE_CASE.get(profile.category) ?? 'unspecified')
            : 'unspecified',
          hosts: profile
            ? [...new Set(profile.endpoints.map((endpoint) => endpoint.host))].sort()
            : [],
          // Sorted like `hosts` (review r1 L3): the modal's env-var picker
          // order must not follow the gateway's credential order — a stable
          // UI contract.
          envVars: profile
            ? [
                ...new Set(profile.credentials.flatMap((credential) => [...credential.envVars])),
              ].sort()
            : [],
          profileFound: profile !== undefined,
          registered: registeredNames.has(instance.name),
        };
      });
      return reply.code(200).send(available);
    },
  );
  // 3. Register a shared provider — metadata over a LIVE provider INSTANCE
  //    (D3 + r2: the converged instance-name contract). The registry key is
  //    the gateway provider INSTANCE name (the attach composes
  //    `spec.providers` with it); the instance's `type` is the profile id
  //    the instance was created from, so the profile is resolved THROUGH the
  //    instance. A profile exists but no instance carries the name → 400
  //    (the admin's input names nothing the gateway grants); an instance
  //    exists but its type matches no live profile → 409 (the profile was
  //    deleted/renamed under a live instance); every declared host must be
  //    an ENDPOINT of that profile AT PORT 443 (the composer emits 443 for
  //    `shared-provider` rules — a host only reachable on 8443 would
  //    register green and never be reachable) and the env var must be one
  //    of the profile's credential envVars (the row records the SELECTED
  //    name; the guards read the instance's stored names). #208 — this
  //    path's profile read
  //    is deliberately LIVE (not the available listing's 30 s cache): a
  //    profile imported a moment ago must be registrable at once; a
  //    successful registration drops the cache window so the modal's next
  //    load is a fresh read.
  app.post<{ Body: unknown }>(
    '/api/admin/shared-providers',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const parsed = parseCreateSharedProviderBody(req.body, deps.sessionChannel?.publicOrigin);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      let instance: { name: string; type: string };
      try {
        instance = await gateway.getProvider(parsed.value.providerName);
      } catch (err) {
        if (err instanceof SdkError && err.code === 'not_found') {
          return reply.code(400).send(SHARED_PROVIDER_NO_INSTANCE);
        }
        throw err;
      }
      const profiles = await gateway.listPlatformProfiles();
      const profile = profiles.find((candidate) => candidate.id === instance.type);
      if (profile === undefined) {
        return reply.code(409).send(SHARED_PROVIDER_UNKNOWN);
      }
      const endpointHosts = new Set(
        profile.endpoints
          .filter((endpoint) => endpoint.port === 443)
          .map((endpoint) => endpoint.host),
      );
      if (!parsed.value.hosts.every((host) => endpointHosts.has(host))) {
        return reply.code(400).send({
          error: {
            code: 'invalid_shared_provider',
            message: 'every host must be an endpoint host of the provider profile on port 443',
          },
        } as const);
      }
      // The registry row records the SELECTED env-var name; a profile may
      // declare several (the guards read the instance's stored credential
      // names at attach/create, so a multi-credential profile is still
      // checked in full). The selection must be one of them.
      const profileEnvVars = new Set(
        profile.credentials.flatMap((credential) => [...credential.envVars]),
      );
      if (!profileEnvVars.has(parsed.value.envVar)) {
        return reply.code(400).send({
          error: {
            code: 'invalid_shared_provider',
            message: 'envVar must be one of the provider profile credential env vars',
          },
        } as const);
      }
      const caller = callerFromRequest(req, deps.adminGroup);
      // #608 — GitHub App default-restricted: a provider whose profile is
      // github-https and no explicit accessRule was supplied is restricted
      // to its creator (admin bypass covers other admins; the creator is
      // the first allowed user). Existing rows keep their stored rule via
      // the migration DEFAULT everyone.
      const effectiveAccessRule =
        parsed.value.accessRule !== undefined
          ? parsed.value.accessRule
          : profile.id === 'github-https'
            ? { kind: 'restricted' as const, users: [caller.sub], groups: [] as string[] }
            : undefined;
      let row: SharedProvider;
      try {
        row = await store.insertSharedProvider({
          ...parsed.value,
          ...(effectiveAccessRule !== undefined ? { accessRule: effectiveAccessRule } : {}),
          createdBy: caller.sub,
        });
      } catch (err) {
        if (err instanceof SharedRegistryConflictError) {
          return reply.code(409).send(SHARED_PROVIDER_EXISTS);
        }
        if (err instanceof SharedBindingTakenError) {
          return reply.code(409).send(SHARED_PROVIDER_BINDING_TAKEN);
        }
        throw err;
      }
      // #208 — a write boundary in this module: the modal's next listing
      // must not be a snapshot taken before the registration.
      platformProfiles.invalidate();
      // #608 — provider name + kind only (ids, never user lists).
      auditWrite(req, AUDIT_EVENTS.sharedProviderCreate, {
        provider: row.providerName,
        accessRuleKind: row.accessRule.kind,
      });
      return reply.code(201).send(row);
    },
  );

  // 3b. Update a shared provider's ACL (#608). Administrator sets who may
  // attach; both create and this update are audited. Already-attached agents
  // keep their provider — only new attaches are refused (documented in api.md).
  app.patch<{ Params: { providerName: string }; Body: unknown }>(
    '/api/admin/shared-providers/:providerName',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const parsed = parseUpdateSharedProviderBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const row = await store.updateSharedProviderAccessRule(
        req.params.providerName,
        parsed.value.accessRule,
      );
      if (row === undefined) {
        return reply.code(404).send(SHARED_PROVIDER_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.sharedProviderUpdate, {
        provider: row.providerName,
        accessRuleKind: row.accessRule.kind,
      });
      return reply.code(200).send(row);
    },
  );

  // 4. Delete a shared provider — refused while attached (the RESTRICT FK
  //    is what makes the guard honest: the attachment count and the delete
  //    are decided in ONE statement, so an attach cannot slip between
  //    them); unknown row → 404 (after in-use: an attachment implies the
  //    row exists).
  app.delete<{ Params: { providerName: string } }>(
    '/api/admin/shared-providers/:providerName',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const outcome = await store.deleteSharedProviderGuarded(req.params.providerName);
      if (outcome.attachments > 0) {
        return reply.code(409).send({
          error: {
            code: 'shared_provider_in_use',
            message: `${outcome.attachments} agent(s) attach this shared provider; detach it from agents first`,
          },
        } as const);
      }
      if (!outcome.deleted) {
        return reply.code(404).send(SHARED_PROVIDER_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.sharedProviderDelete, { provider: req.params.providerName });
      return reply.code(204).send();
    },
  );

  // 5. Admin volume list — rows plus the attachedAgents count.
  app.get(
    '/api/admin/shared-volumes',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (_req, reply) => {
      return reply.code(200).send(await store.listSharedVolumesWithUsage());
    },
  );

  // 6. Register a shared volume — an existing admission-labeled PVC (D3).
  //    Binding deliberately unchecked: an unbound claim is the admin's
  //    promise; the create path is where a missing claim fails.
  app.post<{ Body: unknown }>(
    '/api/admin/shared-volumes',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const parsed = parseCreateSharedVolumeBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      let pvc: Awaited<ReturnType<AgentVolumes['getPvc']>>;
      try {
        pvc = await volumes.getPvc(parsed.value.pvcName);
      } catch (err) {
        // Fail-closed (CWE-209): the cause is logged by the handler; the
        // fixed body never carries it. Never register a volume whose
        // existence is unknown.
        req.log.error(
          { pvc: parsed.value.pvcName, err },
          'shared volume registration: PVC lookup failed',
        );
        return reply
          .code(500)
          .send({ error: { code: 'internal', message: 'internal error' } } as const);
      }
      if (!pvc.exists) {
        // #214 — the create path (agents/routes.ts) now answers the same
        // body; the constant lives in agents/access.ts (one vocabulary).
        return reply.code(400).send(SHARED_VOLUME_PVC_MISSING);
      }
      // #92 r1 M3 — the registration must be a SUPERSET of what the
      // boundary enforces at attach, not a subset. One error code
      // `shared_volume_not_attachable`, a reason-specific message:
      //  1. the attachable label (the gateway's admission requirement);
      //  2. the workspace label must equal the console's workspace
      //     (lessons.md: unlabeled or foreign-workspace PVCs are rejected
      //     when resource admission is on — a 201 here would only 502
      //     every create that uses the claim);
      //  3. ReadWriteMany (a RWO claim multi-attach-fails the second
      //     concurrent sandbox — the registry exists for 2+ agents);
      //  4. no agent label (an `agent-<uuid>` claim is somebody's private
      //     HOME; registering it would expose it to every console user).
      const reasons: string[] = [];
      if (!pvc.attachable) {
        reasons.push("does not carry the openshell.ai/sandbox-attachable: 'true' label");
      }
      if (pvc.workspaceLabel !== configWorkspace && pvc.workspaceLabel !== undefined) {
        reasons.push('is labeled for a different workspace');
      } else if (pvc.workspaceLabel === undefined) {
        reasons.push(
          `does not carry the workspace label ${ATTACHABLE_WORKSPACE_LABEL_KEY} (required by the gateway's resource admission)`,
        );
      }
      if (!pvc.accessModes.includes('ReadWriteMany')) {
        reasons.push('does not allow ReadWriteMany (a RWO claim cannot serve two agents)');
      }
      if (pvc.agentLabel !== undefined) {
        reasons.push(
          'is an agent-owned volume (agents-jukebox.io/agent label); a per-agent claim is never registrable as shared',
        );
      }
      if (reasons.length > 0) {
        return reply.code(400).send({
          error: {
            code: 'shared_volume_not_attachable',
            message: `the PVC ${reasons.join('; ')}`,
          },
        } as const);
      }
      const caller = callerFromRequest(req, deps.adminGroup);
      let row: SharedVolume;
      try {
        row = await store.insertSharedVolume({
          pvcName: parsed.value.pvcName,
          displayName: parsed.value.displayName,
          description: parsed.value.description,
          createdBy: caller.sub,
        });
      } catch (err) {
        if (err instanceof SharedRegistryConflictError) {
          return reply.code(409).send(SHARED_VOLUME_EXISTS);
        }
        throw err;
      }
      // The PVC name only (invariant 3).
      auditWrite(req, AUDIT_EVENTS.sharedVolumeCreate, { pvc: row.pvcName });
      return reply.code(201).send(row);
    },
  );

  // 7. Delete a shared volume — 404 for a missing row first, then refused
  //    while an agent uses it (the explicit EXISTS over
  //    agents.shared_volume_name, taken under the row's FOR UPDATE lock so
  //    an in-flight shared-mode create cannot slip past the guard).
  app.delete<{ Params: { pvcName: string } }>(
    '/api/admin/shared-volumes/:pvcName',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const outcome = await store.deleteSharedVolumeGuarded(req.params.pvcName);
      // #92 r1 — the store now answers `existed` (the pre-statement
      // existence): a missing registry row is 404 BEFORE the in-use bit,
      // so a dangling agents.shared_volume_name reference (an in-flight
      // create that raced an earlier delete) cannot mask the 404 with a
      // nonsensical "in use" for a volume that is not registered.
      if (!outcome.existed) {
        return reply.code(404).send(SHARED_VOLUME_NOT_FOUND);
      }
      if (outcome.inUse) {
        return reply.code(409).send({
          error: {
            code: 'shared_volume_in_use',
            message: 'an agent uses this shared volume as its storage; it cannot be deleted',
          },
        } as const);
      }
      if (!outcome.deleted) {
        return reply.code(404).send(SHARED_VOLUME_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.sharedVolumeDelete, { pvc: req.params.pvcName });
      return reply.code(204).send();
    },
  );
}
