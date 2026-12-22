// Credential relay routes (#87, ADR-012 § Design 6): the three routes over
// one agent's relayed credentials. Every write (POST/DELETE) requires the
// owner (or an admin, invariants 4/8 + ADR-011), reads are shared-visible —
// the same split #85 lands for the config routes. `loadAgentForUser`
// resolves before the body is read; every by-id route forwards
// `lookup.status`/`lookup.body` unchanged.
//
// The value transits the backend exactly once per request: it is parsed
// into `fields.value`, registered in the scrubber, relayed to the gateway
// inside `createProvider`, and released in `finally`. **No** log call in
// this module may receive the body, the parsed fields or the value; every
// rejection message, log line and error body names the credential name,
// the env-var name, the provider name or an index — never a value, never a
// value prefix (invariant 3).

import { randomUUID } from 'node:crypto';

import {
  type AgentCredential,
  type Harness,
  type HarnessCatalogEntry,
  isChatCatalogDeclared,
} from '@agents-jukebox/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  AGENT_BUSY,
  AGENT_NOT_FOUND,
  type AgentCaller,
  type AgentErrorBody,
  agentError,
  callerFromRequest,
  type LoadAgentForUser,
  routeErrorHandlerFor,
} from '../agents/access.js';
import { AgentLockWaitTimeoutError, withAgentLock } from '../agents/agent-lock.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { GatewayClient, ProfileLive } from '../gateway/client.js';
import { profileContentEquals } from '../ops/profiles.js';
import { adminCeilingAllows } from '../policy/network.js';
import {
  type CeilingState,
  type NetworkCeilingProvider,
  resolveCeiling,
} from '../policy/network-ceiling.js';
import { credentialProviderName, regenerateCredentialProfile } from './profiles.js';
import { registerSecret } from './scrub.js';
import type { CredentialStore } from './store.js';
import {
  type AttachedSharedProvider,
  type TakenEnvVarSource,
  takenEnvVars,
} from './taken-env-vars.js';
import { type TeardownStep, teardownCredentialProvider } from './teardown.js';
import { parseCreateCredentialBody } from './validation.js';
import { forgetCredentialValue, rememberCredentialValue } from './value-relay.js';

export interface CredentialGateway {
  importPlatformProfiles: GatewayClient['importPlatformProfiles'];
  listPlatformProfiles: GatewayClient['listPlatformProfiles'];
  createProvider: GatewayClient['createProvider'];
  deleteProvider: GatewayClient['deleteProvider'];
  deleteProviderProfile: GatewayClient['deleteProviderProfile'];
  detachSandboxProvider: GatewayClient['detachSandboxProvider'];
}

export interface CredentialRouteDeps {
  store: CredentialStore;
  gateway: CredentialGateway;
  // #176 — the credential create joins the per-agent lock, so a create can
  // never interleave a delete's provider-name read/teardown (the window a
  // re-list cannot close: the provider create can land after the teardown's
  // allowMissing delete while the row is cascaded). REQUIRED (the
  // `networkGlobalAllow` precedent): a forgotten wiring must be a compile
  // error, not a silent orphan producer.
  agentExists: (agentId: string) => Promise<boolean>;
  // #176 — the lock's bounded wait (`AGENT_LOCK_WAIT_TIMEOUT_MS`, the
  // `AgentRouteDeps.lockWaitMs` shape). Optional-with-default 30_000; the
  // credential route tests omit it.
  lockWaitMs?: number;
  loadAgentForUser: LoadAgentForUser;
  // #85 § Design 4: always bumps so `restartRequired` becomes true; this
  // issue does not compute or cache the flag.
  bumpConfigVersion: (agentId: string) => Promise<unknown>;
  // #90 (9.4) — the agent harness's catalog row, read once per create: a
  // non-NULL `profileTemplate` is the provider profile's base. Optional so
  // DB-free credential tests stay unchanged; absent = today's generated
  // profile only.
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  // #177 — the admin ceiling at the create boundary. `networkGlobalAllow`
  // REQUIRED (the `AgentRouteDeps.networkGlobalAllow` precedent): a
  // forgotten wiring is a compile error, not an open ceiling.
  networkGlobalAllow: readonly string[];
  // #91 — the live ceiling source; optional like the agents block's
  // wiring: absent = the `networkGlobalAllow` fallback above, so DB-free
  // test apps behave as before.
  networkCeiling?: NetworkCeilingProvider;
  // #184 — the per-agent credential cap. REQUIRED (the
  // `networkGlobalAllow` precedent): a forgotten wiring compiles nowhere.
  // 0 = the cap is disabled (the limits.ts 0-semantics).
  credentialMaxPerAgent: number;
  // #334 — the configured platform provider per harness
  // (`config.providers`, built from LAUNCH_PROVIDER_<HARNESS>). REQUIRED
  // (the `networkGlobalAllow` precedent): a forgotten wiring is a compile
  // error. '' = no platform provider attached, so the collision check and
  // its profile read are skipped for that harness.
  platformProviders: Record<Harness, string>;
  // #638 — the deployment configured a GitHub App: the agent carries the
  // `aj-github-<agentId>` provider slot which injects GITHUB_TOKEN.
  // Optional: absent (DB-free tests, a deployment with no App) = the name is
  // not reserved.
  githubReserved?: boolean;
  // #302 — the endpoint path a relayed credential's profile grants for one
  // harness, derived from the deployment's MaaS Anthropic base
  // (`relayEndpointPath`). Optional: absent = `/v1/**`, the pre-#302
  // composition (DB-free test apps). Production wires it from the
  // shared-env ConfigMap read at boot.
  endpointPathFor?: (harness: Harness) => string;
  // #342 (M30 30.3) — the attached shared providers' env-var NAMES for the
  // guard (one entry per name; a provider may return several). Optional
  // like `endpointPathFor`: absent = no shared-provider source, so DB-free
  // test apps keep their behavior. Production wires a LIVE-AWARE
  // derivation in app.ts: the registry row's recorded `envVar` unioned
  // with the keys its live instance injects (instance → type → profile),
  // read only in the second pass; no attached provider = no gateway read.
  listSharedProviderEnvVars?: (agentId: string) => Promise<readonly AttachedSharedProvider[]>;
  // #367 r2 — the admin group for the auto-start's running-cap caller, and
  // the post-commit hook that starts an offering agent when saving the last
  // required credential made its setup complete. Runs AFTER the per-agent
  // lock (the runtime takes it) and never changes this response.
  adminGroup?: string;
  afterCredentialCreated?: (agentId: string, caller: AgentCaller) => Promise<void>;
}

export const CREDENTIAL_BODY_MAX_BYTES = 64 * 1024;

// Error bodies are constants in the `agents/access.ts` `agentError(...)`
// shape; codes are the unified error vocabulary of the relay.
const INVALID_BODY: AgentErrorBody = agentError(
  'invalid_body',
  'request body must be a JSON object with name, envVar, hosts and value',
);
const CREDENTIAL_NAME_TAKEN: AgentErrorBody = agentError(
  'credential_name_taken',
  'an agent credential with this name already exists',
);
// #455 — one credential per connection (the partial unique index).
const CREDENTIAL_CONNECTION_TAKEN: AgentErrorBody = agentError(
  'credential_connection_taken',
  'another credential is already linked to this connection; delete or unlink it first',
);
const CREDENTIAL_NOT_FOUND: AgentErrorBody = agentError(
  'credential_not_found',
  'agent credential not found',
);
const CREDENTIAL_PROVIDER_FAILED: AgentErrorBody = agentError(
  'credential_provider_failed',
  'the agent credential provider could not be created',
);
const CREDENTIAL_DELETE_FAILED: AgentErrorBody = agentError(
  'credential_delete_failed',
  'the agent credential could not be deleted; it is still listed',
);
const CREDENTIAL_CEILING_UNAVAILABLE: AgentErrorBody = agentError(
  'credential_ceiling_unavailable',
  "the administrator's network policy could not be read; the credential was not created",
);
// #184 — the per-agent credential cap (409, the caller can resolve it
// by deleting a credential; the same resolution class as
// credential_name_taken).
const CREDENTIAL_LIMIT_REACHED: AgentErrorBody = agentError(
  'credential_limit_reached',
  'the agent already has the maximum number of credentials; delete one to add another',
);
// #334 — the platform-provider env check could not read the live profile
// list. Fail closed: nothing is written; the user retries. Fixed copy;
// never the gateway text (invariant 3).
const CREDENTIAL_ENV_CHECK_UNAVAILABLE: AgentErrorBody = agentError(
  'credential_env_check_unavailable',
  "the platform provider's environment variables could not be read; retry",
);
// #334/#394/#343 — only env-var names, credential names and the platform
// provider name (all non-secret) are echoed; the value never reaches this
// path (the guard precedes registerSecret). ONE code
// (`credential_env_var_conflict`), one sentence per source; a
// harness-consumed name wins over a live profile that also declares it,
// because "pick a name the harness does not consume" is the actionable
// remedy. Kept as a named function, not the
// `CREDENTIAL_ENV_VAR_CONFLICT` constant, which agents/access.ts exports
// with the different fixed 502 remedy sentence.
type EnvVarConflictSource = TakenEnvVarSource;

function credentialEnvVarConflict(envVar: string, source: EnvVarConflictSource): AgentErrorBody {
  let message = `${envVar} is reserved or in use; choose a different environment variable name`;
  switch (source.kind) {
    case 'harness':
      message = `${envVar} is consumed by the ${source.harness} harness (x-api-key) and would override the platform provider's bearer token; choose a different environment variable name`;
      break;
    case 'platform-provider':
      message = `${envVar} is already provided by the platform provider ${source.providerName}; choose a different environment variable name`;
      break;
    case 'shared-provider':
      message = `${envVar} is already provided by the shared provider ${source.providerName}; choose a different environment variable name`;
      break;
    case 'channel':
      message = `${envVar} is reserved by the console for this agent's session channel; choose a different environment variable name`;
      break;
    case 'github':
      message = `${envVar} is reserved by the console for the GitHub access provider; choose a different environment variable name`;
      break;
    case 'credential':
      message = `${envVar} is already used by the agent credential ${source.credentialName}; choose a different environment variable name`;
      break;
  }
  return agentError('credential_env_var_conflict', message);
}
// #177 — the refused body is built inline per refusal (the message names
// the refused hosts: hosts are non-secret — the list response already
// returns them; never a value, invariant 3). The code is a documented
// literal beside the other constants.
const CREDENTIAL_HOST_REFUSED_CODE = 'credential_host_refused';

// #248 — the step names the failed leg; the union makes the map exhaustive
// (a fourth step is a compile error, not a silently mislabelled log line).
const DELETE_TEARDOWN_MESSAGES: Record<TeardownStep, string> = {
  detach: 'agent credential delete failed: the provider could not be detached from the sandbox',
  provider: 'agent credential delete failed: the provider could not be deleted',
  profile: 'agent credential delete failed: the provider profile could not be deleted',
};
const COMPENSATION_TEARDOWN_MESSAGES: Record<TeardownStep, string> = {
  detach: 'agent credential create compensated: provider detach failed',
  provider: 'agent credential create compensated: provider delete failed',
  profile: 'agent credential create compensated: provider profile delete failed',
};

const credentialRouteErrorHandler = routeErrorHandlerFor('credential', INVALID_BODY);

export function registerCredentialRoutes(app: FastifyInstance, deps: CredentialRouteDeps): void {
  const {
    store,
    gateway,
    agentExists,
    loadAgentForUser,
    bumpConfigVersion,
    getHarness,
    networkGlobalAllow,
    networkCeiling,
    credentialMaxPerAgent,
    platformProviders,
    endpointPathFor,
    listSharedProviderEnvVars,
    adminGroup,
    afterCredentialCreated,
    githubReserved,
  } = deps;
  // #176 — the same compiled-in default as the agent DELETE/config PUT
  // (`AgentRouteDeps.lockWaitMs` in agents/routes.ts); production wires
  // AGENT_LOCK_WAIT_TIMEOUT_MS.
  const lockWaitMs = deps.lockWaitMs ?? 30_000;

  // 1. List — shared may read (requireOwner: false). Never `providerName`,
  // never a value.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/credentials',
    { errorHandler: credentialRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const rows = await store.list(req.params.id);
      if (rows.length === 0) {
        return reply.code(200).send(rows); // no gateway call for zero credentials
      }
      // #191 — the derived needs-re-entry marker. One platform-profile list per
      // non-empty read; never a stored column and never a 500: a failed read
      // answers the reference rows UNMARKED (one warn) and the next successful
      // list corrects the marker.
      try {
        const live = await gateway.listPlatformProfiles();
        const harnessRow = await getHarness?.(lookup.agent.harness);
        if (harnessRow === undefined) {
          // No catalog row (or a DB-free app): a null template could fabricate
          // a false marker, so the field is omitted.
          req.log.warn(
            { agentId: req.params.id, harness: lookup.agent.harness },
            'agent credentials: needsReEntry derivation skipped (no harness catalog row)',
          );
          return reply.code(200).send(rows);
        }
        const profileTemplate = harnessRow.profileTemplate ?? null;
        const liveById = new Map<string, ProfileLive>(live.map((profile) => [profile.id, profile]));
        const marked = rows.map((row) => {
          const desired = regenerateCredentialProfile({
            harness: lookup.agent.harness,
            providerName: credentialProviderName(row.id), // AgentCredential carries no providerName
            credentialName: row.name,
            envVar: row.envVar,
            hosts: row.hosts,
            profileTemplate,
            endpointPath: endpointPathFor?.(lookup.agent.harness),
          });
          const liveProfile = liveById.get(desired.profile.id);
          return {
            ...row,
            needsReEntry:
              liveProfile === undefined || !profileContentEquals(liveProfile, desired.profile),
          };
        });
        return reply.code(200).send(marked);
      } catch (err) {
        req.log.warn(
          { agentId: req.params.id, err },
          'agent credentials: needsReEntry derivation skipped (profile read or harness catalog lookup failed)',
        );
        return reply.code(200).send(rows);
      }
    },
  );

  // 2. Create — owner/admin only (requireOwner: true). Relay, store the
  // reference, never a column, never a log line (ADR-012 § Decision).
  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/credentials',
    { errorHandler: credentialRouteErrorHandler, bodyLimit: CREDENTIAL_BODY_MAX_BYTES },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const connections = lookup.agent.offering?.connections;
      const parsed = parseCreateCredentialBody(
        req.body,
        connections === undefined ? undefined : { connections },
      );
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const fields = parsed.value;
      let createdRow: AgentCredential | undefined;
      try {
        const answer = await withAgentLock(req.params.id, lockWaitMs, async () => {
          // #176 — liveness only, NOT an auth re-run: the row can vanish
          // between the auth lookup above and this acquisition (the
          // distinction the agent DELETE's in-lock re-check draws,
          // agents/routes.ts). A dead agent never gets a row read, a value
          // registered, a provider created.
          if (!(await agentExists(req.params.id))) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          // #177 — the admin ceiling at the create boundary (fail-closed, #91
          // deny precedence): a blocklisted host is refused even under an open
          // ['*'] ceiling. Hosts are already normalized/deduped/sorted by the
          // parser (validation.ts), matching the matcher's lowercase
          // semantics. The profile template cannot smuggle hosts: the
          // request's hosts always drive the endpoint list
          // (applyProfileTemplate + the route comment below), so checking
          // fields.hosts covers the final profile even with a template. The
          // check precedes randomUUID()/registerSecret: a refused request
          // never registers the value, never inserts a row, never calls the
          // gateway.
          let ceiling: CeilingState;
          try {
            ceiling = await resolveCeiling(networkCeiling, networkGlobalAllow);
          } catch (err) {
            req.log.error({ agentId: req.params.id, err }, 'agent credential: ceiling read failed');
            return reply.code(502).send(CREDENTIAL_CEILING_UNAVAILABLE);
          }
          const refused = fields.hosts.filter(
            (h) => !adminCeilingAllows(ceiling.globalAllow, h, ceiling.globalBlock),
          );
          if (refused.length > 0) {
            return reply
              .code(400)
              .send(
                agentError(
                  CREDENTIAL_HOST_REFUSED_CODE,
                  `hosts outside the administrator's network policy: ${refused.join(', ')}`,
                ),
              );
          }
          // #343 (M30 30.2) — a relayed credential whose env var is already
          // taken on this agent can never attach (the gateway refuses the
          // sandbox create with a duplicate-env error). Two lookups over the
          // one `takenEnvVars` composition, each before
          // randomUUID()/registerSecret(): nothing is written and no secret
          // is registered on a refusal.
          // 1. Relayed-row source only, with no gateway and no registry
          //    read: a variable held by an existing relayed credential is
          //    refused first, naming that row — a pre-existing row is never
          //    masked by a committed platform/harness key or a shared
          //    provider.
          // 2. On a miss, the live sources (each fail-closed, inside the
          //    lock, before randomUUID()/registerSecret()): the #334
          //    platform check keeps its live profile read when a platform
          //    provider is attached, and the #342 attached shared providers
          //    are read LIVE-AWARE (the registry row's recorded envVar
          //    unioned with the keys its live instance injects) so a key
          //    the row does not name cannot slip past. The final source
          //    comes from the same helper with the live profiles, the
          //    live-aware shared providers and the channel reservation —
          //    committed table ∪ live profile, the harness sentence winning
          //    inside it, and the channel name refused last (validation's
          //    JUKEBOX_ prefix already answers it at the boundary; defence
          //    in depth). No platform provider and no attached provider →
          //    neither read touches the gateway.
          // The row set and the catalog row are read once and reused; the
          // catalog row also feeds the profile template below.
          const platformProviderName = platformProviders[lookup.agent.harness];
          const harnessRow = await getHarness?.(lookup.agent.harness);
          const channelReserved = harnessRow !== undefined && isChatCatalogDeclared(harnessRow);
          const existingCredentials = await store.list(req.params.id);
          const rowTaken = takenEnvVars({
            harness: lookup.agent.harness,
            platformProviderName: '',
            liveProfiles: [],
            existingCredentials,
            channelReserved: false,
            githubReserved: githubReserved,
            sharedProviders: [],
          });
          const rowConflict = rowTaken.get(fields.envVar);
          if (rowConflict !== undefined) {
            return reply.code(400).send(credentialEnvVarConflict(fields.envVar, rowConflict));
          }
          let liveProfiles: ProfileLive[] = [];
          if (platformProviderName !== '') {
            try {
              liveProfiles = await gateway.listPlatformProfiles();
            } catch (err) {
              req.log.error(
                { agentId: req.params.id, err },
                'agent credential: platform profile read failed',
              );
              return reply.code(502).send(CREDENTIAL_ENV_CHECK_UNAVAILABLE);
            }
          }
          // #342 r3 — the attached shared providers' complete key sets,
          // read in this second pass only (a registry read tells whether
          // anything is attached; the instance→profile resolution runs only
          // when it is). A read failure fails closed like the platform read.
          let sharedProviders: readonly AttachedSharedProvider[] = [];
          try {
            sharedProviders = (await listSharedProviderEnvVars?.(req.params.id)) ?? [];
          } catch (err) {
            req.log.error(
              { agentId: req.params.id, err },
              'agent credential: shared provider env-var read failed',
            );
            return reply.code(502).send(CREDENTIAL_ENV_CHECK_UNAVAILABLE);
          }
          // The relayed rows were judged above; the final lookup carries the
          // live platform, the live-aware shared providers and the channel.
          const taken = takenEnvVars({
            harness: lookup.agent.harness,
            platformProviderName,
            liveProfiles,
            existingCredentials: [],
            channelReserved,
            githubReserved,
            sharedProviders,
          });
          const conflict = taken.get(fields.envVar);
          if (conflict !== undefined) {
            return reply.code(400).send(credentialEnvVarConflict(fields.envVar, conflict));
          }
          // Row-before-gateway ordering is deliberate: a row without a provider
          // is recoverable by DELETE; a provider without a row would be an
          // orphan the user cannot see or remove (ADR-012 § Design 6 step 5).
          const credentialId = randomUUID();
          const providerName = credentialProviderName(credentialId);
          // Belt and braces: the scrubber is the belt, the release is the
          // braces — the value is registered for the whole handler and
          // unregistered in `finally` whatever the outcome.
          const release = registerSecret(fields.value);
          // #381 — a push can relay this value for its TTL; in memory only.
          rememberCredentialValue(req.params.id, fields.name, fields.value);
          try {
            let row: AgentCredential;
            try {
              // #184 — D1: `credentialMaxPerAgent === 0` = the cap is disabled
              // (the limits.ts 0-semantics); otherwise the counted insert, at
              // the exact row-before-gateway position (ADR-012 § Design 6).
              row =
                credentialMaxPerAgent === 0
                  ? await store.insert({
                      id: credentialId,
                      agentId: req.params.id,
                      name: fields.name,
                      providerName,
                      hosts: fields.hosts,
                      envVar: fields.envVar,
                      ...(fields.connectionId !== undefined
                        ? { connectionId: fields.connectionId }
                        : {}),
                    })
                  : await store.insertWithinLimit(
                      {
                        id: credentialId,
                        agentId: req.params.id,
                        name: fields.name,
                        providerName,
                        hosts: fields.hosts,
                        envVar: fields.envVar,
                        ...(fields.connectionId !== undefined
                          ? { connectionId: fields.connectionId }
                          : {}),
                      },
                      credentialMaxPerAgent,
                    );
            } catch (err) {
              if (err instanceof Error && err.name === 'AgentCredentialNameTakenError') {
                return reply.code(409).send(CREDENTIAL_NAME_TAKEN);
              }
              if (err instanceof Error && err.name === 'AgentCredentialLimitError') {
                return reply.code(409).send(CREDENTIAL_LIMIT_REACHED);
              }
              if (err instanceof Error && err.name === 'AgentCredentialConnectionTakenError') {
                return reply.code(409).send(CREDENTIAL_CONNECTION_TAKEN);
              }
              // #444 — the cross-replica unique index refused a duplicate env
              // var; the same typed 400 as the pre-insert guard (never a 500).
              if (err instanceof Error && err.name === 'AgentCredentialEnvVarTakenError') {
                return reply
                  .code(400)
                  .send(
                    agentError(
                      'credential_env_var_conflict',
                      `${fields.envVar} is already used by another credential on this agent; choose a different environment variable name`,
                    ),
                  );
              }
              throw err;
            }
            // #191 — one composition for create, refresh and the list marker.
            // #90 (9.4): a stored catalog profile template is the base; the
            // request's env var and hosts still drive the credential entry and
            // the endpoint list (applyProfileTemplate).
            const regenerated = regenerateCredentialProfile({
              harness: lookup.agent.harness,
              providerName,
              credentialName: fields.name,
              envVar: fields.envVar,
              hosts: fields.hosts,
              profileTemplate: harnessRow?.profileTemplate ?? null,
              endpointPath: endpointPathFor?.(lookup.agent.harness),
            });
            if (regenerated.templateIgnored) {
              req.log.warn(
                { reason: regenerated.reason },
                'agent credential: harness profile template ignored (it failed validation)',
              );
            }
            try {
              const imported = await gateway.importPlatformProfiles([
                { profile: regenerated.profile, source: 'console' },
              ]);
              const failed = imported.diagnostics.some((d) => d.severity === 'error');
              if (failed) {
                throw new Error('provider profile import reported an error diagnostic');
              }
            } catch {
              await compensate(store, gateway, req, req.params.id, providerName, credentialId);
              return reply.code(502).send(CREDENTIAL_PROVIDER_FAILED);
            }
            try {
              await gateway.createProvider({
                name: providerName,
                type: providerName,
                credentials: { [fields.envVar]: fields.value },
                profileWorkspace: '',
              });
            } catch {
              // Any error (including REQUEST_OUTCOME_UNCERTAIN) compensates —
              // an uncertain outcome means the provider may exist without the
              // console seeing it; the compensation deletes it best-effort and
              // the user retries.
              await compensate(store, gateway, req, req.params.id, providerName, credentialId);
              return reply.code(502).send(CREDENTIAL_PROVIDER_FAILED);
            }
            // #443 — the line precedes the bump so a post-commit bump
            // failure cannot pre-empt it (the #275 shape): the row and the
            // provider are committed above, and the pending signal still
            // fails the request as today.
            auditWrite(req, AUDIT_EVENTS.credentialCreate, {
              agentId: req.params.id,
              credentialName: fields.name,
              providerName,
              envVar: fields.envVar,
              hostCount: fields.hosts.length,
            });
            // Always bumps (#85 § Design 4) — restartRequired becomes true.
            await bumpConfigVersion(req.params.id);
            createdRow = row;
            return reply.code(201).send(row);
          } finally {
            release();
          }
        });
        // #367 r2 — the lock is released before the hook (runtime.start takes
        // it); a hook failure never changes the committed credential answer.
        if (createdRow !== undefined && afterCredentialCreated !== undefined) {
          await afterCredentialCreated(req.params.id, callerFromRequest(req, adminGroup)).catch(
            (err) => {
              req.log.warn(
                { agentId: req.params.id, err },
                'credential create: offering auto-start failed',
              );
            },
          );
        }
        return answer;
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );

  // 3. Delete — owner/admin only (requireOwner: true). Detach → provider →
  // profile → row: the row is deleted LAST, so any failure leaves it, every
  // DELETE is retryable and partial gateway state is always reachable
  // (ADR-012 § Design 6, the DELETE invariant).
  //
  // #235 — the DELETE joins the same per-agent lock as the credential POST
  // (#176): authorization stays before the acquisition (ADR-011 order), and
  // the row read moves inside it, so a DELETE can no longer land between a
  // create's row insert and its provider create (the orphaned provider that
  // held the relayed secret with no row). A delete queued past the bound
  // answers the shipped 409 `agent_busy` and its closure is cancelled — it
  // wrote nothing, so a retry starts fresh.
  app.delete<{ Params: { id: string; credId: string } }>(
    '/api/agents/:id/credentials/:credId',
    { errorHandler: credentialRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      try {
        return await withAgentLock(req.params.id, lockWaitMs, async () => {
          // #235 — liveness only, NOT an auth re-run (the #176 shape above):
          // a queued delete must not touch an agent whose own DELETE already
          // released the gateway state.
          if (!(await agentExists(req.params.id))) {
            return reply.code(404).send(AGENT_NOT_FOUND);
          }
          // #235 — the race's whole window: a credential POST holds this key
          // from its row insert to its 201, so this read can only see a
          // completed credential.
          const existing = await store.get(req.params.id, req.params.credId);
          // One constant body for "unknown" and "another agent's credential".
          if (existing === undefined) {
            return reply.code(404).send(CREDENTIAL_NOT_FOUND);
          }
          const providerName = credentialProviderName(existing.id);
          const failures = await teardownCredentialProvider(gateway, providerName, {
            sandboxName: lookup.agent.sandboxName,
          });
          if (failures.length > 0) {
            for (const failure of failures) {
              req.log.error(
                {
                  agentId: req.params.id,
                  providerName,
                  step: failure.step,
                  code: failure.code,
                },
                DELETE_TEARDOWN_MESSAGES[failure.step],
              );
            }
            return reply.code(502).send(CREDENTIAL_DELETE_FAILED);
          }
          const deleted = await store.delete(req.params.id, existing.id);
          forgetCredentialValue(req.params.id, existing.name);
          if (!deleted) {
            // Vanished after this handler's read (a concurrent DELETE in the
            // cross-pod rollout window, #179): the gateway state is gone
            // either way; answer 404 with the same body.
            return reply.code(404).send(CREDENTIAL_NOT_FOUND);
          }
          // #443 — the line precedes the bump so a post-commit bump failure
          // cannot pre-empt it (the #275 shape): the row is deleted above,
          // and the pending signal still fails the request as today.
          auditWrite(req, AUDIT_EVENTS.credentialDelete, {
            agentId: req.params.id,
            credentialName: existing.name,
            providerName,
          });
          await bumpConfigVersion(req.params.id);
          return reply.code(204).send();
        });
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );
}

// Compensation order (ADR-012 § Design 6 step 8): provider → profile → row;
// each failing step logged separately (provider name only, never the value),
// and a failing compensation is an `error` log line naming what is left over —
// the response is still 502 with the fixed body. Runs inside the POST's held
// lock, so the teardown helper must never acquire it (#235, agent-lock.ts).
async function compensate(
  store: CredentialStore,
  gateway: CredentialGateway,
  req: FastifyRequest,
  agentId: string,
  providerName: string,
  credentialId: string,
): Promise<void> {
  const failures = await teardownCredentialProvider(gateway, providerName, {
    continueOnFailure: true,
  });
  for (const failure of failures) {
    req.log.error(
      { agentId, providerName, step: failure.step, code: failure.code },
      COMPENSATION_TEARDOWN_MESSAGES[failure.step],
    );
  }
  try {
    const deleted = await store.delete(agentId, credentialId);
    if (!deleted) {
      req.log.error(
        { agentId, providerName },
        'agent credential create compensated: the credential row was already gone',
      );
    }
  } catch (err) {
    req.log.error(
      { agentId, providerName, err },
      'agent credential create compensated: the credential row could not be deleted',
    );
  }
}
