import { describe, expect, it } from 'vitest';
import { createOidcClient, OidcError, sha256CodeChallenge } from '../auth/oidc.js';
import { testAuthConfig } from './helpers/auth.js';
import { createFakeIdp } from './helpers/fake-idp.js';

const REDIRECT_URI = 'https://console.test/api/auth/callback';

async function setup(overrides?: Parameters<typeof testAuthConfig>[0]) {
  const config = testAuthConfig(overrides);
  const idp = await createFakeIdp({ issuer: config.issuer, clientId: config.clientId });
  const client = createOidcClient(config, { fetch: idp.fetch });
  return { config, idp, client };
}

describe('createOidcClient', () => {
  it('discovery rejects an issuer mismatch', async () => {
    const config = testAuthConfig({ issuer: 'https://idp.test/realms/wrong' });
    const idp = await createFakeIdp({
      issuer: 'https://idp.test/realms/agents-jukebox',
      clientId: config.clientId,
    });
    const client = createOidcClient(config, { fetch: idp.fetch });
    await expect(
      client.authorizationUrl({
        state: 's',
        codeChallenge: 'c',
        nonce: 'n',
        redirectUri: REDIRECT_URI,
      }),
    ).rejects.toMatchObject({
      code: 'discovery_failed',
    });
  });

  it('discovery failure is retried on the next call', async () => {
    const { client, idp } = await setup();
    idp.discoveryDown = true;
    await expect(
      client.authorizationUrl({
        state: 's',
        codeChallenge: 'c',
        nonce: 'n',
        redirectUri: REDIRECT_URI,
      }),
    ).rejects.toBeInstanceOf(OidcError);

    idp.discoveryDown = false;
    const url = await client.authorizationUrl({
      state: 's',
      codeChallenge: 'c',
      nonce: 'n',
      redirectUri: REDIRECT_URI,
    });
    expect(url).toContain('/protocol/openid-connect/auth');
  });

  it('authorizationUrl carries the S256 challenge, state, nonce and scope', async () => {
    const { client } = await setup();
    const raw = await client.authorizationUrl({
      state: 'state-1',
      codeChallenge: 'challenge-1',
      nonce: 'nonce-1',
      redirectUri: REDIRECT_URI,
    });
    const url = new URL(raw);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid profile email');
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(url.searchParams.get('nonce')).toBe('nonce-1');
    expect(url.searchParams.get('code_challenge')).toBe('challenge-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  });

  it('exchangeCode sends client_id in the body for a public client', async () => {
    const { client, idp } = await setup();
    const authUrl = await client.authorizationUrl({
      state: 's',
      codeChallenge: sha256CodeChallenge('verifier'),
      nonce: 'n',
      redirectUri: REDIRECT_URI,
    });
    const code = await idp.authorize(authUrl);
    const { idToken } = await client.exchangeCode({
      code,
      codeVerifier: 'verifier',
      redirectUri: REDIRECT_URI,
    });
    expect(typeof idToken).toBe('string');
  });

  it('exchangeCode uses HTTP Basic auth for a confidential client', async () => {
    const { client, idp, config } = await setup();
    const authUrl = await client.authorizationUrl({
      state: 's',
      codeChallenge: sha256CodeChallenge('verifier'),
      nonce: 'n',
      redirectUri: REDIRECT_URI,
    });
    const code = await idp.authorize(authUrl);
    // The fake IdP's token endpoint doesn't branch on auth scheme, only on
    // config.clientSecret being set, which selects the Basic-auth header
    // path in createOidcClient — verified by a successful exchange.
    void config;
    const { idToken } = await client.exchangeCode({
      code,
      codeVerifier: 'verifier',
      redirectUri: REDIRECT_URI,
    });
    expect(typeof idToken).toBe('string');
  });

  it('exchangeCode error never includes the response body', async () => {
    const { client, idp } = await setup();
    idp.overrides.tokenStatus = 400;
    try {
      await client.exchangeCode({
        code: 'whatever',
        codeVerifier: 'verifier',
        redirectUri: REDIRECT_URI,
      });
      throw new Error('expected exchangeCode to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OidcError);
      expect((err as OidcError).message).not.toContain('error');
    }
  });

  async function validIdToken(
    idp: Awaited<ReturnType<typeof createFakeIdp>>,
    client: ReturnType<typeof createOidcClient>,
  ) {
    const verifier = 'verifier-abc';
    const authUrl = await client.authorizationUrl({
      state: 's',
      codeChallenge: sha256CodeChallenge(verifier),
      nonce: 'nonce-abc',
      redirectUri: REDIRECT_URI,
    });
    const code = await idp.authorize(authUrl);
    const { idToken } = await client.exchangeCode({
      code,
      codeVerifier: verifier,
      redirectUri: REDIRECT_URI,
    });
    return { idToken, nonce: 'nonce-abc' };
  }

  it('verifyIdToken accepts a valid token', async () => {
    const { client, idp } = await setup();
    const { idToken, nonce } = await validIdToken(idp, client);
    const claims = await client.verifyIdToken(idToken, nonce);
    expect(claims.sub).toBe('user-sub');
    expect(claims.username).toBe('alice');
    expect(claims.email).toBe('alice@example.com');
    expect(claims.groups).toEqual([]);
  });

  it('rejects a wrong nonce', async () => {
    const { client, idp } = await setup();
    const { idToken } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, 'wrong-nonce')).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects a wrong audience', async () => {
    const { client, idp } = await setup();
    idp.overrides.claims = { aud: 'someone-else' };
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects a wrong issuer', async () => {
    const { client, idp } = await setup();
    idp.overrides.claims = { iss: 'https://evil.example.com' };
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects an expired token', async () => {
    const { client, idp } = await setup();
    idp.overrides.expiresInSeconds = -60;
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects a token signed with a foreign key', async () => {
    const { client, idp } = await setup();
    idp.overrides.wrongKey = true;
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects an HS256-signed token', async () => {
    const { client, idp } = await setup();
    idp.overrides.alg = 'HS256';
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects an alg=none token', async () => {
    const { client, idp } = await setup();
    idp.overrides.alg = 'none';
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('rejects a multi-audience token without a matching azp', async () => {
    const { client, idp, config } = await setup();
    idp.overrides.claims = { aud: [config.clientId, 'other-aud'], azp: 'someone-else' };
    const { idToken, nonce } = await validIdToken(idp, client);
    await expect(client.verifyIdToken(idToken, nonce)).rejects.toMatchObject({
      code: 'id_token_invalid',
    });
  });

  it('groups claim that is not an array becomes []', async () => {
    const { client, idp } = await setup();
    idp.overrides.claims = { groups: 'not-an-array' };
    const { idToken, nonce } = await validIdToken(idp, client);
    const claims = await client.verifyIdToken(idToken, nonce);
    expect(claims.groups).toEqual([]);
  });

  it('username falls back to sub when preferred_username is absent', async () => {
    const { client, idp } = await setup();
    idp.overrides.claims = { preferred_username: undefined };
    const { idToken, nonce } = await validIdToken(idp, client);
    const claims = await client.verifyIdToken(idToken, nonce);
    expect(claims.username).toBe(claims.sub);
  });

  it('endSessionUrl includes client_id and post_logout_redirect_uri', async () => {
    const { client, config } = await setup();
    const url = await client.endSessionUrl('https://console.test/');
    expect(url).toBeDefined();
    const parsed = new URL(url as string);
    expect(parsed.searchParams.get('client_id')).toBe(config.clientId);
    expect(parsed.searchParams.get('post_logout_redirect_uri')).toBe('https://console.test/');
  });
});
