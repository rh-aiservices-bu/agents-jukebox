// #638 — the GitHub App side of the console: record which installations
// belong to a signed-in user, which repositories each agent may use, and
// answer an agent's request for access. No route lives here; this module
// owns the state model and the GitHub calls.
//
// Invariants:
//   3 — no token column anywhere; the user token from the OAuth round-trip
//       is used once and dropped. The App's client secret is read from a
//       mounted file by the caller (config.ts), never logged here.
//   4 — nothing here is callable without the caller's auth gate (the
//       routes module owns that).
//   9 — nothing about a repository's content crosses this module; names
//       are `owner/repo` only.

export const GITHUB_AUTH_MODES = ['app', 'pat'] as const;
export type GithubAuthMode = (typeof GITHUB_AUTH_MODES)[number];

// One non-secret grammar for `owner/repo` everywhere this module deals with
// one: wire, URL paths, stored rows.
export const GITHUB_REPOSITORY_PATH_PATTERN = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

/** The fixed answers a pending access request can settle on. Never GitHub's
 *  body text (CWE-209). Mirrors `GITHUB_ACCESS_RESOLUTIONS` in the shared
 *  package; the frame vocabulary is the wire, this module's is the store. */
export type GithubAccessOutcome =
  | 'allowed'
  | 'needs_grant'
  | 'not_in_installation'
  | 'app_not_installed'
  | 'waiting_for_org_owner'
  | 'not_possible';

export const GITHUB_ACCESS_OUTCOMES: readonly GithubAccessOutcome[] = [
  'allowed',
  'needs_grant',
  'not_in_installation',
  'app_not_installed',
  'waiting_for_org_owner',
  'not_possible',
];

export function isGithubAccessOutcome(value: string): value is GithubAccessOutcome {
  return (GITHUB_ACCESS_OUTCOMES as readonly string[]).includes(value);
}

/** One row of `github_installations`: an installation the console may trust
 *  for the user who proved ownership. */
export interface GithubInstallation {
  installationId: string;
  accountId: string;
  accountType: string;
  repositorySelection: 'all' | 'selected';
  recordedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** One row of `github_installation_repositories` (a `selected` installation
 *  only; an `all` installation records no rows). */
export interface GithubInstallationRepository {
  installationId: string;
  repositoryId: string;
  fullName: string;
  private: boolean;
}

/** One row of `github_repo_grants`: the repositories one agent may use. */
export interface GithubRepoGrant {
  agentId: string;
  installationId: string;
  repositoryId: string;
  repositoryFullName: string;
  grantedBy: string;
  /** #637 — the mode the console composed for the agent at sandbox create:
   *  `app` (the token service mints per grant) or `pat` (#641; the service
   *  skips). */
  authMode: 'app' | 'pat';
  createdAt: Date;
}

/** One row of `github_pending_requests`: a waiting `git`/`gh` invocation. */
export interface GithubPendingRequest {
  id: string;
  agentId: string;
  /** The host-minted UUID from the frame — unique per agent. */
  requestId: string;
  repositoryFullName: string;
  createdAt: Date;
  expiresAt: Date;
  resolvedAt: Date | null;
  resolution: GithubAccessOutcome | null;
}

/** The request the session host raises: "may this agent use `owner/repo`?" */
export interface GithubAccessCheck {
  agentId: string;
  repositoryFullName: string;
}

/** The deployment's App configured BY REFERENCE: client id/slug are
 *  non-secret; the client secret lives only at the mounted file path
 *  (invariant 6), read once by the caller (config.ts). */
export interface GitHubAppRef {
  appId: string;
  appSlug: string;
  clientId: string;
  /** The mounted Secret file path holding the App's client secret. */
  clientSecretPath: string;
  /** Test seam: the GitHub OAuth base, e.g. https://github.com. */
  oauthBaseUrl?: string;
  /** Test seam: the GitHub REST base, e.g. https://api.github.com. */
  apiBaseUrl?: string;
}

/** Deploy-time flags for the pending-request bound and per-agent cap
 *  (deployment settings; ADR-021 §3). Defaults mirror the permission
 *  sweeper's bounded wait. */
export interface GithubPendingSettings {
  /** Seconds a pending request may wait before the bounded wait ends. */
  waitSeconds: number;
  /** Maximum unresolved pending requests per agent. */
  maxPendingPerAgent: number;
  /** Poll interval in ms while a request is pending (grant visibility). */
  pollMs: number;
}

export const GITHUB_PENDING_DEFAULTS: GithubPendingSettings = {
  waitSeconds: 120,
  maxPendingPerAgent: 5,
  pollMs: 2_000,
};

const NUMERIC_ID = /^[1-9][0-9]{0,19}$/;
const _APP_ID = NUMERIC_ID;

export function isGithubNumericId(value: string): boolean {
  return NUMERIC_ID.test(value);
}

/** #640 — shared tail of the full-name-only grant resolution: the caller
 *  collects the (claimed, covering) installations; this decides. `null`
 *  repositoryId means an `all` installation covers the name but records no
 *  repository id to mint against (`unresolved_repository`). */
export function coveredInstallationsAnswer(
  covered: Array<{ installationId: string; repositoryId: string | null }>,
  repositoryFullName: string,
): {
  kind: 'match' | 'ambiguous' | 'unresolved' | 'no_match';
  installationId?: string;
  repositoryId?: string;
  repositoryFullName?: string;
} {
  if (covered.length > 1) {
    return { kind: 'ambiguous' };
  }
  const only = covered[0];
  if (only === undefined) {
    return { kind: 'no_match' };
  }
  if (only.repositoryId === null) {
    return { kind: 'unresolved' };
  }
  return {
    kind: 'match',
    installationId: only.installationId,
    repositoryId: only.repositoryId,
    repositoryFullName,
  };
}

/** The install page the deployment's App answers at (`slug`, the public page
 *  name — not the client id). */
export function githubInstallUrl(appSlug: string): string {
  return `https://github.com/apps/${appSlug}/installations/new`;
}
