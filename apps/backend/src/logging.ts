import type { FastifyServerOptions } from 'fastify';

import { isAppRequest } from './apps/prefix.js';
import { createScrubHook } from './credentials/scrub.js';

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

export function resolveLogLevel(env: Record<string, string | undefined>): string {
  const raw = env.LOG_LEVEL?.trim();
  if (raw === undefined || raw === '') {
    return 'info';
  }
  if (!LOG_LEVELS.has(raw)) {
    throw new Error(
      `LOG_LEVEL value ${raw} is not one of fatal|error|warn|info|debug|trace|silent`,
    );
  }
  return raw;
}

export function buildLoggerOptions(
  level: string,
  stream?: NodeJS.WritableStream,
): FastifyServerOptions['logger'] {
  const options: NonNullable<FastifyServerOptions['logger']> = {
    level,
    // #87: every `request.log`/`app.log` record passes through the
    // credential scrubber — a string containing a registered credential
    // value is replaced whole with '[redacted-credential]' before pino
    // ever serializes it. Installed unconditionally next to the `redact`
    // block; the registry is empty until a relay request registers one.
    hooks: createScrubHook(),
    // `req.headers.*` paths are belt-and-braces only: the custom `req`
    // serializer below replaces the whole request object with
    // method/url/remoteAddress before pino ever sees it, so headers never
    // reach redaction in the normal request-log path. They still apply to
    // an ad-hoc `log.info({ headers }, ...)` call elsewhere, which is why
    // they are kept rather than dropped (quality review L4).
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        'headers.cookie',
        'headers.authorization',
        // #111 — belt-and-braces only: the network-request routes never
        // log the review token (same rationale as the kept `headers.*`
        // paths above — these apply to an ad-hoc log call elsewhere).
        'reviewToken',
        'review_token',
        '*.reviewToken',
        '*.review_token',
      ],
      censor: '[redacted]',
    },
    serializers: {
      // #113 (H2) — an app path's URL is caller- and agent-controlled text
      // (the proxied asset path and its query), so it is dropped from the
      // serialized request entirely. The `LogController` predicate already
      // suppresses the per-request lines for `/apps/*`; this is the
      // belt-and-braces half for any ad-hoc `log.info({ req })` call.
      req: (req: {
        method: string;
        url: string;
        routeOptions?: { url?: string } | undefined;
        socket?: { remoteAddress?: string };
      }) => ({
        method: req.method,
        ...(isAppRequest(req) ? {} : { url: req.url.split('?')[0] }),
        remoteAddress: req.socket?.remoteAddress,
      }),
    },
  };
  if (stream !== undefined) {
    options.stream = stream;
  }
  return options;
}
