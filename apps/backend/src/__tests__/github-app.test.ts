// #389 — the fake-GitHub-API seam: a real RS256 JWT, the exact mint
// request, status-only errors (the body is never read), the unusable-body
// guards and the transport classification. No network, no real key.

import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import {
  createAppJwt,
  createGitHubAppClient,
  GitHubAppError,
} from '../token-service/github-app.js';

const NOW = 1_700_000_000_000;
const ONE_HOUR_MS = 3_600_000;

interface KeyFixture {
  publicKey: CryptoKey;
  privateKeyPem: string;
}

async function keyFixture(): Promise<KeyFixture> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  return { publicKey, privateKeyPem: await exportPKCS8(privateKey) };
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function captureFetch(respond: () => Response | Promise<Response>): {
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return respond();
  };
  return { fetchImpl, calls };
}

function tokenBody(expiresAtMs: number, token = 'ghs_minted_token'): string {
  return JSON.stringify({ token, expires_at: new Date(expiresAtMs).toISOString() });
}

async function createClient(fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  return createGitHubAppClient({
    apiBaseUrl: 'https://api.invalid',
    timeoutMs: 5000,
    fetchImpl,
    now: () => NOW,
  });
}

describe('createAppJwt', () => {
  it('signs the documented header and claims with a real RS256 signature', async () => {
    const { publicKey, privateKeyPem } = await keyFixture();
    const now = Date.now();
    const jwt = await createAppJwt({ appId: '123', privateKeyPem, now });

    expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const payload = decodeJwt(jwt);
    expect(payload.iss).toBe('123');
    expect(payload.iat).toBe(Math.floor(now / 1000) - 60);
    expect(payload.exp).toBe(Math.floor(now / 1000) - 60 + 600);
    await expect(jwtVerify(jwt, publicKey)).resolves.toBeTruthy();
  });
});

describe('createGitHubAppClient', () => {
  it('POSTs the App JWT to the installation token endpoint and returns the token', async () => {
    const { privateKeyPem } = await keyFixture();
    const { fetchImpl, calls } = captureFetch(
      () => new Response(tokenBody(NOW + ONE_HOUR_MS), { status: 201 }),
    );
    const client = await createClient(fetchImpl);

    const result = await client.createInstallationToken({
      appId: '123',
      installationId: '456',
      privateKeyPem,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.invalid/app/installations/456/access_tokens');
    const init = calls[0]?.init;
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    const headers = init?.headers as Record<string, string>;
    const expectedJwt = await createAppJwt({ appId: '123', privateKeyPem, now: NOW });
    expect(headers.authorization).toBe(`Bearer ${expectedJwt}`);
    expect(headers.accept).toBe('application/vnd.github+json');
    expect(headers['x-github-api-version']).toBe('2022-11-28');
    expect(result).toEqual({ token: 'ghs_minted_token', expiresAt: NOW + ONE_HOUR_MS });
  });

  it('classifies a non-2xx as github_status and never reads the body', async () => {
    const { privateKeyPem } = await keyFixture();
    const marker = 'github-error-body-marker-e3f1';
    for (const status of [401, 403, 500]) {
      const response = new Response(JSON.stringify({ message: marker }), { status });
      const jsonSpy = vi.spyOn(response, 'json');
      const textSpy = vi.spyOn(response, 'text');
      const { fetchImpl } = captureFetch(() => response);
      const client = await createClient(fetchImpl);

      const err = await client
        .createInstallationToken({ appId: '123', installationId: '456', privateKeyPem })
        .catch((caught: unknown) => caught);

      expect(err).toBeInstanceOf(GitHubAppError);
      expect((err as GitHubAppError).code).toBe('github_status');
      expect((err as GitHubAppError).status).toBe(status);
      expect((err as Error).message).not.toContain(marker);
      expect(jsonSpy).not.toHaveBeenCalled();
      expect(textSpy).not.toHaveBeenCalled();
    }
  });

  it('refuses an unusable body: invalid JSON, no token, an expired or short-lived token', async () => {
    const { privateKeyPem } = await keyFixture();
    const bodies = [
      () => new Response('not-json', { status: 200 }),
      () =>
        new Response(JSON.stringify({ expires_at: new Date(NOW + ONE_HOUR_MS).toISOString() }), {
          status: 200,
        }),
      () => new Response(tokenBody(NOW - 1000), { status: 200 }),
      () => new Response(tokenBody(NOW + 120_000), { status: 200 }),
    ];
    for (const body of bodies) {
      const { fetchImpl } = captureFetch(body);
      const client = await createClient(fetchImpl);
      const err = await client
        .createInstallationToken({ appId: '123', installationId: '456', privateKeyPem })
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(GitHubAppError);
      expect((err as GitHubAppError).code).toBe('github_bad_response');
    }

    // A malformed key fails before any fetch, with the same fixed code.
    const { fetchImpl, calls } = captureFetch(() => {
      throw new Error('must not be called');
    });
    const client = await createClient(fetchImpl);
    const err = await client
      .createInstallationToken({
        appId: '123',
        installationId: '456',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n',
      })
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(GitHubAppError);
    expect((err as GitHubAppError).code).toBe('github_bad_response');
    expect((err as Error).message).not.toContain('not-a-key');
    expect(calls).toHaveLength(0);
  });

  it('classifies a thrown transport error and a timeout', async () => {
    const { privateKeyPem } = await keyFixture();

    const unreachable = await createClient(() => Promise.reject(new Error('connreset')));
    const unreachableErr = await unreachable
      .createInstallationToken({ appId: '123', installationId: '456', privateKeyPem })
      .catch((caught: unknown) => caught);
    expect((unreachableErr as GitHubAppError).code).toBe('github_unreachable');

    const timeout = await createClient(() => Promise.reject(new DOMException('', 'TimeoutError')));
    const timeoutErr = await timeout
      .createInstallationToken({ appId: '123', installationId: '456', privateKeyPem })
      .catch((caught: unknown) => caught);
    expect((timeoutErr as GitHubAppError).code).toBe('github_timeout');
  });

  it('never puts the token, the JWT or the key into an error', async () => {
    const { privateKeyPem } = await keyFixture();
    const sentinel = 'ghs-error-sentinel-91c2';
    // A 200 whose shape is unusable: the token is in the body but the
    // expiry is not a date, so the error is raised AFTER the token is seen.
    const { fetchImpl, calls } = captureFetch(
      () => new Response(JSON.stringify({ token: sentinel, expires_at: 'nope' }), { status: 200 }),
    );
    const client = await createClient(fetchImpl);
    const err = (await client
      .createInstallationToken({ appId: '123', installationId: '456', privateKeyPem })
      .catch((caught: unknown) => caught)) as Error;

    const headers = calls[0]?.init.headers as Record<string, string>;
    const jwt = (headers.authorization ?? '').replace(/^Bearer /, '');
    const everything = `${String(err)} ${err.stack ?? ''}`;
    expect(everything).not.toContain(sentinel);
    expect(everything).not.toContain(jwt);
    expect(everything).not.toContain('BEGIN PRIVATE KEY');
  });
});
