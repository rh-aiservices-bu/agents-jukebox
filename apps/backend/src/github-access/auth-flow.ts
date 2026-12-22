// #638 — the App OAuth Setup-URL round-trip for recording an installation.
// `GET /user/installations` with the one-time user token proves ownership;
// the token is dropped the moment the snapshot is recorded (invariant 3) and
// is never stored, logged or returned to the caller.
import { randomBytes } from 'node:crypto';

import type { GithubAccessStore } from './store.js';
import type { GithubOAuthClient } from './client.js';

export const GITHUB_OAUTH_STATE_TTL_S = 600;

export interface GithubOauthStateStore {
  save(input: { state: string; sub: string; ttlSeconds: number }): Promise<void>;
  consume(state: string): Promise<{ sub: string } | undefined>;
}

/** In-memory Setup OAuth state: short-lived, single-use, bound to the
 *  starting user's subject. No DB row, no audit line; a Setup flow either
 *  finishes within ten minutes or is forgotten. */
export function createGithubOauthStateStore(): GithubOauthStateStore {
  const rows = new Map<string, { sub: string; expiresAt: number }>();
  const prune = (): void => {
    const now = Date.now();
    for (const [state, row] of rows) {
      if (row.expiresAt <= now) {
        rows.delete(state);
      }
    }
  };
  return {
    async save({ state, sub, ttlSeconds }) {
      prune();
      rows.set(state, { sub, expiresAt: Date.now() + ttlSeconds * 1000 });
    },
    async consume(state) {
      prune();
      const row = rows.get(state);
      if (row === undefined) {
        return undefined;
      }
      rows.delete(state);
      return row.expiresAt <= Date.now() ? undefined : { sub: row.sub };
    },
  };
}

export function createGithubAuthorizeUrl(
  store: GithubOauthStateStore,
  client: GithubOAuthClient,
  input: { publicUrl: string; sub: string },
): Promise<{ redirectUrl: string; state: string }> {
  const state = randomBytes(24).toString('base64url');
  const redirectUri = `${input.publicUrl.replace(/\/+$/, '')}/api/github/access/callback`;
  return store
    .save({ state, sub: input.sub, ttlSeconds: GITHUB_OAUTH_STATE_TTL_S })
    .then(() => ({
      redirectUrl: client.authorizationUrl({ state, redirectUri }),
      state,
    }));
}

/** Exchange the one-time code, prove ownership of the installation GitHub
 *  named (or the single installation the user holds), snapshot its
 *  repositories, and hand the outcome back for the caller to persist. */
export async function completeGithubSetup(
  store: GithubAccessStore,
  client: GithubOAuthClient,
  input: {
    code: string;
    installationId: string | undefined;
    sub: string;
    publicUrl: string;
  },
): Promise<
  | {
      ok: true;
      installationId: string;
      repositoryCount: number;
      recordedBy: string;
    }
  | { ok: false; code: string }
> {
  const redirectUri = `${input.publicUrl.replace(/\/+$/, '')}/api/github/access/callback`;
  let accessToken: string;
  try {
    const exchanged = await client.exchangeCode({ code: input.code, redirectUri });
    accessToken = exchanged.accessToken;
  } catch {
    return { ok: false, code: 'code_exchange_failed' };
  }
  try {
    const installations = await client.listUserInstallations(accessToken);
    const named = input.installationId;
    const match =
      named !== undefined
        ? installations.find((installation) => String(installation.id) === named)
        : installations.length === 1
          ? installations[0]
          : undefined;
    if (match === undefined) {
      // The user named an installation this token cannot see: never record.
      return { ok: false, code: 'installation_not_visible' };
    }
    const repos =
      match.repositorySelection === 'all'
        ? []
        : await client.listInstallationRepositories(accessToken, match.id);
    const record = await store.upsertInstallation({
      installationId: String(match.id),
      accountId: String(match.accountId),
      accountType: match.targetType,
      repositorySelection: match.repositorySelection,
      repositories:
        match.repositorySelection === 'all'
          ? []
          : repos.map((repo) => ({
              id: String(repo.id),
              fullName: repo.fullName.toLowerCase(),
              private: repo.private,
            })),
      recordedBy: input.sub,
    });
    return {
      ok: true,
      installationId: record.installationId,
      repositoryCount: match.repositorySelection === 'all' ? -1 : repos.length,
      recordedBy: record.recordedBy,
    };
  } catch {
    return { ok: false, code: 'installation_verification_failed' };
  }
  // The one-time user token ends here — never stored, never logged, never
  // returned to the caller (invariant 3).
}
