import { createHash } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { AuthConfig } from './config.js';

export type OidcErrorCode = 'discovery_failed' | 'token_exchange_failed' | 'id_token_invalid';

// A hung/slow IdP must not pin a request indefinitely (undici's default
// body timeout is 300 s) — bound discovery and the token exchange.
const FETCH_TIMEOUT_MS = 10_000;

export class OidcError extends Error {
  readonly code: OidcErrorCode;
  constructor(code: OidcErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'OidcError';
  }
}

export interface IdentityClaims {
  sub: string;
  username: string;
  email?: string;
  groups: string[];
  /** Whether the ID token carried a `groups` claim at all (true even if
   * it was present but empty/malformed and so filtered to []). false
   * means the claim was absent — distinct from "present but empty" so
   * the caller can tell "no groups" from "the Keycloak mapper isn't
   * writing groups to the ID token" (boundary review #74). */
  groupsClaimPresent: boolean;
  exp: number;
}

export interface OidcClient {
  authorizationUrl(p: {
    state: string;
    codeChallenge: string;
    nonce: string;
    redirectUri: string;
  }): Promise<string>;
  exchangeCode(p: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<{ idToken: string }>;
  verifyIdToken(idToken: string, expectedNonce: string): Promise<IdentityClaims>;
  endSessionUrl(postLogoutRedirectUri: string): Promise<string | undefined>;
}

interface DiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export function createOidcClient(cfg: AuthConfig, deps?: { fetch?: typeof fetch }): OidcClient {
  const fetchImpl = deps?.fetch ?? fetch;
  let discoveryPromise: Promise<DiscoveryDocument> | undefined;
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

  async function discover(): Promise<DiscoveryDocument> {
    if (discoveryPromise === undefined) {
      discoveryPromise = (async () => {
        let res: Response;
        try {
          res = await fetchImpl(`${cfg.issuer}/.well-known/openid-configuration`, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
        } catch (err) {
          throw new OidcError('discovery_failed', `discovery request failed: ${String(err)}`);
        }
        if (!res.ok) {
          throw new OidcError('discovery_failed', `discovery returned status ${res.status}`);
        }
        let doc: DiscoveryDocument;
        try {
          doc = (await res.json()) as DiscoveryDocument;
        } catch {
          throw new OidcError('discovery_failed', 'discovery response is not valid JSON');
        }
        if (doc.issuer !== cfg.issuer) {
          throw new OidcError(
            'discovery_failed',
            'discovery issuer does not match configured issuer',
          );
        }
        if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
          throw new OidcError(
            'discovery_failed',
            'discovery document is missing a required endpoint',
          );
        }
        return doc;
      })();
      discoveryPromise.catch(() => {
        discoveryPromise = undefined;
      });
    }
    return discoveryPromise;
  }

  async function getJwks(jwksUri: string): Promise<ReturnType<typeof createRemoteJWKSet>> {
    if (jwks === undefined) {
      jwks = createRemoteJWKSet(
        new URL(jwksUri),
        deps?.fetch ? { [customFetch]: deps.fetch } : undefined,
      );
    }
    return jwks;
  }

  return {
    async authorizationUrl(p): Promise<string> {
      const doc = await discover();
      const url = new URL(doc.authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid profile email');
      url.searchParams.set('client_id', cfg.clientId);
      url.searchParams.set('redirect_uri', p.redirectUri);
      url.searchParams.set('state', p.state);
      url.searchParams.set('nonce', p.nonce);
      url.searchParams.set('code_challenge', p.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    },

    async exchangeCode(p): Promise<{ idToken: string }> {
      const doc = await discover();
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.codeVerifier,
      });
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
      };
      if (cfg.clientSecret !== undefined) {
        // RFC 6749 §2.3.1: application/x-www-form-urlencoded-encode each
        // value BEFORE base64 — a reserved character (':' itself cannot
        // appear unescaped in either part) in the id/secret would
        // otherwise be sent as a literal byte inside the Basic credential.
        const user = encodeURIComponent(cfg.clientId).replace(/%20/g, '+');
        const pass = encodeURIComponent(cfg.clientSecret).replace(/%20/g, '+');
        headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      } else {
        body.set('client_id', cfg.clientId);
      }
      let res: Response;
      try {
        res = await fetchImpl(doc.token_endpoint, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        throw new OidcError('token_exchange_failed', 'token exchange request failed');
      }
      if (!res.ok) {
        throw new OidcError('token_exchange_failed', 'token exchange returned a non-2xx status');
      }
      let json: { id_token?: unknown };
      try {
        json = (await res.json()) as { id_token?: unknown };
      } catch {
        throw new OidcError('token_exchange_failed', 'token exchange response is not valid JSON');
      }
      if (typeof json.id_token !== 'string' || json.id_token.length === 0) {
        throw new OidcError('token_exchange_failed', 'token exchange response is missing id_token');
      }
      return { idToken: json.id_token };
    },

    async verifyIdToken(idToken, expectedNonce): Promise<IdentityClaims> {
      const doc = await discover();
      const keySet = await getJwks(doc.jwks_uri);
      let payload: Record<string, unknown>;
      try {
        const result = await jwtVerify(idToken, keySet, {
          issuer: cfg.issuer,
          audience: cfg.clientId,
          algorithms: ['RS256'],
          clockTolerance: 30,
          requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
        });
        payload = result.payload;
      } catch {
        throw new OidcError('id_token_invalid', 'id token failed verification');
      }
      if (payload.nonce !== expectedNonce) {
        throw new OidcError('id_token_invalid', 'id token nonce does not match');
      }
      const aud = payload.aud;
      if (Array.isArray(aud) && aud.length > 1 && payload.azp !== cfg.clientId) {
        throw new OidcError('id_token_invalid', 'id token azp does not match client id');
      }
      const sub = payload.sub;
      if (typeof sub !== 'string') {
        throw new OidcError('id_token_invalid', 'id token is missing sub');
      }
      const exp = payload.exp;
      if (typeof exp !== 'number') {
        throw new OidcError('id_token_invalid', 'id token is missing exp');
      }
      const groupsClaimPresent = payload.groups !== undefined;
      const groups = Array.isArray(payload.groups)
        ? payload.groups.filter((g): g is string => typeof g === 'string')
        : [];
      const preferredUsername = payload.preferred_username;
      const username =
        typeof preferredUsername === 'string' && preferredUsername.length > 0
          ? preferredUsername
          : sub;
      const claims: IdentityClaims = { sub, username, groups, groupsClaimPresent, exp };
      const email = payload.email;
      if (typeof email === 'string') {
        claims.email = email;
      }
      return claims;
    },

    async endSessionUrl(postLogoutRedirectUri): Promise<string | undefined> {
      let doc: DiscoveryDocument;
      try {
        doc = await discover();
      } catch {
        return undefined;
      }
      if (doc.end_session_endpoint === undefined) {
        return undefined;
      }
      const url = new URL(doc.end_session_endpoint);
      url.searchParams.set('client_id', cfg.clientId);
      url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
      return url.toString();
    },
  };
}

export function sha256CodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}
