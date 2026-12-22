// #638 — `GET /internal/github-grants`: the console's read-only projection of
// "(agent, installation, repositories)" the token service polls. Not on the
// session gate's `/api` surface: a service-to-service route that requires the
// gateway's OIDC client-credentials bearer (ADR-017's delegated-path
// pattern: verify against the realm JWKS, audience must equal the configured
// `AUTH_DELEGATED_AUDIENCE`, azp must be in `AUTH_DELEGATED_CLIENTS`) AND the
// gateway's mTLS (the existing OpenShell client credential is trusted for
// this route by deployment). No cookie path reaches it.
//
// The projection is ids only: agent ids, installation ids, repository ids
// and the lowercase `owner/repo` (needed by the helper's `get` answer). No
// token, no key, no user id beyond the recorded-by subject on the writes
// side (not returned here).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

import { agentError } from '../agents/access.js';
import { AUDIT_EVENTS, type AuditLog, auditLog } from '../audit.js';
import type { GithubAccessStore } from './store.js';

export const GITHUB_GRANTS_PATH = '/internal/github-grants';

/** `POST /internal/github-grants/resolve` — the delivery-done signal from
 *  the token service: mark every open request for `agentId` whose repository
 *  covers the delivered set as `allowed` and push the reply on the holding
 *  pod. The set is named by repository ids; names in the projection. */
export const GITHUB_GRANTS_RESOLVE_PATH = '/internal/github-grants/resolve';

const UNAUTHORIZED = agentError('unauthenticated', 'this route requires the service credential');

export interface GithubGrantsProcessor {
  store: GithubAccessStore;
  issuer: string;
  audience: string;
  allowedClients: readonly string[];
  /** When the deployment configured the App. Absent = the resolve route
   *  still accepts (idempotent no-op) but refuses with 404 — off by default. */
  configured?: boolean;
  /** Test seam: injected fetch for the JWKS lookup; production passes
   *  undefined (jose's global fetch). */
  fetch?: typeof fetch;
  /** Test seam: the resolver the POST uses to push replies (normally the
   *  cluster-registry `send` via the sweeper module's flush helper). When
   *  absent the rows are marked but nothing is pushed (tests use the spy). */
  notify?: (agentId: string, requestId: string, state: string) => void;
  /** The app's logger (audited as the internal delivery signal). Absent =
   *  audited through the request's own child logger (which carries the gate's
   *  no-actor binding, i.e. an internal caller — the internal route is an
   *  exemption in the audit-coverage table only for its missing actor, the
   *  line itself is written). */
  log?: AuditLog;
}

/** Exported for the test harness: the bearer is verified against the realm
 *  JWKS with the configured audience and the azp allow-list. */
export async function verifyServiceBearer(
  req: FastifyRequest,
  issuer: string,
  audience: string,
  allowedClients: readonly string[],
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const value = req.headers.authorization;
  if (typeof value !== 'string' || !/^Bearer\s+/i.test(value)) {
    return false;
  }
  const token = value.replace(/^Bearer\s+/i, '').trim();
  if (token.length === 0) {
    return false;
  }
  try {
    const jwksUri = new URL(`${issuer}/protocol/openid-connect/certs`);
    const jwks = fetchImpl
      ? createRemoteJWKSet(jwksUri, { [customFetch]: fetchImpl })
      : createRemoteJWKSet(jwksUri);
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      algorithms: ['RS256'],
      clockTolerance: 30,
      requiredClaims: ['sub', 'exp', 'iat'],
    });
    // Keycloak emits a bare string for a single audience; normalize only the
    // singleton-string representation (the oidc.ts discipline).
    const aud = payload.aud;
    const audienceOk =
      typeof aud === 'string'
        ? aud === audience
        : Array.isArray(aud) && aud.length === 1 && aud[0] === audience;
    if (!audienceOk) {
      return false;
    }
    const azp = payload.azp;
    return typeof azp === 'string' && allowedClients.includes(azp);
  } catch {
    return false;
  }
}

/** The projection: one row per granted (agent, installation, repository),
 *  plus the watch set of pending requests. Agents with no grants are absent
 *  (the token service treats absence as "no renewals"). Ids only. */
export interface GithubGrantsProjection {
  grants: Array<{
    agentId: string;
    installationId: string;
    repositoryId: string;
    repositoryFullName: string;
    /** #637 — the mode the console composed for this agent at sandbox create.
     *  The service mints only `app` rows; `pat` rows name slots it does not
     *  own (#641). */
    authMode: 'app' | 'pat';
    /** #637 — `running` or `stopped` (`absent` folds to `stopped` here:
     *  a missing agent row means no live sandbox to mint for). The token
     *  service skips non-`running` slots. */
    desiredState: 'running' | 'stopped';
  }>;
  pending: Array<{
    agentId: string;
    requestId: string;
    repositoryFullName: string;
    expiresAt: string;
  }>;
}

export async function projectGithubGrants(
  store: GithubAccessStore,
): Promise<GithubGrantsProjection> {
  const installations = await store.listInstallations();
  if (installations.length === 0) {
    return { grants: [], pending: [] };
  }
  const grants: GithubGrantsProjection['grants'] = [];
  const allGrants = await store.listAllGrants();
  const states = await store.desiredStateOf(allGrants.map((g) => g.agentId));
  for (const row of allGrants) {
    grants.push({
      agentId: row.agentId,
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      repositoryFullName: row.repositoryFullName,
      authMode: row.authMode,
      desiredState: states.get(row.agentId) === 'running' ? 'running' : 'stopped',
    });
  }
  const pending: GithubGrantsProjection['pending'] = [];
  for (const row of await store.listAllOpenPendingRequests()) {
    pending.push({
      agentId: row.agentId,
      requestId: row.requestId,
      repositoryFullName: row.repositoryFullName,
      expiresAt: row.expiresAt.toISOString(),
    });
  }
  return { grants, pending };
}

export function registerGithubGrantsRoute(
  app: FastifyInstance,
  processor: GithubGrantsProcessor,
): void {
  const authorized = async (req: FastifyRequest): Promise<boolean> =>
    verifyServiceBearer(
      req,
      processor.issuer,
      processor.audience,
      processor.allowedClients,
      processor.fetch,
    );
  app.get(
    '/internal/github-grants',
    {
      // GET only: the gate refuses HEAD (405) before the handler (a HEAD
      // sibling would be admitted otherwise and leak nothing anyway).
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (req, reply) => {
      if (!(await authorized(req))) {
        return reply.code(401).send(UNAUTHORIZED);
      }
      const projection = await projectGithubGrants(processor.store);
      return reply.code(200).send(projection);
    },
  );

  app.post(
    GITHUB_GRANTS_RESOLVE_PATH,
    {
      // Unsafe (it mutates pending rows) but not session-unsafe: the
      // service bearer + mTLS is the caller; audited as the internal
      // github resolve (ids only).
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      bodyLimit: 4096,
    },
    async (req, reply) => {
      if (!(await authorized(req))) {
        return reply.code(401).send(UNAUTHORIZED);
      }
      if (processor.configured !== true) {
        return reply.code(404).send(agentError('not_found', 'not found'));
      }
      const body = (req.body ?? {}) as { agentId?: unknown; repositoryFullNames?: unknown };
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      const names = Array.isArray(body.repositoryFullNames)
        ? body.repositoryFullNames.filter((n): n is string => typeof n === 'string')
        : [];
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(agentId)) {
        return reply.code(400).send(agentError('invalid_body', 'agentId must be a uuid'));
      }
      let resolved = 0;
      for (const fullName of names) {
        const rows = await processor.store.resolveMatchingOpenRequests(
          agentId,
          fullName,
          'allowed',
        );
        resolved += rows.length;
        for (const row of rows) {
          processor.notify?.(agentId, row.requestId, 'allowed');
        }
      }
      // Ids and a count only — never the repository names (invariant 3/9).
      if (resolved > 0) {
        auditLog(processor.log ?? req.log, AUDIT_EVENTS.githubResolve, {
          agentId,
          resolved,
        });
      }
      return reply.code(200).send({ resolved });
    },
  );
}
