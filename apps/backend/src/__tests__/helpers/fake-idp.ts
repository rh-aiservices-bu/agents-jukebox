import { exportJWK, generateKeyPair, SignJWT } from 'jose';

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
  overrides: FakeIdpOverrides;
  discoveryDown: boolean;
}

interface PendingAuth {
  codeChallenge: string;
  nonce: string;
}

export async function createFakeIdp(opts: { issuer: string; clientId: string }): Promise<FakeIdp> {
  const { issuer, clientId } = opts;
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
      const code = `code-${codeCounter++}`;
      pendingByCode.set(code, { codeChallenge, nonce });
      return code;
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
          return new Response('invalid_grant', { status: 400 });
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

export async function signWithForeignKey(): Promise<void> {
  // retained for naming parity with the blueprint's test plan; exercised via FakeIdpOverrides.wrongKey.
}
