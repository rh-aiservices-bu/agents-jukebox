// Credential relay profile generation (#87, ADR-012 § Decision option 3):
// a pure per-harness OpenShell provider profile built from non-secret
// inputs only. Binaries come from the shared `HARNESS_BINARIES` table
// (never re-listed here), endpoints come from the request's exact hosts,
// and the request's env var is the placeholder name. The function takes no
// `value` parameter, so a credential cannot leak through it by construction
// (invariant 3).
//
// `ProfileInit` is the structural gateway-facade init shape; the field
// construction follows the in-repo exemplar `ops/profiles.ts` (`toCredentialInit`,
// `toEndpointInit`, `toProfileInit`) — the profile mirrors the committed
// inference YAMLs' shape (`infra/openshell/profiles/*.yaml`): one
// `api_key` credential with `bearer` auth over `authorization`, one
// `read_write`/`enforce` endpoint per host on `443` `/v1/**`, and
// `discovery.credentials: ['api_key']`.
//
// The `auth_style`/`header_name` per harness come from the same committed
// profile files (all harness profiles are currently `bearer` + `authorization`). The table
// exists so a future harness that sends `x-api-key` is a one-line change,
// and so a divergence from the YAML is a test failure
// (`profiles-consistency.test.ts`).

import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';
import { HARNESS_BINARIES, parseProfileTemplate } from '@agents-jukebox/shared';

import type {
  ProfileBinaryInit,
  ProfileCredentialInit,
  ProfileEndpointInit,
  ProfileInit,
} from '../gateway/client.js';
import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  ProviderProfileCategory,
} from '../gateway/client.js';
import { RELAY_ENDPOINT_PATH_DEFAULT } from '../launch/inference-env.js';
import {
  PROFILE_ACCESS_MAP,
  PROFILE_CATEGORY_MAP,
  PROFILE_ENFORCEMENT_MAP,
  PROFILE_TLS_MAP,
} from '../ops/profiles.js';

export interface CredentialProfileInput {
  harness: Harness;
  providerName: string; // also the platform profile id
  credentialName: string; // display only, validated charset
  envVar: string;
  hosts: readonly string[];
  /** #302 — the API path the harness calls on those hosts. Callers pass
   *  `relayEndpointPath(harness, sharedEnv)` so a ccbox credential on a
   *  proxy-enabled deployment grants `/maas/v1/**`; absent = `/v1/**`. */
  endpointPath?: string;
}

export const AUTH_STYLE_BY_HARNESS: Record<Harness, { authStyle: string; headerName: string }> = {
  ccbox: { authStyle: 'bearer', headerName: 'authorization' },
  ocbox: { authStyle: 'bearer', headerName: 'authorization' },
  qcbox: { authStyle: 'bearer', headerName: 'authorization' },
  cxbox: { authStyle: 'bearer', headerName: 'authorization' },
  ompbox: { authStyle: 'bearer', headerName: 'authorization' },
  hmbox: { authStyle: 'bearer', headerName: 'authorization' },
};

/** #176 — the ONE relay provider-name pattern: `credentialProviderName` is its
 *  only producer (a lowercase RFC 4122 uuid after `aj-`), and the one-off
 *  orphan sweep (`ops/orphans.ts`) is its only consumer. Anything else —
 *  `github`, the seeded `m8-*` profiles/providers, a hand-made name — is
 *  never a relay candidate, so the sweep can never delete operator state. */
export const CREDENTIAL_PROVIDER_NAME_PATTERN =
  /^aj-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// `aj-` + the credential uuid = 39 chars, `PROVIDER_PATTERN`-clean
// (`/^[a-z0-9._-]{1,128}$/`), and globally unique by construction (one
// uuid per credential row).
export function credentialProviderName(credentialId: string): string {
  return `aj-${credentialId}`;
}

export function generateCredentialProfile(input: CredentialProfileInput): ProfileInit {
  const { authStyle, headerName } = AUTH_STYLE_BY_HARNESS[input.harness];
  const credential: ProfileCredentialInit = {
    name: 'api_key',
    description: '',
    envVars: [input.envVar],
    required: true,
    authStyle,
    headerName,
    queryParam: '',
    pathTemplate: '',
  };
  // `port` is fixed (443) and the path is `/v1/**` unless the caller
  // derives it from the deployment's MaaS Anthropic base (#302: ccbox on a
  // proxy-enabled deployment calls `/maas/v1/messages`) — the request has
  // no port/path field; a non-inference API on another port/path fails
  // closed (issue #87 Open question 1).
  const endpointPath = input.endpointPath ?? RELAY_ENDPOINT_PATH_DEFAULT;
  const endpoints: ProfileEndpointInit[] = input.hosts.map((host) => ({
    host,
    port: 443,
    protocol: 'rest',
    path: endpointPath,
    access: NetworkAccessPreset.READ_WRITE,
    enforcement: NetworkEnforcementMode.ENFORCE,
    tls: NetworkTlsMode.UNSPECIFIED,
    allowUninspectedCredentials: false,
  }));
  const binaries: ProfileBinaryInit[] = HARNESS_BINARIES[input.harness].map((path) => ({ path }));
  return {
    id: input.providerName,
    displayName: `agent credential ${input.credentialName}`,
    description: `${input.harness} ${input.envVar} credential, ${input.hosts.length} authorized host(s)`,
    category: ProviderProfileCategory.INFERENCE,
    credentials: [credential],
    endpoints,
    binaries,
    inferenceCapable: true,
    discovery: { credentials: ['api_key'] },
  };
}

/** The request-driven inputs a catalog profile template cannot override
 *  (9.4): the provider name is the profile id, the env var is the credential
 *  placeholder, and the hosts are the endpoint list. */
export interface ProfileTemplateInputs {
  providerName: string;
  envVar: string;
  hosts: readonly string[];
}

/** Enum-spelling lookup with the base profile's value as the fallback (the
 *  template was validated against the same spelling lists). */
function mapped<T>(map: Record<string, T>, value: string | undefined, fallback: T): T {
  return value === undefined ? fallback : (map[value] ?? fallback);
}

/**
 * Builds the relayed provider profile from a catalog profile template
 * (#90, 9.4; ADR-010 amendment 2026-11-04). The template is the BASE: its
 * scalar fields and binaries replace the generated ones when present; the
 * request still OWNS the credential entry (`envVars` = the request's env
 * var) and the endpoint list (one endpoint per request host). `id` is always
 * the provider name. A present-but-empty `credentials`/`endpoints` array
 * falls back to the generated entries — a relay profile must carry the
 * credential it was created for.
 */
export function applyProfileTemplate(
  base: ProfileInit,
  template: HarnessProfileTemplate,
  inputs: ProfileTemplateInputs,
): ProfileInit {
  const credentialDonor = base.credentials[0];
  const credentials: ProfileCredentialInit[] =
    template.credentials === undefined || template.credentials.length === 0
      ? base.credentials
      : template.credentials.map((entry) => ({
          name: entry.name ?? credentialDonor?.name ?? 'api_key',
          description: entry.description ?? credentialDonor?.description ?? '',
          envVars: [inputs.envVar],
          required: entry.required ?? credentialDonor?.required ?? true,
          authStyle: entry.authStyle ?? credentialDonor?.authStyle ?? 'bearer',
          headerName: entry.headerName ?? credentialDonor?.headerName ?? 'authorization',
          queryParam: entry.queryParam ?? credentialDonor?.queryParam ?? '',
          pathTemplate: entry.pathTemplate ?? credentialDonor?.pathTemplate ?? '',
        }));
  // Every entry carries the request's env var — including the generated
  // path, where `generateCredentialProfile` already set it (kept explicit so
  // the invariant is visible at the merge site).
  const withEnvVar = credentials.map((credential) => ({
    ...credential,
    envVars: [inputs.envVar],
  }));

  const endpointDonor =
    template.endpoints === undefined || template.endpoints.length === 0
      ? undefined
      : template.endpoints[0];
  const baseEndpoint = base.endpoints[0];
  const endpoints: ProfileEndpointInit[] = inputs.hosts.map((host) => ({
    host,
    port: endpointDonor?.port ?? baseEndpoint?.port ?? 443,
    protocol: endpointDonor?.protocol ?? baseEndpoint?.protocol ?? 'rest',
    access: mapped(
      PROFILE_ACCESS_MAP,
      endpointDonor?.access,
      baseEndpoint?.access ?? NetworkAccessPreset.READ_WRITE,
    ),
    enforcement: mapped(
      PROFILE_ENFORCEMENT_MAP,
      endpointDonor?.enforcement,
      baseEndpoint?.enforcement ?? NetworkEnforcementMode.ENFORCE,
    ),
    tls: mapped(
      PROFILE_TLS_MAP,
      endpointDonor?.tls,
      baseEndpoint?.tls ?? NetworkTlsMode.UNSPECIFIED,
    ),
    path: endpointDonor?.path ?? baseEndpoint?.path ?? RELAY_ENDPOINT_PATH_DEFAULT,
    allowUninspectedCredentials:
      endpointDonor?.allowUninspectedCredentials ??
      baseEndpoint?.allowUninspectedCredentials ??
      false,
  }));

  return {
    id: inputs.providerName,
    displayName: template.displayName ?? base.displayName,
    description: template.description ?? base.description,
    category: mapped(PROFILE_CATEGORY_MAP, template.category, base.category),
    credentials: withEnvVar,
    endpoints,
    binaries:
      template.binaries === undefined
        ? base.binaries
        : template.binaries.map((binary) => ({ path: binary.path })),
    inferenceCapable: template.inferenceCapable ?? base.inferenceCapable,
    discovery: template.discovery ?? base.discovery,
  };
}

/** #191 — the ONE composition used by the create route, the refresh and the
 *  needs-re-entry marker. Takes no `value` (invariant 3): every input comes
 *  from the stored row, the catalog template and `HARNESS_BINARIES`.
 *  `profileTemplate` is `unknown` on purpose — the stored value is
 *  re-validated here (defence in depth; the admin write path already
 *  enforced the allow-list). Pure: no logging, no I/O. */
export interface RegenerationInput {
  harness: Harness;
  providerName: string; // also the platform profile id (`aj-<uuid>`)
  credentialName: string; // display text only
  envVar: string;
  hosts: readonly string[];
  profileTemplate: unknown; // the catalog row's stored value; null/undefined = none
  /** #302 — `relayEndpointPath(harness, sharedEnv)` for the deployment;
   *  absent = `/v1/**` (the pre-#302 composition). */
  endpointPath?: string;
}

export interface RegeneratedProfile {
  profile: ProfileInit;
  templateIgnored: boolean; // a non-null template failed parseProfileTemplate
  reason?: string; // parser message (field paths only) for the caller's log
}

export function regenerateCredentialProfile(input: RegenerationInput): RegeneratedProfile {
  const profile = generateCredentialProfile({
    harness: input.harness,
    providerName: input.providerName,
    credentialName: input.credentialName,
    envVar: input.envVar,
    hosts: input.hosts,
    endpointPath: input.endpointPath,
  });
  if (input.profileTemplate == null) {
    return { profile, templateIgnored: false };
  }
  const parsed = parseProfileTemplate(input.profileTemplate);
  if (!parsed.ok) {
    return { profile, templateIgnored: true, reason: parsed.message };
  }
  return {
    profile: applyProfileTemplate(profile, parsed.value, {
      providerName: input.providerName,
      envVar: input.envVar,
      hosts: input.hosts,
    }),
    templateIgnored: false,
  };
}
