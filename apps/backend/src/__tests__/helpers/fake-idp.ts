import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sha256CodeChallenge } from '../../auth/oidc.js';

export interface FakeIdpOverrides {
  claims?: Record<string, unknown>;
  tokenStatus?: number;
  wrongKey?: boolean;
  alg?: 'RS256' | 'HS256' | 'none';
  omitNonce?: boolean;
  expiresInSeconds?: number; // default 300; negative issues an already-expired token
}

export interface FakeIdp {
  issuer: string;
  fetch: typeof fetch;
  /** Parses the 302 Location from /api/auth/login, records nonce + challenge, returns an authorization code. */
  authorize(location: string): Promise<string>;
  /** #364 — mints an access token with the RS256 key/kid the JWKS endpoint
   *  serves. `iss`, `iat` and `exp` are defaulted (`exp` from
   *  `expiresInSeconds`, negative = already expired); `claims` override
   *  them. `wrongKey` signs with a foreign key. */
  signAccessToken(
    claims: Record<string, unknown>,
    opts?: { expiresInSeconds?: number; wrongKey?: boolean },
  ): Promise<string>;
  overrides: FakeIdpOverrides;
  discoveryDown: boolean;
}

interface PendingAuth {
  codeChallenge: string;
  nonce: string;
  redirectUri: string;
}

export async function createFakeIdp(opts: {
  issuer: string;
  clientId: string;
  /** Set to exercise the confidential-client path: the token endpoint
   * then REQUIRES an `Authorization: Basic base64(clientId:clientSecret)`
   * header instead of a `client_id` body param (M2). */
  clientSecret?: string;
}): Promise<FakeIdp> {
  const { issuer, clientId, clientSecret } = opts;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const { privateKey: foreignPrivateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'fake-idp-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  const pendingByCode = new Map<string, PendingAuth>();
  let codeCounter = 0;

  const state: FakeIdp = {
    issuer,
    overrides: {},
    discoveryDown: false,
    async authorize(location: string): Promise<string> {
      const url = new URL(location);
      const codeChallenge = url.searchParams.get('code_challenge') ?? '';
      const nonce = url.searchParams.get('nonce') ?? '';
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const code = `code-${codeCounter++}`;
      pendingByCode.set(code, { codeChallenge, nonce, redirectUri });
      return code;
    },
    async signAccessToken(claims, opts): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: issuer,
        iat: now,
        exp: now + (opts?.expiresInSeconds ?? 300),
        ...claims,
      };
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'RS256', kid: 'fake-idp-key' })
        .sign(opts?.wrongKey === true ? foreignPrivateKey : privateKey);
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.endsWith('/.well-known/openid-configuration')) {
        if (state.discoveryDown) {
          return new Response('down', { status: 503 });
        }
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          jwks_uri: `${issuer}/protocol/openid-connect/certs`,
          end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
        });
      }

      if (url.endsWith('/protocol/openid-connect/certs')) {
        return Response.json({ keys: [jwk] });
      }

      if (url.endsWith('/protocol/openid-connect/token')) {
        if (state.overrides.tokenStatus !== undefined) {
          return new Response('error', { status: state.overrides.tokenStatus });
        }
        const bodyText =
          init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? '');
        const params = new URLSearchParams(bodyText);
        const code = params.get('code') ?? '';
        const pending = pendingByCode.get(code);
        if (pending === undefined) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        // Single-use, mirroring a real token endpoint: a code cannot be
        // exchanged twice, so the verifier/redirect_uri/client checks below
        // can never pass twice for the same pending auth either.
        pendingByCode.delete(code);

        // --- PKCE verifier (M2): the body's code_verifier must hash (S256)
        // to the code_challenge recorded when the authorization URL was
        // built — never just "a verifier was present".
        const codeVerifier = params.get('code_verifier') ?? '';
        if (sha256CodeChallenge(codeVerifier) !== pending.codeChallenge) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }

        // --- redirect_uri equality (M2): must match the value used to
        // mint the authorization request.
        const redirectUri = params.get('redirect_uri') ?? '';
        if (redirectUri !== pending.redirectUri) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }

        // --- client authentication (M2): a confidential client (fake IdP
        // configured with a clientSecret) must authenticate with HTTP
        // Basic; a public client must send client_id in the body. Only
        // one or the other is accepted, matching createOidcClient's
        // either/or behaviour (oidc.ts:128-132).
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const authHeader = headers.authorization ?? headers.Authorization;
        if (clientSecret !== undefined) {
          // RFC 6749 §2.3.1: the id and secret are application/x-www-form-
          // urlencoded, THEN base64-encoded into the Basic header — mirror
          // oidc.ts's encoding so a secret with reserved characters
          // (`+`, `/`, `=`, `%`, `:`, ...) round-trips the same way a real
          // IdP (e.g. Keycloak) decodes it.
          let decoded: { user: string; pass: string } | undefined;
          if (authHeader?.startsWith('Basic ') === true) {
            const raw = Buffer.from(authHeader.slice('Basic '.length), 'base64').toString('utf8');
            const sep = raw.indexOf(':');
            if (sep !== -1) {
              decoded = {
                user: decodeURIComponent(raw.slice(0, sep).replace(/\+/g, '%20')),
                pass: decodeURIComponent(raw.slice(sep + 1).replace(/\+/g, '%20')),
              };
            }
          }
          if (decoded === undefined || decoded.user !== clientId || decoded.pass !== clientSecret) {
            return new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 });
          }
        } else if (params.get('client_id') !== clientId) {
          return new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 });
        }

        const claims: Record<string, unknown> = {
          sub: 'user-sub',
          preferred_username: 'alice',
          email: 'alice@example.com',
          groups: [],
          nonce: state.overrides.omitNonce ? undefined : pending.nonce,
          ...state.overrides.claims,
        };
        for (const key of Object.keys(claims)) {
          if (claims[key] === undefined) delete claims[key];
        }

        const alg = state.overrides.alg ?? 'RS256';
        const signingKey = state.overrides.wrongKey ? foreignPrivateKey : privateKey;
        const expiresIn = state.overrides.expiresInSeconds ?? 300;
        const now = Math.floor(Date.now() / 1000);
        const fullClaims = {
          iss: issuer,
          aud: clientId,
          iat: now,
          exp: now + expiresIn,
          ...claims,
        };
        let idToken: string;
        if (alg === 'none') {
          const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
          const payload = Buffer.from(JSON.stringify(fullClaims)).toString('base64url');
          idToken = `${header}.${payload}.`;
        } else if (alg === 'HS256') {
          idToken = await new SignJWT(fullClaims)
            .setProtectedHeader({ alg: 'HS256' })
            .sign(new TextEncoder().encode('fake-hs256-secret-at-least-32-bytes!'));
        } else {
          idToken = await new SignJWT(fullClaims)
            .setProtectedHeader({ alg: 'RS256', kid: 'fake-idp-key' })
            .sign(signingKey);
        }

        return Response.json({ id_token: idToken, access_token: 'unused', token_type: 'Bearer' });
      }

      throw new Error(`fake idp: unhandled fetch ${url}`);
    }) as typeof fetch,
  };

  return state;
}
