// #638 (M43) — the GitHub access module barrel: config, the GitHub OAuth
// round-trip + installation proof, the store, the read-only internal
// projection for the token service, the sweeper, and the HTTP routes.

export {
  completeGithubSetup,
  createGithubAuthorizeUrl,
  createGithubOauthStateStore,
  GITHUB_OAUTH_STATE_TTL_S,
  type GithubOauthStateStore,
} from './auth-flow.js';
export {
  createGithubOAuthClient,
  GithubAccessError,
  type GithubAccessErrorCode,
  type GithubFetchLike,
  type GithubOAuthClient,
  type GithubUserInstallation,
  type GithubUserRepo,
} from './client.js';
export {
  type GithubAppConfig,
  loadGithubAppConfig,
} from './config.js';
export {
  GITHUB_ACCESS_OUTCOMES,
  GITHUB_AUTH_MODES,
  GITHUB_PENDING_DEFAULTS,
  GITHUB_REPOSITORY_PATH_PATTERN,
  type GitHubAppRef,
  type GithubAccessOutcome,
  type GithubAuthMode,
  type GithubInstallation,
  type GithubInstallationRepository,
  type GithubPendingRequest,
  type GithubPendingSettings,
  type GithubRepoGrant,
  githubInstallUrl,
  isGithubAccessOutcome,
  isGithubNumericId,
} from './github.js';
export {
  GITHUB_GRANTS_PATH,
  GITHUB_GRANTS_RESOLVE_PATH,
  type GithubGrantsProcessor,
  type GithubGrantsProjection,
  projectGithubGrants,
  registerGithubGrantsRoute,
  verifyServiceBearer,
} from './internal-grants.js';
export { type GithubAccessRouteDeps, registerGithubAccessRoutes } from './routes.js';
export {
  type ResolveInput,
  resolveAccess,
} from './service.js';
export {
  bindGithubAccessStore,
  type GithubAccessStore,
} from './store.js';
export {
  createGithubAccessSweeper,
  flushReply,
  GITHUB_SWEEP_BATCH,
  type GithubAccessSweeper,
  githubSweepIntervalMs,
} from './sweeper.js';
