import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  AUTH_ERROR_QUERY_PARAM,
  type AuthErrorCode,
  type AuthInfoResponse,
  type CurrentUserResponse,
  type LogoutResponse,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { sha256CodeChallenge } from './oidc.js';
import type { AuthDeps } from './plugin.js';
import {
  HOST_STATE_COOKIE,
  MAX_SESSION_TOKEN_BYTES,
  mayUseConsole,
  rolesOf,
  STATE_COOKIE,
  STATE_TTL_SECONDS,
  sessionCookieName,
  stateCookieName,
} from './session.js';

function redirectToError(
  reply: { redirect: (url: string) => unknown },
  publicUrl: string,
  code: AuthErrorCode,
): unknown {
  return reply.redirect(`${publicUrl}/?${AUTH_ERROR_QUERY_PARAM}=${code}`);
}

/** Constant-time string compare for the CSRF state cookie and the internal
 *  usage ingest's bearer. Only the length differs observably; the bytes are
 *  compared by `timingSafeEqual`. */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps): void {
  const { config, oidc, stores } = deps;

  app.get(
    '/api/auth/info',
    async (): Promise<AuthInfoResponse> => ({
      mode: 'oauth',
      oauthLoginUrl: '/api/auth/login',
      // #380 — public, non-secret chart config; absent (no key) = off, so a
      // release that predates the setting behaves exactly as before.
      ...(config.recordStoreUrl !== undefined ? { recordStoreUrl: config.recordStoreUrl } : {}),
    }),
  );

  app.get('/api/auth/login', async (request, reply) => {
    void stores.deleteExpiredOAuthStates().catch((err) => {
      request.log.warn({ err }, 'failed to delete expired oauth states');
    });
    // #101 — secondary net for a deployment whose minting stopped; the actual
    // bound is the purge inside every ticket issue.
    void stores.deleteExpiredTermTickets().catch((err) => {
      request.log.warn({ err }, 'failed to delete expired term tickets');
    });

    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeChallenge = sha256CodeChallenge(codeVerifier);
    const redirectUri = `${config.publicUrl}/api/auth/callback`;

    try {
      await stores.saveOAuthState({ state, codeVerifier, nonce, ttlSeconds: STATE_TTL_SECONDS });
    } catch (err) {
      // A store failure here is a database problem, not an IdP problem —
      // keep the two causes distinguishable in both the log and the
      // redirect code (conformance review C3/quality L5).
      request.log.error({ err }, 'failed to save oauth state');
      return redirectToError(reply, config.publicUrl, 'login_failed');
    }

    let authorizationUrl: string;
    try {
      authorizationUrl = await oidc.authorizationUrl({ state, codeChallenge, nonce, redirectUri });
    } catch (err) {
      request.log.warn({ err }, 'oidc discovery failed on login');
      return redirectToError(reply, config.publicUrl, 'idp_unavailable');
    }

    // #634 — __Host- cookies require Path=/ (browsers reject __Host- with any
    // other path); plain http keeps the narrower callback path.
    reply.setCookie(stateCookieName(config.secureCookies), state, {
      httpOnly: true,
      secure: config.secureCookies,
      sameSite: 'lax',
      path: config.secureCookies ? '/' : '/api/auth/callback',
      maxAge: STATE_TTL_SECONDS,
    });
    return reply.redirect(authorizationUrl);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/api/auth/callback',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            state: { type: 'string' },
            error: { type: 'string' },
          },
        },
      },
      // #105 — a repeated query parameter (?code=a&code=b, same for state/
      // error) fails `type: 'string'` inside Fastify, before the handler.
      // Answer the unified body instead of Fastify's default serialization;
      // a malformed request is not a login outcome, so no redirect and no
      // cookie clearing. `invalid_callback` is already in AUTH_ERROR_CODES
      // (packages/shared/src/auth.ts:34-42) — no new code.
      errorHandler: (err, request, reply) => {
        if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
          reply.code(400).send({
            error: {
              code: 'invalid_callback',
              message: 'callback query parameters must be single-valued',
            },
          });
          return;
        }
        request.log.error({ err }, 'auth callback failed');
        reply.code(500).send({ error: { code: 'internal', message: 'internal error' } });
      },
    },
    async (request, reply) => {
      const clearStateCookie = (): void => {
        const name = stateCookieName(config.secureCookies);
        const path = config.secureCookies ? '/' : '/api/auth/callback';
        reply.clearCookie(name, { path, secure: config.secureCookies });
      };
      const fail = (code: AuthErrorCode): unknown => {
        clearStateCookie();
        return redirectToError(reply, config.publicUrl, code);
      };

      const { code, state, error } = request.query;
      if (error !== undefined) {
        return fail('provider_error');
      }
      if (code === undefined || state === undefined) {
        return fail('invalid_callback');
      }

      // #634 — accept either cookie name on read so a rolling deploy (old
      // cookie, new code or vice versa) does not lock the user out; the
      // next successful sign-in overwrites with the correct name.
      const cookieState =
        request.cookies[stateCookieName(config.secureCookies)] ??
        request.cookies[STATE_COOKIE] ??
        request.cookies[HOST_STATE_COOKIE];
      if (cookieState === undefined || !timingSafeStringEqual(cookieState, state)) {
        // Do NOT consume on mismatch — the real state (if any) remains
        // single-use for a legitimate retry.
        return fail('state_mismatch');
      }

      let consumed: { codeVerifier: string; nonce: string; live: boolean } | undefined;
      try {
        consumed = await stores.consumeOAuthState(state);
      } catch (err) {
        request.log.error({ err }, 'failed to consume oauth state');
        return fail('login_failed');
      }
      if (consumed === undefined) {
        return fail('state_mismatch');
      }
      if (!consumed.live) {
        return fail('state_expired');
      }

      const redirectUri = `${config.publicUrl}/api/auth/callback`;
      let idToken: string;
      try {
        const exchanged = await oidc.exchangeCode({
          code,
          codeVerifier: consumed.codeVerifier,
          redirectUri,
        });
        idToken = exchanged.idToken;
      } catch (err) {
        request.log.warn({ code: (err as { code?: string }).code }, 'oidc token exchange failed');
        return fail('login_failed');
      }

      let claims: Awaited<ReturnType<typeof oidc.verifyIdToken>>;
      try {
        claims = await oidc.verifyIdToken(idToken, consumed.nonce);
      } catch (err) {
        request.log.warn(
          { code: (err as { code?: string }).code },
          'oidc id token verification failed',
        );
        return fail('login_failed');
      }

      if (!claims.groupsClaimPresent) {
        // Claim NAME only — never claim values or the token itself
        // (invariant 3). A missing claim means the Keycloak client's
        // groups mapper isn't writing to the ID token (see
        // docs/architecture/keycloak-configuration.md); roles stay
        // empty rather than failing the login.
        request.log.warn(
          'id token carries no groups claim — check the console client groups mapper "Add to ID token" and "Full group path"',
        );
      }

      // #196 — the lock-step detector: a realm still on the old mapper
      // (full.path=false) sends leaf names, which never match a full-path
      // admin group or group share. Count only — never the values or the
      // token (invariant 3).
      const shortNamedGroups = claims.groups.filter((g) => !g.startsWith('/')).length;
      if (shortNamedGroups > 0) {
        request.log.warn(
          { shortNamedGroups },
          'id token groups carry short names — enable "Full group path" on the console client groups mapper',
        );
      }

      // #627 — refused before any users row or session is written. Count and
      // code only: never a group name, the username or the sub.
      if (!mayUseConsole(claims.groups, config)) {
        request.log.warn(
          { code: 'group_required', groupCount: claims.groups.length },
          'sign-in refused: the account is in no allowed group',
        );
        // #632 — the browser's older session (possibly of the same person, from
        // before they left the group) must not outlive the refusal. Same
        // attributes as sign-out (POST /api/auth/logout below).
        reply.clearCookie(sessionCookieName(config.secureCookies), {
          path: '/',
          secure: config.secureCookies,
        });
        return fail('group_required');
      }

      try {
        await stores.upsertUser({
          sub: claims.sub,
          username: claims.username,
          email: claims.email,
          groups: claims.groups,
        });
      } catch (err) {
        request.log.error({ err }, 'failed to upsert user');
        return fail('login_failed');
      }

      const sessionClaims = {
        sub: claims.sub,
        username: claims.username,
        email: claims.email,
        groups: claims.groups,
      };
      const token = app.jwt.sign(sessionClaims);
      if (Buffer.byteLength(token) > MAX_SESSION_TOKEN_BYTES) {
        return fail('session_too_large');
      }

      reply.setCookie(sessionCookieName(config.secureCookies), token, {
        httpOnly: true,
        secure: config.secureCookies,
        sameSite: 'lax',
        path: '/',
        maxAge: config.sessionHours * 3600,
      });
      clearStateCookie();
      return reply.redirect(`${config.publicUrl}/`);
    },
  );

  app.get(
    '/api/auth/me',
    // Redundant with the global gate (every /api/* route already runs
    // app.authenticate via the onRequest hook) — kept as explicit
    // defense-in-depth on the one route whose whole job is "who am I",
    // not a sign the gate is being bypassed. Do not "fix" the gate to
    // remove this; it is intentional (quality review L6).
    // #113 — the decorator gained an optional navigation-redirect argument,
    // so a two-argument wrapper keeps it assignable as a plain hook handler.
    { preHandler: (request, reply) => app.authenticate(request, reply) },
    async (request): Promise<CurrentUserResponse> => {
      const user = request.user;
      const response: CurrentUserResponse = {
        sub: user.sub,
        username: user.username,
        groups: user.groups,
        roles: rolesOf(user, config),
        authMode: 'oauth',
        expiresAt: new Date(user.exp * 1000).toISOString(),
      };
      if (user.email !== undefined) {
        response.email = user.email;
      }
      return response;
    },
  );

  app.post('/api/auth/logout', async (_request, reply): Promise<LogoutResponse> => {
    reply.clearCookie(sessionCookieName(config.secureCookies), {
      path: '/',
      secure: config.secureCookies,
    });
    const endSessionUrl = await oidc.endSessionUrl(`${config.publicUrl}/`);
    const response: LogoutResponse = { status: 'success' };
    if (endSessionUrl !== undefined) {
      response.endSessionUrl = endSessionUrl;
    }
    return response;
  });
}
