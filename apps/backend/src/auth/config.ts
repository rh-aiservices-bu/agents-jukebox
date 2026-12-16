import { isFullGroupPath } from '@agents-jukebox/shared';
import { positiveIntEnv } from '../config.js';
import { readSecretFile } from '../db/connection.js';

export interface AuthConfig {
  issuer: string; // AUTH_ISSUER, no trailing slash
  clientId: string; // AUTH_CLIENT_ID
  clientSecret?: string; // from AUTH_CLIENT_SECRET_PATH — confidential client when set
  adminGroup: string; // AUTH_ADMIN_GROUP — full Keycloak group path (/...)
  sessionSecret: string; // from AUTH_SESSION_SECRET_PATH — never logged
  sessionHours: number; // AUTH_SESSION_HOURS, default 8, range 1..24
  publicUrl: string; // AUTH_PUBLIC_URL, origin only, no trailing slash
  publicOrigin: string; // new URL(publicUrl).origin
  secureCookies: boolean; // publicUrl is https:
  // #364 — delegated bearer authentication (M25). Both set or both unset; a
  // lone setting is a startup error. Set together = the bearer path is on.
  delegatedAudience?: string; // AUTH_DELEGATED_AUDIENCE — the ONE token audience
  delegatedClients?: readonly string[]; // AUTH_DELEGATED_CLIENTS — azp allow-list
  // #380 — the public Record Store address the SPA links "New agent" to.
  // Non-secret operator configuration; absent = no link.
  recordStoreUrl?: string;
  // #627 — the groups whose members may use the console, as full Keycloak
  // group paths (exact match, like adminGroup). Absent = everyone the realm
  // authenticates (the pre-#627 behaviour). Administrators are always allowed.
  allowedGroups?: readonly string[]; // AUTH_ALLOWED_GROUPS, comma-separated
  // #390 — the Telegram channel service credential: the token the bot sends
  // as `Authorization: Jukebox-Channel …`. Material read from
  // TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH at boot (never logged); absent = the
  // scheme is not recognized. At least 43 characters (base64 of 32 bytes).
  channelServiceToken?: string;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`required environment variable ${name} is missing or empty`);
  }
  return value.trim();
}

function parseIssuer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('AUTH_ISSUER is not a valid URL');
  }
  if (url.protocol === 'https:') {
    // ok
  } else if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) {
    // ok — local dev / tests only
  } else {
    throw new Error('AUTH_ISSUER must use https:, or http: on a loopback host');
  }
  return url.toString().replace(/\/+$/, '');
}

function parsePublicUrl(raw: string): {
  publicUrl: string;
  publicOrigin: string;
  secureCookies: boolean;
} {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('AUTH_PUBLIC_URL is not a valid URL');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('AUTH_PUBLIC_URL must be an origin, with no path');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('AUTH_PUBLIC_URL must be an origin, with no query or fragment');
  }
  if (url.protocol === 'https:') {
    // ok
  } else if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) {
    // ok — local dev / tests only
  } else {
    throw new Error('AUTH_PUBLIC_URL must use https:, or http: on a loopback host');
  }
  return {
    publicUrl: url.origin,
    publicOrigin: url.origin,
    secureCookies: url.protocol === 'https:',
  };
}

/** #380 — the Record Store address is a public navigation target, never a
 *  secret (invariant 3). Absolute https (http only on loopback), no
 *  credentials, query or fragment; a subpath is allowed. Errors name only
 *  the variable and the rule — never the value. */
function parseRecordStoreUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('RECORD_STORE_URL is not a valid URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('RECORD_STORE_URL must not carry credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('RECORD_STORE_URL must not carry a query or fragment');
  }
  if (url.protocol === 'https:') {
    // ok
  } else if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) {
    // ok — local dev / tests only
  } else {
    throw new Error('RECORD_STORE_URL must use https:, or http: on a loopback host');
  }
  return url.toString().replace(/\/+$/, '');
}

/** #364 — the delegated bearer pair. Both set (the bearer path is on) or
 *  both empty (off, every Authorization header ignored as before); one
 *  alone is a boot error like the other AUTH_* consistency checks. */
function parseDelegatedConfig(
  env: Record<string, string | undefined>,
): { audience: string; clients: string[] } | undefined {
  const audience = (env.AUTH_DELEGATED_AUDIENCE ?? '').trim();
  const rawClients = (env.AUTH_DELEGATED_CLIENTS ?? '').trim();
  if (audience.length > 0 !== rawClients.length > 0) {
    throw new Error(
      'AUTH_DELEGATED_AUDIENCE and AUTH_DELEGATED_CLIENTS must be set together or both omitted',
    );
  }
  if (audience.length === 0) {
    return undefined;
  }
  const clients = [
    ...new Set(
      rawClients
        .split(',')
        .map((client) => client.trim())
        .filter((client) => client.length > 0),
    ),
  ];
  if (clients.length === 0) {
    throw new Error('AUTH_DELEGATED_CLIENTS must name at least one client id');
  }
  return { audience, clients };
}

/** #627 — AUTH_ALLOWED_GROUPS: comma-separated full group paths. Absent or
 *  exactly empty = the setting is off. A value that names no group (commas or
 *  whitespace only), or a malformed path, is a boot error (never silently
 *  "everyone"); messages never echo it. */
function parseAllowedGroups(env: Record<string, string | undefined>): string[] | undefined {
  const raw = env.AUTH_ALLOWED_GROUPS ?? '';
  if (raw.length === 0) {
    return undefined;
  }
  const groups = [
    ...new Set(
      raw
        .split(',')
        .map((group) => group.trim())
        .filter((group) => group.length > 0),
    ),
  ];
  if (groups.length === 0) {
    throw new Error('AUTH_ALLOWED_GROUPS must name at least one full Keycloak group path');
  }
  if (!groups.every((group) => isFullGroupPath(group))) {
    throw new Error(
      'AUTH_ALLOWED_GROUPS must list full Keycloak group paths beginning with "/", separated by commas (e.g. /agents-jukebox-users)',
    );
  }
  return groups;
}

export function loadAuthConfig(env: Record<string, string | undefined>): AuthConfig {
  const issuer = parseIssuer(requiredEnv(env, 'AUTH_ISSUER'));
  const clientId = requiredEnv(env, 'AUTH_CLIENT_ID');
  const adminGroup = requiredEnv(env, 'AUTH_ADMIN_GROUP');
  if (!isFullGroupPath(adminGroup)) {
    throw new Error(
      'AUTH_ADMIN_GROUP must be a full Keycloak group path beginning with "/" (e.g. /agents-jukebox-admins)',
    );
  }

  let clientSecret: string | undefined;
  if (env.AUTH_CLIENT_SECRET_PATH?.trim()) {
    clientSecret = readSecretFile(env, 'AUTH_CLIENT_SECRET_PATH');
  }

  requiredEnv(env, 'AUTH_SESSION_SECRET_PATH');
  const sessionSecret = readSecretFile(env, 'AUTH_SESSION_SECRET_PATH');
  if (sessionSecret.length < 32) {
    throw new Error('AUTH_SESSION_SECRET_PATH must contain at least 32 characters');
  }

  // #390 — the Telegram channel service credential. Present only when the
  // chart enables the channel (the console Deployment's env gate), so an
  // install that never enables it keeps today's behavior: the
  // `Jukebox-Channel` scheme is not recognized and every request without a
  // cookie answers 401.
  let channelServiceToken: string | undefined;
  if (env.TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH?.trim()) {
    channelServiceToken = readSecretFile(env, 'TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH');
    if (channelServiceToken.length < 43) {
      throw new Error(
        'TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH must contain at least 43 characters (32 random bytes in base64)',
      );
    }
  }

  const sessionHours = positiveIntEnv(env, 'AUTH_SESSION_HOURS', 8);
  if (sessionHours > 24) {
    throw new Error('AUTH_SESSION_HOURS value must be between 1 and 24');
  }

  const { publicUrl, publicOrigin, secureCookies } = parsePublicUrl(
    requiredEnv(env, 'AUTH_PUBLIC_URL'),
  );
  const delegated = parseDelegatedConfig(env);
  const allowedGroups = parseAllowedGroups(env);
  const recordStoreRaw = (env.RECORD_STORE_URL ?? '').trim();

  const config: AuthConfig = {
    issuer,
    clientId,
    adminGroup,
    sessionSecret,
    sessionHours,
    publicUrl,
    publicOrigin,
    secureCookies,
  };
  if (clientSecret !== undefined) {
    config.clientSecret = clientSecret;
  }
  if (channelServiceToken !== undefined) {
    config.channelServiceToken = channelServiceToken;
  }
  if (delegated !== undefined) {
    config.delegatedAudience = delegated.audience;
    config.delegatedClients = delegated.clients;
  }
  if (allowedGroups !== undefined) {
    config.allowedGroups = allowedGroups;
  }
  if (recordStoreRaw.length > 0) {
    config.recordStoreUrl = parseRecordStoreUrl(recordStoreRaw);
  }
  return config;
}
