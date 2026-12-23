// #389 (M29 28.4) — the GitHub App token service's own env loader. A second
// entrypoint's loader, deliberately not `config.ts` (`maas-proxy/config.ts`
// precedent): the token service has no DB, no SPA and no console catalog.
// The one shared piece is `PROVIDER_PATTERN` (both processes already load
// `config.ts` through the gateway facade's `db/connection.ts` import, so
// reusing the pattern cannot widen this process's module graph).
//
// Fail-loud by construction: every message names the KEY / index / field /
// path, never a value or a file's content (invariant 3 — a pasted value in
// the wrong key must not reach an operator's log).

import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AGENT_ENV_NAME_PATTERN } from '@agents-jukebox/shared';

import { PROVIDER_PATTERN } from '../config.js';
import type { GatewayConnectionConfig } from '../gateway/client.js';

/** One GitHub App installation registered with the service. */
export interface GitHubAppConnection {
  name: string; // ^[a-z][a-z0-9-]{0,30}$; also the default key stem
  appId: string; // ^[1-9][0-9]{0,19}$ (int64 kept as a string)
  installationId: string; // same
  provider: string; // PROVIDER_PATTERN; the OpenShell instance name
  keyFile: string; // bare file name inside the key dir, default `<name>.pem`
  credentialKeys: string[]; // 1..4 unique env-var names, default ['GIT_TOKEN']
  /** #637 — `false` = the connection is registry-only for the per-agent path
   *  (no installation-wide mint/renew); the pod still loads the key because
   *  the per-agent path needs it. Default true: one token per installation
   *  under `provider`, exactly as #389 shipped. */
  renew: boolean;
}

export interface TokenServiceConfig {
  gateway: GatewayConnectionConfig;
  apiBaseUrl: string; // GITHUB_API_BASE_URL, default https://api.github.com
  port: number; // PORT, default 8090
  profile: string; // TOKEN_SERVICE_PROVIDER_PROFILE, default github-https
  pollMs: number; // TOKEN_SERVICE_POLL_MS, default 60000, 1000..600000
  /** TOKEN_SERVICE_RENEW_BEFORE_MS, default 1200000, 60000..3540000 and at
   *  least 2× `pollMs`: a shorter lead can pass the renewal point between
   *  two polls and renew only at (or after) expiry. */
  renewBeforeMs: number;
  mintTimeoutMs: number; // TOKEN_SERVICE_MINT_TIMEOUT_MS, default 10000, 1000..60000
  connections: readonly GitHubAppConnection[]; // 0..16, unique name + provider (#637: 0 allowed when consoleUrl is set)
  /** name → PEM content, read once at boot from GITHUB_APP_KEY_DIR. */
  privateKeys: ReadonlyMap<string, string>;
  /** #637 — the per-agent path's console base URL (the in-cluster Service by
   *  default; the chart derives it). `undefined` = a pre-#637 / test config
   *  without the per-agent path; `''` = the token-service boots and skips
   *  the per-agent loop (the connection path still renews). */
  consoleUrl?: string;
  /** #637/S26-Q3 — documented alternative: one dual-host profile that mints
   *  one token on both legs. Empty/undefined = the configured `profile`. */
  dualHostProfile?: string;
  /** #637 — the audience the console verifies for the delegated bearer path
   *  (AUTH_DELEGATED_AUDIENCE on the console). The chart renders both from
   *  one values key. */
  consoleAudience?: string;
  /** #637 — the delegated bearer's Keycloak client id (the same client the
   *  gateway connection uses; its Secret is the one this pod already mounts).
   *  Defaults to the gateway OIDC client id when unset. */
  consoleClientId?: string;
  /** #637 — the Keycloak scope whose audience mapper emits the delegated
   *  API audience (default `agents-jukebox-api-audience`). */
  consoleTokenScope?: string;
  /** #637 — the mounted file PATH of the client secret (the same file the
   *  gateway connection reads). Defaults to the gateway OIDC secret path. */
  consoleClientSecretPath?: string;
}

export const TOKEN_SERVICE_CONNECTIONS_MAX = 16;
export const TOKEN_SERVICE_CREDENTIAL_KEYS_MAX = 4;
export const TOKEN_SERVICE_KEY_FILE_DEFAULT_SUFFIX = '.pem';

const CONNECTIONS_ENV = 'GITHUB_APP_CONNECTIONS';
const KEY_DIR_ENV = 'GITHUB_APP_KEY_DIR';
const KEY_DIR_DEFAULT = '/etc/agents-jukebox-github-apps';

const API_BASE_URL_DEFAULT = 'https://api.github.com';
const PORT_DEFAULT = 8090;
const PROFILE_DEFAULT = 'github-https';
const POLL_MS_DEFAULT = 60_000;
const POLL_MS_MIN = 1000;
const POLL_MS_MAX = 600_000;
const RENEW_BEFORE_MS_DEFAULT = 1_200_000;
const RENEW_BEFORE_MS_MIN = 60_000;
// Installation tokens live one hour; renewing at (or after) that instant
// would always race GitHub's own expiry, so the accepted window stays below
// it (the blueprint's strict bound).
const RENEW_BEFORE_MS_MAX = 3_540_000;
const MINT_TIMEOUT_MS_DEFAULT = 10_000;
const MINT_TIMEOUT_MS_MIN = 1000;
const MINT_TIMEOUT_MS_MAX = 60_000;

// The console's `positiveIntEnv` accepts any positive integer; a gRPC
// deadline beyond int32 milliseconds (24+ days) is meaningless, so the
// local bounded helper's ceiling is the int32 max.
const RPC_TIMEOUT_MAX = 2_147_483_647;

const CONNECTION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;
const DECIMAL_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
// A bare file name joined to the mount directory: no separator, no `.`/`..`
// (the first character must be alphanumeric), no traversal.
const KEY_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CREDENTIAL_KEY_MAX_LENGTH = 128;

const CONNECTION_FIELDS = new Set([
  'name',
  'appId',
  'installationId',
  'provider',
  'keyFile',
  'credentialKeys',
  'renew',
]);
const REQUIRED_CONNECTION_FIELDS = ['name', 'appId', 'installationId', 'provider'] as const;

// A plain decimal integer; the range check narrows it to the accepted
// window (the `maas-proxy/config.ts` `boundedIntEnv` shape).
const PLAIN_INT_PATTERN = /^[0-9]+$/;

function boundedIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!PLAIN_INT_PATTERN.test(raw) || value < min || value > max) {
    // Key and accepted window only: the raw value can be a credential a
    // misconfigured operator pasted into the wrong key (invariant 3).
    throw new Error(`${key} is not an integer between ${min} and ${max}`);
  }
  return value;
}

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`required environment variable ${name} is missing or empty`);
  }
  return value;
}

function readPemFile(env: Record<string, string | undefined>, name: string): Buffer | undefined {
  const path = env[name];
  if (path === undefined || path.trim().length === 0) {
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    // The path is safe to name; the parser's message is not included (it
    // can echo file-system detail).
    throw new Error(`${name} file ${path} is not readable`);
  }
  if (content.trim().length === 0) {
    throw new Error(`${name} file ${path} is empty`);
  }
  return Buffer.from(content);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses `GITHUB_APP_CONNECTIONS`: a JSON array of 1..16 plain objects with
 *  exactly the documented keys. The parse error's own message is never
 *  surfaced — V8 quotes the input, which can contain a pasted key. */
function loadConnections(env: Record<string, string | undefined>): GitHubAppConnection[] {
  const raw = env[CONNECTIONS_ENV];
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      `${CONNECTIONS_ENV} is required (a JSON array of 0-${TOKEN_SERVICE_CONNECTIONS_MAX} connections; an empty array is legal only with TOKEN_SERVICE_CONSOLE_URL set)`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${CONNECTIONS_ENV} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${CONNECTIONS_ENV} must be a JSON array`);
  }
  if (parsed.length > TOKEN_SERVICE_CONNECTIONS_MAX) {
    throw new Error(
      `${CONNECTIONS_ENV} must contain at most ${TOKEN_SERVICE_CONNECTIONS_MAX} connections (got ${parsed.length})`,
    );
  }

  const connections: GitHubAppConnection[] = [];
  const names = new Set<string>();
  const providers = new Set<string>();

  for (let index = 0; index < parsed.length; index += 1) {
    const entry: unknown = parsed[index];
    const at = `${CONNECTIONS_ENV}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`${at} must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!CONNECTION_FIELDS.has(key)) {
        throw new Error(`${at} has an unknown key '${key}'`);
      }
    }
    for (const field of REQUIRED_CONNECTION_FIELDS) {
      const value = entry[field];
      if (value === undefined || (typeof value === 'string' && value.trim().length === 0)) {
        throw new Error(`${at}.${field} is required`);
      }
      if (typeof value !== 'string') {
        throw new Error(`${at}.${field} must be a string`);
      }
    }

    const name = entry.name as string;
    if (!CONNECTION_NAME_PATTERN.test(name)) {
      throw new Error(`${at}.name is not a valid connection name (^[a-z][a-z0-9-]{0,30}$)`);
    }
    const appId = entry.appId as string;
    if (!DECIMAL_ID_PATTERN.test(appId)) {
      throw new Error(`${at}.appId is not a decimal id string (^[1-9][0-9]{0,19}$)`);
    }
    const installationId = entry.installationId as string;
    if (!DECIMAL_ID_PATTERN.test(installationId)) {
      throw new Error(`${at}.installationId is not a decimal id string (^[1-9][0-9]{0,19}$)`);
    }
    const provider = entry.provider as string;
    if (!PROVIDER_PATTERN.test(provider)) {
      throw new Error(`${at}.provider is not a valid provider name`);
    }

    let keyFile = `${name}${TOKEN_SERVICE_KEY_FILE_DEFAULT_SUFFIX}`;
    if (entry.keyFile !== undefined) {
      if (typeof entry.keyFile !== 'string') {
        throw new Error(`${at}.keyFile must be a string`);
      }
      if (!KEY_FILE_PATTERN.test(entry.keyFile)) {
        throw new Error(
          `${at}.keyFile is not a bare file name (^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$)`,
        );
      }
      keyFile = entry.keyFile;
    }

    let credentialKeys: string[] = ['GIT_TOKEN'];
    if (entry.credentialKeys !== undefined) {
      const keys = entry.credentialKeys;
      if (!Array.isArray(keys) || keys.length === 0) {
        throw new Error(
          `${at}.credentialKeys must be an array of 1-${TOKEN_SERVICE_CREDENTIAL_KEYS_MAX} env-var names`,
        );
      }
      if (keys.length > TOKEN_SERVICE_CREDENTIAL_KEYS_MAX) {
        throw new Error(
          `${at}.credentialKeys must contain at most ${TOKEN_SERVICE_CREDENTIAL_KEYS_MAX} env-var names`,
        );
      }
      const seen = new Set<string>();
      for (const key of keys) {
        if (
          typeof key !== 'string' ||
          key.length > CREDENTIAL_KEY_MAX_LENGTH ||
          !AGENT_ENV_NAME_PATTERN.test(key)
        ) {
          throw new Error(`${at}.credentialKeys has an invalid env-var name`);
        }
        if (seen.has(key)) {
          throw new Error(`${at}.credentialKeys has a duplicate entry`);
        }
        seen.add(key);
      }
      credentialKeys = keys as string[];
    }

    if (names.has(name)) {
      throw new Error(`${at}.name duplicates another connection`);
    }
    if (providers.has(provider)) {
      throw new Error(`${at}.provider duplicates another connection`);
    }
    names.add(name);
    providers.add(provider);

    let renew = true;
    if (entry.renew !== undefined) {
      if (typeof entry.renew !== 'boolean') {
        throw new Error(`${at}.renew must be a boolean`);
      }
      renew = entry.renew;
    }
    connections.push({ name, appId, installationId, provider, keyFile, credentialKeys, renew });
  }
  return connections;
}

/** Reads each connection's App key once at boot. The key is the ONE
 *  `privateKeys` map's value and never a log field; the messages name the
 *  connection and the path only. */
function loadPrivateKeys(
  env: Record<string, string | undefined>,
  connections: readonly GitHubAppConnection[],
): ReadonlyMap<string, string> {
  const dirRaw = env[KEY_DIR_ENV];
  const dir = dirRaw === undefined || dirRaw.trim().length === 0 ? KEY_DIR_DEFAULT : dirRaw;
  const keys = new Map<string, string>();
  for (const connection of connections) {
    const path = join(dir, connection.keyFile);
    let pem: string;
    try {
      pem = readFileSync(path, 'utf8');
    } catch {
      throw new Error(`connection '${connection.name}': key file ${path} is not readable`);
    }
    if (pem.trim().length === 0) {
      throw new Error(`connection '${connection.name}': key file ${path} is empty`);
    }
    try {
      createPrivateKey({ key: pem });
    } catch {
      throw new Error(
        `connection '${connection.name}': key file ${path} is not a valid private key`,
      );
    }
    keys.set(connection.name, pem);
  }
  return keys;
}

function loadApiBaseUrl(env: Record<string, string | undefined>): string {
  const raw = env.GITHUB_API_BASE_URL;
  const value = raw === undefined || raw.trim().length === 0 ? API_BASE_URL_DEFAULT : raw;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('GITHUB_API_BASE_URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('GITHUB_API_BASE_URL must use https://');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error('GITHUB_API_BASE_URL must not carry a query or fragment');
  }
  // The original string is kept (no URL normalization): a GHES base such as
  // `https://ghe.example/api/v3` must survive string concatenation intact.
  return value;
}

function loadGatewayConfig(env: Record<string, string | undefined>): GatewayConnectionConfig {
  const gateway = requiredEnv(env, 'OPENSHELL_GATEWAY');
  let gatewayUrl: URL;
  try {
    gatewayUrl = new URL(gateway);
  } catch {
    throw new Error('OPENSHELL_GATEWAY is not a valid URL');
  }
  if (gatewayUrl.protocol !== 'https:') {
    throw new Error('OPENSHELL_GATEWAY must use https:// (the gateway has no plaintext listener)');
  }
  const clientCert = readPemFile(env, 'OPENSHELL_CLIENT_CERT');
  const clientKey = readPemFile(env, 'OPENSHELL_CLIENT_KEY');
  if (clientCert === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_CERT is missing or empty');
  }
  if (clientKey === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_KEY is missing or empty');
  }
  // The console's triple guard (`config.ts:956-965`): a partial OIDC set is
  // a deploy error, never a silent mTLS-only downgrade.
  const oidcSet = [env.OIDC_ISSUER, env.OIDC_CLIENT_ID, env.OIDC_CLIENT_SECRET_PATH].filter(
    (v) => v !== undefined && v.trim().length > 0,
  ).length;
  if (oidcSet > 0 && oidcSet < 3) {
    throw new Error(
      `OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET_PATH must be set together (got ${oidcSet} of 3)`,
    );
  }
  const workspace = env.OPENSHELL_WORKSPACE;
  const caCert = readPemFile(env, 'OPENSHELL_CA_CERT');
  return {
    gateway,
    clientCert,
    clientKey,
    ...(caCert === undefined ? {} : { caCert }),
    workspace: workspace === undefined || workspace === '' ? 'default' : workspace,
    rpcTimeoutMs: boundedIntEnv(env, 'GATEWAY_RPC_TIMEOUT_MS', 15_000, 1, RPC_TIMEOUT_MAX),
    rpcCreateTimeoutMs: boundedIntEnv(
      env,
      'GATEWAY_RPC_CREATE_TIMEOUT_MS',
      30_000,
      1,
      RPC_TIMEOUT_MAX,
    ),
    ...(env.OIDC_ISSUER === undefined ? {} : { oidcIssuer: env.OIDC_ISSUER }),
    ...(env.OIDC_CLIENT_ID === undefined ? {} : { oidcClientId: env.OIDC_CLIENT_ID }),
    ...(env.OIDC_CLIENT_SECRET_PATH === undefined
      ? {}
      : { oidcClientSecretPath: env.OIDC_CLIENT_SECRET_PATH }),
    ...(env.OIDC_AUDIENCE === undefined ? {} : { oidcAudience: env.OIDC_AUDIENCE }),
  };
}

export function loadTokenServiceConfig(
  env: Record<string, string | undefined>,
): TokenServiceConfig {
  const connections = loadConnections(env);
  const privateKeys = loadPrivateKeys(env, connections);
  const profileRaw = env.TOKEN_SERVICE_PROVIDER_PROFILE;
  const profile =
    profileRaw === undefined || profileRaw.trim().length === 0 ? PROFILE_DEFAULT : profileRaw;
  if (!PROVIDER_PATTERN.test(profile)) {
    throw new Error('TOKEN_SERVICE_PROVIDER_PROFILE is not a valid provider name');
  }
  const pollMs = boundedIntEnv(
    env,
    'TOKEN_SERVICE_POLL_MS',
    POLL_MS_DEFAULT,
    POLL_MS_MIN,
    POLL_MS_MAX,
  );
  const renewBeforeMs = boundedIntEnv(
    env,
    'TOKEN_SERVICE_RENEW_BEFORE_MS',
    RENEW_BEFORE_MS_DEFAULT,
    RENEW_BEFORE_MS_MIN,
    RENEW_BEFORE_MS_MAX,
  );
  // A lead shorter than two poll intervals can be stepped over: the token
  // passes the renewal point between two passes and the next one finds it
  // already at (or past) expiry. Both values are bounded plain integers by
  // `boundedIntEnv`, so naming the keys (never the values) is the whole
  // message. The 60 s floor is `RENEW_BEFORE_MS_MIN` above.
  if (renewBeforeMs < 2 * pollMs) {
    throw new Error(
      'TOKEN_SERVICE_RENEW_BEFORE_MS must be at least twice TOKEN_SERVICE_POLL_MS ' +
        '(a shorter lead can pass the renewal point between polls and renew only at expiry)',
    );
  }
  const dualHostProfile = env.TOKEN_SERVICE_DUAL_HOST_PROFILE?.trim();
  if (
    dualHostProfile !== undefined &&
    dualHostProfile !== '' &&
    !PROVIDER_PATTERN.test(dualHostProfile)
  ) {
    throw new Error('TOKEN_SERVICE_DUAL_HOST_PROFILE is not a valid provider profile id');
  }
  const consoleUrl = env.TOKEN_SERVICE_CONSOLE_URL?.trim();
  // #637 — zero connections means no App key anywhere: the connection loop
  // has nothing to mint/renew and the per-agent path (if configured) has no
  // registry to read. Refuse the boot, whichever way the operator meant it.
  if (connections.length === 0) {
    throw new Error(
      `${CONNECTIONS_ENV} must register at least one App (use "renew": false for a registry-only connection that feeds the per-agent path)`,
    );
  }
  if (connections.length > 0 && connections.every((c) => c.renew === false)) {
    // Legal: every connection is registry-only and the per-agent path is the
    // only thing minting. Require the per-agent path to be configured —
    // otherwise nothing renews anything, forever.
    if (consoleUrl === undefined || consoleUrl === '') {
      throw new Error(
        `${CONNECTIONS_ENV} lists only registry-only connections ("renew": false) — set TOKEN_SERVICE_CONSOLE_URL to enable the per-agent path, or mark at least one connection "renew": true`,
      );
    }
  }
  if (consoleUrl !== undefined && consoleUrl !== '') {
    let parsed: URL;
    try {
      parsed = new URL(consoleUrl);
    } catch {
      throw new Error('TOKEN_SERVICE_CONSOLE_URL is not a valid URL');
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      throw new Error('TOKEN_SERVICE_CONSOLE_URL must not carry a query or fragment');
    }
    if (parsed.pathname !== '' && parsed.pathname !== '/') {
      throw new Error('TOKEN_SERVICE_CONSOLE_URL must be the base URL (no path)');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('TOKEN_SERVICE_CONSOLE_URL must use http:// or https://');
    }
  }
  const consoleAudience = env.TOKEN_SERVICE_CONSOLE_AUDIENCE?.trim();
  // The per-agent path needs the audience the console verifies; a silent
  // empty audience would 401 every poll forever. Fail fast at boot instead.
  if (
    consoleUrl !== undefined &&
    consoleUrl !== '' &&
    (consoleAudience === undefined || consoleAudience === '')
  ) {
    throw new Error(
      'TOKEN_SERVICE_CONSOLE_AUDIENCE is required when TOKEN_SERVICE_CONSOLE_URL is set ' +
        '(the console verifies this audience on the delegated bearer; the chart renders both from console.auth.delegatedAudience)',
    );
  }
  const consoleClientId = env.TOKEN_SERVICE_OAUTH_CLIENT_ID?.trim();
  const consoleClientSecretPath = env.TOKEN_SERVICE_OAUTH_CLIENT_SECRET_PATH?.trim();
  const consoleTokenScope = env.TOKEN_SERVICE_CONSOLE_TOKEN_SCOPE?.trim();
  if ((consoleClientId === undefined) !== (consoleClientSecretPath === undefined)) {
    throw new Error(
      'TOKEN_SERVICE_OAUTH_CLIENT_ID and TOKEN_SERVICE_OAUTH_CLIENT_SECRET_PATH must be set together (or both omitted — the gateway OIDC pair is then reused)',
    );
  }
  return {
    gateway: loadGatewayConfig(env),
    apiBaseUrl: loadApiBaseUrl(env),
    port: boundedIntEnv(env, 'PORT', PORT_DEFAULT, 1, 65535),
    profile,
    pollMs,
    renewBeforeMs,
    mintTimeoutMs: boundedIntEnv(
      env,
      'TOKEN_SERVICE_MINT_TIMEOUT_MS',
      MINT_TIMEOUT_MS_DEFAULT,
      MINT_TIMEOUT_MS_MIN,
      MINT_TIMEOUT_MS_MAX,
    ),
    connections,
    privateKeys,
    ...(consoleUrl === undefined || consoleUrl === '' ? {} : { consoleUrl }),
    ...(dualHostProfile === undefined ? {} : { dualHostProfile }),
    ...(consoleAudience === undefined ? {} : { consoleAudience }),
    ...(consoleClientId === undefined ? {} : { consoleClientId }),
    ...(consoleClientSecretPath === undefined ? {} : { consoleClientSecretPath }),
    ...(consoleTokenScope === undefined || consoleTokenScope === '' ? {} : { consoleTokenScope }),
  };
}
