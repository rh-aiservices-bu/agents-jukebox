// #638 — the App OAuth round-trip and the user-token ownership proof. The
// one-time user token is used here and dropped by the caller; nothing in this
// module stores or logs it. Errors carry a fixed code, never GitHub's body
// (CWE-209, the github-app.ts discipline).
import { readFileSync } from 'node:fs';

import type { GitHubAppRef } from './github.js';

function defaultReadClientSecret(path: string): string {
  const content = readFileSync(path, 'utf8');
  return content.trim();
}

export type GithubAccessErrorCode =
  | 'github_timeout'
  | 'github_unreachable'
  | 'github_status'
  | 'github_bad_response';

export class GithubAccessError extends Error {
  readonly code: GithubAccessErrorCode;
  readonly status?: number;

  constructor(code: GithubAccessErrorCode, status?: number) {
    super(
      code === 'github_status'
        ? `GitHub API answered status ${String(status)}`
        : code === 'github_timeout'
          ? 'GitHub API request timed out'
          : code === 'github_unreachable'
            ? 'GitHub API is unreachable'
            : 'GitHub API response is unusable',
    );
    this.name = 'GithubAccessError';
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

export type GithubFetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_OAUTH_BASE = 'https://github.com';
const DEFAULT_API_BASE = 'https://api.github.com';
const FETCH_TIMEOUT_MS = 10_000;
const GITHUB_API_VERSION = '2022-11-28';

function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

export interface GithubUserInstallation {
  id: number;
  accountId: number;
  targetType: string;
  repositorySelection: 'all' | 'selected';
}

export interface GithubUserRepo {
  id: number;
  fullName: string;
  /** GitHub's `private` flag; carried for provenance only, never a decision. */
  private: boolean;
}

export interface GithubOAuthClient {
  /** The Authorization header value for the App's user-to-server flow. */
  authorizationUrl(p: { state: string; redirectUri: string }): string;
  exchangeCode(p: { code: string; redirectUri: string }): Promise<{ accessToken: string }>;
  listUserInstallations(accessToken: string): Promise<GithubUserInstallation[]>;
  listInstallationRepositories(
    accessToken: string,
    installationId: number,
  ): Promise<GithubUserRepo[]>;
}

export function createGithubOAuthClient(
  ref: GitHubAppRef,
  deps?: { fetch?: GithubFetchLike; readClientSecret?: (path: string) => string },
): GithubOAuthClient {
  const fetchImpl: GithubFetchLike = deps?.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const oauthBase = ref.oauthBaseUrl ?? DEFAULT_OAUTH_BASE;
  const apiBase = ref.apiBaseUrl ?? DEFAULT_API_BASE;
  const readSecret = deps?.readClientSecret ?? defaultReadClientSecret;
  const clientSecret = readSecret(ref.clientSecretPath);
  if (clientSecret.length === 0) {
    throw new GithubAccessError('github_bad_response');
  }
  const apiHeaders = (accessToken: string): Record<string, string> => ({
    authorization: `Bearer ${accessToken}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
  });
  const timedFetch = (url: string, init: RequestInit): Promise<Response> =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

  return {
    authorizationUrl({ state, redirectUri }) {
      const url = new URL(`${oauthBase}/login/oauth/authorize`);
      url.searchParams.set('client_id', ref.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('scope', '');
      return url.toString();
    },
    async exchangeCode({ code, redirectUri }) {
      const body = new URLSearchParams({
        client_id: ref.clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      });
      let res: Response;
      try {
        res = await timedFetch(`${oauthBase}/login/oauth/access_token`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body,
        });
      } catch (err) {
        throw new GithubAccessError(isTimeoutError(err) ? 'github_timeout' : 'github_unreachable');
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new GithubAccessError('github_status', res.status);
      }
      let json: { access_token?: unknown };
      try {
        json = (await res.json()) as { access_token?: unknown };
      } catch {
        throw new GithubAccessError('github_bad_response');
      }
      if (typeof json.access_token !== 'string' || json.access_token.length === 0) {
        throw new GithubAccessError('github_bad_response');
      }
      return { accessToken: json.access_token };
    },
    async listUserInstallations(accessToken) {
      const out: GithubUserInstallation[] = [];
      let page = 1;
      // Bounded pages: 100 per page; 50 pages = 5000 installations, far above
      // any plausible account. A runaway page loop is a bug, never data.
      for (;;) {
        let res: Response;
        try {
          res = await timedFetch(`${apiBase}/user/installations?per_page=100&page=${page}`, {
            headers: apiHeaders(accessToken),
          });
        } catch (err) {
          throw new GithubAccessError(
            isTimeoutError(err) ? 'github_timeout' : 'github_unreachable',
          );
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new GithubAccessError('github_status', res.status);
        }
        let json: { installations?: unknown[] };
        try {
          json = (await res.json()) as { installations?: unknown[] };
        } catch {
          throw new GithubAccessError('github_bad_response');
        }
        if (!Array.isArray(json.installations)) {
          throw new GithubAccessError('github_bad_response');
        }
        for (const entry of json.installations) {
          if (typeof entry !== 'object' || entry === null) {
            continue;
          }
          const e = entry as Record<string, unknown>;
          const id = e.id;
          const target = e.target_type;
          const selection = e.repository_selection;
          const account = e.account as Record<string, unknown> | undefined;
          if (
            typeof id !== 'number' ||
            typeof target !== 'string' ||
            typeof account !== 'object' ||
            account === null
          ) {
            continue;
          }
          const accountId = account.id;
          const installation: GithubUserInstallation = {
            id,
            accountId: typeof accountId === 'number' ? accountId : 0,
            targetType: target,
            repositorySelection: selection === 'all' ? 'all' : 'selected',
          };
          out.push(installation);
        }
        if (json.installations.length < 100) {
          break;
        }
        page += 1;
        if (page > 50) {
          break;
        }
      }
      return out;
    },
    async listInstallationRepositories(accessToken, installationId) {
      const out: GithubUserRepo[] = [];
      let page = 1;
      for (;;) {
        let res: Response;
        try {
          res = await timedFetch(
            `${apiBase}/user/installations/${encodeURIComponent(
              String(installationId),
            )}/repositories?per_page=100&page=${page}`,
            { headers: apiHeaders(accessToken) },
          );
        } catch (err) {
          throw new GithubAccessError(
            isTimeoutError(err) ? 'github_timeout' : 'github_unreachable',
          );
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new GithubAccessError('github_status', res.status);
        }
        let json: { repositories?: unknown[] };
        try {
          json = (await res.json()) as { repositories?: unknown[] };
        } catch {
          throw new GithubAccessError('github_bad_response');
        }
        if (!Array.isArray(json.repositories)) {
          throw new GithubAccessError('github_bad_response');
        }
        for (const entry of json.repositories) {
          if (typeof entry !== 'object' || entry === null) {
            continue;
          }
          const e = entry as Record<string, unknown>;
          if (typeof e.id !== 'number' || typeof e.full_name !== 'string') {
            continue;
          }
          out.push({
            id: e.id,
            fullName: e.full_name,
            private: e.private === true,
          });
        }
        if (json.repositories.length < 100) {
          break;
        }
        page += 1;
        if (page > 100) {
          break;
        }
      }
      return out;
    },
  };
}
