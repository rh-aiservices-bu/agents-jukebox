// #389 (M29 28.4) — the fake-GitHub-API seam: mint one installation token
// from an already-in-memory App private key. No logging at all in this
// module: the only outputs are the token (to the caller) and a fixed-code
// error (to the renewal loop, which logs the code and status only).
//
// The fetch seam (`fetchImpl`) and the clock are injected so every test
// runs without the network and without a real key.

import { createPrivateKey } from 'node:crypto';

import { SignJWT } from 'jose';

export interface GitHubAppToken {
  token: string;
  expiresAt: number; // epoch ms, from GitHub's expires_at
}

export interface GitHubAppTokenRequest {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  /** #637 — the granted repository ids this token may reach. Absent = an
   *  installation-wide token (the pre-#637 connection path; the per-agent
   *  path always passes it). */
  repositoryIds?: readonly number[];
}

export interface GitHubAppClient {
  createInstallationToken(request: GitHubAppTokenRequest): Promise<GitHubAppToken>;
}

export type GitHubAppErrorCode =
  | 'github_timeout' // AbortSignal.timeout fired
  | 'github_unreachable' // fetch threw
  | 'github_status' // non-2xx; `status` set, body never read
  | 'github_bad_response'; // JSON/shape/expiry unusable

export class GitHubAppError extends Error {
  readonly code: GitHubAppErrorCode;
  readonly status?: number; // 100..599 for github_status only

  constructor(code: GitHubAppErrorCode, status?: number) {
    // Fixed sentences: no GitHub text, no body, no key material (CWE-209).
    super(
      code === 'github_status'
        ? `GitHub API answered status ${String(status)}`
        : code === 'github_timeout'
          ? 'GitHub API request timed out'
          : code === 'github_unreachable'
            ? 'GitHub API is unreachable'
            : 'GitHub API response is unusable',
    );
    this.name = 'GitHubAppError';
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

/** The documented JWT lifetime: iat = now − 60 s (clock skew), exp = iat +
 *  600 s (GitHub's maximum is 10 minutes). Signing uses a KeyObject so both
 *  PKCS#1 and PKCS#8 PEMs work. */
export async function createAppJwt(input: {
  appId: string;
  privateKeyPem: string;
  now: number;
}): Promise<string> {
  const key = (() => {
    try {
      return createPrivateKey({ key: input.privateKeyPem });
    } catch {
      // Never the PEM, never the parser text.
      throw new GitHubAppError('github_bad_response');
    }
  })();
  const issuedAt = Math.floor(input.now / 1000) - 60;
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuedAt(issuedAt)
    .setIssuer(input.appId)
    .setExpirationTime(issuedAt + 600)
    .sign(key);
}

export type GitHubFetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A token that expires sooner than this would make the renewal loop mint
 *  on every poll; refusing it is the guard. */
const MIN_TOKEN_LIFETIME_MS = 300_000;

const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_ACCEPT = 'application/vnd.github+json';

function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

export function createGitHubAppClient(options: {
  apiBaseUrl: string;
  timeoutMs: number;
  fetchImpl?: GitHubFetchLike; // test seam; default globalThis.fetch
  now?: () => number; // default Date.now
}): GitHubAppClient {
  const fetchImpl: GitHubFetchLike =
    options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const now = options.now ?? Date.now;

  return {
    async createInstallationToken(request) {
      const jwt = await createAppJwt({
        appId: request.appId,
        privateKeyPem: request.privateKeyPem,
        now: now(),
      });
      const url = `${options.apiBaseUrl}/app/installations/${encodeURIComponent(
        request.installationId,
      )}/access_tokens`;
      let response: Response;
      const bodyJson =
        request.repositoryIds === undefined
          ? undefined
          : JSON.stringify({
              repositories: request.repositoryIds.map((id) => ({ id })),
            });
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${jwt}`,
            accept: GITHUB_ACCEPT,
            'x-github-api-version': GITHUB_API_VERSION,
            ...(bodyJson === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(bodyJson === undefined ? {} : { body: bodyJson }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch (err) {
        throw new GitHubAppError(isTimeoutError(err) ? 'github_timeout' : 'github_unreachable');
      }
      if (!response.ok) {
        // Drain so the connection is reusable; the body is NEVER read, so
        // no GitHub text can reach a log or a message.
        await response.body?.cancel();
        throw new GitHubAppError('github_status', response.status);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new GitHubAppError('github_bad_response');
      }
      const token = (body as { token?: unknown } | null)?.token;
      const expiresAtRaw = (body as { expires_at?: unknown } | null)?.expires_at;
      if (typeof token !== 'string' || token.length === 0 || typeof expiresAtRaw !== 'string') {
        throw new GitHubAppError('github_bad_response');
      }
      const expiresAt = Date.parse(expiresAtRaw);
      if (!Number.isFinite(expiresAt) || expiresAt - now() < MIN_TOKEN_LIFETIME_MS) {
        throw new GitHubAppError('github_bad_response');
      }
      return { token, expiresAt };
    },
  };
}
