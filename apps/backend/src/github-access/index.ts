// #638 (M43) — the GitHub access module barrel: config, the GitHub OAuth
// round-trip + installation proof, the store, the read-only internal
// projection for the token service, the sweeper, and the HTTP routes.
export {
  loadGithubAppConfig,
  type GithubAppConfig,
} from './config.js';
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
  resolveAccess,
  type ResolveInput,
} from './service.js';
export {
  GITHUB_ACCESS_OUTCOMES,
  GITHUB_REPOSITORY_PATH_PATTERN,
  GITHUB_PENDING_DEFAULTS,
  GITHUB_AUTH_MODES,
  githubInstallUrl,
  isGithubAccessOutcome,
  isGithubNumericId,
  type GitHubAppRef,
  type GithubAccessOutcome,
  type GithubAuthMode,
  type GithubInstallation,
  type GithubInstallationRepository,
  type GithubPendingRequest,
  type GithubPendingSettings,
  type GithubRepoGrant,
} from './github.js';
export {
  bindGithubAccessStore,
  type GithubAccessStore,
} from './store.js';
export {
  GITHUB_GRANTS_PATH,
  GITHUB_GRANTS_RESOLVE_PATH,
  projectGithubGrants,
  registerGithubGrantsRoute,
  type GithubGrantsProcessor,
  type GithubGrantsProjection,
  verifyServiceBearer,
} from './internal-grants.js';
export {
  createGithubAccessSweeper,
  flushReply,
  GITHUB_SWEEP_BATCH,
  githubSweepIntervalMs,
  type GithubAccessSweeper,
} from './sweeper.js';
export { registerGithubAccessRoutes, type GithubAccessRouteDeps } from './routes.js';
