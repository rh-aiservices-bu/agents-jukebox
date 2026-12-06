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
  type AgentSetupMissingItem,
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
import {
  OfferingError,
  type OfferingInput,
  type ResolvedOffering,
  type SupportedOfferingRequirements,
} from './types.js';
import { unsupportedOfferingRequirements } from './validate.js';

/** The idempotency ledger the route binds (SQL store or a test fake). */
export interface ProvisionRequestStore {
  get(ownerSub: string, idempotencyKey: string): Promise<ProvisionRequestView | undefined>;
  insert(
    ownerSub: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<{ row: ProvisionRequestView; inserted: boolean }>;
  /** Records the agent AND moves the row to `created`. */
  recordAgent(ownerSub: string, idempotencyKey: string, agentId: string): Promise<void>;
  /** Work stopped before an agent existed: the same key may take over. */
  markFailed(ownerSub: string, idempotencyKey: string): Promise<void>;
  /** Atomically failed → pending; exactly one retry wins. */
  takeOverFailed(ownerSub: string, idempotencyKey: string): Promise<boolean>;
}

export type ProvisionRequestState = 'pending' | 'created' | 'failed';

export interface ProvisionRequestView {
  requestHash: string;
  state: ProvisionRequestState;
  agentId: string | null;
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
  supported: SupportedOfferingRequirements;
  approvedRegistries: readonly string[];
  /** The policy the sandbox receives, for the baseline check (offering
   *  agents are private-mode, so no shared mount). */
  platformDefaultPolicy: AgentPolicy;
  getHarness(harness: Harness): Promise<{ enabled: boolean } | undefined>;
  /** Logical bindingRef -> registered provider name, or undefined. */
  resolveBinding(bindingRef: string): Promise<string | undefined>;
  /** Attach through the #342 guard (throws SharedProviderAttachRefusal). */
  attachSharedProviders(agentId: string, providerNames: readonly string[]): Promise<void>;
  listAttachedProviderNames(agentId: string): Promise<readonly string[]>;
  listCredentialNames(agentId: string): Promise<readonly string[]>;
  ceilingAllows(host: string): boolean;
  provisionVolume(input: { agentId: string; volumeName: string; size: string }): Promise<void>;
  removeVolume(volumeName: string): Promise<void>;
  /** Cap-aware start (the route applies `checkRunningCap` first and throws
   *  `ProvisionStartCapRefused`; a runtime failure propagates). */
  start(agent: Agent): Promise<unknown>;
  statusOf(agent: Agent): Promise<AgentStatus>;
  recordPendingOpenings(agentId: string, hosts: readonly string[]): Promise<void>;
  recordStartError(agentId: string, code: string): Promise<void>;
  clearStartError(agentId: string): Promise<void>;
  /** Bounded wait for a concurrent winner to record its agent (#367 r1):
   *  default 7000 ms; tests set 0 to exercise the in-progress answer. */
  provisionPollMs?: number;
  /** The per-user cap already resolved by the route (0 = no cap). Admins
   *  pass 0; the cap itself is never reimplemented here. */
  cap: number;
}

export interface ProvisionResult {
  agent: Agent;
  setup: AgentSetupResponse;
  /** true = the request created the agent; false = an idempotent replay or
   *  a crash resume (the 200 path). */
  created: boolean;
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
 *  names all of them (never the first only). */
async function collectUnsupported(deps: ProvisionDeps, offering: Offering): Promise<string[]> {
  const requirements: string[] = [];
  try {
    assertOfferingHarnessEnabled(await deps.getHarness(offering.runtime.harness as Harness));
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
  for (const requirement of unsupportedOfferingRequirements(offering, deps.supported)) {
    requirements.push(requirement.requirement);
  }
  for (const connection of requiredConnections(offering.configuration.connections)) {
    if (connection.source === 'organization' && connection.bindingRef !== undefined) {
      if ((await deps.resolveBinding(connection.bindingRef)) === undefined) {
        requirements.push('configuration.connections');
      }
    }
  }
  return [...new Set(requirements)];
}

async function setupForAgent(
  deps: ProvisionDeps,
  agent: Agent,
  connections: readonly OfferingConnection[],
): Promise<AgentSetupResponse> {
  const attached = new Set(await deps.listAttachedProviderNames(agent.id));
  const credentials = new Set(await deps.listCredentialNames(agent.id));
  const missing: AgentSetupMissingItem[] = [];
  for (const connection of requiredConnections(connections)) {
    if (connection.source === 'organization') {
      const bindingRef = connection.bindingRef;
      const provider = bindingRef === undefined ? undefined : await deps.resolveBinding(bindingRef);
      if (provider === undefined) {
        missing.push({
          kind: 'shared-provider',
          name: bindingRef ?? connection.id,
          ...(bindingRef !== undefined ? { bindingRef } : {}),
        });
      } else if (!attached.has(provider)) {
        missing.push({
          kind: 'connection',
          name: connection.id,
          bindingRef: bindingRef ?? '',
          sharedProvider: provider,
        });
      }
    } else if (!credentials.has(connection.id)) {
      // The relayed-credential table has no connectionId column; the
      // documented convention is a credential whose name is the connection
      // id (the reference client follows it).
      missing.push({ kind: 'connection', name: connection.id });
    }
  }
  return { ready: missing.length === 0, missing };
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
  };
}

async function createAgentRow(
  deps: ProvisionDeps,
  ownerSub: string,
  name: string,
  offering: Offering,
  release: AgentOfferingRelease,
): Promise<{ agent: Agent; created: boolean }> {
  let id = randomUUID();
  let volumeName = agentVolumeName(id);
  for (let attempt = 0; ; attempt += 1) {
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
  offering: Offering,
): Promise<string[]> {
  const hosts = [...new Set(offering.configuration.defaults.allowedHosts)];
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

function withAttachFailure(
  setup: AgentSetupResponse,
  providerNames: readonly string[],
  code: string,
): AgentSetupResponse {
  return {
    ready: false,
    missing: [
      ...setup.missing,
      {
        kind: 'shared-provider',
        name: providerNames[0] ?? 'offering',
        code,
        state: 'failed',
      },
    ],
  };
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
  return {
    ready: false,
    missing: [...setup.missing, { kind: 'start', name: 'start', code }],
  };
}

/** The remaining steps after the row exists: providers, hosts, setup.
 *  A refused attach does not delete the agent; it becomes a failed setup
 *  entry and blocks the start until the same key retries. */
async function finishProvisioning(
  deps: ProvisionDeps,
  agent: Agent,
  offering: Offering,
): Promise<AgentSetupResponse> {
  let attached = true;
  const providerNames: string[] = [];
  for (const connection of offering.configuration.connections) {
    if (connection.source === 'organization' && connection.bindingRef !== undefined) {
      const provider = await deps.resolveBinding(connection.bindingRef);
      if (provider !== undefined) {
        providerNames.push(provider);
      }
    }
  }
  let refusalCode = 'shared_provider_attach_failed';
  try {
    await deps.attachSharedProviders(agent.id, [...new Set(providerNames)]);
  } catch (err) {
    // The refusal is rendered through the setup list below (state
    // 'failed', the typed code, no values); the agent stays. Never
    // swallow into a silent success.
    attached = false;
    if (err instanceof SharedProviderAttachRefusal) {
      refusalCode = err.body.error.code;
    }
  }
  const refused = await applyAllowedHosts(deps, agent.id, offering);
  await deps.recordPendingOpenings(agent.id, refused);
  const computed = await setupForAgent(deps, agent, offering.configuration.connections);
  const withAttach = attached ? computed : withAttachFailure(computed, providerNames, refusalCode);
  return withProvisioningEntries(withAttach, refused);
}

/** Start when the setup is complete; a cap refusal propagates (the route
 *  answers the start route's 409), any other failure is recorded and
 *  surfaced as a `start` setup entry instead of vanishing into a 502. */
async function startProvision(
  deps: ProvisionDeps,
  agent: Agent,
  setup: AgentSetupResponse,
): Promise<AgentSetupResponse> {
  try {
    await deps.start(agent);
    await deps.clearStartError(agent.id);
    return setup;
  } catch (err) {
    if (err instanceof ProvisionStartCapRefused) {
      throw err;
    }
    const code = err instanceof AgentRuntimeError ? err.code : 'start_failed';
    await deps.recordStartError(agent.id, code);
    return withStartError(setup, code);
  }
}

function offeringInputOf(request: FromOfferingRequest): OfferingInput {
  return 'document' in request.offering
    ? { document: request.offering.document }
    : { reference: request.offering.reference };
}

/** Bounded wait for a concurrent winner to publish its agent id (#367 r1).
 *  Returns null only when the row stayed NULL for the whole window: the
 *  caller then attempts crash-before-record recovery or answers
 *  `provisioning_in_progress`, never a second create. */
async function waitForAgentId(
  deps: ProvisionDeps,
  ownerSub: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<string | null> {
  const deadline = Date.now() + (deps.provisionPollMs ?? 7000);
  for (;;) {
    const row = await deps.requests.get(ownerSub, idempotencyKey);
    if (row === undefined) {
      throw new ProvisionInProgressError();
    }
    if (row.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    if (row.agentId !== null) {
      return row.agentId;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
}

/** Re-run the remaining provisioning steps on an agent this request (or its
 *  crashed predecessor) already created: re-apply the ceiling-filtered
 *  hosts, re-attach the providers, recompute setup and start when ready. */
async function resumeProvision(
  deps: ProvisionDeps,
  agentId: string,
  resolved: ResolvedOffering,
): Promise<ProvisionResult> {
  const found = await deps.store.getAgentWithShares(agentId);
  if (found === undefined) {
    // The row vanished after the ledger recorded it (the FK would normally
    // null it): the same key cannot create a second row, so fail closed.
    throw new ProvisionInProgressError();
  }
  const setup = await finishProvisioning(deps, found.agent, resolved.offering);
  if (!setup.ready) {
    return {
      agent: found.agent,
      setup: withStartError(setup, found.agent.offeringStartError),
      created: false,
    };
  }
  const status = await deps.statusOf(found.agent);
  if (status === 'running' || status === 'starting' || status === 'stopping') {
    return {
      agent: found.agent,
      setup: withStartError(setup, found.agent.offeringStartError),
      created: false,
    };
  }
  return {
    agent: found.agent,
    setup: await startProvision(deps, found.agent, setup),
    created: false,
  };
}

/** Provision (or resume) one request. Throws the typed refusals; the route
 *  maps them to HTTP.
 *
 *  The claim is insert-first (#367 r1): the UNIQUE (owner, key) row decides
 *  the winner in one statement. A loser never runs the create path — it
 *  re-reads the winner's row (bounded poll for the agent id), returns the
 *  winner's agent, or answers `provisioning_in_progress`; it can never roll
 *  back an agent it did not create. */
export async function executeProvision(
  deps: ProvisionDeps,
  ownerSub: string,
  request: FromOfferingRequest,
): Promise<ProvisionResult> {
  const requestHash = provisionRequestHash(request);
  const claim = await deps.requests.insert(ownerSub, request.idempotencyKey, requestHash);
  if (!claim.inserted) {
    if (claim.row.requestHash !== requestHash) {
      throw new IdempotencyConflictError();
    }
    if (claim.row.state === 'created') {
      if (claim.row.agentId === null) {
        throw new ProvisionAgentDeletedError();
      }
      const resolved = await deps.offerings.resolveOffering(offeringInputOf(request));
      return resumeProvision(deps, claim.row.agentId, resolved);
    }
    if (claim.row.state === 'failed') {
      // A previous attempt stopped before an agent existed. Exactly one
      // retry flips the row back to pending and runs; a concurrent retry
      // loses that compare-and-set and waits.
      if (!(await deps.requests.takeOverFailed(ownerSub, request.idempotencyKey))) {
        throw new ProvisionInProgressError();
      }
    } else {
      const pendingAgentId =
        claim.row.agentId ??
        (await waitForAgentId(deps, ownerSub, request.idempotencyKey, requestHash));
      const resolved = await deps.offerings.resolveOffering(offeringInputOf(request));
      if (pendingAgentId !== null) {
        return resumeProvision(deps, pendingAgentId, resolved);
      }
      // Crash before `recordAgent`: the winner's agent row may exist under
      // this request's name and offering. Adopt it; never create a second.
      const owned = await deps.store.listOwnedAgents(ownerSub);
      const survivor = owned.find(
        (candidate) =>
          candidate.name === request.name &&
          candidate.offering?.id === resolved.offering.metadata.id &&
          candidate.offering?.version === resolved.offering.release.version,
      );
      if (survivor === undefined) {
        throw new ProvisionInProgressError();
      }
      await deps.requests.recordAgent(ownerSub, request.idempotencyKey, survivor.id);
      return resumeProvision(deps, survivor.id, resolved);
    }
  }

  // This request owns the claim (either it inserted it, or it won the
  // failed→pending takeover). Any refusal before an agent exists marks the
  // row failed so the same key can retry; after `recordAgent` the row is
  // `created` and a retry resumes instead.
  let resolved: ResolvedOffering;
  try {
    resolved = await deps.offerings.resolveOffering(offeringInputOf(request));
    const unsupported = await collectUnsupported(deps, resolved.offering);
    if (unsupported.length > 0) {
      throw new ProvisionUnsupportedError(unsupported);
    }
    applyTaskInputs(resolved.offering, request.taskInputs);
  } catch (err) {
    await deps.requests.markFailed(ownerSub, request.idempotencyKey).catch(() => undefined);
    throw err;
  }

  let agent: Agent;
  let created: boolean;
  try {
    ({ agent, created } = await createAgentRow(
      deps,
      ownerSub,
      request.name,
      resolved.offering,
      releaseFor(resolved),
    ));
  } catch (err) {
    await deps.requests.markFailed(ownerSub, request.idempotencyKey).catch(() => undefined);
    throw err;
  }
  await deps.requests.recordAgent(ownerSub, request.idempotencyKey, agent.id);

  try {
    await deps.provisionVolume({
      agentId: agent.id,
      volumeName: agent.volumeName,
      size: resolved.offering.runtime.volumeSize,
    });
  } catch (err) {
    if (created) {
      // Roll back ONLY an agent this request created; a recovered agent's
      // PVC may already be Bound (the winner's), so its failure is a start
      // error later, never a delete of someone else's row.
      const code =
        err instanceof AgentVolumeError && err.code === 'quota_exceeded'
          ? 'quota_exceeded'
          : 'provision_failed';
      await deps.store.deleteAgent(agent.id, ownerSub).catch(() => undefined);
      await deps.removeVolume(agent.volumeName).catch(() => undefined);
      await deps.requests.markFailed(ownerSub, request.idempotencyKey).catch(() => undefined);
      throw new ProvisionVolumeError(code);
    }
  }

  const setup = await finishProvisioning(deps, agent, resolved.offering);
  const finalSetup = setup.ready ? await startProvision(deps, agent, setup) : setup;
  return { agent, setup: finalSetup, created };
}
