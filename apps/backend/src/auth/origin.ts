// The ONE same-origin rule for unsafe requests. Two surfaces ask it:
// `auth/plugin.ts`'s global gate (every `/api/*` unsafe method) and the raw
// upgrade dispatcher (`upgrade.ts`, every matched upgrade — `/term/` and
// `/apps/`). Keeping it here is what stops the two surfaces from drifting.
import type { IncomingMessage } from 'node:http';
import type { FastifyRequest } from 'fastify';

/**
 * Gate rule (unchanged since #74): a present `Origin` must equal the
 * configured public origin; with no `Origin`, a browser's
 * `Sec-Fetch-Site: same-origin` admits the write. Anything else is a 403
 * `origin_mismatch`.
 */
export function isSameOrigin(
  req: Pick<FastifyRequest, 'headers'>,
  publicOrigin: string | undefined,
): boolean {
  const origin = req.headers.origin;
  const secFetchSite = req.headers['sec-fetch-site'];
  return (
    (origin !== undefined && origin === publicOrigin) ||
    (origin === undefined && secFetchSite === 'same-origin')
  );
}

/**
 * Upgrade rule (the `/term` behaviour, now shared): a present and
 * mismatching `Origin` is refused; an absent `Origin` is allowed for
 * non-browser clients. Browsers are inconsistent about applying
 * `SameSite=Lax` to a cross-site `wss:` handshake, so this check — not the
 * cookie — is the CSRF defence on an upgrade.
 */
export function checkUpgradeOrigin(
  req: IncomingMessage,
  allowedOrigin: string | undefined,
): boolean {
  const origin = req.headers.origin;
  return origin === undefined || origin === allowedOrigin;
}
