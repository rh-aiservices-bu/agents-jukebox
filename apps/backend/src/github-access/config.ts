// #638 — deployment configuration of the GitHub App. Non-secret values come
// from the environment (chart values / ConfigMap); the App client secret is
// read once at boot from the mounted Secret file (invariant 6) and never
// leaves `loadGithubAppConfig` — callers receive the secret for the OAuth
// exchange and drop it immediately.
import type { GitHubAppRef, GithubPendingSettings } from './github.js';
import { GITHUB_PENDING_DEFAULTS } from './github.js';

export interface GithubAppConfig {
  app: GitHubAppRef;
  pending: GithubPendingSettings;
}

const PENDING_WAIT_S_MIN = 15;
const PENDING_WAIT_S_MAX = 600;
const PENDING_CAP_MIN = 1;
const PENDING_CAP_MAX = 32;
const POLL_MS_MIN = 500;
const POLL_MS_MAX = 10_000;

const DECIMAL_ID = /^[1-9][0-9]{0,19}$/;
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function boundedInt(
  env: Record<string, string | undefined>,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || value < min || value > max) {
    throw new Error(`${key} is not an integer between ${min} and ${max}`);
  }
  return value;
}

/** Absent = undefined (nothing registers; the feature is off). */
export function loadGithubAppConfig(
  env: Record<string, string | undefined>,
): GithubAppConfig | undefined {
  const clientId = env.GITHUB_ACCESS_CLIENT_ID?.trim();
  if (clientId === undefined || clientId === '') {
    // Off by default: no client id = no App, no connect flow, no provider
    // (invariant 3 and the spec's "nothing changes for a deployment without it").
    return undefined;
  }
  const appId = env.GITHUB_ACCESS_APP_ID?.trim() ?? '';
  const appSlug = env.GITHUB_ACCESS_APP_SLUG?.trim() ?? '';
  const clientSecretPath = env.GITHUB_ACCESS_CLIENT_SECRET_PATH?.trim() ?? '';
  if (!DECIMAL_ID.test(appId)) {
    throw new Error('GITHUB_ACCESS_APP_ID must be a decimal id string');
  }
  if (!APP_SLUG.test(appSlug)) {
    throw new Error('GITHUB_ACCESS_APP_SLUG is not a valid App slug');
  }
  if (clientSecretPath.length === 0) {
    throw new Error(
      'GITHUB_ACCESS_CLIENT_SECRET_PATH is required when GITHUB_ACCESS_CLIENT_ID is set',
    );
  }
  return {
    app: { appId, appSlug, clientId, clientSecretPath },
    pending: {
      waitSeconds: boundedInt(
        env,
        'GITHUB_ACCESS_PENDING_WAIT_SECONDS',
        GITHUB_PENDING_DEFAULTS.waitSeconds,
        PENDING_WAIT_S_MIN,
        PENDING_WAIT_S_MAX,
      ),
      maxPendingPerAgent: boundedInt(
        env,
        'GITHUB_ACCESS_PENDING_MAX_PER_AGENT',
        GITHUB_PENDING_DEFAULTS.maxPendingPerAgent,
        PENDING_CAP_MIN,
        PENDING_CAP_MAX,
      ),
      pollMs: boundedInt(
        env,
        'GITHUB_ACCESS_PENDING_POLL_MS',
        GITHUB_PENDING_DEFAULTS.pollMs,
        POLL_MS_MIN,
        POLL_MS_MAX,
      ),
    },
  };
}
