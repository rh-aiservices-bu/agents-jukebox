// Provisioning from an offering document (#367, M25 item 25.4).
//
// One orchestration, pure of HTTP: resolve + accept the offering, gate the
// request on (owner, idempotency key), create the agent row with the
// recorded release, attach the offering's shared providers through the
// #342 guard, write the offering's allowed hosts under the admin ceiling,
// compute the setup status, and start the agent when nothing required is
// missing.
//
// Failure semantics (blueprint § Decisions 2 and 4):
//   - the unique `(owner_sub, idempotency_key)` row is the ONLY
//     cross-request gate; the per-agent lock is taken later by the runtime;
//   - a replay with the same hash returns the recorded agent and never
//     creates, attaches or starts twice;
//   - a crash after the agent insert leaves `agent_id` recorded, so the
//     same key resumes the remaining steps on the same agent;
//   - a provider/network/start-step failure never deletes the agent: the
//     response carries the agent plus the failed setup entry.
import { createHash, randomUUID } from 'node:crypto';

import {
  type Agent,
  type AgentConfig,
  type AgentOfferingRelease,
  type AgentSetupResponse,
  type AgentStatus,
  type FromOfferingRequest,
  type Harness,
  type Offering,
  type OfferingConnection,
  offeringImageDigest,
  type UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';

import type { AgentErrorBody } from '../agents/access.js';
import { type CredentialLink, computeOfferingSetup } from '../agents/offering-setup.js';
import { AgentRuntimeError } from '../agents/runtime.js';
import { SharedProviderAttachRefusal } from '../agents/shared-provider-attach.js';
import type { AgentStore } from '../agents/store.js';
import { AgentVolumeError, agentVolumeName } from '../agents/volumes.js';
import {
  AgentLimitReachedError,
  AgentNameTakenError,
  AgentSandboxNameTakenError,
} from '../db/index.js';
import type { AgentPolicy } from '../policy/filesystem.js';
import { validateOfferingBaseline } from '../policy/offering-baseline.js';
import {
  assertOfferingHarnessEnabled,
  validateOfferingImage,
  validateOfferingRuntime,
} from './accept.js';
import { OfferingError, type OfferingInput, type ResolvedOffering } from './types.js';
import { unsupportedOfferingRequirements } from './validate.js';

/** The idempotency ledger the route binds (SQL store or a test fake). */
export interface ProvisionRequestStore {
  get(ownerSub: string, idempotencyKey: string): Promise<ProvisionRequestView | undefined>;
  insert(
    ownerSub: string,
    idempotencyKey: string,
    requestHash: string,
    holder: string,
  ): Promise<{ row: ProvisionRequestView; inserted: boolean }>;
  /** Fenced publish: records the agent and moves the row to `created` only
   *  when this attempt still holds the row. False = a takeover happened. */
  recordAgent(
    ownerSub: string,
    idempotencyKey: string,
    agentId: string,
    holder: string,
  ): Promise<boolean>;
  /** Fenced failure mark: false = this attempt no longer holds the row. */
  markFailed(ownerSub: string, idempotencyKey: string, holder: string): Promise<boolean>;
  /** Atomically failed → pending with a new holder; exactly one retry wins. */
  takeOverFailed(ownerSub: string, idempotencyKey: string, holder: string): Promise<boolean>;
  /** Fenced heartbeat. */
  touch(ownerSub: string, idempotencyKey: string, holder: string): Promise<void>;
  /** Atomically take over a `pending` row whose lease expired, replacing the
   *  holder (the previous attempt's CAS updates then no-op). */
  takeOverStale(
    ownerSub: string,
    idempotencyKey: string,
    staleBefore: Date,
    holder: string,
  ): Promise<boolean>;
  /** Record the agent this attempt created BEFORE publication, fenced. */
  recordIntendedAgent(
    ownerSub: string,
    idempotencyKey: string,
    agentId: string,
    holder: string,
  ): Promise<boolean>;
  /** CAS rollback claim (#367 r6): deletes the row iff this attempt still
   *  holds it. ONLY a true result may be followed by agent/PVC deletion. */
  rollbackClaim(ownerSub: string, idempotencyKey: string, holder: string): Promise<boolean>;
  /** Fencing check for every mutating step after the claim (#367 r7). */
  holdsAttempt(ownerSub: string, idempotencyKey: string, holder: string): Promise<boolean>;
}

export type ProvisionRequestState = 'pending' | 'created' | 'failed';

export interface ProvisionRequestView {
  requestHash: string;
  state: ProvisionRequestState;
  intendedAgentId: string | null;
  agentId: string | null;
  /** The lease heartbeat (ISO); a pending row older than the lease is a
   *  crashed winner and may be taken over exactly once. */
  updatedAt: string;
}

export interface ProvisionDeps {
  store: Pick<
    AgentStore,
    | 'createAgent'
    | 'createAgentWithinLimit'
    | 'getAgentWithShares'
    | 'listOwnedAgents'
    | 'getConfig'
    | 'replaceConfig'
    | 'deleteAgent'
  >;
  requests: ProvisionRequestStore;
  /** Only the resolver: the route owns parsing and the size cap. */
  offerings: { resolveOffering(input: OfferingInput): Promise<ResolvedOffering> };
  approvedRegistries: readonly string[];
  /** The policy the sandbox receives, for the baseline check (offering
   *  agents are private-mode, so no shared mount). */
  platformDefaultPolicy: AgentPolicy;
  getHarness(
    harness: Harness,
  ): Promise<{ enabled: boolean; interfaces?: readonly string[] } | undefined>;
  /** Logical bindingRef -> registered provider name, or undefined. */
  resolveBinding(bindingRef: string): Promise<string | undefined>;
  /** Attach through the #342 guard (throws SharedProviderAttachRefusal). */
  attachSharedProviders(agentId: string, providerNames: readonly string[]): Promise<void>;
  listAttachedProviderNames(agentId: string): Promise<readonly string[]>;
  listCredentials(agentId: string): Promise<readonly CredentialLink[]>;
  ceilingAllows(host: string): boolean;
  provisionVolume(input: { agentId: string; volumeName: string; size: string }): Promise<void>;
  removeVolume(volumeName: string): Promise<void>;
  /** Cap-aware start (the route applies `checkRunningCap` first and throws
   *  `ProvisionStartCapRefused`; a runtime failure propagates). */
  start(agent: Agent): Promise<unknown>;
  statusOf(agent: Agent): Promise<AgentStatus>;
  recordPendingOpenings(agentId: string, hosts: readonly string[]): Promise<void>;
  recordAttachFailure(
    agentId: string,
    failure: { code: string; providers: string[] } | null,
  ): Promise<void>;
  recordAllowedHosts(agentId: string, hosts: readonly string[]): Promise<void>;
  recordHostsError(agentId: string, code: string | null): Promise<void>;
  recordStartError(agentId: string, code: string): Promise<void>;
  /** #368 r4 — confirmation-guarded: returns false and clears nothing when
   *  the recorded failure is a skill delivery error. */
  clearStartError(agentId: string): Promise<boolean>;
  /** #368 r4 — the offering-skill confirmations for a generation. Absent = a
   *  skills agent is always reported not-ready (fail closed). */
  skillInstalls?: {
    listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  };
  /** #369 — store the request's first task with the new agent. Absent = a
   *  request carrying a first task fails closed (it is never dropped). The
   *  text is conversation content: it is written once here and never logged,
   *  audited or copied into the agents row (invariant 9). */
  firstTasks?: {
    record(agentId: string, text: string, createdBy: string): Promise<void>;
  };
  /** Bounded wait for a concurrent winner to record its agent (#367 r1):
   *  default 7000 ms; tests set 0 to exercise the in-progress answer. */
  provisionPollMs?: number;
  /** The pending-claim lease (#367 r3): a row whose heartbeat is older than
   *  this may be taken over. Absent = 3x the poll window. */
  provisionLeaseMs?: number;
  /** The heartbeat timer during long steps (#367 r4); absent = 1000 ms. */
  provisionHeartbeatMs?: number;
  /** The per-user cap already resolved by the route (0 = no cap). Admins
   *  pass 0; the cap itself is never reimplemented here. */
  cap: number;
}

export type ProvisionOutcome = 'provisioned' | 'start-failed' | 'running-cap-refused';

export interface ProvisionResult {
  agent: Agent;
  setup: AgentSetupResponse;
  /** true = the request created the agent; false = an idempotent replay or
   *  a crash resume (the 200 path). */
  created: boolean;
  /** Present only when THIS request performed the provisioning work: the
   *  route writes exactly one `agent.provision` line with it (a completed
   *  replay is a read and emits nothing). */
  outcome?: ProvisionOutcome;
  /** The start route's own cap-refusal body (route answers 409 after the
   *  committed agent's audit line). */
  refusal?: AgentErrorBody;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super('the idempotency key was already used with a different request');
    this.name = 'IdempotencyConflictError';
  }
}

/** The ledger row exists but its winner has not recorded an agent yet
 *  (#367 r1): the same key must be retried, never probed with a second
 *  create. */
export class ProvisionInProgressError extends Error {
  constructor() {
    super('provisioning is in progress; retry with the same idempotency key');
    this.name = 'ProvisionInProgressError';
  }
}

/** The ledger says this key created an agent that no longer exists (#367
 *  r1): a retry must use a new key, never silently provision another. */
export class ProvisionAgentDeletedError extends Error {
  constructor() {
    super('the agent created by this idempotency key was deleted; use a new key');
    this.name = 'ProvisionAgentDeletedError';
  }
}

/** The max-running cap refused the auto-start (the start route's own body).
 *  The agent stays created and stopped; the route answers the same 409. */
export class ProvisionStartCapRefused extends Error {
  constructor(readonly body: AgentErrorBody) {
    super(body.error.message);
    this.name = 'ProvisionStartCapRefused';
  }
}

/** A required organization binding has no registered provider (#367 r2):
 *  the spec's own `binding_unresolved` code, never a generic requirement. */
export class ProvisionBindingUnresolvedError extends Error {
  constructor(readonly bindings: readonly string[]) {
    super(`required organization bindings are not registered: ${[...bindings].sort().join(', ')}`);
    this.name = 'ProvisionBindingUnresolvedError';
  }
}

/** A 422 `offering_unsupported` carrying every refused requirement name. */
export class ProvisionUnsupportedError extends Error {
  constructor(readonly requirements: readonly string[]) {
    super(
      `the offering cannot be served by this deployment: ${[...requirements].sort().join(', ')}`,
    );
    this.name = 'ProvisionUnsupportedError';
  }
}

/** A 400 for an unknown input, a missing required one, or a value outside
 *  the declared schema. The key is named; the value never is. */
export class TaskInputError extends Error {
  constructor(readonly input: string) {
    super(`task input ${input} is not valid for this offering`);
    this.name = 'TaskInputError';
  }
}

export class ProvisionVolumeError extends Error {
  constructor(readonly code: 'quota_exceeded' | 'provision_failed') {
    super('the agent volume could not be provisioned');
    this.name = 'ProvisionVolumeError';
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, stableValue(record[key])]),
    );
  }
  return value;
}

/** The canonical request hash: the offering form + name + inputs + first
 *  task, with the idempotency key itself EXCLUDED (decision 2026-12-06). */
export function provisionRequestHash(request: FromOfferingRequest): string {
  const offering =
    'document' in request.offering
      ? { document: request.offering.document }
      : {
          reference: {
            repository: request.offering.reference.repository,
            revision: request.offering.reference.revision,
            path: request.offering.reference.path,
          },
        };
  const canonical = JSON.stringify(
    stableValue({
      offering,
      name: request.name,
      taskInputs: request.taskInputs,
      firstTask: request.firstTask ?? null,
    }),
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesPattern(pattern: string, value: string): boolean {
  // The offering validator refused unsafe expressions at document
  // validation, so compiling here is bounded.
  return new RegExp(pattern, 'u').test(value);
}

function isValidUri(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function validateInputValue(
  connection: string,
  property: Record<string, unknown>,
  value: unknown,
): void {
  const type = property.type;
  if (type === 'string') {
    if (typeof value !== 'string') {
      throw new TaskInputError(connection);
    }
    const minLength = property.minLength;
    if (typeof minLength === 'number' && value.length < minLength) {
      throw new TaskInputError(connection);
    }
    if (property.format === 'uri' && !isValidUri(value)) {
      throw new TaskInputError(connection);
    }
    if (typeof property.pattern === 'string' && !matchesPattern(property.pattern, value)) {
      throw new TaskInputError(connection);
    }
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      throw new TaskInputError(connection);
    }
    return;
  }
  if (type === 'array') {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
      throw new TaskInputError(connection);
    }
    if (property.uniqueItems === true && new Set(value).size !== value.length) {
      throw new TaskInputError(connection);
    }
    const items: Record<string, unknown> = isPlainObject(property.items) ? property.items : {};
    for (const entry of value) {
      if (items.format === 'uri' && !isValidUri(entry)) {
        throw new TaskInputError(connection);
      }
      if (typeof items.pattern === 'string' && !matchesPattern(items.pattern, entry)) {
        throw new TaskInputError(connection);
      }
    }
    if (Array.isArray(property.enum)) {
      const allowed = property.enum as readonly string[];
      if (!value.every((entry) => allowed.includes(entry))) {
        throw new TaskInputError(connection);
      }
    }
    return;
  }
  throw new TaskInputError(connection);
}

/** Validate the caller's inputs against the offering's restricted schema,
 *  applying declared defaults explicitly. Returns the effective map. */
export function applyTaskInputs(
  offering: Offering,
  inputs: Record<string, unknown>,
): Record<string, unknown> {
  const schema = offering.configuration.inputSchema;
  for (const key of Object.keys(inputs)) {
    if (!Object.hasOwn(schema.properties, key)) {
      throw new TaskInputError(key);
    }
  }
  const effective: Record<string, unknown> = { ...inputs };
  for (const key of schema.required) {
    if (!Object.hasOwn(effective, key) && schema.properties[key]?.default === undefined) {
      throw new TaskInputError(key);
    }
  }
  // Declared defaults are applied explicitly (contract rule), required or
  // not: the harness receives the effective map, never "unset means the
  // consumer picks".
  for (const [key, property] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(effective, key) && property.default !== undefined) {
      effective[key] = property.default;
    }
  }
  for (const [key, property] of Object.entries(schema.properties)) {
    const value = effective[key];
    if (value === undefined) {
      continue;
    }
    validateInputValue(key, property as unknown as Record<string, unknown>, value);
  }
  return effective;
}

function requiredConnections(connections: readonly OfferingConnection[]): OfferingConnection[] {
  return connections.filter((connection) => connection.required);
}

/** Every requirement this deployment cannot serve, collected so the 422
 *  names all of them (never the first only), plus the required logical
 *  bindings with no registered provider. Interface support comes from the
 *  offering's selected harness catalog row (its declared `interfaces`),
 *  never a hardcoded all-supported list. */
async function collectUnsupported(
  deps: ProvisionDeps,
  offering: Offering,
): Promise<{ requirements: string[]; unresolvedBindings: string[] }> {
  const requirements: string[] = [];
  const harness = offering.runtime.harness as Harness;
  const row = await deps.getHarness(harness);
  try {
    assertOfferingHarnessEnabled(row);
  } catch (err) {
    requirements.push(
      err instanceof OfferingError && err.requirement !== undefined
        ? err.requirement
        : 'runtime.harness',
    );
  }
  try {
    validateOfferingImage(offering.runtime.image, deps.approvedRegistries);
  } catch (err) {
    requirements.push(
      err instanceof OfferingError && err.requirement !== undefined
        ? err.requirement
        : 'runtime.image',
    );
  }
  try {
    validateOfferingRuntime({
      cpu: offering.runtime.cpu,
      memory: offering.runtime.memory,
      volumeSize: offering.runtime.volumeSize,
      interface: offering.runtime.interface,
    });
  } catch (err) {
    requirements.push(
      err instanceof OfferingError && err.requirement !== undefined ? err.requirement : 'runtime',
    );
  }
  try {
    validateOfferingBaseline(offering.openshell.policy, deps.platformDefaultPolicy);
  } catch (err) {
    requirements.push(
      err instanceof OfferingError && err.requirement !== undefined
        ? err.requirement
        : 'openshell.policy',
    );
  }
  for (const requirement of unsupportedOfferingRequirements(offering, {
    harnesses: row?.enabled === true ? [harness] : [],
    interfaces: row?.enabled === true ? (row.interfaces ?? []) : [],
  })) {
    requirements.push(requirement.requirement);
  }
  const unresolvedBindings: string[] = [];
  for (const connection of requiredConnections(offering.configuration.connections)) {
    if (
      connection.source === 'organization' &&
      connection.bindingRef !== undefined &&
      (await deps.resolveBinding(connection.bindingRef)) === undefined
    ) {
      unresolvedBindings.push(connection.bindingRef);
    }
  }
  return {
    requirements: [...new Set(requirements)],
    unresolvedBindings: [...new Set(unresolvedBindings)],
  };
}

/** #368 r4 — how many recorded skills lack a confirmation for the agent's
 *  current generation. A missing seam fails closed. */
async function pendingSkillCount(deps: ProvisionDeps, agent: Agent): Promise<number> {
  const revisions = agent.offering?.skillRevisions ?? [];
  if (revisions.length === 0) return 0;
  if (deps.skillInstalls === undefined) return revisions.length;
  const confirmed = await deps.skillInstalls.listConfirmed(agent.id, agent.generation);
  return revisions.filter((revision) => confirmed.get(revision.id) !== revision.revision).length;
}

/** Append one missing entry unless the same kind+name+code is already there
 *  (#368 r5): a failed same-key retry keeps exactly one `start` failure and
 *  exactly one distinct `skill_install_pending` entry. */
function appendMissing(
  setup: AgentSetupResponse,
  entry: AgentSetupResponse['missing'][number],
): AgentSetupResponse {
  const duplicate = setup.missing.some(
    (existing) =>
      existing.kind === entry.kind &&
      existing.name === entry.name &&
      (existing.code ?? '') === (entry.code ?? ''),
  );
  if (duplicate) {
    return setup;
  }
  return { ready: false, missing: [...setup.missing, entry] };
}

/** The skill-install state is part of readiness (#368 r4): a skills agent
 *  without its confirmation rows never reports `ready`. */
function withSkillPending(setup: AgentSetupResponse): AgentSetupResponse {
  return appendMissing(setup, {
    kind: 'start',
    name: 'skills',
    code: 'skill_install_pending',
  });
}

async function setupForAgent(
  deps: ProvisionDeps,
  agent: Agent,
  connections: readonly OfferingConnection[],
): Promise<{ setup: AgentSetupResponse; connectionReady: boolean }> {
  const computed = await computeOfferingSetup({
    connections,
    resolveBinding: deps.resolveBinding,
    attachedProviderNames: await deps.listAttachedProviderNames(agent.id),
    credentials: await deps.listCredentials(agent.id),
  });
  const pending = await pendingSkillCount(deps, agent);
  return {
    setup: pending > 0 ? withSkillPending(computed) : computed,
    connectionReady: computed.ready,
  };
}

function releaseFor(resolved: ResolvedOffering): AgentOfferingRelease {
  const offering = resolved.offering;
  return {
    ...resolved.provenance,
    imageDigest: offeringImageDigest(resolved.provenance.image),
    runtime: {
      cpu: offering.runtime.cpu,
      memory: offering.runtime.memory,
      volumeSize: offering.runtime.volumeSize,
      interface: offering.runtime.interface,
    },
    policyBaseline: offering.openshell.policy,
    connections: offering.configuration.connections,
    // #380 — the Agents home card's provenance labels, recorded here so no
    // render/list path ever calls the Record Store.
    name: offering.metadata.name,
    role: offering.metadata.role,
  };
}

/** The resumed request's own agent, if the intended id names one that still
 *  matches this request (#457): adoption is by id, never by name. */
async function adoptableSurvivor(
  deps: ProvisionDeps,
  intendedAgentId: string,
  name: string,
  offering: Offering,
): Promise<Agent | undefined> {
  const found = await deps.store.getAgentWithShares(intendedAgentId);
  return found !== undefined &&
    found.agent.name === name &&
    found.agent.offering?.id === offering.metadata.id &&
    found.agent.offering?.version === offering.release.version
    ? found.agent
    : undefined;
}

async function createAgentRow(
  deps: ProvisionDeps,
  ownerSub: string,
  name: string,
  offering: Offering,
  release: AgentOfferingRelease,
  options: {
    /** The id to use on the first attempt (#457): the resumed row's intended
     *  id, or a fresh one already recorded by the caller. */
    initialId: string;
    /** The fenced intent re-record for a sandbox-name retry (#457): a new id
     *  must reach the ledger before its insert, never after it. Throws
     *  `ProvisionInProgressError` when this attempt lost the row. */
    recordRetryId(agentId: string): Promise<void>;
  },
): Promise<{ agent: Agent; created: boolean }> {
  let id = options.initialId;
  let volumeName = agentVolumeName(id);
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      await options.recordRetryId(id);
    }
    const input = {
      id,
      name,
      description: offering.metadata.role,
      ownerSub,
      harness: offering.runtime.harness as Harness,
      storageMode: 'private' as const,
      volumeName,
      sharedVolumeName: null,
      offering: release,
    };
    try {
      // The capped path is the store's row-locked counted insert — the same
      // write the create route performs, never a second cap implementation.
      const agent =
        deps.cap > 0
          ? await deps.store.createAgentWithinLimit(input, deps.cap)
          : await deps.store.createAgent(input);
      return { agent, created: true };
    } catch (err) {
      if (err instanceof AgentNameTakenError) {
        // This request owns the ledger row (#367 r1), so a taken name is a
        // genuine conflict: adoption happens only on the explicit
        // crash-before-record recovery path, never here.
        throw err;
      }
      if (err instanceof AgentLimitReachedError) {
        throw err;
      }
      // A generated sandbox-name collision is retried once with a fresh id
      // exactly like the create route.
      if (attempt === 0 && err instanceof AgentSandboxNameTakenError) {
        id = randomUUID();
        volumeName = agentVolumeName(id);
        continue;
      }
      throw err;
    }
  }
}

async function applyAllowedHosts(
  deps: ProvisionDeps,
  agentId: string,
  hosts: readonly string[],
): Promise<string[]> {
  const admitted = hosts.filter((host) => deps.ceilingAllows(host));
  const refused = hosts.filter((host) => !deps.ceilingAllows(host));
  const config: AgentConfig = await deps.store.getConfig(agentId);
  const next = new Set([...config.allowedHosts, ...admitted]);
  const update: UpdateAgentConfigRequest = {
    allowedHosts: [...next].sort(),
    env: config.env,
  };
  await deps.store.replaceConfig(agentId, update);
  return refused;
}

/** Pending network openings (recorded, never composed) and a start failure
 *  are setup entries too; neither one turns a satisfied connection into a
 *  missing one, but a start failure keeps `ready` false until it clears. */
function withProvisioningEntries(
  setup: AgentSetupResponse,
  pendingOpenings: readonly string[],
): AgentSetupResponse {
  return {
    ready: setup.ready,
    missing: [
      ...setup.missing,
      ...pendingOpenings.map((host) => ({
        kind: 'network-opening' as const,
        name: host,
        host,
      })),
    ],
  };
}

function withStartError(setup: AgentSetupResponse, code: string | undefined): AgentSetupResponse {
  if (code === undefined) {
    return setup;
  }
  return appendMissing(setup, { kind: 'start', name: 'start', code });
}

/** The remaining steps after the row exists: providers, hosts, setup. A
 *  provider/gateway refusal after the commit is a provisioning FAILURE
 *  (#367 r4): it propagates, the winner marks the row failed and the same
 *  key retries — never a silent partial success. */
async function finishProvisioning(
  deps: ProvisionDeps,
  agent: Agent,
  offering: Offering,
  guard?: () => Promise<void>,
): Promise<{ setup: AgentSetupResponse; startable: boolean }> {
  const providerNames: string[] = [];
  for (const connection of offering.configuration.connections) {
    if (connection.source === 'organization' && connection.bindingRef !== undefined) {
      const provider = await deps.resolveBinding(connection.bindingRef);
      if (provider !== undefined) {
        providerNames.push(provider);
      }
    }
  }
  const uniqueProviders = [...new Set(providerNames)];
  let attachFailure: AgentSetupResponse['missing'][number] | undefined;
  try {
    await guard?.();
    await deps.attachSharedProviders(agent.id, uniqueProviders);
    // Re-check before the success record: a takeover during the attach must
    // not let this attempt clear the winner's state (#458).
    await guard?.();
    await deps.recordAttachFailure(agent.id, null);
  } catch (err) {
    if (err instanceof SharedProviderAttachRefusal) {
      // Partial failure (#367 r5): the agent row and PVC are kept and
      // published with a names-only `provider` setup entry; the same key
      // later resumes the attach. Never a rollback.
      const failure = {
        code: err.body.error.code,
        providers: uniqueProviders,
      };
      await deps.recordAttachFailure(agent.id, failure);
      attachFailure = {
        kind: 'provider',
        name: uniqueProviders[0] ?? 'offering',
        providers: [...uniqueProviders],
        code: failure.code,
      };
    } else {
      throw err;
    }
  }
  const hosts = [...new Set(offering.configuration.defaults.allowedHosts)];
  await deps.recordAllowedHosts(agent.id, hosts);
  // Re-derived deterministically from the recorded host list (#367 r7): the
  // ceiling-refused marker survives a failed host write.
  const refused = hosts.filter((host) => !deps.ceilingAllows(host));
  await deps.recordPendingOpenings(agent.id, refused);
  let hostsFailure: AgentSetupResponse['missing'][number] | undefined;
  try {
    await guard?.();
    await applyAllowedHosts(deps, agent.id, hosts);
    // Re-check before the success record (#458): a takeover during the write
    // must not let this attempt clear the winner's state.
    await guard?.();
    await deps.recordHostsError(agent.id, null);
  } catch (err) {
    // A lost holder is control flow, never a host failure: recording it on
    // the takeover winner would fabricate a failure the winner never had
    // (#458; ADR-017 §4 p.1).
    if (err instanceof ProvisionInProgressError) {
      throw err;
    }
    // Partial failure (#367 r6): keep and publish the agent; the same key
    // resumes the host write from the recorded host list.
    const code = err instanceof Error ? err.name : 'hosts_write_failed';
    await deps.recordHostsError(agent.id, code);
    hostsFailure = { kind: 'hosts', name: 'hosts', code };
  }
  const { setup: computed, connectionReady } = await setupForAgent(
    deps,
    agent,
    offering.configuration.connections,
  );
  let setup = withProvisioningEntries(computed, refused);
  if (attachFailure !== undefined) {
    setup = { ready: false, missing: [...setup.missing, attachFailure] };
  }
  if (hostsFailure !== undefined) {
    setup = { ready: false, missing: [...setup.missing, hostsFailure] };
  }
  // The sandbox must start for its channel to install the skills, so the
  // START decision uses `startable` (connections/hosts/providers), while the
  // published setup carries the pending-skill state.
  return {
    setup,
    startable: connectionReady && attachFailure === undefined && hostsFailure === undefined,
  };
}

/** Start when the setup is complete; a cap refusal propagates (the route
 *  answers the start route's 409), any other failure is recorded and
 *  surfaced as a `start` setup entry instead of vanishing into a 502. */
async function startProvision(
  deps: ProvisionDeps,
  agent: Agent,
  setup: AgentSetupResponse,
  guard?: () => Promise<void>,
): Promise<{ setup: AgentSetupResponse; outcome: ProvisionOutcome; refusal?: AgentErrorBody }> {
  try {
    await guard?.();
    await deps.start(agent);
    // Re-check before clearing (#458): a takeover during the start must not
    // let this attempt touch the winner's recorded state.
    await guard?.();
    await deps.clearStartError(agent.id);
    return { setup, outcome: 'provisioned' };
  } catch (err) {
    // A rejected holder check is not a start failure: it must never write a
    // `start_failed` marker onto the takeover winner (#458; ADR-017 §4 p.1).
    if (err instanceof ProvisionInProgressError) {
      throw err;
    }
    if (err instanceof ProvisionStartCapRefused) {
      // Creation succeeded; only the start is deferred. Keep `created` and
      // surface the refusal as a `start` setup entry (the route also answers
      // the start route's 409).
      const code = err.body.error.code;
      await deps.recordStartError(agent.id, code);
      return {
        setup: withStartError(setup, code),
        outcome: 'running-cap-refused',
        refusal: err.body,
      };
    }
    const code = err instanceof AgentRuntimeError ? err.code : 'start_failed';
    await deps.recordStartError(agent.id, code);
    return { setup: withStartError(setup, code), outcome: 'start-failed' };
  }
}

function offeringInputOf(request: FromOfferingRequest): OfferingInput {
  return 'document' in request.offering
    ? { document: request.offering.document }
    : { reference: request.offering.reference };
}

function staleBefore(deps: ProvisionDeps): Date {
  const leaseMs = deps.provisionLeaseMs ?? 3 * (deps.provisionPollMs ?? 7000);
  return new Date(Date.now() - leaseMs);
}

async function assertHolder(
  deps: ProvisionDeps,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<void> {
  if (!(await deps.requests.holdsAttempt(ownerSub, idempotencyKey, holder))) {
    throw new ProvisionInProgressError();
  }
}

async function heartbeat(
  deps: ProvisionDeps,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): Promise<void> {
  await deps.requests.touch(ownerSub, idempotencyKey, holder).catch(() => undefined);
}

/** Keep a long step inside the lease (#367 r4): a 60 s PVC bind heartbeats
 *  well inside the default 21 s lease. Fenced by the attempt's holder. */
function startHeartbeat(
  deps: ProvisionDeps,
  ownerSub: string,
  idempotencyKey: string,
  holder: string,
): () => void {
  const timer = setInterval(() => {
    void heartbeat(deps, ownerSub, idempotencyKey, holder);
  }, deps.provisionHeartbeatMs ?? 1000);
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}

/** Bounded wait for a pending claim to settle (#367 r2). Returns the last
 *  read whenever the row is still `pending` — the caller then checks the
 *  lease (#367 r3) and either takes over a crashed winner or answers
 *  `provisioning_in_progress`, never a second create while the lease lives. */
async function waitForSettled(
  deps: ProvisionDeps,
  ownerSub: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<ProvisionRequestView> {
  const deadline = Date.now() + (deps.provisionPollMs ?? 7000);
  for (;;) {
    const row = await deps.requests.get(ownerSub, idempotencyKey);
    if (row === undefined) {
      throw new ProvisionInProgressError();
    }
    if (row.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    if (row.state !== 'pending' || row.agentId !== null) {
      return row;
    }
    if (Date.now() >= deadline) {
      return row;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
}

async function providerNamesFor(
  deps: ProvisionDeps,
  connections: readonly OfferingConnection[],
): Promise<string[]> {
  const names: string[] = [];
  for (const connection of connections) {
    if (connection.source === 'organization' && connection.bindingRef !== undefined) {
      const provider = await deps.resolveBinding(connection.bindingRef);
      if (provider !== undefined) {
        names.push(provider);
      }
    }
  }
  return [...new Set(names)];
}

/** A completed replay is a read — unless a recorded partial failure exists,
 *  in which case the SAME key resumes exactly that step (#367 r5). */
async function readProvision(deps: ProvisionDeps, agent: Agent): Promise<ProvisionResult> {
  let current = agent;
  const resumedPartial =
    current.offeringAttachFailure !== undefined ||
    current.offeringStartError !== undefined ||
    current.offeringHostsError !== undefined;
  const connections = current.offering?.connections ?? [];
  if (current.offeringAttachFailure !== undefined) {
    const names = await providerNamesFor(deps, connections);
    try {
      await deps.attachSharedProviders(current.id, names);
      await deps.recordAttachFailure(current.id, null);
    } catch {
      // Still refused: keep the recorded failure and publish it below.
    }
    const fresh = await deps.store.getAgentWithShares(current.id);
    if (fresh !== undefined) {
      current = fresh.agent;
    }
  }
  if (current.offeringHostsError !== undefined) {
    const recorded = current.offeringAllowedHosts ?? [];
    const refused = recorded.filter((host) => !deps.ceilingAllows(host));
    await deps.recordPendingOpenings(current.id, refused);
    try {
      await applyAllowedHosts(deps, current.id, recorded);
      await deps.recordHostsError(current.id, null);
    } catch {
      // Keep the recorded failure; it is published below.
    }
    const fresh = await deps.store.getAgentWithShares(current.id);
    if (fresh !== undefined) {
      current = fresh.agent;
    }
  }
  const { setup: base, connectionReady } = await setupForAgent(deps, current, connections);
  let setup = withProvisioningEntries(base, current.offeringPendingOpenings ?? []);
  if (current.offeringHostsError !== undefined) {
    setup = {
      ready: false,
      missing: [
        ...setup.missing,
        { kind: 'hosts', name: 'hosts', code: current.offeringHostsError },
      ],
    };
  }
  if (current.offeringAttachFailure !== undefined) {
    setup = {
      ready: false,
      missing: [
        ...setup.missing,
        {
          kind: 'provider',
          name: current.offeringAttachFailure.providers[0] ?? 'offering',
          providers: current.offeringAttachFailure.providers,
          code: current.offeringAttachFailure.code,
        },
      ],
    };
  }
  // A recorded hosts/attach failure that the retry above did not clear keeps
  // `startable` false exactly as on the first request (#458): starting here
  // would answer `ready: true` without the failure it still carries.
  const partialResolved =
    current.offeringHostsError === undefined && current.offeringAttachFailure === undefined;
  if (connectionReady && resumedPartial && partialResolved) {
    // The resumed step completed the setup: start now (the runtime treats an
    // already-running agent as an idempotent no-op), cap-aware. A skill
    // install can only happen once the sandbox runs, so pending skills do not
    // block the start; they keep the SETUP not-ready.
    const started = await startProvision(
      deps,
      current,
      withProvisioningEntries(base, current.offeringPendingOpenings ?? []),
    );
    setup = started.setup;
    // Re-read after the conditional clear: a typed skill failure survives it
    // and must stay surfaced on the retry.
    const fresh = await deps.store.getAgentWithShares(current.id).catch(() => undefined);
    if (fresh?.agent.offeringStartError !== undefined) {
      setup = withStartError(setup, fresh.agent.offeringStartError);
    }
  } else if (current.offeringStartError !== undefined) {
    setup = withStartError(setup, current.offeringStartError);
  }
  return { agent: current, setup, created: false };
}

async function readCompleted(
  deps: ProvisionDeps,
  row: ProvisionRequestView,
): Promise<ProvisionResult> {
  if (row.agentId === null) {
    throw new ProvisionAgentDeletedError();
  }
  const found = await deps.store.getAgentWithShares(row.agentId);
  if (found === undefined) {
    throw new ProvisionAgentDeletedError();
  }
  return readProvision(deps, found.agent);
}

/** Provision (or resume) one request. Throws the typed refusals; the route
 *  maps them to HTTP.
 *
 *  The claim is insert-first (#367 r1/r2): the UNIQUE (owner, key) row decides
 *  the winner in one statement, and the winner publishes `state='created'`
 *  with the agent id only after EVERY durable step (agent row, PVC, provider
 *  attach, allowed hosts) and the start attempt finished. A duplicate seeing
 *  `pending` waits bounded and then answers `provisioning_in_progress`; it
 *  never reads or mutates a half-provisioned agent. A failed row may be taken
 *  over exactly once. Rollback deletes only an agent this request created (or
 *  adopted from its own crashed attempt). */
export async function executeProvision(
  deps: ProvisionDeps,
  ownerSub: string,
  request: FromOfferingRequest,
): Promise<ProvisionResult> {
  const requestHash = provisionRequestHash(request);
  // The fencing token for THIS attempt (#367 r4): every ledger mutation is a
  // compare-and-set on it, so an attempt that lost the lease can neither
  // publish nor delete over the takeover.
  const attempt = randomUUID();
  const claim = await deps.requests.insert(ownerSub, request.idempotencyKey, requestHash, attempt);
  let resumedExistingRow = false;
  let intendedAgentId: string | null = null;
  if (!claim.inserted) {
    if (claim.row.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    if (claim.row.state === 'created') {
      return readCompleted(deps, claim.row);
    }
    if (claim.row.state === 'failed') {
      if (!(await deps.requests.takeOverFailed(ownerSub, request.idempotencyKey, attempt))) {
        throw new ProvisionInProgressError();
      }
      resumedExistingRow = true;
      intendedAgentId = claim.row.intendedAgentId;
    } else if (new Date(claim.row.updatedAt).getTime() < staleBefore(deps).getTime()) {
      // A crashed winner: the lease expired, take the pending claim over
      // exactly once (the atomic CAS decides among retries).
      if (
        !(await deps.requests.takeOverStale(
          ownerSub,
          request.idempotencyKey,
          staleBefore(deps),
          attempt,
        ))
      ) {
        throw new ProvisionInProgressError();
      }
      resumedExistingRow = true;
      intendedAgentId = claim.row.intendedAgentId;
    } else {
      const settled = await waitForSettled(deps, ownerSub, request.idempotencyKey, requestHash);
      if (settled.state === 'created') {
        return readCompleted(deps, settled);
      }
      if (settled.state === 'failed') {
        if (!(await deps.requests.takeOverFailed(ownerSub, request.idempotencyKey, attempt))) {
          throw new ProvisionInProgressError();
        }
        resumedExistingRow = true;
        intendedAgentId = settled.intendedAgentId;
      } else if (settled.agentId !== null) {
        // Defensive: an id without `created` is not a publishable agent.
        throw new ProvisionInProgressError();
      } else if (
        new Date(settled.updatedAt).getTime() < staleBefore(deps).getTime() &&
        (await deps.requests.takeOverStale(
          ownerSub,
          request.idempotencyKey,
          staleBefore(deps),
          attempt,
        ))
      ) {
        // The winner died during our poll: the expired lease lets this retry
        // continue below on the same row.
        resumedExistingRow = true;
        intendedAgentId = settled.intendedAgentId;
      } else {
        throw new ProvisionInProgressError();
      }
    }
  }

  // Keep the lease alive across long steps (a 60 s PVC bind, a gateway call).
  const stopHeartbeat = startHeartbeat(deps, ownerSub, request.idempotencyKey, attempt);
  const guard = () => assertHolder(deps, ownerSub, request.idempotencyKey, attempt);
  try {
    // Refusals before an agent exists mark the row failed (fenced).
    let resolved: ResolvedOffering;
    try {
      resolved = await deps.offerings.resolveOffering(offeringInputOf(request));
      const unsupported = await collectUnsupported(deps, resolved.offering);
      const requirements = [...unsupported.requirements];
      if (unsupported.unresolvedBindings.length > 0) {
        requirements.push('binding_unresolved');
      }
      if (requirements.length > 0) {
        if (requirements.every((requirement) => requirement === 'binding_unresolved')) {
          throw new ProvisionBindingUnresolvedError(unsupported.unresolvedBindings);
        }
        throw new ProvisionUnsupportedError(requirements);
      }
      applyTaskInputs(resolved.offering, request.taskInputs);
      await heartbeat(deps, ownerSub, request.idempotencyKey, attempt);
    } catch (err) {
      await deps.requests.markFailed(ownerSub, request.idempotencyKey, attempt).catch(() => false);
      throw err;
    }

    // #457 — two-phase intent: the id this request will use is recorded on
    // the ledger BEFORE any agent row is inserted, so a process exit between
    // the writes leaves no orphan and the same key resumes on the same
    // intended id. A failed or lost-fence intent write aborts before
    // anything is created.
    const recordedIntent = resumedExistingRow ? intendedAgentId : null;
    const initialId = recordedIntent ?? randomUUID();
    const recordIntent = async (agentId: string): Promise<void> => {
      const recorded = await deps.requests.recordIntendedAgent(
        ownerSub,
        request.idempotencyKey,
        agentId,
        attempt,
      );
      if (!recorded) {
        throw new ProvisionInProgressError();
      }
    };
    // The first intent write runs OUTSIDE the create catch: a transient
    // ledger failure must leave the row `pending` for a lease takeover, never
    // mark it `failed`. A resumed row already names its id, so it is not
    // re-recorded.
    if (recordedIntent === null) {
      await recordIntent(initialId);
    }
    // A cross-request name collision is the create route's 409, never an
    // adoption: adoption is allowed only on a row this SAME attempt resumed
    // and only for the id that row already recorded.
    const survivor =
      recordedIntent === null
        ? undefined
        : await adoptableSurvivor(deps, recordedIntent, request.name, resolved.offering);
    let agent: Agent;
    let created: boolean;
    if (survivor !== undefined) {
      agent = survivor;
      created = false;
    } else {
      try {
        // A resumed row's id is already durable and no fenced CAS refreshes
        // it here, so verify the holder across the survivor lookup before the
        // insert: a takeover in that window must not let this attempt create
        // an agent its fenced rollback can no longer delete.
        if (recordedIntent !== null) {
          await guard();
        }
        const row = await createAgentRow(
          deps,
          ownerSub,
          request.name,
          resolved.offering,
          releaseFor(resolved),
          { initialId, recordRetryId: recordIntent },
        );
        agent = row.agent;
        created = row.created;
      } catch (err) {
        await deps.requests
          .markFailed(ownerSub, request.idempotencyKey, attempt)
          .catch(() => false);
        throw err;
      }
    }

    try {
      // Ensure the PVC on the resume path too. An already-Existing claim is
      // success; every other volume error is mapped to the shipped 507/502.
      await guard();
      if (request.firstTask !== undefined) {
        if (deps.firstTasks === undefined) {
          // Wiring failure, never a silent drop of the user's task.
          throw new Error('first-task store is not wired');
        }
        // ON CONFLICT DO NOTHING: a resume of the same key carries the same
        // text (the hash covers it), so this never duplicates.
        await deps.firstTasks.record(agent.id, request.firstTask, ownerSub);
      }
      try {
        await deps.provisionVolume({
          agentId: agent.id,
          volumeName: agent.volumeName,
          size: resolved.offering.runtime.volumeSize,
        });
      } catch (err) {
        const alreadyExists =
          err instanceof AgentVolumeError && err.code === 'create_failed' && err.httpStatus === 409;
        if (!alreadyExists) {
          throw err;
        }
      }
      const setupBase = await finishProvisioning(deps, agent, resolved.offering, guard);
      let setup = setupBase.setup;
      let outcome: ProvisionOutcome = 'provisioned';
      let refusal: AgentErrorBody | undefined;
      if (setupBase.startable) {
        const started = await startProvision(deps, agent, setupBase.setup, guard);
        setup = started.setup;
        outcome = started.outcome;
        refusal = started.refusal;
      }
      // Fenced publication: only the attempt that still holds the row may
      // publish it. A takeover that landed during our work wins.
      const published = await deps.requests.recordAgent(
        ownerSub,
        request.idempotencyKey,
        agent.id,
        attempt,
      );
      if (!published) {
        const row = await deps.requests.get(ownerSub, request.idempotencyKey);
        if (row?.state === 'created' && row.agentId !== null) {
          return readCompleted(deps, row);
        }
        throw new ProvisionInProgressError();
      }
      return {
        agent,
        setup,
        created,
        outcome,
        ...(refusal !== undefined ? { refusal } : {}),
      };
    } catch (err) {
      // Fenced rollback (#367 r6): CLAIM the rollback first — a CAS that
      // deletes the ledger row only if this attempt still holds it. Only a
      // successful claim may delete the agent/PVC; a takeover (holder
      // changed) makes the claim false and this attempt touches nothing.
      if (created) {
        const claimed = await deps.requests
          .rollbackClaim(ownerSub, request.idempotencyKey, attempt)
          .catch(() => false);
        const stillHolder = claimed
          ? await deps.requests
              .holdsAttempt(ownerSub, request.idempotencyKey, attempt)
              .catch(() => false)
          : false;
        if (stillHolder) {
          await deps.store.deleteAgent(agent.id, ownerSub).catch(() => undefined);
          await deps.removeVolume(agent.volumeName).catch(() => undefined);
        }
      } else {
        await deps.requests
          .markFailed(ownerSub, request.idempotencyKey, attempt)
          .catch(() => false);
      }
      if (err instanceof AgentVolumeError) {
        throw new ProvisionVolumeError(
          err.code === 'quota_exceeded' ? 'quota_exceeded' : 'provision_failed',
        );
      }
      throw err;
    }
  } finally {
    stopHeartbeat();
  }
}
