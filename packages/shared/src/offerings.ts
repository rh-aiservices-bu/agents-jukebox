// Record Store contract v0.2 shapes (#365, M25 item 25.2).
//
// The Record Store contract (rh-aiservices-bu/record-store, contract.md and
// schemas/ at the commit pinned in the backend's offerings/schemas/README.md)
// is the authority for these shapes. Jukebox validates every definition
// itself; nothing here is trusted because a caller supplied it.
//
// This file is the one place #366 (recorded provenance) and #367
// (POST /api/agents/from-offering and setup status) take the wire types and
// the error codes from. The YAML/JSON text forms are parsed and validated by
// the backend `offerings/` module; these types describe the parsed values.

export const OFFERING_API_VERSION = 'record-store/v1alpha2';
export const OFFERING_KIND = 'AgentOffering';
export const OFFERING_CATALOG_KIND = 'AgentCatalog';

/** Full commit pin: a branch or tag is never a release pin (contract). */
export const OFFERING_REVISION_PATTERN = /^[0-9a-f]{40}$/;

export const OFFERING_ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

/** #369 r4 — a credential named after a DECLARED offering connection id
 *  follows the schema's id pattern (which, unlike the user-name rules, may
 *  end in `-`); the backend still requires the id to be declared by the
 *  agent's offering. */
export function isConnectionCredentialName(name: string): boolean {
  return OFFERING_ID_PATTERN.test(name);
}

export const OFFERING_VERSION_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;

/** The one idempotency-key shape the contract accepts. */
export const OFFERING_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~-]{8,128}$/;

/**
 * Repository-relative source path: no leading slash, no `..` segment, only
 * `[A-Za-z0-9_.-]` segments (contract rule, mirrored from the schemas).
 */
export const OFFERING_SOURCE_PATH_PATTERN =
  /^(?![/])(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

/** Operator-visible bound on a reference path; longer is refused before any
 *  network call (the schema has no maxLength). */
export const OFFERING_SOURCE_PATH_MAX_LENGTH = 1024;

/**
 * An allowed host is an exact lowercase DNS hostname — no wildcard pattern and
 * no IP literal (contract § Connections and access). Same expression as the
 * vendored agent schema's `configuration.defaults.allowedHosts` item.
 */
export const OFFERING_ALLOWED_HOST_PATTERN =
  /^(?![0-9.]+$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** The harness keys contract v0.2 can name. All six are shipped keys now
 *  (#378); the backend still reports a key unsupported when its live catalog
 *  row is disabled or absent. */
export const OFFERING_HARNESS_NAMES = [
  'ccbox',
  'ocbox',
  'qcbox',
  'cxbox',
  'ompbox',
  'hmbox',
] as const;
export type OfferingHarness = (typeof OFFERING_HARNESS_NAMES)[number];

export type OfferingInterfaceName = 'chat' | 'terminal' | 'web';

export interface OfferingMetadata {
  id: string;
  name: string;
  role: string;
  maintainerTeam: string;
}

export interface OfferingRelease {
  version: string;
}

export interface OfferingSelection {
  capabilities: string[];
  goodFitExamples: string[];
  notSuitableFor: string[];
  clarifyingQuestions: string[];
}

export interface OfferingWebInterface {
  serviceName: string;
  port: number;
}

/** Exactly one interface is primary and it appears in `supported`. A `web`
 *  offering also declares the in-sandbox service and port it exposes. */
export interface OfferingInterfaceDeclaration {
  primary: OfferingInterfaceName;
  supported: OfferingInterfaceName[];
  web?: OfferingWebInterface;
}

export interface OfferingRuntime {
  harness: OfferingHarness;
  /** Full image string: `<registry>/<repo>:<tag>@sha256:<64 hex>`. */
  image: string;
  cpu: string;
  memory: string;
  volumeSize: string;
  interface: OfferingInterfaceDeclaration;
}

export interface OfferingBuild {
  containerfile: string;
  softwareManifest: string;
}

export interface OfferingSkillSource {
  repository: string;
  /** 40-character commit pin. */
  revision: string;
  directory: string;
}

export interface OfferingSkill {
  id: string;
  version: string;
  source: OfferingSkillSource;
}

export interface OfferingContents {
  instructions: string;
  skills: OfferingSkill[];
}

export type OfferingConnectionKind = 'model' | 'tool';
export type OfferingConnectionSource = 'organization' | 'user';

/** Exactly one required `model` connection, source `organization`; it and
 *  every other organization connection carry a `bindingRef` (a logical
 *  binding, never a provider name or credential). */
export interface OfferingConnection {
  id: string;
  kind: OfferingConnectionKind;
  source: OfferingConnectionSource;
  bindingRef?: string;
  required: boolean;
  description: string;
}

export type OfferingInputPropertyType = 'string' | 'array';

export interface OfferingInputItems {
  type: 'string';
  format?: 'uri';
  pattern?: string;
}

/** One property of the restricted task-input subset (contract § Offering
 *  definition). No `oneOf`, `$ref`, object or number types. */
export interface OfferingInputProperty {
  type: OfferingInputPropertyType;
  description?: string;
  format?: 'uri';
  pattern?: string;
  minLength?: number;
  enum?: string[];
  default?: string | string[];
  items?: OfferingInputItems;
  uniqueItems?: boolean;
}

export interface OfferingInputSchema {
  type: 'object';
  additionalProperties: false;
  properties: Record<string, OfferingInputProperty>;
  required: string[];
}

export interface OfferingDefaults {
  allowedHosts: string[];
}

export interface OfferingConfiguration {
  inputSchema: OfferingInputSchema;
  connections: OfferingConnection[];
  defaults: OfferingDefaults;
  allowAdditionalHostRequests: boolean;
}

export interface OfferingBehavior {
  constraints: string[];
}

export interface OfferingFilesystemPolicy {
  readOnly: string[];
  readWrite: string[];
}

/**
 * The offering's OpenShell policy baseline: the camelCase shape of Jukebox's
 * create path. `networkPolicies` is composer-owned and must be empty in a
 * definition; `landlock.compatibility` is always `hard_requirement`.
 */
export interface OfferingOpenShellPolicy {
  version: 1;
  filesystem: OfferingFilesystemPolicy;
  landlock: { compatibility: 'hard_requirement' };
  networkPolicies: Record<string, never>;
}

export interface OfferingOpenShell {
  policy: OfferingOpenShellPolicy;
}

/** A validated `record-store/v1alpha2` AgentOffering document. */
export interface Offering {
  apiVersion: typeof OFFERING_API_VERSION;
  kind: typeof OFFERING_KIND;
  metadata: OfferingMetadata;
  release: OfferingRelease;
  selection: OfferingSelection;
  runtime: OfferingRuntime;
  openshell: OfferingOpenShell;
  build: OfferingBuild;
  contents: OfferingContents;
  configuration: OfferingConfiguration;
  behavior: OfferingBehavior;
}

/** A reference always names a source and a full commit, never a branch. */
export interface OfferingReference {
  repository: string;
  revision: string;
  path: string;
}

export interface OfferingIdentity {
  id: string;
  version: string;
}

export interface OfferingCatalogEntry extends OfferingIdentity {
  source: OfferingReference;
}

/** A validated `record-store/v1alpha2` AgentCatalog. `mode: example` is
 *  refused by the console; production consumers never read example catalogs. */
export interface OfferingCatalog {
  apiVersion: typeof OFFERING_API_VERSION;
  kind: typeof OFFERING_CATALOG_KIND;
  mode: 'example' | 'live';
  offerings: OfferingCatalogEntry[];
}

/**
 * What the console records about where a definition came from (#366). A
 * referenced document was fetched at its pinned commit; a document supplied
 * directly is marked unverified with its SHA-256 (owner decision 2026-12-03).
 */
export type OfferingVerifiedSource = OfferingReference;
export interface OfferingUnverifiedSource {
  source: 'unverified';
  sha256: string;
}
export type OfferingRecordedSource = OfferingVerifiedSource | OfferingUnverifiedSource;

export interface OfferingSkillRevision extends OfferingIdentity {
  repository: string;
  revision: string;
  directory: string;
}

/** The recorded release provenance: identity, source, image pin and skill
 *  revisions. Never a credential, token or provider value. */
export interface OfferingProvenance extends OfferingIdentity {
  source: OfferingRecordedSource;
  image: string;
  imageDigest: string;
  skillRevisions: OfferingSkillRevision[];
}

/**
 * The runtime an agent pins from its offering (#366): the image is on the
 * provenance; these are the resources the sandbox is created with and the
 * interface declaration the console publishes (a `web` interface carries the
 * exposed service and port — owner decision 2026-12-03).
 */
export interface AgentOfferingRuntime {
  cpu: string;
  memory: string;
  volumeSize: string;
  interface: OfferingInterfaceDeclaration;
}

/**
 * What an agent records about the release it was created from (#366). Read on
 * every start/recreate, so a catalog row that moved on can never change the
 * sandbox's image — and a recorded row with no offering is an agent created
 * the old way, whose runtime still comes from the catalog.
 */
export interface AgentOfferingRelease extends OfferingProvenance {
  runtime: AgentOfferingRuntime;
  policyBaseline: OfferingOpenShellPolicy;
  /** #367 — the connection declarations the setup status needs after the
   *  request that supplied the document is gone. Optional: a row written
   *  before the column existed carries none (setup then reports ready). */
  connections?: OfferingConnection[];
  /** #380 — the offering's display name and role, recorded at provisioning.
   *  Optional: rows written before migration 037 carry neither; the SPA
   *  falls back to the harness key (name) and the agent description (role). */
  name?: string;
  role?: string;
}

/** #367 — one setup entry still missing before the agent can start. Names,
 *  ids and binding refs only; never a value. */
export type AgentSetupMissingKind =
  | 'connection'
  | 'binding'
  | 'provider'
  | 'shared-provider'
  | 'network-opening'
  | 'hosts'
  | 'start';

export interface AgentSetupMissingItem {
  kind: AgentSetupMissingKind;
  /** The connection id (kind `connection`) or the provider name/binding
   *  (kind `shared-provider`). */
  name: string;
  bindingRef?: string;
  sharedProvider?: string;
  /** `network-opening`: the exact host the admin ceiling refused. */
  host?: string;
  /** `provider`: the provider names whose attach failed (names only). */
  providers?: string[];
  /** The typed refusal's error code when a step failed after the agent row
   *  committed (#367 round 1); never a value. */
  code?: string;
  /** Present only when a step failed after the agent row committed. */
  state?: 'failed';
}

/** `GET /api/agents/:id/setup` (#367): whether every required connection is
 *  satisfied, and which are not. */
export interface AgentSetupResponse {
  ready: boolean;
  missing: AgentSetupMissingItem[];
}

/** The `POST /api/agents/from-offering` response (#367). */
export interface ProvisionAgentResponse {
  agent: OfferingResponseAgent;
  setup: AgentSetupResponse;
}

export type OfferingSetupState = 'pending' | 'action-required' | 'failed';

/** One connection that still needs action; status only, never a value. */
export interface OfferingSetupItem {
  connection: string;
  state: OfferingSetupState;
}

export interface OfferingResponseAgent {
  id: string;
  name: string;
  offering: OfferingIdentity;
}

/** The successful provisioning response (contract provisioning-response
 *  schema): the agent and the connections that still need setup. */
export interface ProvisioningResponse {
  agent: OfferingResponseAgent;
  setup: OfferingSetupItem[];
}

/** What `GET /api/agents/:id/setup` reports — the same status list, no value. */
export interface AgentSetupStatus {
  agentId: string;
  offering: OfferingIdentity;
  setup: OfferingSetupItem[];
}

/** The fields every provisioning request carries, in both forms. */
export interface ProvisioningRequestBase {
  name: string;
  taskInputs: Record<string, unknown>;
  firstTask?: string;
  idempotencyKey: string;
}

/** The contract's logical request: the base form is the parsed document. */
export interface ProvisioningRequest extends ProvisioningRequestBase {
  offering: { document: Offering } | { reference: OfferingReference };
}

/** The HTTP wire request (#367): a document arrives as YAML/JSON text, with
 *  a size cap; a reference names a pinned source. Exactly one is present. */
export interface FromOfferingRequest extends ProvisioningRequestBase {
  offering: { document: string } | { reference: OfferingReference };
}

/**
 * Named error codes of the offering path. #367 renders `source_not_approved`,
 * `offering_not_found`, `offering_invalid` and `offering_unsupported`;
 * `offering_source_unavailable` is retryable; `binding_unresolved` belongs to
 * shared-provider resolution and `idempotency_conflict` to the replay check.
 */
export const OFFERING_ERROR_CODES = [
  'source_not_approved',
  'offering_not_found',
  'offering_invalid',
  'offering_unsupported',
  'offering_source_unavailable',
  'binding_unresolved',
  'idempotency_conflict',
  // #368 — skill delivery bounds and safety. A bound is never a truncation.
  'skill_too_large',
  'skill_too_many_files',
  'skill_path_too_deep',
  'skill_path_invalid',
  'skill_limit_exceeded',
] as const;
export type OfferingErrorCode = (typeof OFFERING_ERROR_CODES)[number];

/**
 * Rule names a validation refusal reports — never the offending values.
 * Cross-field rules the vendored schema already enforces are still applied by
 * the console and named here; the schemas README maps each one.
 */
export const OFFERING_RULES = [
  'schema',
  'api_version',
  'kind',
  'yaml',
  'document_too_large',
  'revision_pin',
  'source_path',
  'id_mismatch',
  'version_mismatch',
  'model_connection',
  'connection_id_duplicate',
  'connection_binding_ref',
  'allowed_hosts',
  'network_policies',
  'policy_path',
  'policy_path_count',
  'policy_path_duplicate',
  'input_schema',
  'input_schema_required',
  'input_schema_default',
  'unsafe_pattern',
  'skill_id_duplicate',
  'interface_primary',
  'catalog_mode_example',
  'catalog_id_duplicate',
] as const;
export type OfferingRule = (typeof OFFERING_RULES)[number];

/** True for a full 40-character lowercase commit pin. */
export function isOfferingRevision(value: unknown): value is string {
  return typeof value === 'string' && OFFERING_REVISION_PATTERN.test(value);
}

/** True for a repository-relative path within the contract's bounds. */
export function isOfferingSourcePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= OFFERING_SOURCE_PATH_MAX_LENGTH &&
    OFFERING_SOURCE_PATH_PATTERN.test(value)
  );
}

/** True for an exact normalized hostname (no wildcard, no IP literal). */
export function isOfferingAllowedHost(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= 253 && OFFERING_ALLOWED_HOST_PATTERN.test(value)
  );
}

/**
 * Canonical form of an approved source repository, or `null` when the value
 * cannot be a source: only `https://github.com/<owner>/<repo>` (no port,
 * credentials, query or fragment; `.git` and trailing slashes are dropped).
 * The console fetches from a fixed raw-content host mapped from this one; a
 * caller can never name a host.
 */
export function normalizeOfferingRepository(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return null;
  }
  if (url.search !== '' || url.hash !== '' || url.port !== '') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com') {
    return null;
  }
  const segments = url.pathname
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
  if (segments.length !== 2) {
    return null;
  }
  const [owner, repo] = segments as [string, string];
  if (!/^[a-z0-9_.-]+$/.test(owner) || !/^[a-z0-9_.-]+$/.test(repo)) {
    return null;
  }
  const repoName = repo.endsWith('.git') ? repo.slice(0, -4) : repo;
  if (repoName.length === 0) {
    return null;
  }
  return `https://github.com/${owner}/${repoName}`;
}

/** The full `sha256:<hex>` digest part of a validated image pin. */
export function offeringImageDigest(image: string): string {
  const match = /@(sha256:[0-9a-f]{64})$/.exec(image);
  if (match === null) {
    throw new Error('image is not digest-pinned');
  }
  return match[1] as string;
}

/** Build the recorded provenance of a validated offering (#366). */
export function offeringProvenance(
  offering: Offering,
  source: OfferingRecordedSource,
): OfferingProvenance {
  return {
    id: offering.metadata.id,
    version: offering.release.version,
    source,
    image: offering.runtime.image,
    imageDigest: offeringImageDigest(offering.runtime.image),
    skillRevisions: offering.contents.skills.map((skill) => ({
      id: skill.id,
      version: skill.version,
      repository: skill.source.repository,
      revision: skill.source.revision,
      directory: skill.source.directory,
    })),
  };
}

/** Build the full recorded release of a validated offering (#366). The
 *  baseline is recorded as declared; the create path re-checks it against the
 *  platform composer before every sandbox create. */
export function agentOfferingRelease(
  offering: Offering,
  source: OfferingRecordedSource,
): AgentOfferingRelease {
  return {
    ...offeringProvenance(offering, source),
    runtime: {
      cpu: offering.runtime.cpu,
      memory: offering.runtime.memory,
      volumeSize: offering.runtime.volumeSize,
      interface: offering.runtime.interface,
    },
    policyBaseline: offering.openshell.policy,
  };
}
