// #638 (M43) — the console's HTTP surface for GitHub access: the connect
// flow (App OAuth Setup URL → callback → installations), the per-agent grants
// list/add/remove (owner-or-admin, audited once per write), and the pending
// requests the UI shows (reads; the frame-driven writes happen in the
// channel handler). The internal `GET`/`POST /internal/github-grants*`
// routes are registered separately (`internal-grants.ts`).
//
// Ids and counts only in audit lines (invariant 3/9); nothing about a
// repository's content crosses this module; the repository name is never in
// an audit line (the `repositoryFullName` is the card's own echo, and is
// returned to the owner, never logged).
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { agentError, type LoadAgentForUser, routeErrorHandlerFor } from '../agents/access.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import {
  completeGithubSetup,
  createGithubAuthorizeUrl,
  createGithubOauthStateStore,
  type GithubOauthStateStore,
} from './auth-flow.js';
import { createGithubOAuthClient } from './client.js';
import type { loadGithubAppConfig } from './config.js';
import type { GithubPendingSettings } from './github.js';
import { GITHUB_REPOSITORY_PATH_PATTERN, githubInstallUrl, isGithubNumericId } from './github.js';
import type { GithubAccessStore, GithubInstallation } from './store.js';

const INVALID_BODY = agentError('invalid_body', 'request body must be a JSON object');
const NOT_CONFIGURED = agentError(
  'github_app_not_configured',
  'this deployment has no GitHub App configured',
);
const GRANT_NOT_FOUND = agentError('grant_not_found', 'grant not found');
const UNAUTHENTICATED = agentError('unauthenticated', 'sign in required');
const INSTALLATION_NOT_FOUND = agentError(
  'installation_not_found',
  'no GitHub installation recorded for this user',
);
const AMBIGUOUS_INSTALLATION = agentError(
  'ambiguous_installation',
  'more than one of your GitHub installations covers this repository; open the App installation page and grant it there',
);
const UNRESOLVED_REPOSITORY = agentError(
  'unresolved_repository',
  'this installation covers the repository but the console does not know its numeric repository id; reconnect the installation on the App page, or use a personal access token',
);
const NOT_IN_INSTALLATION = agentError(
  'not_in_installation',
  'repository is not in this installation',
);

export interface GithubAccessRouteDeps {
  store: GithubAccessStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  /** AUTH_PUBLIC_URL's origin (the Setup redirect target). */
  publicUrl: string;
  /** The deployment's App, or undefined when not configured (off by default). */
  githubApp?: NonNullable<ReturnType<typeof loadGithubAppConfig>>;
  /** The shared OAuth state store (created once per app instance). */
  oauthStateStore?: GithubOauthStateStore;
  /** Test seam: client override for the OAuth exchange + installation reads. */
  oauthClient?: ReturnType<typeof createGithubOAuthClient>;
  pending: GithubPendingSettings;
  /** Reads the acting session's subject for the installations list and the
   *  Setup redirect. Production passes a closure over `request.user.sub`;
   *  tests stub it. */
  currentUserSub: (req: FastifyRequest) => { sub: string } | undefined;
  /** Push a `github_access_reply` after a grant write resolves open
   *  requests (the channel registry in production, a spy in tests). */
  notify?: (agentId: string, requestId: string, state: string) => void;
}

const routeError = routeErrorHandlerFor('github-access', INVALID_BODY);

export function registerGithubAccessRoutes(
  app: FastifyInstance,
  deps: GithubAccessRouteDeps,
): void {
  const configured = deps.githubApp !== undefined;
  const oauthStateStore = deps.oauthStateStore ?? createGithubOauthStateStore();

  // The default OAuth client reads the mounted secret file on first use;
  // a test that injects `oauthClient` never touches the filesystem.
  let lazyClient: ReturnType<typeof createGithubOAuthClient> | undefined;
  const getClient = (): ReturnType<typeof createGithubOAuthClient> | undefined => {
    if (deps.oauthClient !== undefined) {
      return deps.oauthClient;
    }
    if (!configured) {
      return undefined;
    }
    if (lazyClient === undefined && deps.githubApp !== undefined) {
      try {
        lazyClient = createGithubOAuthClient(deps.githubApp.app);
      } catch {
        return undefined;
      }
    }
    return lazyClient;
  };

  // ── Connect flow (setup URL + callback) ─────────────────────────────

  app.get('/api/github/access/connect', { errorHandler: routeError }, async (req, reply) => {
    const user = deps.currentUserSub(req);
    if (user === undefined) {
      return reply.code(401).send(UNAUTHENTICATED);
    }
    const client = getClient();
    if (!configured || client === undefined) {
      return reply.code(404).send(NOT_CONFIGURED);
    }
    const { redirectUrl } = await createGithubAuthorizeUrl(oauthStateStore, client, {
      publicUrl: deps.publicUrl,
      sub: user.sub,
    });
    return reply.code(200).send({ redirectUrl });
  });

  app.get('/api/github/access/callback', { errorHandler: routeError }, async (req, reply) => {
    const client = getClient();
    if (!configured || client === undefined) {
      return reply.code(404).send(NOT_CONFIGURED);
    }
    const query = (req.query ?? {}) as {
      code?: unknown;
      state?: unknown;
      installation_id?: unknown;
    };
    const code = typeof query.code === 'string' ? query.code : undefined;
    const state = typeof query.state === 'string' ? query.state : undefined;
    const installationId =
      typeof query.installation_id === 'string' && /^[0-9]+$/.test(query.installation_id)
        ? query.installation_id
        : undefined;
    const consumed = state === undefined ? undefined : await oauthStateStore.consume(state);
    if (code === undefined || consumed === undefined) {
      return reply.redirect(`${deps.publicUrl.replace(/\/+$/, '')}/?auth_error=invalid_callback`);
    }
    const sub = consumed.sub;
    const result = await completeGithubSetup(deps.store, client, {
      code,
      installationId,
      sub,
      publicUrl: deps.publicUrl,
    });
    const redirect = (fragment: string): string =>
      `${deps.publicUrl.replace(/\/+$/, '')}/agents?github=${fragment}`;
    if (!result.ok) {
      return reply.redirect(redirect('error'));
    }
    return reply.redirect(redirect('connected'));
  });

  // ── Installations (reads) ───────────────────────────────────────────

  app.get('/api/github/installations', { errorHandler: routeError }, async (req, reply) => {
    const user = deps.currentUserSub(req);
    if (user === undefined) {
      return reply.code(401).send(UNAUTHENTICATED);
    }
    const installations = await deps.store.listInstallationsForUser(user.sub);
    const installUrl =
      configured && deps.githubApp !== undefined
        ? githubInstallUrl(deps.githubApp.app.appSlug)
        : undefined;
    return reply.code(200).send({
      configured: configured,
      installUrl: installUrl ?? null,
      installations: installations.map(installationForWire),
    });
  });

  // ── Per-agent grants (owner-or-admin) ───────────────────────────────

  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/github-grants',
    { errorHandler: routeError },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const grants = await deps.store.listGrants(req.params.id);
      return reply.code(200).send({ grants: grants.map(grantForWire) });
    },
  );

  app.post<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/github-grants',
    { errorHandler: routeError, bodyLimit: 4_096 },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (!configured) {
        return reply.code(404).send(NOT_CONFIGURED);
      }
      const body = (req.body ?? {}) as {
        installationId?: unknown;
        repositoryId?: unknown;
        repositoryFullName?: unknown;
      };
      // #640 — the browser knows the repository only by its lowercase
      // `owner/repo` (the pending-request wire carries no ids), so the ids
      // are optional: a full-name-only body resolves server-side against the
      // snapshot the OAuth round-trip recorded. A body that names all three
      // is treated exactly as before (the explicit triple wins).
      const installationIdRaw =
        typeof body.installationId === 'string' && isGithubNumericId(body.installationId)
          ? body.installationId
          : undefined;
      const repositoryIdRaw =
        typeof body.repositoryId === 'string' && isGithubNumericId(body.repositoryId)
          ? body.repositoryId
          : undefined;
      const fullNameRaw =
        typeof body.repositoryFullName === 'string' ? body.repositoryFullName : undefined;
      const fullName = fullNameRaw?.toLowerCase();
      if (fullName === undefined || !GITHUB_REPOSITORY_PATH_PATTERN.test(fullName)) {
        return reply.code(400).send(INVALID_BODY);
      }
      // A body that supplies either id must supply both (plus the name):
      // half a triple is a malformed explicit request, never a silent
      // fallback to the full-name path.
      if (
        (body.installationId !== undefined || body.repositoryId !== undefined) &&
        (installationIdRaw === undefined || repositoryIdRaw === undefined)
      ) {
        return reply.code(400).send(INVALID_BODY);
      }
      const caller = deps.currentUserSub(req);
      if (caller === undefined) {
        return reply.code(401).send(UNAUTHENTICATED);
      }

      let installationId: string;
      let repositoryId: string;
      if (installationIdRaw !== undefined && repositoryIdRaw !== undefined) {
        installationId = installationIdRaw;
        repositoryId = repositoryIdRaw;
        const installation = await deps.store.getInstallation(installationId);
        if (installation === undefined) {
          return reply.code(404).send(INSTALLATION_NOT_FOUND);
        }
        // Callers must prove they may act on this installation: the OAuth
        // round-trip entitles the user who completed it, never the installation
        // id alone (a deployment-shared id is not a capability).
        const claimed = await deps.store.hasInstallationClaim(installationId, caller.sub);
        if (!claimed) {
          return reply.code(403).send(INSTALLATION_NOT_FOUND);
        }
        const repos = await deps.store.listInstallationRepositories(installationId);
        const covered =
          installation.repositorySelection === 'all' ||
          repos.some((repo) => repo.repositoryId === repositoryId);
        if (!covered) {
          return reply.code(400).send(NOT_IN_INSTALLATION);
        }
      } else {
        // Full-name-only: resolve against the snapshot of installations the
        // acting user claimed. Exactly one covered installation wins; none or
        // several refuse with fixed codes (never a GitHub body).
        const resolved = await deps.store.resolveGrantByName({
          repositoryFullName: fullName,
          sub: caller.sub,
        });
        if (resolved.kind === 'no_match') {
          return reply.code(400).send(NOT_IN_INSTALLATION);
        }
        if (resolved.kind === 'ambiguous') {
          return reply.code(409).send(AMBIGUOUS_INSTALLATION);
        }
        if (resolved.kind === 'unresolved') {
          return reply.code(409).send(UNRESOLVED_REPOSITORY);
        }
        installationId = resolved.installationId;
        repositoryId = resolved.repositoryId;
      }
      const grant = await deps.store.addGrant({
        agentId: req.params.id,
        installationId,
        repositoryId,
        repositoryFullName: fullName,
        grantedBy: caller.sub,
        authMode: 'app',
      });
      // Grant writes never resolve a waiting request by themselves: a helper
      // answered `allowed` would retry the push before the token service's
      // next poll (and delivery) completes. The mint happens on the next
      // internal-grants projection; the service then posts delivery-done
      // (POST /internal/github-grants/resolve), which moves matching open
      // requests to 'allowed' and pushes the reply to the holding pod.
      auditWrite(req, AUDIT_EVENTS.githubGrant, {
        agentId: req.params.id,
        installationId,
        repositoryId,
      });
      return reply.code(201).send({ grant: grantForWire(grant) });
    },
  );

  app.delete<{ Params: { id: string; repositoryId: string } }>(
    '/api/agents/:id/github-grants/:repositoryId',
    { errorHandler: routeError },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (!isGithubNumericId(req.params.repositoryId)) {
        return reply.code(400).send(INVALID_BODY);
      }
      const removed = await deps.store.removeGrant(req.params.id, req.params.repositoryId);
      if (!removed) {
        return reply.code(404).send(GRANT_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.githubGrantRemove, {
        agentId: req.params.id,
        repositoryId: req.params.repositoryId,
      });
      return reply.code(200).send({ removed: true });
    },
  );

  // ── Pending requests (reads; the frame creates them) ─────────────────

  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/github-access/requests',
    { errorHandler: routeError },
    async (req, reply) => {
      const lookup = await deps.loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const requests = await deps.store.listOpenPendingRequests(req.params.id);
      if (lookup.role === 'admin') {
        // Admins may LIST for supervision but not see content: the repository
        // name is content, so admins get ids and times only — the same
        // boundary `contentDeniedFor` draws for every other surface.
        return reply.code(200).send({
          requests: requests.map((row) => ({
            id: row.id,
            requestId: row.requestId,
            createdAt: row.createdAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
          })),
        });
      }
      return reply.code(200).send({
        requests: requests.map((row) => ({
          id: row.id,
          requestId: row.requestId,
          repositoryFullName: row.repositoryFullName,
          createdAt: row.createdAt.toISOString(),
          expiresAt: row.expiresAt.toISOString(),
        })),
      });
    },
  );
}

function installationForWire(row: GithubInstallation): {
  installationId: string;
  accountId: string;
  accountType: string;
  repositorySelection: 'all' | 'selected';
  createdAt: string;
} {
  return {
    installationId: row.installationId,
    accountId: row.accountId,
    accountType: row.accountType,
    repositorySelection: row.repositorySelection,
    createdAt: row.createdAt.toISOString(),
  };
}

function grantForWire(row: {
  agentId: string;
  installationId: string;
  repositoryId: string;
  repositoryFullName: string;
  createdAt: Date;
}): {
  agentId: string;
  installationId: string;
  repositoryId: string;
  repositoryFullName: string;
  createdAt: string;
} {
  return {
    agentId: row.agentId,
    installationId: row.installationId,
    repositoryId: row.repositoryId,
    repositoryFullName: row.repositoryFullName,
    createdAt: row.createdAt.toISOString(),
  };
}
