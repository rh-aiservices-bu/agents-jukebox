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
// profile files (all five currently `bearer` + `authorization`). The table
// exists so a future harness that sends `x-api-key` is a one-line change,
// and so a divergence from the YAML is a test failure
// (`profiles-consistency.test.ts`).

import type { Harness } from '@agents-jukebox/shared';
import { HARNESS_BINARIES } from '@agents-jukebox/shared';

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

export interface CredentialProfileInput {
  harness: Harness;
  providerName: string; // also the platform profile id
  credentialName: string; // display only, validated charset
  envVar: string;
  hosts: readonly string[];
}

export const AUTH_STYLE_BY_HARNESS: Record<Harness, { authStyle: string; headerName: string }> = {
  ccbox: { authStyle: 'bearer', headerName: 'authorization' },
  ocbox: { authStyle: 'bearer', headerName: 'authorization' },
  qcbox: { authStyle: 'bearer', headerName: 'authorization' },
  cxbox: { authStyle: 'bearer', headerName: 'authorization' },
  ompbox: { authStyle: 'bearer', headerName: 'authorization' },
};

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
  // `port`/`path` are fixed (443, `/v1/**`) — the request has no port/path
  // field; a non-inference API on another port/path fails closed
  // (issue #87 Open question 1).
  const endpoints: ProfileEndpointInit[] = input.hosts.map((host) => ({
    host,
    port: 443,
    protocol: 'rest',
    path: '/v1/**',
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
