// `POST /api/agents/from-offering` and `GET /api/agents/:id/setup` (#367,
// M25 item 25.4).
//
// The POST is the ONE provisioning entry point: idempotency first (the
// unique (owner, key) row), then the orchestration in
// `offerings/provision.ts`, then the unified error mapping. The GET is the
// names-only setup status; it follows the agent read's authorization
// matrix (owner, shared, admin may read; a stranger sees the same 404).
//
// Invariant 3: the request body is NEVER logged — an offering can carry
// inputs and a first task. The idempotency row stores the hash only. The
// setup response carries connection ids, kinds and binding refs, never a
// value.
import {
  type Agent,
  type AgentSetupResponse,
  type FromOfferingRequest,
  type Harness,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  OFFERING_IDEMPOTENCY_KEY_PATTERN,
  type ProvisionAgentResponse,
} from '@agents-jukebox/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HarnessStore, QuotasStore, SharedRegistryStore } from '../admin/index.js';
import {
  AGENT_LIMIT_REACHED,
  AGENT_NAME_TAKEN,
  type AgentErrorBody,
  agentError,
  callerFromRequest,
  INVALID_BODY,
  type LoadAgentForUser,
  routeErrorHandlerFor,
  STORAGE_QUOTA_EXCEEDED,
} from '../agents/access.js';
import { withAgentLock } from '../agents/agent-lock.js';
import type { AgentLimits } from '../agents/limits.js';
import { computeOfferingSetup } from '../agents/offering-setup.js';
import { type AgentRuntime, AgentRuntimeError } from '../agents/runtime.js';
import {
  checkSharedProviderAttach,
  SharedProviderAttachRefusal,
} from '../agents/shared-provider-attach.js';
import type { AgentStore } from '../agents/store.js';
import type { AgentVolumes } from '../agents/volumes.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { CredentialStore } from '../credentials/store.js';
import { AgentLimitReachedError, AgentNameTakenError } from '../db/index.js';
import type { Offerings } from '../offerings/index.js';
import {
  executeProvision,
  IdempotencyConflictError,
  ProvisionAgentDeletedError,
  ProvisionBindingUnresolvedError,
  type ProvisionDeps,
  ProvisionInProgressError,
  type ProvisionRequestStore,
  ProvisionStartCapRefused,
  ProvisionUnsupportedError,
  ProvisionVolumeError,
  TaskInputError,
} from '../offerings/provision.js';
import { assertOfferingReference } from '../offerings/sources.js';
import { OfferingError } from '../offerings/types.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import { adminCeilingAllows } from '../policy/network.js';
import { type NetworkCeilingProvider, resolveCeiling } from '../policy/network-ceiling.js';
import { checkRunningCap } from './routes.js';

export interface ProvisionRouteDeps {
  store: AgentStore;
  volumes: AgentVolumes;
  runtime: AgentRuntime;
  limits: AgentLimits;
  quotas?: QuotasStore;
  adminGroup: string | undefined;
  loadAgentForUser: LoadAgentForUser;
  networkGlobalAllow: readonly string[];
  networkCeiling?: NetworkCeilingProvider;
  harnessStore?: HarnessStore;
  sharedRegistry?: SharedRegistryStore;
  credentials?: { store: CredentialStore };
  listCredentialEnvVars?: (agentId: string) => Promise<readonly { name: string; envVar: string }[]>;
  platformProviders?: Record<Harness, string>;
  providerEnvVars?: (
    providerNames: readonly string[],
  ) => Promise<readonly { providerName: string; envVars: readonly string[] }[]>;
  sessionChannel?: { publicOrigin: string };
  offerings: Pick<Offerings, 'config' | 'resolveOffering'>;
  requests: ProvisionRequestStore;
  /** #368 r4 — the offering-skill confirmations for the setup readiness and
   *  the confirmation-guarded retry clear. Absent = a skills agent is never
   *  ready (fail closed). */
  skillInstalls?: {
    listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  };
  /** #369 — the first-task store (migration 031). Absent = a request that
   *  carries a first task fails closed instead of dropping it. */
  firstTasks?: {
    record(agentId: string, text: string, createdBy: string): Promise<void>;
  };
  /** The bounded concurrent-winner wait (#367 r1); absent = 7000 ms. */
  provisionPollMs?: number;
  /** The pending-claim lease (#367 r3); absent = 3x the poll window. */
  provisionLeaseMs?: number;
  /** The heartbeat timer during long steps (#367 r4); absent = 1000 ms. */
  provisionHeartbeatMs?: number;
  /** The per-agent lock's bounded wait for the provider-attach span
   *  (#367 r2); absent = the compiled 30 s default. */
  lockWaitMs?: number;
}

const provisionRouteErrorHandler = routeErrorHandlerFor('provision', INVALID_BODY);

const INVALID_NAME = agentError(
  'invalid_name',
  'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
);
const INVALID_IDEMPOTENCY_KEY = agentError(
  'invalid_idempotency_key',
  'idempotencyKey must be 8-128 characters of [A-Za-z0-9._~-]',
);
const OFFERING_FORM = agentError(
  'invalid_offering',
  'offering must carry exactly one of document or reference',
);
const FIRST_TASK_MAX_LENGTH = 4096;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

type Parsed = { ok: true; value: FromOfferingRequest } | { ok: false; body: AgentErrorBody };

/** The wire body (#367): `{ offering: {document|reference}, name, inputs?,
 *  firstTask?, idempotencyKey }`. A direct document is size-capped before
 *  it reaches the parser; neither form is logged. */
export function parseFromOfferingBody(body: unknown, maxDocumentBytes: number): Parsed {
  if (
    !isPlainObject(body) ||
    !hasOnlyKeys(body, ['offering', 'name', 'inputs', 'taskInputs', 'firstTask', 'idempotencyKey'])
  ) {
    return { ok: false, body: INVALID_BODY };
  }
  if (
    typeof body.name !== 'string' ||
    body.name.length < 1 ||
    body.name.length > NAME_MAX_LENGTH ||
    !NAME_PATTERN.test(body.name)
  ) {
    return { ok: false, body: INVALID_NAME };
  }
  if (
    typeof body.idempotencyKey !== 'string' ||
    !OFFERING_IDEMPOTENCY_KEY_PATTERN.test(body.idempotencyKey)
  ) {
    return { ok: false, body: INVALID_IDEMPOTENCY_KEY };
  }
  // The contract's wire spelling is `taskInputs` (the
  // provisioning-request fixture); the blueprint also names `inputs`. Both
  // are accepted, exactly one, and map to the shared type's `taskInputs`.
  if (body.inputs !== undefined && body.taskInputs !== undefined) {
    return { ok: false, body: INVALID_BODY };
  }
  const inputs = body.taskInputs ?? body.inputs ?? {};
  if (!isPlainObject(inputs)) {
    return { ok: false, body: INVALID_BODY };
  }
  if (
    body.firstTask !== undefined &&
    (typeof body.firstTask !== 'string' ||
      body.firstTask.length === 0 ||
      body.firstTask.length > FIRST_TASK_MAX_LENGTH)
  ) {
    // An empty task is never stored (the table's CHECK) and never delivered:
    // the caller meant no task, so name the input instead of failing later.
    return { ok: false, body: INVALID_BODY };
  }
  if (!isPlainObject(body.offering)) {
    return { ok: false, body: OFFERING_FORM };
  }
  const hasDocument = Object.hasOwn(body.offering, 'document');
  const hasReference = Object.hasOwn(body.offering, 'reference');
  if (hasDocument === hasReference) {
    return { ok: false, body: OFFERING_FORM };
  }
  let offering: FromOfferingRequest['offering'];
  if (hasDocument) {
    const document = body.offering.document;
    if (typeof document !== 'string' || Buffer.byteLength(document, 'utf8') > maxDocumentBytes) {
      return {
        ok: false,
        body: agentError('offering_invalid', 'offering document is missing or too large'),
      };
    }
    offering = { document };
  } else {
    const reference = body.offering.reference;
    if (
      !isPlainObject(reference) ||
      typeof reference.repository !== 'string' ||
      typeof reference.revision !== 'string' ||
      typeof reference.path !== 'string'
    ) {
      return { ok: false, body: INVALID_BODY };
    }
    try {
      assertOfferingReference({
        repository: reference.repository,
        revision: reference.revision,
        path: reference.path,
      });
    } catch (err) {
      if (err instanceof OfferingError) {
        return { ok: false, body: agentError(err.code, err.message) };
      }
      throw err;
    }
    offering = {
      reference: {
        repository: reference.repository,
        revision: reference.revision,
        path: reference.path,
      },
    };
  }
  return {
    ok: true,
    value: {
      offering,
      name: body.name,
      taskInputs: inputs,
      ...(body.firstTask !== undefined ? { firstTask: body.firstTask } : {}),
      idempotencyKey: body.idempotencyKey,
    },
  };
}

function setupResponse(agent: Agent, setup: AgentSetupResponse): ProvisionAgentResponse {
  return {
    agent: {
      id: agent.id,
      name: agent.name,
      offering: {
        id: agent.offering?.id ?? '',
        version: agent.offering?.version ?? '',
      },
    },
    setup,
  };
}

function sendRefusal(req: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof SharedProviderAttachRefusal) {
    return reply.code(err.status).send(err.body);
  }
  if (err instanceof IdempotencyConflictError) {
    return reply.code(409).send(agentError('idempotency_conflict', err.message));
  }
  if (err instanceof ProvisionInProgressError) {
    return reply.code(409).send(agentError('provisioning_in_progress', err.message));
  }
  if (err instanceof ProvisionAgentDeletedError) {
    return reply.code(409).send(agentError('provisioning_agent_deleted', err.message));
  }
  if (err instanceof ProvisionStartCapRefused) {
    return reply.code(409).send(err.body);
  }
  if (err instanceof ProvisionBindingUnresolvedError) {
    return reply.code(422).send({
      error: { code: 'binding_unresolved', message: err.message },
      requirements: ['binding_unresolved'],
    });
  }
  if (err instanceof ProvisionUnsupportedError) {
    return reply.code(422).send({
      error: {
        code: 'offering_unsupported',
        message: err.message,
      },
      requirements: [...err.requirements].sort(),
    });
  }
  if (err instanceof TaskInputError) {
    return reply.code(400).send(agentError('invalid_task_input', err.message));
  }
  if (err instanceof AgentLimitReachedError) {
    return reply.code(409).send(AGENT_LIMIT_REACHED(err.limit));
  }
  if (err instanceof AgentNameTakenError) {
    return reply.code(409).send(AGENT_NAME_TAKEN);
  }
  if (err instanceof ProvisionVolumeError) {
    return err.code === 'quota_exceeded'
      ? reply.code(507).send(STORAGE_QUOTA_EXCEEDED)
      : reply
          .code(502)
          .send(agentError('volume_provision_failed', 'the agent volume could not be provisioned'));
  }
  if (err instanceof OfferingError) {
    const status =
      err.code === 'offering_source_unavailable'
        ? 502
        : err.code === 'offering_unsupported'
          ? 422
          : err.code === 'source_not_approved' || err.code === 'offering_not_found'
            ? 400
            : 400;
    return reply.code(status).send(agentError(err.code, err.message));
  }
  if (err instanceof AgentRuntimeError) {
    req.log[err.httpStatus === 409 ? 'warn' : 'error'](
      { code: err.code, err: err.cause },
      `agent runtime: ${err.code}`,
    );
    return reply.code(err.httpStatus).send(agentError(err.code, err.message));
  }
  throw err;
}

export function registerProvisionRoutes(app: FastifyInstance, deps: ProvisionRouteDeps): void {
  const {
    store,
    volumes,
    runtime,
    limits,
    quotas,
    adminGroup,
    loadAgentForUser,
    networkGlobalAllow,
    networkCeiling,
    harnessStore,
    sharedRegistry,
    listCredentialEnvVars,
    platformProviders,
    providerEnvVars,
    sessionChannel,
    offerings,
    requests,
    provisionPollMs,
    provisionLeaseMs,
    provisionHeartbeatMs,
    skillInstalls,
    firstTasks,
  } = deps;
  const lockWaitMs = deps.lockWaitMs ?? 30_000;

  async function resolveBinding(bindingRef: string): Promise<string | undefined> {
    if (sharedRegistry === undefined) {
      return undefined;
    }
    const rows = await sharedRegistry.getSharedProvidersByNames([bindingRef]);
    return rows[0]?.providerName;
  }

  /** #368 r4 — skills without a confirmation for the current generation. */
  async function pendingSkillCount(agent: {
    id: string;
    generation: number;
    offering?: { skillRevisions?: readonly { id: string; revision: string }[] };
  }): Promise<number> {
    const revisions = agent.offering?.skillRevisions ?? [];
    if (revisions.length === 0) return 0;
    if (skillInstalls === undefined) return revisions.length;
    const confirmed = await skillInstalls.listConfirmed(agent.id, agent.generation);
    return revisions.filter((revision) => confirmed.get(revision.id) !== revision.revision).length;
  }

  async function listAttachedProviderNames(agentId: string): Promise<readonly string[]> {
    if (sharedRegistry === undefined) {
      return [];
    }
    return (await sharedRegistry.listAttachedSharedProviders(agentId)).map(
      (row) => row.providerName,
    );
  }

  // 1. Provision from an offering
  app.post<{ Body: unknown }>(
    '/api/agents/from-offering',
    { errorHandler: provisionRouteErrorHandler },
    async (req, reply) => {
      const parsed = parseFromOfferingBody(req.body, offerings.config.maxDocumentBytes);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      const caller = callerFromRequest(req, adminGroup);
      let cap = 0;
      if (!caller.admin) {
        cap =
          quotas === undefined
            ? limits.maxAgentsPerUser
            : (await quotas.getQuotas()).maxAgentsPerUser;
      }
      const ceiling = await resolveCeiling(networkCeiling, networkGlobalAllow);
      const provisionDeps: ProvisionDeps = {
        store,
        requests,
        offerings,
        approvedRegistries: offerings.config.approvedRegistries,
        platformDefaultPolicy: composeAgentPolicy({}),
        getHarness: (harness) =>
          harnessStore === undefined
            ? Promise.resolve(undefined)
            : harnessStore.getHarness(harness),
        resolveBinding,
        attachSharedProviders: async (agentId, providerNames) => {
          const row = await store.getAgentWithShares(agentId);
          if (row === undefined) {
            throw new AgentRuntimeError('agent_runtime_failed');
          }
          if (sharedRegistry === undefined) {
            return;
          }
          // The PUT's lock discipline (#342): guard + replace in one span, so
          // a concurrent credential write cannot validate against the state
          // this replace is about to change.
          await withAgentLock(agentId, lockWaitMs, async () => {
            await checkSharedProviderAttach(
              {
                sharedRegistry,
                harnessStore,
                platformProviders,
                providerEnvVars,
                listCredentialEnvVars,
                store,
                sessionChannel,
                logError: (obj, message) => req.log.error(obj, message),
              },
              row.agent,
              providerNames,
            );
            await sharedRegistry.replaceAgentSharedProviders(agentId, providerNames);
            await store.bumpConfigVersion(agentId);
          });
        },
        listAttachedProviderNames,
        listCredentialNames: async (agentId) =>
          listCredentialEnvVars === undefined
            ? []
            : (await listCredentialEnvVars(agentId)).map((row) => row.name),
        ceilingAllows: (host) => adminCeilingAllows(ceiling.globalAllow, host, ceiling.globalBlock),
        provisionVolume: async (input) => {
          await volumes.provision(input);
        },
        removeVolume: (volumeName) => volumes.remove(volumeName),
        start: async (agent) => {
          const refusal =
            quotas === undefined
              ? undefined
              : await checkRunningCap({ agent, caller, quotas, store, runtime });
          if (refusal !== undefined) {
            throw new ProvisionStartCapRefused(refusal);
          }
          await runtime.start(agent);
        },
        statusOf: (agent) => runtime.statusOf(agent),
        recordPendingOpenings: (agentId, hosts) => store.setOfferingPendingOpenings(agentId, hosts),
        recordAttachFailure: (agentId, failure) => store.setOfferingAttachFailure(agentId, failure),
        recordAllowedHosts: (agentId, hosts) => store.setOfferingAllowedHosts(agentId, hosts),
        recordHostsError: (agentId, code) => store.setOfferingHostsError(agentId, code),
        recordStartError: (agentId, code) => store.setOfferingStartError(agentId, code),
        clearStartError: (agentId) => store.clearOfferingStartError(agentId),
        ...(skillInstalls === undefined ? {} : { skillInstalls }),
        ...(firstTasks === undefined ? {} : { firstTasks }),
        ...(provisionPollMs !== undefined ? { provisionPollMs } : {}),
        ...(provisionLeaseMs !== undefined ? { provisionLeaseMs } : {}),
        ...(provisionHeartbeatMs !== undefined ? { provisionHeartbeatMs } : {}),
        cap,
      };
      try {
        const result = await executeProvision(provisionDeps, req.user.sub, parsed.value);
        // Committed-then-error (#275): a cap refusal or start failure after
        // the agent row committed still emits exactly one line. A completed
        // replay is a read and emits none.
        if (result.outcome !== undefined) {
          auditWrite(req, AUDIT_EVENTS.agentProvision, {
            agentId: result.agent.id,
            offeringId: result.agent.offering?.id ?? '',
            offeringVersion: result.agent.offering?.version ?? '',
            outcome: result.outcome,
          });
        }
        if (result.refusal !== undefined) {
          return reply.code(409).send(result.refusal);
        }
        // A replay answers 200 (the same body shape); a first provision 201.
        return reply
          .code(result.created ? 201 : 200)
          .send(setupResponse(result.agent, result.setup));
      } catch (err) {
        return sendRefusal(req, reply, err);
      }
    },
  );

  // 2. Setup status — names and refs only, never a value.
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/setup',
    { errorHandler: provisionRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const connections = lookup.agent.offering?.connections ?? [];
      const setup = await computeOfferingSetup({
        connections,
        resolveBinding,
        attachedProviderNames: await listAttachedProviderNames(lookup.agent.id),
        credentialNames:
          listCredentialEnvVars === undefined
            ? []
            : (await listCredentialEnvVars(lookup.agent.id)).map((row) => row.name),
      });
      for (const host of lookup.agent.offeringPendingOpenings ?? []) {
        setup.missing.push({ kind: 'network-opening', name: host, host });
      }
      if (lookup.agent.offeringHostsError !== undefined) {
        setup.missing.push({
          kind: 'hosts',
          name: 'hosts',
          code: lookup.agent.offeringHostsError,
        });
      }
      if (lookup.agent.offeringAttachFailure !== undefined) {
        setup.missing.push({
          kind: 'provider',
          name: lookup.agent.offeringAttachFailure.providers[0] ?? 'offering',
          providers: lookup.agent.offeringAttachFailure.providers,
          code: lookup.agent.offeringAttachFailure.code,
        });
      }
      if (lookup.agent.offeringStartError !== undefined) {
        setup.missing.push({
          kind: 'start',
          name: 'start',
          code: lookup.agent.offeringStartError,
        });
      }
      // #368 r4 — the skill-install state is part of readiness: an agent with
      // recorded skills and no confirmation for this generation is not ready.
      if ((await pendingSkillCount(lookup.agent)) > 0) {
        setup.missing.push({
          kind: 'start',
          name: 'skills',
          code: 'skill_install_pending',
        });
      }
      setup.ready = !setup.missing.some((entry) => entry.kind !== 'network-opening');
      return reply.code(200).send(setup);
    },
  );
}
