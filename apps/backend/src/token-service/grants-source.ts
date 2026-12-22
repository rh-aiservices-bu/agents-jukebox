// #637 — the per-agent path's run-time input: the console's read-only grants
// projection, fetched by POLLING `GET /internal/github-grants`.
//
// Authentication mirrors the gateway connection the service ALREADY holds:
// the OIDC client-credentials bearer the console verifies at its internal
// route (ADR-017's delegated-path pattern), taken from the same OIDC mount
// (`OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET_PATH`) and minting
// with the same client + the realm's `agents-jukebox-api-audience` scope. No
// new Secret custody, no second client, no new file: the operator enables the
// per-agent path by pointing `TOKEN_SERVICE_CONSOLE_URL` at the console (the
// in-cluster Service is the default) and configuring the console's
// `AUTH_DELEGATED_CLIENTS` to admit this service's client.
//
// This module owns ONLY the fetch + the projection parse. It never calls
// GitHub (that is `github-app.ts`), never touches the database (that is the
// console), and never logs or stores a secret; the projection is ids only.
import { readFileSync } from 'node:fs';

import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';

export interface GithubGrantsProjection {
  grants: ReadonlyArray<{
    agentId: string;
    installationId: string;
    repositoryId: string;
    repositoryFullName: string;
    authMode: 'app' | 'pat';
    /** #637 — non-`running` slots are skipped by the per-agent renewer. */
    desiredState: 'running' | 'stopped';
  }>;
  pending: ReadonlyArray<{
    agentId: string;
    requestId: string;
    repositoryFullName: string;
    expiresAt: string;
  }>;
}

export type GrantsSourceErrorCode =
  | 'grants_unreachable'
  | 'grants_unauthenticated'
  | 'grants_bad_response';

export class GrantsSourceError extends Error {
  readonly code: GrantsSourceErrorCode;
  constructor(code: GrantsSourceErrorCode) {
    super(
      code === 'grants_unreachable'
        ? 'the console grants route is unreachable'
        : code === 'grants_unauthenticated'
          ? 'the console refused the service bearer'
          : 'the console grants response is unusable',
    );
    this.name = 'GrantsSourceError';
    this.code = code;
  }
}

export interface GithubGrantsSource {
  /** One poll of the console: the per-agent (installation, repositories) set. */
  fetch(): Promise<GithubGrantsProjection>;
  /** #637 — POST the delivery-done signal: open requests for this agent whose
   *  repository covers the delivered set move to `allowed`. Best-effort. */
  deliveryDone(agentId: string, repositoryFullNames: readonly string[]): Promise<void>;
}

export interface GrantsSourceConfig {
  /** The console base, e.g. http://<fullname>-console:<port> (in-cluster
   *  Service — plain HTTP is fine inside the network boundary; the bearer is
   *  the credential) — no path. */
  consoleUrl: string; // no path
  /** The console's AUTH_ISSUER — the token endpoint is derived from it. */
  issuer: string;
  /** The audience the console verifies for the delegated bearer path
   *  (`AUTH_DELEGATED_AUDIENCE`). Informational at the service (the token's
   *  audience comes from the realm's scope mapping); kept so operators can
   *  sanity-check config pairs. */
  audience: string;
  /** The Keycloak scope whose audience mapper emits the delegated API
   *  audience (default `agents-jukebox-api-audience`). */
  tokenScope?: string;
  /** The OIDC client id the service authenticates with — the SAME client the
   *  gateway connection uses (its Secret is the one this pod already mounts;
   *  the console admits its azp through AUTH_DELEGATED_CLIENTS). */
  oauthClientId: string;
  /** The mounted file PATH of that client's secret (the same file the
   *  gateway connection reads). */
  oauthClientSecretPath: string;
  /** Test seam: the fetch implementation; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

const FETCH_TIMEOUT_MS = 10_000;
const BEARER_TIMEOUT_MS = 5_000;
const CLIENT_CREDENTIALS_GRANT = 'client_credentials';

function parseGrantsProjection(value: unknown): GithubGrantsProjection {
  if (typeof value !== 'object' || value === null) {
    throw new GrantsSourceError('grants_bad_response');
  }
  const grants: Array<GithubGrantsProjection['grants'][number]> = [];
  const pending: Array<GithubGrantsProjection['pending'][number]> = [];
  const rawGrants = (value as { grants?: unknown }).grants;
  if (Array.isArray(rawGrants)) {
    for (const row of rawGrants) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Record<string, unknown>;
      if (
        typeof r.agentId !== 'string' ||
        typeof r.installationId !== 'string' ||
        typeof r.repositoryId !== 'string' ||
        typeof r.repositoryFullName !== 'string'
      ) {
        throw new GrantsSourceError('grants_bad_response');
      }
      if (!/^[1-9][0-9]{0,19}$/.test(r.installationId)) continue;
      if (!/^[1-9][0-9]{0,19}$/.test(r.repositoryId)) continue;
      if (!AGENT_ID_PATTERN.test(r.agentId)) continue;
      const authMode = r.authMode === 'pat' ? 'pat' : 'app';
      const desiredState = r.desiredState === 'running' ? 'running' : 'stopped';
      grants.push({
        agentId: r.agentId,
        installationId: r.installationId,
        repositoryId: r.repositoryId,
        repositoryFullName: r.repositoryFullName.toLowerCase(),
        authMode,
        desiredState,
      });
    }
  }
  const rawPending = (value as { pending?: unknown }).pending;
  if (Array.isArray(rawPending)) {
    for (const row of rawPending) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Record<string, unknown>;
      if (
        typeof r.agentId !== 'string' ||
        typeof r.requestId !== 'string' ||
        typeof r.repositoryFullName !== 'string' ||
        typeof r.expiresAt !== 'string'
      ) {
        continue;
      }
      if (!AGENT_ID_PATTERN.test(r.agentId)) continue;
      pending.push({
        agentId: r.agentId,
        requestId: r.requestId,
        repositoryFullName: r.repositoryFullName.toLowerCase(),
        expiresAt: r.expiresAt,
      });
    }
  }
  return { grants, pending };
}

function tokenEndpoint(issuer: string): string {
  return `${issuer.replace(/\/+$/, '')}/protocol/openid-connect/token`;
}

export function createGithubGrantsSource(config: GrantsSourceConfig): GithubGrantsSource {
  const fetchImpl: typeof fetch = config.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const base = config.consoleUrl.replace(/\/+$/, '');

  async function serviceBearer(): Promise<string> {
    let secret: string;
    try {
      secret = readFileSync(config.oauthClientSecretPath, 'utf8').trim();
    } catch {
      // Never the parser text, never a path this process printed for logs.
      throw new GrantsSourceError('grants_unauthenticated');
    }
    if (secret.length === 0) {
      secret = '';
      throw new GrantsSourceError('grants_unauthenticated');
    }
    const body = new URLSearchParams({
      client_id: config.oauthClientId,
      client_secret: secret,
      grant_type: CLIENT_CREDENTIALS_GRANT,
    });
    // Keycloak admits the delegated audience through the optional scope the
    // realm maps to it; requesting the scope is what makes the token carry
    // `aud: agents-jukebox-api` (the resource the console verifies).
    const scope = config.tokenScope ?? 'agents-jukebox-api-audience';
    if (scope !== '') {
      body.set('scope', scope);
    }
    let response: Response;
    try {
      response = await fetchImpl(tokenEndpoint(config.issuer), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        signal: AbortSignal.timeout(BEARER_TIMEOUT_MS),
      });
    } catch {
      throw new GrantsSourceError('grants_unreachable');
    } finally {
      // The secret never outlives the call.
      secret = '';
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GrantsSourceError('grants_unauthenticated');
    }
    let json: { access_token?: unknown };
    try {
      json = (await response.json()) as { access_token?: unknown };
    } catch {
      throw new GrantsSourceError('grants_bad_response');
    }
    if (typeof json.access_token !== 'string' || json.access_token.length === 0) {
      throw new GrantsSourceError('grants_bad_response');
    }
    return json.access_token;
  }

  return {
    async deliveryDone(agentId, repositoryFullNames) {
      const bearer = await serviceBearer();
      let response: Response;
      try {
        response = await fetchImpl(`${base}/internal/github-grants/resolve`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ agentId, repositoryFullNames }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        throw new GrantsSourceError('grants_unreachable');
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          throw new GrantsSourceError('grants_unauthenticated');
        }
        throw new GrantsSourceError('grants_unreachable');
      }
      await response.body?.cancel();
    },
    async fetch() {
      const bearer = await serviceBearer();
      let response: Response;
      try {
        response = await fetchImpl(`${base}/internal/github-grants`, {
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        throw new GrantsSourceError('grants_unreachable');
      } finally {
        // Nothing else to zero here: `bearer` is a string reference owned by
        // this frame; the scrubber never sees it because it is passed only
        // into the Authorization header.
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          throw new GrantsSourceError('grants_unauthenticated');
        }
        throw new GrantsSourceError('grants_unreachable');
      }
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        throw new GrantsSourceError('grants_bad_response');
      }
      return parseGrantsProjection(json);
    },
  };
}
