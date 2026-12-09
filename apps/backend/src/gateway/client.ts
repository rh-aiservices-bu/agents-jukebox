import { createHash, randomUUID } from 'node:crypto';
import {
  type ConnectOptions,
  clientCredentials,
  type ExecInteractiveSessionControl,
  errorCode,
  fromConnect,
  OpenShellClient,
  type SandboxPhaseName,
  SdkError,
  type UpdateConfigResult,
} from '@ai-openshell/sdk';
import {
  DeletionOutcome,
  type DetachSandboxProviderResponse,
  type GetDraftHistoryResponse,
  type GetDraftPolicyResponse,
  type GetGatewayConfigResponse,
  NetworkAccessPreset,
  type NetworkEndpoint,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type PolicyChunk,
  type ProviderProfile,
  ProviderProfileCategory,
  type ProviderProfileDiagnostic,
  type ProviderResponse,
  type Sandbox,
  SandboxPhase,
  SandboxRestartPolicy,
  ServiceAuthorizationMode,
  type ServiceEndpointResponse,
  type SettingValue,
  type UpdateConfigResponse,
} from '@ai-openshell/sdk/raw';

// The numeric proto enum on the raw createSandbox path (drift §0.1): the
// curated `createFromTemplate` spec only knows the string name union, but
// the raw request field is `openshell_pb.d.ts:575` (the numeric enum).
export type { SandboxRestartPolicy } from '@ai-openshell/sdk/raw';
// `errorCode` is re-exported so route modules can discriminate SdkError
// codes without importing the SDK (gateway/client.ts is the single
// runtime-SDK import point — ADR-006, invariant 3); it returns the string
// code of any SdkError and parses the `[code]` message prefix of anything
// else. The enums alongside it are #118 (dev-install ops CLI) value
// re-exports (not `export type`): the converter in `ops/profiles.ts`
// builds raw enum VALUES (e.g. `ProviderProfileCategory.SOURCE_CONTROL`)
// when mapping the CLI YAML shape to the init shape, so it needs the enum
// objects at runtime, not only their types. Re-exporting the
// already-imported values keeps the `@ai-openshell/sdk/raw` import
// itself confined to this file (ADR-006, invariant 3) — `ops/profiles.ts`
// imports these from `../gateway/client.js`, never from the SDK package.
export {
  errorCode,
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
};

import type { NetworkPolicyRule } from '@agents-jukebox/shared';
import type { BackendConfig } from '../config.js';
import { readSecretFileAt } from '../db/connection.js';
import { type AgentPolicy, composeAgentPolicy } from '../policy/filesystem.js';
import {
  PROFILE_LIST_MAX_PAGES,
  SANDBOX_LIST_MAX_PAGES,
  SERVICE_LIST_MAX_PAGES,
} from './bounds.js';
/**
 * Raw-path restart policy. The raw createSandbox request field is the numeric
 * proto enum (`gen/openshell_pb.d.ts:575`); it is set explicitly so the gateway
 * never falls back to a default. The gateway never restarts an agent sandbox:
 * Start/Stop are explicit, user-driven transitions (`agents/runtime.ts`).
 */
export const AGENT_RESTART_POLICY: SandboxRestartPolicy = SandboxRestartPolicy.NEVER;

/**
 * #113 — the numeric proto enum's STRIP value (`ServiceAuthorizationMode`
 * in `gen/openshell_pb.d.ts:10028-10043`) — the ONLY value this feature
 * uses. TRAP: the package-root `ServiceAuthorizationMode` is the STRING
 * enum (`client.d.ts:79-82`); sending a string on the raw RPC field
 * serializes to NaN and `undefined` silently stores STRIP. The unit test
 * pins both spellings to 1.
 */
export const SERVICE_AUTHORIZATION_STRIP = ServiceAuthorizationMode.STRIP;

/**
 * #113 — one exposed sandbox service, projected structurally (no
 * `$typeName`). `hostname` is the resolved service HOSTNAME only — never
 * `host` (hostname:port): TLS SNI and the routing `Host` header are bare
 * hostnames, and the TCP port always comes from `config.gateway`.
 * `sandboxId` is the ownership key; `''` is never usable.
 */
export interface ServiceEndpointView {
  sandbox: string;
  sandboxId: string;
  /** Service name within the sandbox ('' = the unnamed endpoint). */
  name: string;
  targetPort: number;
  /** Resolved service hostname only — NEVER `host`, NEVER the gateway's own host (#321). */
  hostname: string;
  /** Resolved address port, informational; the TCP port is always config.gateway's. */
  port: number | null;
}

/** Maps composed console rules (#86) to the proto `network_policies` map.
 *  One policy entry per distinct binaries set (least-privilege scoping —
 *  S11 Q1 probe 3: a binary not in `binaries` is denied even when the host
 *  rule matches), named `agent-allow`, `agent-allow-2`, … in first-seen
 *  order. L4-only envelope pinned once from S11 Q1/Q7: protocol '' (L4),
 *  enforcement ENFORCE (unset means "log and allow" — probe 10), tls
 *  omitted (UNSPECIFIED), no access preset, no rules, never allowedIps
 *  (probe 9). Empty rules → {} (proto3 map: {} == absent). */
export function composeNetworkPolicies(
  rules: readonly NetworkPolicyRule[],
): AgentPolicy['networkPolicies'] {
  const byBinaries = new Map<
    string,
    { name: string; endpoints: Map<string, { host: string; port: number }>; binaries: string[] }
  >();
  for (const rule of rules) {
    const binariesKey = [...rule.binaries].sort().join('\u0000');
    let entry = byBinaries.get(binariesKey);
    if (entry === undefined) {
      entry = {
        name: byBinaries.size === 0 ? 'agent-allow' : `agent-allow-${byBinaries.size + 1}`,
        endpoints: new Map(),
        binaries: [...rule.binaries].sort(),
      };
      byBinaries.set(binariesKey, entry);
    }
    entry.endpoints.set(`${rule.host}\u0000${rule.port}`, { host: rule.host, port: rule.port });
  }
  const map: AgentPolicy['networkPolicies'] = {};
  for (const { name, endpoints, binaries } of byBinaries.values()) {
    map[name] = {
      name,
      endpoints: [...endpoints.values()].map((e) => ({
        host: e.host,
        port: e.port,
        protocol: '',
        enforcement: NetworkEnforcementMode.ENFORCE,
      })),
      binaries: binaries.map((path) => ({ path })),
    };
  }
  return map;
}

/**
 * #118 — raw `ProviderProfile` (`openshell_pb.d.ts:4247-4300`) projected to
 * the structural `ProfileLive`, field-for-field: strips `$typeName` and the
 * server-only fields `annotations`/`source`/`scope`/`files` that
 * `ensurePlatformProfiles` never compares or sends back.
 */
function mapProfileLive(profile: ProviderProfile): ProfileLive {
  return {
    id: profile.id,
    displayName: profile.displayName,
    description: profile.description,
    category: profile.category,
    credentials: profile.credentials.map((c) => ({
      name: c.name,
      description: c.description,
      envVars: [...c.envVars],
      required: c.required,
      authStyle: c.authStyle,
      headerName: c.headerName,
      queryParam: c.queryParam,
      pathTemplate: c.pathTemplate,
    })),
    endpoints: profile.endpoints.map((e) => ({
      host: e.host,
      port: e.port,
      protocol: e.protocol,
      tls: e.tls,
      enforcement: e.enforcement,
      access: e.access,
      path: e.path,
      allowUninspectedCredentials: e.allowUninspectedCredentials,
    })),
    binaries: profile.binaries.map((b) => ({ path: b.path })),
    inferenceCapable: profile.inferenceCapable,
    discovery: { credentials: [...(profile.discovery?.credentials ?? [])] },
    resourceVersion: profile.resourceVersion,
  };
}

/** #181 — raw `SandboxPhase` → the curated lowercase name (the SDK's
 *  hand-maintained PHASE_NAMES table, client.js:68-81, which the package
 *  does not re-export; `phaseName`'s `?? 'unspecified'` fallback
 *  replicated). */
const PHASE_NAME_BY_CODE: Record<SandboxPhase, SandboxPhaseName> = {
  [SandboxPhase.UNSPECIFIED]: 'unspecified',
  [SandboxPhase.PROVISIONING]: 'provisioning',
  [SandboxPhase.READY]: 'ready',
  [SandboxPhase.ERROR]: 'error',
  [SandboxPhase.DELETING]: 'deleting',
  [SandboxPhase.UNKNOWN]: 'unknown',
  [SandboxPhase.STOPPING]: 'stopping',
  [SandboxPhase.STOPPED]: 'stopped',
  [SandboxPhase.STARTING]: 'starting',
  [SandboxPhase.COMPLETED]: 'completed',
  [SandboxPhase.SUSPENDING]: 'suspending',
  [SandboxPhase.SUSPENDED]: 'suspended',
};
const DELETION_OUTCOME_NAMES: Record<DeletionOutcome, string> = {
  [DeletionOutcome.UNSPECIFIED]: 'unspecified',
  [DeletionOutcome.COMPLETED]: 'completed',
  [DeletionOutcome.ACCEPTED]: 'accepted',
  [DeletionOutcome.ALREADY_ABSENT]: 'already_absent',
};
// #178 — proto enum value → generated NAME for the three NetworkEndpoint
// review enums (the PHASE_NAME_BY_CODE pattern). Names (not raw values)
// continue onto the shared network-request wire; `networkEnumName`'s
// `unknown_<code>` fallback for a newer gateway code fails the #178
// refusal criteria closed (any name ≠ 'ENFORCE'/'UNSPECIFIED' refuses).
const ENFORCEMENT_NAME_BY_CODE: Record<NetworkEnforcementMode, string> = {
  [NetworkEnforcementMode.UNSPECIFIED]: 'UNSPECIFIED',
  [NetworkEnforcementMode.ENFORCE]: 'ENFORCE',
  [NetworkEnforcementMode.AUDIT]: 'AUDIT',
};
const TLS_NAME_BY_CODE: Record<NetworkTlsMode, string> = {
  [NetworkTlsMode.UNSPECIFIED]: 'UNSPECIFIED',
  [NetworkTlsMode.SKIP]: 'SKIP',
  [NetworkTlsMode.TERMINATE]: 'TERMINATE',
  [NetworkTlsMode.PASSTHROUGH]: 'PASSTHROUGH',
};
const ACCESS_NAME_BY_CODE: Record<NetworkAccessPreset, string> = {
  [NetworkAccessPreset.UNSPECIFIED]: 'UNSPECIFIED',
  [NetworkAccessPreset.READ_ONLY]: 'READ_ONLY',
  [NetworkAccessPreset.READ_WRITE]: 'READ_WRITE',
  [NetworkAccessPreset.FULL]: 'FULL',
};
function networkEnumName<T extends number>(names: Record<T, string>, code: number): string {
  return names[code as T] ?? `unknown_${code}`;
}

/**
 * #178 r1 (review F1) — the ALLOWLIST's facade half: the composer's
 * emitted endpoint shape is `{host, port(s), protocol '', tls UNSPECIFIED,
 * enforcement ENFORCE, access UNSPECIFIED, no rules, no allowedIps,
 * advisorProposed}` (composeNetworkPolicies above), so EVERY other
 * populated field on a NetworkEndpoint (sandbox_pb fields 10-27 — deny
 * rules, L7 path/persisted-query controls, the credential rewrites, SigV4
 * signing, MCP options, the credential binding, the uninspected-credential
 * escape hatch, the gateway-derived markers) must refuse approval. This
 * projects WHICH of those fields a drafted endpoint populates, named after
 * the proto field (the generated camelCase names), in proto field order;
 * `unknown_fields` covers field numbers this SDK build does not know (a
 * newer gateway fails closed, the `unknown_<code>` enum precedent). The
 * route (agents/network-requests.ts) folds the names into the wire's
 * `unapprovableFields` after its own six criteria (the five review fields
 * + protocol — those it checks over the fields projected below); anything
 * this list carries rides through unfiltered, so the merge can never drop
 * a name.
 */
function unapprovableExtras(e: NetworkEndpoint): string[] {
  const extras: string[] = [];
  if (e.denyRules.length > 0) extras.push('denyRules');
  if (e.allowEncodedSlash) extras.push('allowEncodedSlash');
  if (e.persistedQueries !== '') extras.push('persistedQueries');
  if (Object.keys(e.graphqlPersistedQueries).length > 0) extras.push('graphqlPersistedQueries');
  if (e.graphqlMaxBodyBytes !== 0) extras.push('graphqlMaxBodyBytes');
  if (e.path !== '') extras.push('path');
  if (e.websocketCredentialRewrite) extras.push('websocketCredentialRewrite');
  if (e.requestBodyCredentialRewrite) extras.push('requestBodyCredentialRewrite');
  if (e.credentialSigning !== '') extras.push('credentialSigning');
  if (e.signingService !== '') extras.push('signingService');
  if (e.signingRegion !== '') extras.push('signingRegion');
  if (e.jsonRpcMaxBodyBytes !== 0) extras.push('jsonRpcMaxBodyBytes');
  if (e.mcp !== undefined) extras.push('mcp');
  if (e.credentialBinding !== undefined) extras.push('credentialBinding');
  if (e.allowUninspectedCredentials) extras.push('allowUninspectedCredentials');
  if (e.providerCredentialed) extras.push('providerCredentialed');
  if (e.tokenGrantOwner !== '') extras.push('tokenGrantOwner');
  if ((e.$unknown?.length ?? 0) > 0) extras.push('unknown_fields');
  return extras;
}

/** #181 — raw `Sandbox` (openshell_pb.d.ts:464-490) projected to the
 *  structural `SandboxSummary`, field-for-field (the curated-mapped
 *  style, `mapProfileLive` above). Replicates the curated `sandboxRef`
 *  projection (SDK client.js:117-156) minus the fields outside the
 *  summary: phase via PHASE_NAME_BY_CODE (unspecified fallback),
 *  resourceVersion u64 → string, serviceUrls {} (the raw
 *  ListSandboxesResponse carries no service URLs — SDK client.js:731-750),
 *  restartCount default 0, exitCode/createdFromWorkloadTemplate only when
 *  present. `SandboxSummary`-shaped only; $typeName never crosses. */
function mapSandboxSummary(sandbox: Sandbox): SandboxSummary {
  const meta = sandbox.metadata;
  if (meta === undefined || meta.id.length === 0 || meta.name.length === 0) {
    throw new SdkError(
      'invalid_config',
      'listSandboxes response did not contain a sandbox id/name',
    );
  }
  const summary: SandboxSummary = {
    id: meta.id,
    name: meta.name,
    workspace: meta.workspace,
    phase: PHASE_NAME_BY_CODE[sandbox.status?.phase ?? SandboxPhase.UNSPECIFIED] ?? 'unspecified',
    labels: { ...meta.labels },
    resourceVersion: (meta.resourceVersion ?? 0n).toString(),
    serviceUrls: {},
    restartCount: sandbox.status?.restartCount ?? 0,
  };
  if (sandbox.status?.exitCode !== undefined) {
    summary.exitCode = sandbox.status.exitCode;
  }
  if (sandbox.createdFromWorkloadTemplate !== undefined) {
    summary.createdFromWorkloadTemplate = {
      name: sandbox.createdFromWorkloadTemplate.name,
      resourceVersion: sandbox.createdFromWorkloadTemplate.resourceVersion,
    };
  }
  return summary;
}

/** #112 — `SettingValue` → the read projection. The oneof is nested under
 *  `value` (probe P5); an absent/empty oneof is `unset`, `intValue` /
 *  `bytesValue` is `other` (value dropped). No coercion, no logging, and
 *  no value ever leaves the facade: the command prints key names only. */
function mapGatewaySetting(raw: SettingValue): GatewaySettingView {
  const oneof = raw.value;
  if (oneof === undefined || oneof.case === undefined) {
    return { kind: 'unset' };
  }
  if (oneof.case === 'boolValue') {
    return { kind: 'bool', value: oneof.value === true };
  }
  if (oneof.case === 'stringValue') {
    return { kind: 'string', value: typeof oneof.value === 'string' ? oneof.value : '' };
  }
  return { kind: 'other' };
}

/** #113/#321 — raw `ServiceEndpointResponse` (openshell_pb.d.ts:2744-2768)
 *  projected to the structural `ServiceEndpointView`. `undefined` when the
 *  proto's optional `endpoint` is absent (listServices skips such an entry;
 *  exposeService turns it into an unusable view the caller re-lists past).
 *
 *  Address precedence: `applicationUrl` (authoritative when configured,
 *  "Preserve its port") → `url` ("Preferred address: application_url when
 *  configured, otherwise gateway_url") → `gatewayUrl`. On gateway 0.1.10
 *  with `enable_gateway_service_routing` and no public application
 *  address, `applicationUrl` is EMPTY by design and the routed address
 *  arrives in `url`/`gatewayUrl` (#321) — reading only `applicationUrl`
 *  made every exposure unusable.
 *
 *  A candidate whose hostname is the configured gateway's own is the
 *  `domain: false` shape (the gateway address): dialling it would loop
 *  back into the gateway and 502 forever, so it is skipped like an
 *  unparsable one. `URL.host` is deliberately never used (hostname:port;
 *  SNI/`Host` are bare hostnames). The mapping runs OUTSIDE every
 *  fromConnect try (a mapping defect is a console bug, not a gateway
 *  failure). */
function mapServiceEndpointView(
  resp: ServiceEndpointResponse,
  gatewayHostname: string,
): ServiceEndpointView | undefined {
  const endpoint = resp.endpoint;
  if (endpoint === undefined) {
    return undefined;
  }
  let hostname = '';
  let port: number | null = null;
  for (const candidate of [resp.applicationUrl, resp.url, resp.gatewayUrl]) {
    if (candidate.length === 0) {
      continue;
    }
    try {
      const url = new URL(candidate);
      if (url.hostname.length === 0 || url.hostname === gatewayHostname) {
        continue;
      }
      hostname = url.hostname;
      port = url.port === '' ? null : Number(url.port);
      break;
    } catch {
      // unusable candidate — try the next one
    }
  }
  return {
    sandbox: endpoint.sandbox,
    sandboxId: endpoint.sandboxId,
    name: endpoint.name,
    targetPort: endpoint.targetPort,
    hostname,
    port,
  };
}

/** #118 — raw `ProviderProfileDiagnostic` projected to the structural
 * `ProfileDiagnostic` (strips `$typeName`). */
function mapProfileDiagnostic(diagnostic: ProviderProfileDiagnostic): ProfileDiagnostic {
  return {
    source: diagnostic.source,
    profileId: diagnostic.profileId,
    field: diagnostic.field,
    message: diagnostic.message,
    severity: diagnostic.severity,
  };
}

/**
 * #111 — `google.protobuf.Timestamp` (structural: `{ seconds, nanos? }`)
 * → ISO-8601; null when absent. A local structural helper — no
 * `@bufbuild/protobuf/wkt` import (the phantom-dependency rule: the
 * facade has no Timestamp precedent and `@bufbuild/protobuf` is only a
 * transitive dependency of the SDK, not a backend dependency).
 */
function timestampToIso(
  t: { seconds: number | bigint; nanos?: number } | undefined,
): string | null {
  if (t === undefined) {
    return null;
  }
  return new Date(Number(t.seconds) * 1000 + Math.floor((t.nanos ?? 0) / 1e6)).toISOString();
}

/**
 * #389 — the write-side counterpart of `timestampToIso`: epoch ms →
 * the proto `Timestamp` init (`seconds` is int64, hence bigint). Keyed by
 * the credential/env-var name (`Provider.credential_expiration_times`,
 * datamodel_pb.d.ts:246-254). Absent/empty = no expiry, today's relay.
 */
function credentialExpiryTimestamps(
  times: Record<string, number> | undefined,
): Record<string, { seconds: bigint; nanos: number }> {
  const out: Record<string, { seconds: bigint; nanos: number }> = {};
  for (const [key, ms] of Object.entries(times ?? {})) {
    out[key] = {
      seconds: BigInt(Math.floor(ms / 1000)),
      nanos: Math.floor((ms % 1000) * 1_000_000),
    };
  }
  return out;
}

/**
 * #111 — raw `PolicyChunk` (proto openshell_pb.d.ts:6780-6930) projected
 * to the structural `DraftChunkView`, field-for-field (the
 * curated-mapped style, `listSandboxes`): exactly the view's fields,
 * nothing more. `confidence`, `denialSummaryIds`, the two effective-policy
 * hashes/policies and `draftVersion` are deliberately absent (no
 * consumer; `draftVersion` is bigint — JSON-hostile). The review token
 * rides the view backend-only (the route reads it to decide); it is never
 * serialized to the wire.
 *
 * Endpoints: `ports[]` non-empty takes precedence over the single `port`
 * (proto doc sandbox_pb.d.ts:324-326 — one entry per port, protocol
 * copied; else the port as-is). `origin` is `'advisor'` iff any endpoint
 * carries `advisorProposed` (proto sandbox_pb.d.ts:403).
 *
 * #178 — every endpoint additionally carries the five review fields
 * ALWAYS (structural, field-for-field, `mapProfileLive` style): the raw
 * `allowedIps`, the three enums as proto value NAMES (`networkEnumName`)
 * and the L7 rule COUNT. The #178 approve refusal in
 * `agents/network-requests.ts` reads them; the wire projection there
 * decides what the shared shape omits. Round 1 (review F1): every
 * endpoint also carries `unapprovableExtras` (`unapprovableExtras()`
 * above) — the NAMES of the fields populated outside the composer's
 * emitted shape, the allowlist's facade half. Those fields themselves
 * (sandbox_pb 10-17, 19-27) are still not projected in detail — no
 * consumer beyond the refusal name; #112's enablement must re-check the
 * proposal schema before enabling advisor proposals.
 */
function mapDraftChunk(chunk: PolicyChunk): DraftChunkView {
  const proposed = chunk.proposedRule;
  const endpoints: DraftChunkEndpoint[] = (proposed?.endpoints ?? []).flatMap((e) => {
    // Built FRESH per expanded entry — no shared array references
    // between entries (each wire endpoint is independently mutable).
    const review = (): Pick<
      DraftChunkEndpoint,
      'allowedIps' | 'enforcement' | 'tls' | 'access' | 'rules' | 'unapprovableExtras'
    > => ({
      allowedIps: [...e.allowedIps],
      enforcement: networkEnumName(ENFORCEMENT_NAME_BY_CODE, e.enforcement),
      tls: networkEnumName(TLS_NAME_BY_CODE, e.tls),
      access: networkEnumName(ACCESS_NAME_BY_CODE, e.access),
      rules: e.rules.length,
      unapprovableExtras: unapprovableExtras(e),
    });
    return e.ports.length > 0
      ? e.ports.map((port) => ({ host: e.host, port, protocol: e.protocol, ...review() }))
      : [{ host: e.host, port: e.port, protocol: e.protocol, ...review() }];
  });
  return {
    chunkId: chunk.id,
    status: chunk.status,
    ruleName: chunk.ruleName,
    endpoints,
    binaries: (proposed?.binaries ?? []).map((b) => b.path),
    binary: chunk.binary,
    origin: (proposed?.endpoints ?? []).some((e) => e.advisorProposed) ? 'advisor' : 'denial',
    stage: chunk.stage,
    supersedesChunkId: chunk.supersedesChunkId,
    rationale: chunk.rationale,
    securityNotes: chunk.securityNotes,
    validationResult: chunk.validationResult,
    applicationError: chunk.applicationError,
    rejectionReason: chunk.rejectionReason,
    hitCount: chunk.hitCount,
    firstSeen: timestampToIso(chunk.firstSeenTime),
    lastSeen: timestampToIso(chunk.lastSeenTime),
    reviewToken: chunk.reviewToken,
  };
}

/**
 * #80 — `REQUEST_OUTCOME_UNCERTAIN` ("admitted but has no confirmed
 * replayable success …", mutation_replay.rs:566-571): the agent runtime
 * maps this to 409 `agent_busy` rather than 502, so it needs a decider
 * that does no string matching of its own.
 */
export function isRequestOutcomeUncertain(err: unknown): boolean {
  return (
    errorCode(err) === 'rpc' &&
    err instanceof Error &&
    err.message.includes('admitted but has no confirmed replayable success')
  );
}

/**
 * #181 — the fixed SDK-internal marker message a mutating facade method
 * rethrows its deadline abort with (CWE-209 discipline: a fixed string,
 * never the gateway's cause text; exported so tests share the literal
 * instead of restating it). The message is never serialized to an HTTP
 * body — `mapError` (agents/runtime.ts) turns the marker into the fixed
 * 409 `agent_busy` body.
 */
export const MUTATING_ABORT_MESSAGE = 'rpc deadline reached; outcome uncertain';

/** #181 — mutating methods call this on their fromConnect-mapped catch:
 *  a deadline abort becomes the distinguished uncertain-outcome marker
 *  (Decision 4); everything else passes through unchanged. A
 *  server-issued Code.Canceled (fromConnect -> 'canceled', errors.js:59-61)
 *  is marked too, deliberately: a server-cancelled mutation is no more
 *  replayable than a local deadline abort, so its outcome is equally
 *  uncertain. */
function markDeadlineUncertain(mapped: SdkError): SdkError {
  if (mapped.code === 'canceled' && !isRequestOutcomeUncertain(mapped)) {
    return new SdkError('aborted', MUTATING_ABORT_MESSAGE, { cause: mapped });
  }
  return mapped;
}

/**
 * #181 — an abort on a MUTATING facade RPC is outcome-uncertain: the
 * gateway may have admitted and executed the mutation after the client
 * stopped listening. True for the existing REQUEST_OUTCOME_UNCERTAIN
 * rpc error AND for the facade's own deadline marker — a mutating method
 * that caught a deadline abort (`SdkError('canceled')`, the only way a
 * local CallOptions deadline surfaces — fromConnect maps Canceled and
 * DeadlineExceeded to 'canceled', errors.js:59-61) rethrows it as
 * `SdkError('aborted', MUTATING_ABORT_MESSAGE, { cause })`; 'aborted'
 * otherwise arises only from server Code.Aborted (errors.js:57-58), so
 * the marker message disambiguates. Read RPCs are idempotent and never
 * marked: their timeouts keep today's 502/504 classification.
 * The marker deliberately does NOT match `isReplayBumpTrigger` — a
 * second mutating attempt after "we don't know" is what the
 * classification forbids (D5 as amended; body unchanged).
 */
export function isMutatingOutcomeUncertain(err: unknown): boolean {
  return (
    isRequestOutcomeUncertain(err) ||
    (err instanceof SdkError &&
      err.code === 'aborted' &&
      err.message.includes(MUTATING_ABORT_MESSAGE))
  );
}

/**
 * #224 — the gateway's leftover-workload-Pod precondition (openshell 0.1.5
 * kubernetes driver, `wait_for_bootstrap_workload_pod`): a create that finds a
 * Pod still owned by the previous Sandbox UID fails with "workload Pod {name}
 * is not controlled by the created Sandbox UID" (source snapshot
 * `.omp/reports/sb-r3-v0.1.5/openshell-driver-kubernetes-driver.rs:2240-2252`).
 * It is transient: the sandbox CR controller finishes the old teardown and
 * reaps the Pod, and a plain start retry converges (observed live 2026-11-19,
 * #224). Fixed driver literal — never echoed to a response body.
 */
export function isWorkloadPodUidMismatch(err: unknown): boolean {
  return (
    errorCode(err) === 'rpc' &&
    err instanceof Error &&
    err.message.includes('is not controlled by the created Sandbox UID')
  );
}

/**
 * #80 round 1 fix (D5 amended) — the bump-once trigger for
 * `createAgentSandbox`/`startSandbox`/`stopSandbox`: the two poisoned-identity
 * strings AND `REQUEST_OUTCOME_UNCERTAIN`. An unresolved gateway admission
 * (`mutation_replay.rs:351-352,434-461`: a failed admission never gets a
 * `success` and so is never pruned) never ages out on its own — a permanent
 * 409 `agent_busy` would wedge the agent forever with no way to unstick it
 * (Recreate ships as a route in this issue, Q4-A, but has no UI entry
 * point yet), so it is treated the same as the two
 * replay-poisoning strings: one bounded retry with a fresh `randomUUID()`.
 * This is safe because create converges through `already_exists` plus the
 * stale-replay / label guards, and start/stop are idempotent by observed
 * phase — retrying an operation that actually succeeded is a no-op, not a
 * duplicate side effect. If the bumped retry is ALSO uncertain (or replay
 * poisoned), the caller does not bump again; the error propagates and the
 * runtime's existing `isRequestOutcomeUncertain` check (`agents/runtime.ts`)
 * still maps that rare case to 409 `agent_busy`.
 */
export function isReplayBumpTrigger(err: unknown): boolean {
  return (
    isRequestOutcomeUncertain(err) ||
    (errorCode(err) === 'rpc' &&
      err instanceof Error &&
      (err.message.includes('no longer replayable') ||
        err.message.includes('already used with a different payload')))
  );
}

/**
 * #111 — a draft decision whose `reviewToken` no longer matches the live
 * inputs, OR the chunk was decided meanwhile (spec § Design C step 4: both
 * causes are "reload and review again"). S11 Q4: stale tokens fail
 * `FAILED_PRECONDITION` code 9, message "review token does not match the
 * fetched proposal; refetch and review again". `fromConnect` maps
 * `FAILED_PRECONDITION` to the default `SdkError('rpc', …)` branch
 * (errors.js — no FailedPrecondition case) but preserves the code as
 * `connectCode`, so the discriminator matches `connectCode === 9` first
 * (any message — a decided-meanwhile failure carries a different one) and
 * keeps the recorded-message branch for a message-only `Error` with a
 * `[rpc]` prefix. Same message-matching precedent as
 * `isRequestOutcomeUncertain` above; `isReplayBumpTrigger` is evaluated
 * before this matcher, so a replay-bump poisoning is retried first.
 */
export function isStaleDraftDecision(err: unknown): boolean {
  // `Code.FailedPrecondition` is 9 (connect-es code.d.ts); the numeric
  // compare avoids importing `@connectrpc/connect` (a transitive backend
  // dependency, not in apps/backend/package.json — the phantom-dependency
  // rule; `SdkError.connectCode` is that enum's value at runtime).
  return (
    (errorCode(err) === 'rpc' && err instanceof SdkError && err.connectCode === 9) ||
    (errorCode(err) === 'rpc' &&
      err instanceof Error &&
      err.message.includes('review token does not match'))
  );
}

/**
 * #111 — deterministic chunk-decision requestId: sha256 over
 * `chunk\n<workspace>\n<sandbox>\n<chunkId>\n<decision>\n<reviewToken>`,
 * formatted as UUIDv5 — the same version/variant fixups as the stop/start
 * ids. A separate payload domain (the `chunk` prefix): a draft decision id
 * never collides with a stop/start id for the same workspace+sandbox in
 * the 24 h replay window. The chunk's `reviewToken` (the live-inputs
 * digest the gateway binds the review to) is mixed into the payload, so a
 * re-decide inside the window replays the original result only while the
 * live inputs are unchanged; a fresh token after a refetch/recreate is new
 * intent, not a replay of the old success. S11's chunk names are
 * host:port-derived (`allow_github_com_80`), so the same chunk id can
 * reappear across a recreate — without the token the re-approve would
 * replay the old success (200, the old `policyVersion`, the host stays
 * denied) instead of merging into the new policy.
 */
export function deterministicChunkDecisionRequestId(
  workspace: string,
  sandbox: string,
  chunkId: string,
  decision: 'approve' | 'reject',
  reviewToken: string,
): string {
  const bytes = Array.from(
    createHash('sha256')
      .update(['chunk', workspace, sandbox, chunkId, decision, reviewToken].join('\n'))
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Structural request shape for the agent raw createSandbox RPC (#80, D7):
 * the inline (non-template) compute shape — `spec.template` carries the
 * image/resources/driverConfig, never `workloadTemplate`. Deliberately
 * NOT annotated as `CreateSandboxRequest` — the generated init type carries
 * `$typeName` on `workspaceScope`/`spec`, which a plain structural literal
 * cannot satisfy (TS2322); the raw method accepts the init shape.
 * `restartPolicy` is the
 * numeric proto enum on the raw path (drift §0.1).
 */
export interface AgentCreateRequest {
  name: string;
  labels: Record<string, string>;
  spec: {
    template: {
      image: string;
      resources: { limits: { cpu: string; memory: string } };
      driverConfig: Record<string, unknown>;
    };
    environment: Record<string, string>;
    policy: AgentPolicy;
    providers: string[];
    command: string[];
    tty: boolean;
    restartPolicy: SandboxRestartPolicy;
  };
  // #113 — the inline exposures, TOP-LEVEL on `CreateSandboxRequest`
  // (`service_exposures = 9`); `SandboxSpec` has no such field, so composing
  // it inside `spec` is silently dropped by protobuf-es's normalisation.
  // Published by the create itself, no second RPC. Structural on purpose
  // (the generated `SandboxServiceExposure` carries `$typeName`);
  // `authorizationMode` is the NUMERIC enum, always
  // `SERVICE_AUTHORIZATION_STRIP`.
  serviceExposures?: Array<{ service: string; targetPort: number; authorizationMode: number }>;
  workspaceScope: { selection: { case: 'workspace'; value: string } };
  requestId: string;
}

export interface CreateSandboxResult {
  sandboxId: string;
}

/**
 * Structural subset of the SDK `SandboxRef` (`client.d.ts:101-118`) — the
 * fields the agent runtime projects. Kept structural (no `$typeName`)
 * so the facade stays the only SDK-shape import point.
 */
export interface SandboxSummary {
  id: string;
  name: string;
  workspace: string;
  phase: SandboxPhaseName;
  labels: Record<string, string>;
  // #80: the SDK's `resourceVersion` (u64 rendered as a string) — the
  // per-transition requestId discriminator (agentRequestId, D4).
  resourceVersion: string;
  exitCode?: number;
  createdFromWorkloadTemplate?: { name: string; resourceVersion: string };
  serviceUrls: Record<string, string>;
  restartCount: number;
}

/**
 * Full ref projection returned by `getSandbox`:
 * `SandboxSummary` plus the restart/provenance timestamps
 * (`SandboxRef.nextRestartAtMs` / `mainProcessStartedAtMs`,
 * client.d.ts:101-119). No UI consumes the extra fields today.
 */
export interface SandboxDetail extends SandboxSummary {
  nextRestartAtMs?: number;
  mainProcessStartedAtMs?: number;
}

// #80 (ADR-014 amended): templates removed — `TemplateCreateRequest`/
// `TemplateDetail` and the facade's template methods went with
// `launch/templates.ts`.

/**
 * #118 (dev-install ops CLI) — structural init shape for
 * `openshell.v1.ProviderProfile` (`gen/openshell_pb.d.ts:4247-4300`), the
 * fields the CLI YAML profile shape maps onto (`ops/profiles.ts`
 * `toProfileInit`). Server-only fields (`resourceVersion`, `annotations`,
 * `source`, `scope`, `files`) are deliberately absent — those never ride on
 * an import/update payload (the proto doc comments on `source`/`scope` say
 * so explicitly). Kept structural (no `$typeName`) like `TemplateCreateRequest`
 * — the one boundary cast lives in `createGatewayClient`.
 */
export interface ProfileCredentialInit {
  name: string;
  description: string;
  envVars: string[];
  required: boolean;
  authStyle: string;
  headerName: string;
  queryParam: string;
  pathTemplate: string;
}

/** #118 — structural init shape for `openshell.sandbox.v1.NetworkEndpoint`
 * (`gen/sandbox_pb.d.ts:259-345`), the subset the CLI YAML endpoint shape
 * sets. */
export interface ProfileEndpointInit {
  host: string;
  port: number;
  protocol: string;
  tls: NetworkTlsMode;
  enforcement: NetworkEnforcementMode;
  access: NetworkAccessPreset;
  path: string;
  allowUninspectedCredentials: boolean;
}

/** #118 — structural init shape for `openshell.sandbox.v1.NetworkBinary`
 * (`gen/sandbox_pb.d.ts:746-751`). */
export interface ProfileBinaryInit {
  path: string;
}

export interface ProfileInit {
  id: string;
  displayName: string;
  description: string;
  category: ProviderProfileCategory;
  credentials: ProfileCredentialInit[];
  endpoints: ProfileEndpointInit[];
  binaries: ProfileBinaryInit[];
  inferenceCapable: boolean;
  discovery: { credentials: string[] };
}

/** #118 — `ProfileInit` plus the server-set fields `ensurePlatformProfiles`
 * needs to decide drift (`resourceVersion`, for the optimistic-concurrency
 * update) — the read projection of a live platform `ProviderProfile`. */
export interface ProfileLive extends ProfileInit {
  resourceVersion: bigint;
}

/** #118 — one entry of an `importProviderProfiles` call
 * (`openshell.v1.ProviderProfileImportItem`, `gen/openshell_pb.d.ts:4432-4449`). */
export interface ProfileImportItem {
  profile: ProfileInit;
  source: string;
}

/** #118 — one `openshell.v1.ProviderProfileDiagnostic`
 * (`gen/openshell_pb.d.ts:3618-3637`). `severity` is a gateway-owned string
 * ("error"/"warning"); `ensurePlatformProfiles` treats "error" as fatal. */
export interface ProfileDiagnostic {
  source: string;
  profileId: string;
  field: string;
  message: string;
  severity: string;
}

export interface ProfileImportResult {
  diagnostics: ProfileDiagnostic[];
  profiles: ProfileLive[];
  imported: boolean;
}

export interface ProfileUpdateResult {
  diagnostics: ProfileDiagnostic[];
  profile?: ProfileLive;
  updated: boolean;
}

/**
 * #27 (terminal bridge) — structural exec-stream mirror types. term.ts
 * imports these and never SDK types (single runtime-SDK import point,
 * ADR-006 invariant 3). Shapes mirror the SDK 0.1.3 dist verbatim
 * (unchanged in 0.1.5; line refs are 0.1.3's):
 * `ExecStreamChunk`/`ExecExitEvent` (client.d.ts:184-193) and
 * `ExecInteractiveSessionControl` (:222-229, without the base session's
 * `close()` — `closeInput` is the control-plane spelling the bridge uses).
 */
export interface TermStreamChunk {
  stream: 'stdout' | 'stderr';
  data: Buffer;
}
export interface TermExitEvent {
  type: 'exit';
  exitCode: number;
}
export type TermStreamEvent = TermStreamChunk | TermExitEvent;
/**
 * Mirrors SDK ExecInteractiveOptions (client.d.ts:194-211) — the fields the
 * bridge sets. SDK-only fields the bridge never sets (workdir/environment/
 * timeoutSecs) are omitted; `workspace` is injected by the facade like
 * getSandbox below.
 */
export interface TermExecOptions {
  tty?: boolean;
  cols?: number;
  rows?: number;
  noLoginShell?: boolean;
  signal?: AbortSignal;
}
/** Mirrors SDK ExecInteractiveSessionControl (client.d.ts:222-229), errors pre-normalized. */
export interface TermSessionControl {
  output: AsyncIterable<TermStreamEvent>;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  closeInput(): void;
  cancel(): void;
  done: Promise<number>;
  readonly exitCode: number | undefined;
}

// --- #87 (credential relay): provider instances -----------------------------

/**
 * #87 — structural request shape for the raw `createProvider` RPC
 * (`openshell_pb.d.ts:3249-3267`: workspaceScope + provider + requestId).
 * `credentials` is keyed by the env-var name the provider stores the value
 * under ("A provider stores its credential under the env-var name it was
 * created with", `infra/dev-install/providers.md`); `profileWorkspace: ''`
 * is platform scope (`datamodel_pb.d.ts:216-268` — empty string =
 * platform/global scope). No method returns the credential map;
 * `createProvider` returns `void`.
 */
export interface ProviderInit {
  name: string;
  type: string; // platform profile id
  credentials: Record<string, string>; // key = the env-var name
  profileWorkspace: string; // '' = platform-scoped profile
  /** #389 — per-credential expiry, epoch ms, keyed by the same env-var name
   *  as `credentials` (`Provider.credential_expiration_times`,
   *  datamodel_pb.d.ts:246-254). Omitted = no expiry (today's relay). */
  credentialExpirationTimes?: Record<string, number>;
}

/**
 * #389 — an in-place provider value update (`UpdateProviderRequest`,
 * openshell_pb.d.ts:3621-3655): the only way to replace a credential while
 * keeping the instance (and its attachments) in place. NOT a lifecycle
 * transition, and the retry is value-idempotent: the caller re-sends the
 * same values, so a deadline abort — marked outcome-uncertain like every
 * mutating write (`markDeadlineUncertain`, #181) — can be retried safely.
 */
export interface ProviderUpdate {
  name: string;
  /** The instance's profile id, read from `getProvider` — never guessed. */
  type: string;
  credentials: Record<string, string>; // key = env-var name, value = secret
  profileWorkspace: string; // '' = platform-scoped profile
  credentialExpirationTimes?: Record<string, number>;
}

export interface ProviderUpdateResult {
  /** The gateway's mutation id (a UUID; never a credential). */
  mutationId: string;
  /** How many attached sandboxes the gateway selected for this update. */
  targets: number;
}

// --- #111 (pending network rules): mapped draft views ------------------------

/** One proposed endpoint of a draft chunk (`NetworkEndpoint`, proto
 *  sandbox_pb.d.ts:263-331): `ports[]` non-empty takes precedence over the
 *  single `port` (proto doc :324-326), one entry per port.
 *
 *  #178 review fields, carried ALWAYS (the facade is faithful; the wire
 *  projection in agents/network-requests.ts decides omission):
 *  `allowedIps` verbatim, `enforcement`/`tls`/`access` as proto
 *  enum-value NAMES (`networkEnumName` — unknown gateway codes become
 *  `unknown_<code>`), `rules` as the L7 rule COUNT (the shapes have no
 *  console consumer). Round 1 (review F1): `unapprovableExtras` names
 *  every OTHER populated proto field outside the composer's emitted
 *  shape (`unapprovableExtras()` above, proto field order) — the
 *  allowlist verdict's facade half. */
export interface DraftChunkEndpoint {
  host: string;
  port: number;
  protocol: string;
  allowedIps: string[];
  enforcement: string;
  tls: string;
  access: string;
  rules: number;
  unapprovableExtras: string[];
}

/**
 * One `PolicyChunk` (proto openshell_pb.d.ts:6780-6930) projected to the
 * structural view the route/UI consume — curated-mapped style
 * (`listSandboxes`): field-for-field, nothing more. `confidence`,
 * `denialSummaryIds`, the two effective-policy hashes/policies and
 * `draftVersion` are deliberately absent (no consumer; `draftVersion` is
 * bigint — JSON-hostile). `reviewToken` is backend-only: the route reads
 * it to decide, and it is NEVER serialized to the wire (invariant 3).
 */
export interface DraftChunkView {
  chunkId: string;
  status: string;
  ruleName: string;
  endpoints: DraftChunkEndpoint[];
  binaries: string[];
  binary: string;
  origin: 'denial' | 'advisor';
  stage: string;
  supersedesChunkId: string;
  rationale: string;
  securityNotes: string;
  validationResult: string;
  applicationError: string;
  rejectionReason: string;
  hitCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  reviewToken: string;
}

export interface DraftPolicyView {
  chunks: DraftChunkView[];
  rollingSummary: string;
}

/**
 * One `PolicyChunk` (proto openshell_pb.d.ts:6780-6930) projected to the
 * structural view the route/UI consume — curated-mapped style
 * (`listSandboxes`): field-for-field, nothing more. `confidence`,
 * `denialSummaryIds`, the two effective-policy hashes/policies and
 * `draftVersion` are deliberately absent (no consumer; `draftVersion` is
 * bigint — JSON-hostile). `reviewToken` is backend-only: the route reads
 * it to decide, and it is NEVER serialized to the wire (invariant 3).
 */

/**
 * #93 — one `DraftHistoryEntry` (proto openshell_pb.d.ts:7509-7537)
 * projected to the structural view the admin policy panel joins with the
 * console's approval rows. Field-for-field, nothing more: `eventTime` is
 * the ISO projection (absent → null), and there is deliberately no
 * approver field — the proto has none (plan correction 9), so WHO rides
 * the console table.
 */
export interface DraftHistoryEntryView {
  eventTime: string | null;
  eventType: string;
  description: string;
  chunkId: string;
}

/**
 * One `PolicyChunk` (proto openshell_pb.d.ts:6780-6930) projected to the

/** The approve response's decision fields (`ApproveDraftChunkResponse`,
 *  proto :7170-7183; uint32 → number safe). */
export interface DraftDecisionResult {
  policyVersion: number;
  policyHash: string;
}

/** #248 — the workspace-scoped `DetachSandboxProvider` answer. `detached:
 *  false` means the provider was NOT attached (openshell_pb.d.ts:1772-1776)
 *  — a success for every caller. `receiptId` is the mutation receipt's id
 *  (openshell_pb.d.ts:1975), null when the gateway sent no receipt; surfaced
 *  for the W0 receipt follow-up and read by no caller today. */
export interface DetachResult {
  detached: boolean;
  receiptId: string | null;
}

/** #112 — the closed set of gateway-global setting keys the console reads
 *  and writes. Deliberately an explicit union, not `string`: the facade
 *  itself refuses an unrelated key, so a caller cannot turn the settings
 *  read into an arbitrary gateway-settings reader. `ops/settings.ts` pins
 *  its desired-value map to this union, so the two sides cannot drift. */
export type GatewaySettingKey = 'agent_policy_proposals_enabled' | 'proposal_approval_mode';

/** #112 — one gateway-global setting value the console may write. Only the
 *  two desired advisor settings exist; the union is deliberately narrow so
 *  no call site can invent an approval mode. If a future probe reports a
 *  different oneof case for one of the two keys, extend THIS union — never
 *  coerce. */
export type GatewaySettingValue =
  | { kind: 'bool'; value: boolean }
  | { kind: 'string'; value: string };

/** #112 — the read projection. `unset` = a registered key whose
 *  `SettingValue.value` oneof is empty (`sandbox_pb.d.ts:911-914`);
 *  `other` = a case the console does not write (`intValue`/`bytesValue`),
 *  value deliberately dropped. An absent key is omitted entirely (the
 *  command treats it as drift). */
export interface GatewaySettingView {
  kind: 'unset' | 'bool' | 'string' | 'other';
  value?: boolean | string;
}

export interface GatewayClient {
  // --- #87 (credential relay): provider instances ---------------------------
  /**
   * Workspace-scoped `createProvider` (only a named workspace selection is
   * accepted, `openshell_pb.d.ts:3249-3260`). A fresh at-most-once
   * `requestId` per call; the value rides the `credentials` map (see
   * `ProviderInit`). Returns `void` — no method returns the credential map.
   */
  createProvider(init: ProviderInit): Promise<void>;
  /**
   * #389 — workspace-scoped `updateProvider` (`UpdateProviderRequest`,
   * openshell_pb.d.ts:3621-3655): replaces one instance's credential values
   * and their expiry in place. A fresh `requestId` per call; only the
   * fields this console owns are sent (no `config`, no credential handles —
   * server-side state). Returns the mutation id and the selected target
   * count; `NOT_FOUND` propagates as `SdkError('not_found')` (the
   * `getProvider` precedent). A deadline abort is marked outcome-uncertain
   * (`markDeadlineUncertain`, #181) like every mutating write: only values
   * that are safe to re-send may be retried (the token service re-sends
   * the same set).
   */
  updateProvider(update: ProviderUpdate): Promise<ProviderUpdateResult>;
  /**
   * Workspace-scoped `getProvider` by name (#92, review r1 M2 — provider
   * IDENTITY). Metadata only: the projection is `{ name, type }` from the
   * response's `Provider` object — NEVER the credentials map (invariant 3;
   * the raw `GetProviderCredentials` RPC is deliberately not exposed). The
   * registration route uses it to require a provider INSTANCE (not just a
   * platform profile) to carry the registered name. `NOT_FOUND` propagates
   * as `SdkError('not_found')` for the route to map.
   */
  getProvider(name: string): Promise<{ name: string; type: string }>;
  /**
   * Workspace-scoped `deleteProvider` with `allowMissing: true` — a failed
   * create may mean no provider was ever admitted, and a retry converges.
   */
  deleteProvider(name: string): Promise<void>;
  /**
   * #248 — workspace-scoped `DetachSandboxProvider` (openshell_pb.d.ts:9327;
   * curated `SandboxClient.detachProvider`, client.d.ts:1333). MUTATING: a
   * deadline abort is marked outcome-uncertain (the `deleteProvider` pattern
   * above). `detached: false` means "was not attached" — a success. No
   * `requestId` (detach is idempotent by observable state: a second detach
   * answers `detached: false`; at-most-once would open a replay window where
   * none is needed — the `deleteAndWait` Decision-2 reasoning) and no
   * `expectedResourceVersion` (proto 0 = server-current,
   * openshell_pb.d.ts:1547-1552). `NOT_FOUND` propagates as
   * `SdkError('not_found')` (the `getProvider` precedent); the teardown
   * helper owns the tolerance. The response's `sandbox` object is never
   * read and never logged.
   */
  detachSandboxProvider(sandboxName: string, providerName: string): Promise<DetachResult>;
  /**
   * PLATFORM-scoped `deleteProviderProfile` (no `workspaceScope` —
   * omitting it is what makes the delete platform-scoped,
   * `openshell_pb.d.ts:4588-4612`) with `allowMissing: true`.
   */
  deleteProviderProfile(id: string): Promise<void>;
  /**
   * Workspace-scoped `listProviders` (#92 r2 — the /available instance
   * list; #342 r4 — the collision guard's stored credential names).
   * Auto-paginates (the raw RPC does not — the `listPlatformProfiles`
   * precedent) and projects METADATA plus the credential KEY NAMES:
   * `credentialKeys` = `Object.keys(provider.credentials)`, sorted. The
   * gateway keeps the stored env-var names in that map and redacts every
   * VALUE (OpenShell 0.1.11 `provider.rs`); the values are read by nobody
   * here, never echoed and never leave the facade (invariant 3).
   */
  listProviders(): Promise<Array<{ name: string; type: string; credentialKeys: string[] }>>;
  // --- #86 (network allowlist) ---------------------------------------------
  /**
   * Live-applies the composed network policy to a running sandbox (S11 Q2:
   * additions and removals apply live, supervisor poll ~10 s). Carries the
   * FULL policy — the create-time fs/landlock block (the curated setPolicy
   * rejects a mismatched static block, client.js:1423-1426) plus the
   * composed network_policies; the composition is total, so replace is the
   * correct semantics. Issues the raw `client.sandbox.raw.updateConfig`
   * (#181) — wire request identical to the retired curated
   * client.sandbox.setPolicy call (sandboxTarget + policy + global:false);
   * the facade does its own fromConnect + markDeadlineUncertain (the
   * method is CREATE-bound, so the marker rides the sanitized cause) under
   * the create deadline. No `wait` option (the RPC returns after the
   * gateway-side write; the supervisor poll is the documented ~10 s live
   * behavior).
   */
  updateNetworkPolicy(
    sandboxName: string,
    rules: readonly NetworkPolicyRule[],
  ): Promise<UpdateConfigResult>;
  deleteAndWait(sandboxName: string, timeoutMs: number, expectedSandboxId?: string): Promise<void>;
  // --- #112 (gateway-global advisor settings) ----------------------------
  /**
   * Gateway-global settings read (`GetGatewayConfig`, empty request). Uses
   * the PLATFORM family `client.raw.*` — P1 pinned it for the global
   * settings (the workspace-scoped draft RPCs below use
   * `client.sandbox.raw.*`). Filters the response map to `keys` (the
   * closed `GatewaySettingKey` set): an ops command must never see an
   * unrelated gateway setting. The RPC runs
   * inside `fromConnect`; the response mapping runs OUTSIDE that try (a
   * mapping defect is a console bug, not a gateway failure — the
   * `getDraftPolicy` rationale). `settingsRevision` is a decimal string.
   */
  getGatewaySettings(keys: readonly GatewaySettingKey[]): Promise<{
    settings: Record<string, GatewaySettingView>;
    settingsRevision: string;
  }>;
  /**
   * Gateway-global setting upsert, the same settings-only global shape as
   * `openshell settings set --global`: `settingKey`, the nested
   * `settingValue.value` oneof, `global: true`, a fresh UUID `requestId`;
   * NO `workspaceScope`, `sandbox`, `policy`, `mergeOperations`,
   * `deleteSetting` or `expectedResourceVersion`. No bump-once and no
   * `markDeadlineUncertain`: the ops command is a converge loop, so a
   * retry after an uncertain outcome is a fresh read/write, and nothing
   * under `/api` classifies this call. NEVER called from a route.
   */
  setGatewaySetting(key: string, value: GatewaySettingValue): Promise<{ settingsRevision: string }>;
  // --- #80 (agent runtime) -------------------------------------------------
  /**
   * Raw createSandbox for an agent sandbox (D7 inline shape — no
   * `workloadTemplate`). Bumps the `requestId` once with a fresh
   * `randomUUID()` on any `isReplayBumpTrigger` match (the two poisoned-
   * identity strings or `REQUEST_OUTCOME_UNCERTAIN`, D5 as amended in the
   * #80 round-1 fix) — never twice.
   */
  createAgentSandbox(req: AgentCreateRequest): Promise<CreateSandboxResult>;
  // --- #118 (dev-install ops CLI): platform provider profiles ------------
  /**
   * Platform-scoped `listProviderProfiles` (no `workspaceScope` — platform
   * scope, `openshell_pb.d.ts:3544-3554`). Auto-paginates (the raw RPC does
   * not) and projects each `ProviderProfile` to `ProfileLive`.
   */
  listPlatformProfiles(): Promise<ProfileLive[]>;
  /**
   * Platform-scoped `importProviderProfiles` (no `workspaceScope`). Create-only:
   * importing an id that already exists returns a conflict diagnostic rather
   * than updating it — `ensurePlatformProfiles` routes drift through
   * `updatePlatformProfile` instead.
   */
  importPlatformProfiles(profiles: ProfileImportItem[]): Promise<ProfileImportResult>;
  /**
   * Platform-scoped `updateProviderProfiles` (no `workspaceScope`), one
   * profile per call (the RPC's `profile` field is singular, not repeated).
   * `expectedResourceVersion` is optimistic concurrency — the server rejects
   * a stale version rather than silently overwriting a newer definition.
   */
  updatePlatformProfile(
    id: string,
    profile: ProfileInit,
    resourceVersion: bigint,
  ): Promise<ProfileUpdateResult>;
  // --- #111 (pending network rules) -----------------------------------------
  /**
   * Workspace-scoped `getDraftPolicy` for one sandbox (S11 Q4: the service
   * client drives the draft lifecycle end-to-end). `NOT_FOUND` propagates
   * as `SdkError('not_found')` for the route to map (a vanished sandbox).
   * Returns the mapped `DraftPolicyView` — the review token rides it
   * backend-only, never serialized to the wire.
   */
  getDraftPolicy(
    sandbox: string,
    opts?: { statusFilter?: 'pending' | 'approved' | 'rejected' },
  ): Promise<DraftPolicyView>;
  /**
   * #93 — workspace-scoped `getDraftHistory` for one sandbox: the draft
   * decision history (the audit trail's RPC half — when/what; the proto
   * entry carries NO approver field, openshell_pb.d.ts:7509-7537, so WHO
   * comes from the console's own table). `NOT_FOUND` propagates as
   * `SdkError('not_found')` for the route's degradation.
   */
  getDraftHistory(sandbox: string): Promise<DraftHistoryEntryView[]>;
  /**
   * Workspace-scoped `approveDraftChunk` with the chunk's `reviewToken`
   * (re-read at decide time — never a stale client-supplied one). Bumps
   * once on `isReplayBumpTrigger`; returns the merged policy's version +
   * hash.
   */
  approveDraftChunk(
    sandbox: string,
    chunkId: string,
    reviewToken: string,
  ): Promise<DraftDecisionResult>;
  /**
   * Workspace-scoped `rejectDraftChunk` (no token in the request body —
   * the reject RPC carries only the reason; S11 Q4). The `reviewToken`
   * argument rides the requestId digest only, so a re-decide of a
   * re-drafted chunk after a recreate is new intent. Bumps once on
   * `isReplayBumpTrigger`. Response is `{}` → resolved as `void`.
   */
  rejectDraftChunk(
    sandbox: string,
    chunkId: string,
    reason: string | undefined,
    reviewToken: string,
  ): Promise<void>;
  // --- sandbox reads + lifecycle ------------------------------------------
  /** All sandboxes in the workspace. `opts.labelSelector` forwards a
   *  server-side `key=value` selector (`statusMap` in the agent runtime
   *  passes the kind selector: one call covers every agent sandbox).
   *  #181: the bound is PER PAGE (`rpcTimeoutMs` each) under
   *  `SANDBOX_LIST_MAX_PAGES` (100) — not a whole-operation budget; #183's
   *  list-path work owns the operation-level bound. */
  listSandboxes(opts?: { labelSelector?: string }): Promise<SandboxSummary[]>;
  /** Full ref projection of one sandbox (`SandboxDetail`). */
  getSandbox(name: string): Promise<SandboxDetail>;
  /**
   * #27 (terminal bridge) — interactive exec session over the gateway's
   * `ExecSandboxInteractive` (the gRPC exec stream; gateway 0.1.3 exposes
   * NO Connect/WebSocket RPC endpoints, S3). The facade injects
   * `workspace` and normalizes BOTH phases through fromConnect: the
   * connect RPC (gateway down → ConnectError numeric codes) and the
   * post-connect stream (a mid-stream drop rejects the output iterator /
   * `done`). term.ts therefore sees only string-coded SdkError, never a
   * raw ConnectError or an SDK-internal rejection.
   */
  execInteractive(
    name: string,
    command: string[],
    options?: TermExecOptions,
  ): Promise<TermSessionControl>;
  /**
   * #27 — one-shot exec stream (drain-to-exit) for the bridge's tmux-ensure
   * bootstrap. `opts.signal` (#105) aborts an in-flight stream RPC and makes
   * a later call with the same already-aborted signal fail immediately. The
   * facade injects `workspace` like getSandbox / execInteractive — passing
   * the SDK a null options object would scope the preflight `get` to
   * `default`, 404-ing non-default workspaces. Presence calls it with no
   * options.
   */
  execStream(
    name: string,
    command: string[],
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<TermStreamEvent, void, void>;
  /**
   * Raw `stopSandbox` (client.d.ts:443-447; `StopSandboxRequest.requestId`
   * is required, openshell_pb.d.ts:1712-1730). The caller supplies the
   * at-most-once `requestId` — ADR-009 §2's UUIDv5 recipe, `agentRequestId`
   * in `agents/runtime.ts`; the facade injects `workspace` only. #80's
   * bump-once retry still forks a poisoned id once with `randomUUID()`.
   */
  stopSandbox(name: string, requestId: string): Promise<void>;
  /**
   * #64 (sandbox resume) — raw `startSandbox` (client.d.ts:448/878;
   * `StartSandboxRequest.requestId` is required, openshell_pb.d.ts:1741-1759).
   * The caller supplies the at-most-once `requestId` — ADR-009 §2's UUIDv5
   * recipe, `agentRequestId` in `agents/runtime.ts`; the facade injects
   * `workspace` only. #80's bump-once retry still forks a poisoned id once
   * with `randomUUID()`.
   */
  startSandbox(name: string, requestId: string): Promise<void>;
  /**
   * #113 — raw `exposeService` (client.d.ts:542-546,`ExposeServiceRequest`
   * openshell_pb.d.ts:2492-2541): publishes one loopback HTTP service of a
   * sandbox (`domain: true` requests gateway routing; on 0.1.10 with no
   * public application address the routed host lands in `url`/`gatewayUrl`
   * rather than `applicationUrl`, #321 — the numeric proto STRIP
   * authorization, never the package-root string enum — a string
   * serializes to NaN and the gateway silently stores STRIP).
   * At-most-once admission via the caller-supplied `requestId`; this is
   * NOT a lifecycle transition, so the caller passes a fresh
   * `randomUUID()` per attempt (the `detachSandboxProvider` precedent) —
   * and because expose is at-most-once (not the mutating-lifecycle
   * class), a deadline is safe to retry with a new id after a re-list,
   * so the body maps through plain `fromConnect` without the deadline
   * marker.
   */
  exposeService(input: {
    sandbox: string;
    /** '' selects the unnamed endpoint. */
    name: string;
    targetPort: number;
    requestId: string;
  }): Promise<ServiceEndpointView>;
  /**
   * #113 — raw, workspace-scoped, name-filtered `listServices`
   * (`client.d.ts:552-556`; `ListServicesRequest` openshell_pb.d.ts:2580-
   * 2627): the bounded per-page loop is the `listSandboxes` pattern
   * (`SERVICE_LIST_MAX_PAGES`). A response entry without `endpoint` is
   * skipped (the proto marks it optional); `hostname`/`port` come from
   * `applicationUrl` → `url` → `gatewayUrl` (#321) — never `URL.host` —
   * and a view with no usable candidate (or one whose host is the
   * gateway's own) stays `hostname: ''` rather than dialling the gateway.
   */
  listServices(sandbox: string): Promise<ServiceEndpointView[]>;
}

/** The lazy per-exchange gateway client-secret read (invariant 6: the env
 * carries a PATH, not the material). The shared trimming reader matches the
 * DB-password/session-key behavior, so a hand-made Secret with a trailing
 * newline cannot become `invalid_client`. Exported for the unit test. */
export function oidcClientSecretSupplier(secretPath: string): () => string {
  return () => readSecretFileAt(secretPath, 'OIDC_CLIENT_SECRET_PATH');
}

/** The inputs `createGatewayClient` actually reads: a `Pick` of
 *  `BackendConfig` so the console and #389's token service share one
 *  definition and cannot drift. The console passes its whole
 *  `BackendConfig`, which satisfies this structurally. */
export type GatewayConnectionConfig = Pick<
  BackendConfig,
  | 'gateway'
  | 'clientCert'
  | 'clientKey'
  | 'caCert'
  | 'oidcIssuer'
  | 'oidcClientId'
  | 'oidcClientSecretPath'
  | 'oidcAudience'
  | 'workspace'
  | 'rpcTimeoutMs'
  | 'rpcCreateTimeoutMs'
>;

/**
 * The single runtime-SDK integration point (ADR-006, invariant 3).
 * `OpenShellClient.connect` is lazy — no network request until the first
 * RPC, so the dev port-forward may start after the backend. An
 * oidc-configured client is lazy the same way: the bearer provider defers
 * discovery + token exchange to the first authorized RPC (getToken inside
 * the transport interceptor, oidc.js:93-101), so a dead port still
 * surfaces as a string-coded `SdkError` from the transport, not from
 * connect.
 */
export async function createGatewayClient(config: GatewayConnectionConfig): Promise<GatewayClient> {
  const options: ConnectOptions = {
    gateway: config.gateway,
    clientCert: config.clientCert,
    clientKey: config.clientKey,
  };
  if (config.caCert !== undefined) {
    options.caCert = config.caCert;
  }
  if (config.oidcIssuer !== undefined) {
    // loadConfig's triple guard guarantees clientId + secretPath are set
    // whenever the issuer is; the throw below keeps a malformed config
    // (constructed bypassing loadConfig) failing loud at first RPC instead
    // of silently dropping the bearer credential.
    const oidcClientId = config.oidcClientId;
    const oidcClientSecretPath = config.oidcClientSecretPath;
    if (oidcClientId === undefined || oidcClientSecretPath === undefined) {
      throw new Error(
        'OIDC config is incomplete: oidcIssuer is set but oidcClientId or ' +
          'oidcClientSecretPath is unset (the partial-set guard at load should have caught this).',
      );
    }
    // Bearer + mTLS coexist: mTLS authenticates the CALLER transport, the
    // bearer authenticates the gateway's OIDC mode (S1 §3 — post-enable,
    // mTLS-only is rejected). The secret is read lazily per exchange
    // (oidc.js #secret()), never at boot (invariant 6: the env carries a
    // PATH, not the material).
    options.oidcTokenProvider = clientCredentials({
      issuer: config.oidcIssuer,
      clientId: oidcClientId,
      audience: config.oidcAudience,
      clientSecret: oidcClientSecretSupplier(oidcClientSecretPath),
    });
  }
  const client = await OpenShellClient.connect(options);
  const workspace = config.workspace;
  // #321 — a resolved service address must never be the gateway's own
  // host: that is the `domain: false` shape, and dialling it would loop
  // back into the gateway. `loadConfig` validates `config.gateway` as an
  // https URL; the guard keeps a hand-built config harmless.
  const gatewayHostname = (() => {
    try {
      return new URL(config.gateway).hostname;
    } catch {
      return '';
    }
  })();

  // #181 — per-call deadlines (connect CallOptions.timeoutMs → the wire
  // `Grpc-Timeout` header, protocol-grpc/request-header.js:31-33; the
  // deadline closes the h2 stream on abort, node-universal-client.js:160-181).
  const rpcTimeoutMs = config.rpcTimeoutMs;
  const rpcCreateTimeoutMs = config.rpcCreateTimeoutMs;

  return {
    /**
     * Raw createSandbox for an agent sandbox (D7 inline shape) — the
     * curated `createFromTemplate` has no `requestId` in its spec, and
     * at-most-once admission requires one. The raw RPC is NOT normalized
     * by the SDK, so real gateway failures surface as connect-es
     * `ConnectError` with a NUMERIC code; the whole body runs inside
     * `fromConnect`, so the caller always sees a `SdkError` with a string
     * code. The D5 bump-once (as amended, `isReplayBumpTrigger`):
     * on a poisoned requestId OR an uncertain outcome, retries exactly once
     * with a fresh `randomUUID()`.
     */
    async createAgentSandbox(req) {
      const run = async (r: typeof req): Promise<{ sandboxId: string } | { bump: unknown }> => {
        try {
          const resp = await client.sandbox.raw.createSandbox(
            r as Parameters<typeof client.sandbox.raw.createSandbox>[0],
            { timeoutMs: rpcCreateTimeoutMs },
          );
          const id = resp.sandbox?.metadata?.id;
          if (id === undefined || id.length === 0) {
            throw new SdkError('rpc', 'createSandbox response did not contain a sandbox id');
          }
          return { sandboxId: id };
        } catch (err) {
          // #181: a deadline abort on this mutating RPC is outcome-uncertain —
          // mark it BEFORE the bump check: the marker cannot match
          // `isReplayBumpTrigger`, so it propagates immediately (no second
          // mutating attempt after "we don't know").
          const mapped = markDeadlineUncertain(fromConnect(err));
          if (isReplayBumpTrigger(mapped)) {
            return { bump: mapped };
          }
          throw mapped;
        }
      };
      const first = await run(req);
      if (!('bump' in first)) {
        return first;
      }
      const second = await run({ ...req, requestId: randomUUID() });
      if ('bump' in second) {
        // The bumped retry hit the trigger again (e.g. two unresolved
        // admissions in a row) — never bump twice; rethrow the retry's own
        // mapped error so the caller still classifies it correctly
        // (`isRequestOutcomeUncertain`/the deadline marker → 409
        // `agent_busy`, replay-poisoned → plain `rpc` → 502) instead of
        // masking it behind a synthetic error.
        throw second.bump;
      }
      return second;
    },

    /**
     * Raw `deleteSandbox` (the curated `client.sandbox.delete` sends no
     * CallOptions and cannot be deadline-bounded), then wait if the delete
     * was only accepted. Same workspace on both calls. The delete uses
     * `allowMissing: true` — a failed create may mean no sandbox was ever
     * admitted (the curated path defaults it false, and waitDeleted errors
     * on a missing sandbox unless this is set). `expectedSandboxId` is the
     * name-reuse guard (README:46-65): a caller that knows the sandbox's
     * true id passes it; without the guard, `waitDeleted` polls until the
     * name is absent, which is strictly stronger. No `requestId` (Decision
     * 2): the curated call sent none and the operation is idempotent by
     * name/allowMissing — adding one would introduce at-most-once admission
     * where none exists today.
     *
     * #181: the delete leg is deadline-bounded (read VALUE, mutating
     * CLASSIFICATION, Decision 6 — a delete whose stream died mid-flight is
     * outcome-uncertain; allowMissing + name-idempotence make the caller's
     * retry converge) and marked through `markDeadlineUncertain`; the wait
     * leg keeps its existing `waitDeleted` deadline bound.
     * #236: the admission leg uses the caller's delete wait (`timeoutMs`),
     * not `rpcTimeoutMs` — see the inline comment on the call.
     */
    async deleteAndWait(sandboxName, timeoutMs, expectedSandboxId) {
      try {
        const resp = await client.sandbox.raw.deleteSandbox(
          {
            name: sandboxName,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            allowMissing: true,
          },
          // #236 (2026-11-23 live run) — the ADMISSION is bounded by the
          // caller's delete wait, not by the generic read deadline: the
          // sandbox controller's admission took longer than rpcTimeoutMs
          // (15 s), so a merely slow delete was classified outcome-unknown
          // on its first call and needed a retry. The wait leg below uses
          // the same bound, so the whole call is at most 2 x timeoutMs;
          // route.timeoutSeconds covers that plus the volume/lock legs.
          { timeoutMs },
        );
        const outcome = DELETION_OUTCOME_NAMES[resp.outcome] ?? 'unknown';
        if (outcome === 'completed' || outcome === 'already_absent') {
          return;
        }
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
      await client.sandbox.waitDeleted(sandboxName, Math.ceil(timeoutMs / 1000), {
        workspace,
        expectedSandboxId,
      });
    },

    /**
     * #118 — platform `listProviderProfiles`. The raw RPC does NOT
     * auto-paginate (the curated `listAll` Pager does), hence the loop on
     * `nextPageToken`; `PROFILE_LIST_MAX_PAGES` is defense-in-depth against a non-conformant
     * gateway looping the continuation token.
     */
    async listPlatformProfiles() {
      try {
        const out: ProfileLive[] = [];
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= PROFILE_LIST_MAX_PAGES) {
            throw new Error(`platform profile list exceeded ${PROFILE_LIST_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('platform profile list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.raw.listProviderProfiles(
            { pageSize: 0, pageToken },
            { timeoutMs: rpcTimeoutMs },
          );
          out.push(...resp.profiles.map(mapProfileLive));
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #118 — platform `importProviderProfiles`. No `workspaceScope` —
     * omitting it is what makes the import platform-scoped
     * (`openshell_pb.d.ts:4402-4421`).
     */
    async importPlatformProfiles(profiles) {
      try {
        const resp = await client.raw.importProviderProfiles(
          {
            profiles: profiles as Parameters<
              typeof client.raw.importProviderProfiles
            >[0]['profiles'],
            requestId: randomUUID(),
          },
          { timeoutMs: rpcCreateTimeoutMs },
        );
        return {
          diagnostics: resp.diagnostics.map(mapProfileDiagnostic),
          profiles: resp.profiles.map(mapProfileLive),
          imported: resp.imported,
        };
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /**
     * #118 — platform `updateProviderProfiles`, one profile per call (the
     * RPC's `profile` field is singular). No `workspaceScope` — platform
     * scope, matching `importPlatformProfiles` above.
     */
    async updatePlatformProfile(id, profile, resourceVersion) {
      try {
        const resp = await client.raw.updateProviderProfiles(
          {
            id,
            expectedResourceVersion: resourceVersion,
            profile: { profile, source: 'dev-install' } as Parameters<
              typeof client.raw.updateProviderProfiles
            >[0]['profile'],
            requestId: randomUUID(),
          },
          { timeoutMs: rpcCreateTimeoutMs },
        );
        const result: ProfileUpdateResult = {
          diagnostics: resp.diagnostics.map(mapProfileDiagnostic),
          updated: resp.updated,
        };
        if (resp.profile !== undefined) {
          result.profile = mapProfileLive(resp.profile);
        }
        return result;
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /**
     * #92 r2 — workspace-scoped `listProviders`
     * (`ListProvidersRequest` carries `workspaceScope` + paging,
     * openshell_pb.d.ts:3375-3400; a named workspace selection — the same
     * scope `getProvider` uses). Auto-paginates with the same loop +
     * page/token-budget defenses as `listPlatformProfiles` (the raw RPC
     * does not paginate itself). #342 r4 — metadata + the credential KEY
     * NAMES: the response's `Provider.credentials` map is keyed by the
     * stored env-var name with every value redacted by the gateway
     * (OpenShell 0.1.11 `provider.rs` keeps key names, clears handles and
     * redacts values). Only `Object.keys` is read; no value is read,
     * echoed or returned (invariant 3). Sorted so the projection is
     * deterministic.
     */
    async listProviders() {
      try {
        const out: Array<{ name: string; type: string; credentialKeys: string[] }> = [];
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= PROFILE_LIST_MAX_PAGES) {
            throw new Error(`provider instance list exceeded ${PROFILE_LIST_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('provider instance list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.raw.listProviders(
            {
              pageSize: 0,
              pageToken,
              workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            },
            { timeoutMs: rpcTimeoutMs },
          );
          for (const provider of resp.providers) {
            out.push({
              name: provider.metadata?.name ?? '',
              type: provider.type,
              // #342 r4 — NAMES only: `Object.keys` never touches a value;
              // the gateway redacts them (invariant 3).
              credentialKeys: Object.keys(provider.credentials).sort(),
            });
          }
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #87 — workspace-scoped `createProvider` (only a named workspace
     * selection is accepted, `openshell_pb.d.ts:3249-3260`). The raw RPC is
     * NOT SDK-normalized, so the whole body runs inside `fromConnect`: real
     * gateway failures surface as string-coded `SdkError` the route maps to
     * fixed bodies. The value rides the `credentials` map keyed by the
     * env-var name; no response projection — the RPC returns `void` to the
     * caller (the response's provider object would carry handles, never
     * returned).
     */
    async createProvider(init) {
      try {
        await client.raw.createProvider(
          {
            provider: {
              metadata: { name: init.name },
              type: init.type,
              credentials: init.credentials,
              config: {},
              profileWorkspace: init.profileWorkspace,
              credentialExpirationTimes: credentialExpiryTimestamps(init.credentialExpirationTimes),
            },
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            requestId: randomUUID(),
          },
          { timeoutMs: rpcCreateTimeoutMs },
        );
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /**
     * #389 — see the interface member's doc. No `config` and no
     * `credentialHandles` are sent (server-side state; the update carries
     * only what the token service owns). A deadline abort is marked
     * outcome-uncertain exactly like every other mutating write (review r1
     * boundary MEDIUM): the token service re-sends the same values, so the
     * marker costs it nothing, while any future caller can no longer
     * mistake "the gateway may have applied it" for a clean failure.
     */
    async updateProvider(update) {
      let resp: ProviderResponse;
      try {
        resp = await client.raw.updateProvider(
          {
            provider: {
              metadata: { name: update.name },
              type: update.type,
              credentials: update.credentials,
              profileWorkspace: update.profileWorkspace,
              credentialExpirationTimes: credentialExpiryTimestamps(
                update.credentialExpirationTimes,
              ),
            },
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            requestId: randomUUID(),
          },
          { timeoutMs: rpcCreateTimeoutMs },
        );
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
      return { mutationId: resp.mutationId, targets: resp.targetReceipts.length };
    },

    /**
     * #92 (review r1 M2) — workspace-scoped `getProvider` by name
     * (`GetProviderRequest` carries `name` + the workspace scope,
     * openshell_pb.d.ts:3276-3294). The raw RPC is NOT SDK-normalized, so
     * the call is wrapped in `fromConnect`: `NOT_FOUND` surfaces as
     * `SdkError('not_found')` for the route to map (no instance carries
     * the name). The projection is METADATA ONLY (`metadata.name`,
     * `type` — the profile id the instance was created from); the
     * response's `credentials` map is read by nobody here and never
     * leaves the facade (invariant 3).
     */
    async getProvider(name) {
      let resp: ProviderResponse;
      try {
        resp = await client.raw.getProvider(
          {
            name,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw fromConnect(err);
      }
      const provider = resp.provider;
      if (provider === undefined) {
        throw new SdkError('rpc', 'getProvider response did not contain a provider');
      }
      return { name: provider.metadata?.name ?? '', type: provider.type };
    },

    /**
     * #87 — workspace-scoped `deleteProvider` with `allowMissing: true`
     * (a failed create may mean no provider was ever admitted; a retry
     * converges). `fromConnect` wraps real gateway failures the same way.
     */
    async deleteProvider(name) {
      try {
        await client.raw.deleteProvider(
          {
            name,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            allowMissing: true,
            requestId: randomUUID(),
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /** #248 — see the interface member's doc. Raw sandbox-family call
     *  (`client.sandbox.raw`: `deleteSandbox` :1240, `updateConfig` :1512)
     *  with the read deadline; the response mapping runs OUTSIDE the
     *  fromConnect try (the `getDraftPolicy` rationale, :1561-1563): a
     *  mapping defect is a console bug, not a gateway failure. */
    async detachSandboxProvider(sandboxName, providerName) {
      let resp: DetachSandboxProviderResponse;
      try {
        resp = await client.sandbox.raw.detachSandboxProvider(
          {
            sandbox: sandboxName,
            provider: providerName,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
      return { detached: resp.detached, receiptId: resp.receipt?.receiptId ?? null };
    },

    /**
     * #86 — live-applies the composed network policy. #181 rework: the raw
     * `updateConfig` replaces the curated `client.sandbox.setPolicy`
     * (client.d.ts:1338), whose `SetPolicyOptions` carries no CallOptions
     * (client.d.ts:372-378) and therefore cannot be deadline-bounded. The
     * wire request stays field-identical to today's curated call
     * (`sandboxTarget` + `policy` + `global:false`; no
     * `expectedResourceVersion`/`requestId` — Decision 2) and the gateway
     * applies the same static-block validation. The policy carries the
     * FULL block: the create-time fs/landlock shape byte-identical
     * (`composeAgentPolicy({})`; the curated setPolicy rejects a mismatched
     * static block, client.js:1423-1426) plus the composed
     * `network_policies` map ({} when zero rules — proto3 map semantics
     * make {} == absent). No `wait` option: the RPC returns after the
     * gateway-side write; the supervisor poll is the documented ~10 s live
     * behavior (S11 Q2). CREATE-bound (mutating with gateway-side
     * admission, Decision 3) and marked through `markDeadlineUncertain`
     * (`applyNetworkPolicy` keeps its 502 wrapper — Decision 7 — the marker
     * propagates as the sanitized cause).
     */
    async updateNetworkPolicy(sandboxName, rules) {
      try {
        const resp = await client.sandbox.raw.updateConfig(
          {
            sandbox: sandboxName,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            policy: { ...composeAgentPolicy({}), networkPolicies: composeNetworkPolicies(rules) },
            global: false,
          },
          { timeoutMs: rpcCreateTimeoutMs },
        );
        return {
          version: resp.version,
          policyHash: resp.policyHash,
          settingsRevision: resp.settingsRevision.toString(),
          deleted: resp.deleted,
        };
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /** #112 — see the interface member's doc. Raw platform call, read
     *  deadline; mapping outside the `fromConnect` try. */
    async getGatewaySettings(keys) {
      let resp: GetGatewayConfigResponse;
      try {
        resp = await client.raw.getGatewayConfig({}, { timeoutMs: rpcTimeoutMs });
      } catch (err) {
        throw fromConnect(err);
      }
      const settings: Record<string, GatewaySettingView> = {};
      for (const key of keys) {
        const raw = resp.settings[key];
        if (raw !== undefined) {
          settings[key] = mapGatewaySetting(raw);
        }
      }
      return { settings, settingsRevision: resp.settingsRevision.toString() };
    },

    /** #112 — see the interface member's doc. The settings-only global
     *  `updateConfig`; the revision mapping is outside the try. */
    async setGatewaySetting(key, value) {
      let resp: UpdateConfigResponse;
      try {
        resp = await client.raw.updateConfig(
          {
            settingKey: key,
            settingValue: {
              value:
                value.kind === 'bool'
                  ? { case: 'boolValue', value: value.value }
                  : { case: 'stringValue', value: value.value },
            },
            global: true,
            requestId: randomUUID(),
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw fromConnect(err);
      }
      return { settingsRevision: resp.settingsRevision.toString() };
    },

    /**
     * #111 — workspace-scoped `getDraftPolicy`. The draft RPCs are
     * WORKSPACE-scoped, so every call here goes through
     * `client.sandbox.raw.*` (the same generated service either way — the
     * deliberate deviation from the spec's literal `client.raw.` text:
     * `client.raw.*` is the platform-scoped family,
     * `listProviderProfiles`/`importProviderProfiles`; S11 drove
     * `sandbox.raw.<rpc>` live with `workspaceScope`). The raw RPC is NOT
     * SDK-normalized, so the RPC CALL is wrapped in `fromConnect` —
     * `NOT_FOUND` surfaces as `SdkError('not_found')` for the route to
     * map; the response mapping runs outside that try (a mapping defect
     * is a console bug, not a gateway failure). No `requestId` (the proto
     * request has none, openshell_pb.d.ts:7068-7085). Returns the mapped
     * `DraftPolicyView`.
     */
    async getDraftPolicy(sandbox, opts) {
      let resp: GetDraftPolicyResponse;
      try {
        resp = await client.sandbox.raw.getDraftPolicy(
          {
            sandbox,
            statusFilter: opts?.statusFilter ?? 'pending',
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw fromConnect(err);
      }
      // The response mapping runs OUTSIDE the fromConnect try (boundary r1
      // L6): a mapping defect is a console bug, not a gateway failure, and
      // re-mapping it here would surface it as a 502 "gateway read failed".
      return {
        chunks: resp.chunks.map(mapDraftChunk),
        rollingSummary: resp.rollingSummary,
      };
    },

    /**
     * #93 — workspace-scoped `getDraftHistory` (the `getDraftPolicy`
     * implementation copied for scope/error semantics): raw RPC inside
     * `fromConnect`, response mapping OUTSIDE it (boundary r1 L6 — a
     * mapping defect is a console bug, not a gateway failure). NO
     * requestId and NO bump-once retry, deliberately: the proto
     * `GetDraftHistoryRequest` carries only `workspaceScope` + `sandbox`
     * (openshell_pb.d.ts:7491-7502) — there is no requestId field, so
     * there is nothing to replay; a history read is also idempotent and
     * at-most-once semantics would add nothing.
     */
    async getDraftHistory(sandbox) {
      let resp: GetDraftHistoryResponse;
      try {
        resp = await client.sandbox.raw.getDraftHistory(
          {
            sandbox,
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw fromConnect(err);
      }
      return resp.entries.map((entry) => ({
        eventTime: timestampToIso(entry.eventTime),
        eventType: entry.eventType,
        description: entry.description,
        chunkId: entry.chunkId,
      }));
    },

    /**
     * #111 — workspace-scoped `approveDraftChunk` with the chunk's
     * `reviewToken` (re-read from the gateway at decide time — the route
     * never passes a client-supplied token). Same bump-once pattern as
     * `stopSandbox` below: one retry with a fresh `randomUUID()` on any
     * `isReplayBumpTrigger` match (an uncertain outcome means the merge
     * may or may not have landed — idempotent, so retrying is safe); the
     * bumped retry's failure re-maps through `fromConnect` so it stays
     * string-coded and classifiable (`isStaleDraftDecision` → 409).
     */
    async approveDraftChunk(sandbox, chunkId, reviewToken) {
      const buildReq = (rid: string) => ({
        sandbox,
        chunkId,
        reviewToken,
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        const resp = await client.sandbox.raw.approveDraftChunk(
          buildReq(
            deterministicChunkDecisionRequestId(
              workspace,
              sandbox,
              chunkId,
              'approve',
              reviewToken,
            ),
          ),
          { timeoutMs: rpcCreateTimeoutMs },
        );
        return { policyVersion: resp.policyVersion, policyHash: resp.policyHash };
      } catch (err) {
        // #181: a deadline abort on this mutating RPC is outcome-uncertain —
        // marked BEFORE the bump check, so it propagates (no second
        // mutating attempt after "we don't know").
        const mapped = markDeadlineUncertain(fromConnect(err));
        if (isReplayBumpTrigger(mapped)) {
          // The bumped retry's failure must also go back through
          // `fromConnect` (the stopSandbox rationale, review-80-r2 M2):
          // unmapped it propagates as a numeric ConnectError and the
          // route's stale/rpc discrimination degrades to a generic 502.
          try {
            const resp = await client.sandbox.raw.approveDraftChunk(buildReq(randomUUID()), {
              timeoutMs: rpcCreateTimeoutMs,
            });
            return { policyVersion: resp.policyVersion, policyHash: resp.policyHash };
          } catch (retryErr) {
            throw markDeadlineUncertain(fromConnect(retryErr));
          }
        }
        throw mapped;
      }
    },

    /**
     * #111 — workspace-scoped `rejectDraftChunk` (NO token in the request
     * body — the proto carries only the reason; S11 Q4). Same bump-once as
     * the approve twin. The response is `{}` — resolved as `void` to the
     * caller. The chunk's `reviewToken` rides the arguments only for the
     * requestId digest, so re-rejecting a re-drafted same-named chunk
     * after a recreate is new intent, not a replay of the old success.
     */
    async rejectDraftChunk(sandbox, chunkId, reason, reviewToken) {
      const buildReq = (rid: string) => ({
        sandbox,
        chunkId,
        reason: reason ?? '',
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        await client.sandbox.raw.rejectDraftChunk(
          buildReq(
            deterministicChunkDecisionRequestId(workspace, sandbox, chunkId, 'reject', reviewToken),
          ),
          { timeoutMs: rpcCreateTimeoutMs },
        );
      } catch (err) {
        // #181: a deadline abort is marked BEFORE the bump check (see the
        // approve twin above) so it propagates without a retry.
        const mapped = markDeadlineUncertain(fromConnect(err));
        if (isReplayBumpTrigger(mapped)) {
          // See `approveDraftChunk` above — the retry's failure re-maps.
          try {
            await client.sandbox.raw.rejectDraftChunk(buildReq(randomUUID()), {
              timeoutMs: rpcCreateTimeoutMs,
            });
          } catch (retryErr) {
            throw markDeadlineUncertain(fromConnect(retryErr));
          }
        } else {
          throw mapped;
        }
      }
    },

    /**
     * #87 — PLATFORM-scoped `deleteProviderProfile` (no `workspaceScope` —
     * omitting it is what makes the delete platform-scoped,
     * `openshell_pb.d.ts:4588-4612`) with `allowMissing: true`, matching
     * the profile import/delete scope above.
     */
    async deleteProviderProfile(id) {
      try {
        await client.raw.deleteProviderProfile(
          {
            id,
            allowMissing: true,
            requestId: randomUUID(),
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw markDeadlineUncertain(fromConnect(err));
      }
    },

    /**
     * #27 (terminal bridge) — interactive exec over
     * `ExecSandboxInteractive`, two-phase fromConnect (ADR-008:44-54
     * streaming form):
     *
     * CONNECT phase — the RPC `await` sits inside try/catch, byte-for-byte
     * the raw-RPC pattern above; `workspace` is injected the way getSandbox
     * does. Gateway down → ConnectError numeric codes → string codes.
     *
     * STREAM phase — the promise resolves with a control object, not a
     * unary response, so post-connect errors (mid-stream drop) land in
     * the SDK's output queue / `done`. The facade ADAPTS the control:
     * `output` is a wrapper whose iterator rethrows `fromConnect(err)`,
     * `done` is re-rejected through `fromConnect`, and the rest are
     * pass-throughs. A `cancel()` surfaces as `SdkError('canceled', 'exec
     * cancelled')` on the in-flight output pull (the SDK ends its output
     * queue with the error) — that rejection passes `fromConnect` through
     * unchanged, so term.ts attaches its catch to the iterator, not only
     * `done`.
     */
    async execInteractive(name, command, options) {
      let session: ExecInteractiveSessionControl;
      try {
        session = await client.sandbox.execInteractive(name, command, {
          ...options,
          workspace,
        });
      } catch (err) {
        throw fromConnect(err);
      }
      const done = session.done.catch((err: unknown) => {
        throw fromConnect(err);
      });
      // The SDK guards its internal `done` the same way: `done` may settle
      // with the cancel error before (or without) the bridge awaiting it —
      // a lone handler keeps an unobserved rejection from surfacing as an
      // unhandledRejection; real awaiters still receive it.
      void done.catch(() => {});
      return {
        output: {
          async *[Symbol.asyncIterator]() {
            try {
              for await (const event of session.output) {
                yield event;
              }
            } catch (err) {
              throw fromConnect(err);
            }
          },
        },
        // The five pass-throughs below are `TermSessionControl`'s DI
        // boundary — kept as one-expression bodies per the ts-no-tiny-functions
        // rule's DI-boundary allowance: spreading the SDK control instead would
        // leak its `close()`, which the mirror type deliberately omits.
        write: (data: Buffer) => session.write(data),
        resize: (cols: number, rows: number) => session.resize(cols, rows),
        closeInput: () => session.closeInput(),
        cancel: () => session.cancel(),
        get exitCode() {
          return session.exitCode;
        },
        done,
      };
    },

    /**
     * #27 (terminal bridge) — one-shot exec stream for the bootstrap's
     * tmux-ensure. The SDK generator backpressures while the caller drains
     * (S3:58-60); the whole loop runs inside fromConnect so any stream
     * failure (ConnectError numeric, SDK SdkError) surfaces to the bridge
     * as a string-coded SdkError. `workspace` is injected the way
     * getSandbox does: a `null` options object would let the SDK's
     * `workspaceName` fall through to `default`, scoping the preflight
     * lookup (client.js:741-743) to the wrong workspace.
     */
    async *execStream(name, command, opts) {
      try {
        for await (const event of client.sandbox.execStream(name, command, {
          workspace,
          signal: opts?.signal,
        })) {
          yield event;
        }
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * #181 — raw per-page list (the `listPlatformProfiles` loop
     * exemplar): the curated `listAll` Pager fetches pages without
     * CallOptions (SDK client.js:734-740), so options pass-through cannot
     * bound it — the raw RPC carries the per-PAGE `timeoutMs` (never the
     * whole loop) and the loop reuses the page/token-budget defenses
     * (`SANDBOX_LIST_MAX_PAGES` + the repeat-token guard). Each raw
     * `Sandbox` maps through `mapSandboxSummary` (the curated `sandboxRef`
     * projection, field-for-field). Read — idempotent, no deadline marker;
     * a per-page timeout keeps today's classification. Facade signature
     * unchanged (interface :803-806).
     */
    async listSandboxes(opts) {
      try {
        const out: SandboxSummary[] = [];
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= SANDBOX_LIST_MAX_PAGES) {
            throw new Error(`sandbox list exceeded ${SANDBOX_LIST_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('sandbox list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.sandbox.raw.listSandboxes(
            {
              pageSize: 0,
              pageToken,
              labelSelector: opts?.labelSelector ?? '',
              workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            },
            { timeoutMs: rpcTimeoutMs },
          );
          out.push(...resp.sandboxes.map(mapSandboxSummary));
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },

    /**
     * Curated get, mapped to `SandboxDetail` (the summary fields plus the
     * two optional restart/provenance timestamps when present).
     * `SdkError` (incl. `not_found`) is re-thrown as-is — callers
     * normalize; this facade stays a thin transport. #181: the read
     * deadline rides `SandboxCallOptions` (= CallOptions & workspace,
     * client.d.ts:154) — `requestCallOptions` (client.js:231-235) forwards
     * `timeoutMs` as CallOptions and strips `workspace`.
     */
    async getSandbox(name) {
      const ref = await client.sandbox.get(name, { workspace, timeoutMs: rpcTimeoutMs });
      const detail: SandboxDetail = {
        id: ref.id,
        name: ref.name,
        workspace: ref.workspace,
        phase: ref.phase,
        labels: { ...ref.labels },
        resourceVersion: ref.resourceVersion,
        serviceUrls: { ...ref.serviceUrls },
        restartCount: ref.restartCount,
      };
      if (ref.exitCode !== undefined) {
        detail.exitCode = ref.exitCode;
      }
      if (ref.createdFromWorkloadTemplate !== undefined) {
        detail.createdFromWorkloadTemplate = {
          name: ref.createdFromWorkloadTemplate.name,
          resourceVersion: ref.createdFromWorkloadTemplate.resourceVersion,
        };
      }
      if (ref.nextRestartAtMs !== undefined) {
        detail.nextRestartAtMs = ref.nextRestartAtMs;
      }
      if (ref.mainProcessStartedAtMs !== undefined) {
        detail.mainProcessStartedAtMs = ref.mainProcessStartedAtMs;
      }
      return detail;
    },

    /**
     * Raw `stopSandbox` RPC (NOT SDK-normalized, so the whole body runs
     * inside `fromConnect`: real gateway failures surface as connect-es
     * `ConnectError` with a NUMERIC code). The caller's `requestId`
     * carries at-most-once admission (24 h replay window,
     * openshell_pb.d.ts:1712-1730): the agent runtime supplies a
     * per-transition id (`agentRequestId`), so a re-stop inside the
     * window replays the original result; past the window the gateway
     * re-runs the stop (or the sandbox is gone and the route maps
     * not_found to 404).
     *
     * #60: a poisoned stop identity (a previous stop under the same
     * workspace\nname whose conflict aged past the gateway's resolution
     * window) is permanently consumed for the 24 h TTL — the gateway
     * rejects every retry with `no longer replayable` and derives the
     * verdict at RPC time (verified live 2026-10-21, the start twin
     * of this fix). The retry below forks ONLY the poisoned case:
     * one bumped non-deterministic requestId lets the gateway execute
     * the stop, while the caller's identity stays for the normal
     * replay window (a re-stop with the same id inside the window still
     * replays).
     *
     * #80: the caller's `requestId` (the agent runtime's per-transition
     * discriminator, D4) drives admission; the bump trigger
     * (`isReplayBumpTrigger`, D5 as amended) covers
     * `already used with a different payload` and `REQUEST_OUTCOME_UNCERTAIN`
     * — stop is idempotent by observed phase, so retrying one that already
     * landed is a no-op, not a duplicate stop.
     */
    async stopSandbox(name, requestId) {
      const buildReq = (rid: string) => ({
        name,
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        await client.sandbox.raw.stopSandbox(buildReq(requestId), {
          timeoutMs: rpcTimeoutMs,
        });
      } catch (err) {
        // #181: a deadline abort on this mutating RPC is outcome-uncertain —
        // marked BEFORE the bump check so it propagates without a retry.
        const mapped = markDeadlineUncertain(fromConnect(err));
        if (isReplayBumpTrigger(mapped)) {
          // review-80-r2 M2: the raw RPC is not normalized (same rationale
          // as the first attempt above) — a failure on the bumped retry
          // must go back through `fromConnect` too, or it propagates as an
          // unmapped connect-es `ConnectError` (numeric code, `errorCode()`
          // → null) and `mapError` falls through to a generic 502 instead
          // of classifying it (e.g. a second uncertain outcome → 409
          // `agent_busy`, a not_found on the retry → 404).
          try {
            await client.sandbox.raw.stopSandbox(buildReq(randomUUID()), {
              timeoutMs: rpcTimeoutMs,
            });
          } catch (retryErr) {
            throw markDeadlineUncertain(fromConnect(retryErr));
          }
        } else {
          throw mapped;
        }
      }
    },

    /**
     * #64 (sandbox resume) — raw `startSandbox` RPC (client.d.ts:448/878;
     * `StartSandboxRequest` = workspaceScope + name + the required
     * at-most-once `requestId`, openshell_pb.d.ts:1741-1759). The caller's
     * `requestId` carries at-most-once admission: the agent runtime
     * supplies a per-transition id (`agentRequestId`), so a re-start with
     * the same id inside the 24 h replay window replays the original
     * result.
     *
     * #60: the bump-once pattern (the stop twin) — a poisoned
     * start identity is permanently consumed for the 24 h TTL; the retry
     * below forks ONLY the poisoned case with a fresh non-deterministic
     * requestId.
     *
     * #80: the caller's `requestId` drives admission; the bump trigger
     * (`isReplayBumpTrigger`, D5 as amended) covers
     * `already used with a different payload` and
     * `REQUEST_OUTCOME_UNCERTAIN` — start is idempotent by observed phase.
     */
    async startSandbox(name, requestId) {
      const buildReq = (rid: string) => ({
        name,
        workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
        requestId: rid,
      });
      try {
        await client.sandbox.raw.startSandbox(buildReq(requestId), {
          timeoutMs: rpcTimeoutMs,
        });
      } catch (err) {
        // #181: a deadline abort on this mutating RPC is outcome-uncertain —
        // marked BEFORE the bump check so it propagates without a retry.
        const mapped = markDeadlineUncertain(fromConnect(err));
        if (isReplayBumpTrigger(mapped)) {
          // review-80-r2 M2: see the matching comment in `stopSandbox` —
          // the bumped retry's failure must also go back through
          // `fromConnect` so it stays string-coded and classifiable.
          try {
            await client.sandbox.raw.startSandbox(buildReq(randomUUID()), {
              timeoutMs: rpcTimeoutMs,
            });
          } catch (retryErr) {
            throw markDeadlineUncertain(fromConnect(retryErr));
          }
        } else {
          throw mapped;
        }
      }
    },

    /**
     * #113 — raw `exposeService` (see the interface doc). The RPC is
     * at-most-once by the caller's `requestId` and is NOT a lifecycle
     * transition: a deadline is safe to retry under a fresh id after the
     * caller re-lists, so the body maps through plain `fromConnect` (no
     * `markDeadlineUncertain`). An absent `endpoint` projects to an
     * unusable view (`sandboxId`/`hostname` empty) — the exposure layer
     * re-lists and adopts rather than caching it.
     */
    async exposeService(input) {
      let resp: ServiceEndpointResponse;
      try {
        resp = await client.sandbox.raw.exposeService(
          {
            workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            sandbox: input.sandbox,
            name: input.name,
            targetPort: input.targetPort,
            domain: true,
            authorizationMode: SERVICE_AUTHORIZATION_STRIP,
            requestId: input.requestId,
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        throw fromConnect(err);
      }
      return (
        mapServiceEndpointView(resp, gatewayHostname) ?? {
          sandbox: input.sandbox,
          sandboxId: '',
          name: input.name,
          targetPort: input.targetPort,
          hostname: '',
          port: null,
        }
      );
    },

    /**
     * #113 — raw, sandbox-filtered `listServices` with the bounded
     * per-page loop (the `listSandboxes` pattern, `SERVICE_LIST_MAX_PAGES`
     * + the repeated-token guard). Read — idempotent, no deadline marker;
     * a per-page timeout keeps the read classification. Entries without
     * `endpoint` are skipped; the projection carries hostname/port split.
     */
    async listServices(sandbox) {
      try {
        const out: ServiceEndpointView[] = [];
        const consumedTokens = new Set<string>();
        let pages = 0;
        let pageToken = '';
        do {
          if (pages >= SERVICE_LIST_MAX_PAGES) {
            throw new Error(`service list exceeded ${SERVICE_LIST_MAX_PAGES} pages`);
          }
          if (pageToken !== '') {
            if (consumedTokens.has(pageToken)) {
              throw new Error('service list received a repeated continuation token');
            }
            consumedTokens.add(pageToken);
          }
          pages += 1;
          const resp = await client.sandbox.raw.listServices(
            {
              pageSize: 0,
              pageToken,
              sandbox,
              workspaceScope: { selection: { case: 'workspace', value: workspace } as const },
            },
            { timeoutMs: rpcTimeoutMs },
          );
          for (const entry of resp.services) {
            const view = mapServiceEndpointView(entry, gatewayHostname);
            if (view !== undefined) {
              out.push(view);
            }
          }
          pageToken = resp.nextPageToken;
        } while (pageToken !== '');
        return out;
      } catch (err) {
        throw fromConnect(err);
      }
    },
  };
}
