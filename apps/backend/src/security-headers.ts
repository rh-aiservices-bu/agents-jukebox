import type { FastifyInstance } from 'fastify';

/**
 * #266 — the console's security headers, in ONE place: the CSP string, the
 * referrer policy, nosniff and the legacy anti-framing header. Every console
 * reply (API, SPA document, /assets streams, the unified 404) is produced by
 * Fastify, so a single app-wide onSend hook is enough — no dependency
 * (helmet) and no chart-side CSP (the Route cannot set response headers,
 * and HSTS is the only header the edge owns; see templates/route.yaml).
 *
 * The policy is written against the built SPA:
 *   - script-src 'self' — the Vite build emits one external module script
 *     and the app contains no inline script and no eval/new Function;
 *   - style-src 'self' 'unsafe-inline' — xterm 6 injects <style> elements at
 *     runtime and both xterm and PatternFly set inline style attributes. No
 *     nonce: the document is a static file, and a style nonce would make
 *     'unsafe-inline' ignored (CSP3), breaking the terminal;
 *   - connect-src 'self' — every API call is a same-origin fetch and the
 *     terminal socket is wss://<same-origin>/term/<id>;
 *   - img-src/font-src 'self' data: — the current build references only
 *     same-origin assets; data: is headroom for inline assets;
 *   - frame-ancestors 'none' + X-Frame-Options: DENY (legacy companion),
 *     base-uri 'none', form-action 'self', object-src/frame-src 'none'.
 *
 * No report-uri/report-to: there is no collector, and the browser row
 * (#266) reads violations from the devtools console instead.
 *
 * #113 (a harness web UI proxied under the console origin) must get its OWN
 * per-path policy when it lands — scope that surface separately instead of
 * adding its origins/needs to this console policy.
 */
export const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
} as const satisfies Record<string, string>;

/**
 * Installs the app-wide hook. MUST run on the root instance (createApp) before
 * any plugin/route registration; onSend is chosen over onRequest so it runs
 * last — a handler cannot drop a header it never set — and so it covers the
 * streams @fastify/static sends and the setNotFoundHandler replies.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.headers(SECURITY_HEADERS);
    return payload;
  });
}
