// #230 (M19-b) — the translating proxy's own env loader. Deliberately not
// `config.ts`: that module drags the console catalog and static-dir
// resolution into a process that has no DB, no gateway and no SPA. The
// only shared piece is the channel-1 base-URL pattern
// (`MAAS_BASE_URL_PATTERN`), so the proxy's upstream and the two MaaS keys
// can never disagree about what a valid base URL is.
//
// Fail-loud by construction: every message names the KEY, never the value
// (invariant 3 — a value can be a credential-bearing URL in an operator's
// overlay).

import { readFileSync } from 'node:fs';

import { MAAS_BASE_URL_PATTERN } from '../launch/inference-env.js';

/** #388 — the counts hand-off: both keys set or both unset (D2). The secret
 *  is the mounted file's CONTENT, never logged; the URL is the console's
 *  internal ingest endpoint. */
export interface MaasProxyUsageConfig {
  url: string; // USAGE_INGEST_URL: http(s), no query/fragment
  secret: string; // USAGE_INGEST_SECRET_PATH's CONTENT (never logged)
  flushIntervalMs: number; // USAGE_FLUSH_INTERVAL_MS, default 15000, 1000..600000
}

export interface MaasProxyConfig {
  upstreamBaseUrl: string; // validated, ends '/v1', no query/fragment
  port: number; // 1..65535, default 8080
  bodyLimitBytes: number; // 1024..67108864, default 16777216
  upstreamHeaderTimeoutMs: number; // 1000..600000, default 120000
  maxInflight: number; // 1..256, default 32 — the concurrent-request bound
  requestTimeoutMs: number; // 1000..600000, default 120000 — whole-request deadline
  usageIngest?: MaasProxyUsageConfig; // #388 — absent = no flusher (the off state)
}

const PORT_DEFAULT = 8080;
const BODY_LIMIT_DEFAULT = 16_777_216;
const BODY_LIMIT_MIN = 1024;
const BODY_LIMIT_MAX = 67_108_864;
const UPSTREAM_TIMEOUT_DEFAULT = 120_000;
const UPSTREAM_TIMEOUT_MIN = 1000;
const UPSTREAM_TIMEOUT_MAX = 600_000;
const MAX_INFLIGHT_DEFAULT = 32;
const MAX_INFLIGHT_MIN = 1;
const MAX_INFLIGHT_MAX = 256;
const REQUEST_TIMEOUT_DEFAULT = 120_000;
const REQUEST_TIMEOUT_MIN = 1000;
const REQUEST_TIMEOUT_MAX = 600_000;
// #388 — the flusher's cadence (compiled default; not a chart key).
const USAGE_FLUSH_INTERVAL_DEFAULT = 15_000;
const USAGE_FLUSH_INTERVAL_MIN = 1000;
const USAGE_FLUSH_INTERVAL_MAX = 600_000;

// A plain decimal integer; the range check narrows it to the accepted
// window (the `loadNetworkPolicyPushBudgetMs` pattern in config.ts).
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

/** #388 — both keys or neither (a lone setting is a deploy error, never a
 *  silent half-feature); the URL is validated and the secret is read from
 *  the mounted file. Every message names the KEY (and the secret's PATH),
 *  never a value. */
function loadUsageIngest(
  env: Record<string, string | undefined>,
): MaasProxyUsageConfig | undefined {
  const url = env.USAGE_INGEST_URL;
  const secretPath = env.USAGE_INGEST_SECRET_PATH;
  const hasUrl = url !== undefined && url.trim().length > 0;
  const hasSecret = secretPath !== undefined && secretPath.trim().length > 0;
  if (!hasUrl && !hasSecret) {
    return undefined;
  }
  if (hasUrl !== hasSecret) {
    throw new Error(
      'USAGE_INGEST_URL and USAGE_INGEST_SECRET_PATH must be set together (both or neither)',
    );
  }
  const endpoint = url as string;
  const path = secretPath as string;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error('USAGE_INGEST_URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('USAGE_INGEST_URL must be an http(s) URL');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error('USAGE_INGEST_URL must not carry a query or fragment');
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(
      `USAGE_INGEST_SECRET_PATH file ${path} is not readable: ${(err as Error).message}`,
    );
  }
  const secret = content.trim();
  if (secret.length === 0) {
    throw new Error(`USAGE_INGEST_SECRET_PATH file ${path} is empty`);
  }
  return {
    url: endpoint,
    secret,
    flushIntervalMs: boundedIntEnv(
      env,
      'USAGE_FLUSH_INTERVAL_MS',
      USAGE_FLUSH_INTERVAL_DEFAULT,
      USAGE_FLUSH_INTERVAL_MIN,
      USAGE_FLUSH_INTERVAL_MAX,
    ),
  };
}

export function loadMaasProxyConfig(env: Record<string, string | undefined>): MaasProxyConfig {
  const upstreamBaseUrl = env.UPSTREAM_BASE_URL;
  if (upstreamBaseUrl === undefined || upstreamBaseUrl === '') {
    throw new Error(
      'UPSTREAM_BASE_URL is required (the fixed MaaS Anthropic base, https, ending /v1)',
    );
  }
  if (!MAAS_BASE_URL_PATTERN.test(upstreamBaseUrl)) {
    throw new Error('UPSTREAM_BASE_URL is not a valid MaaS base URL (https, no query, ending /v1)');
  }

  const portRaw = env.PORT ?? String(PORT_DEFAULT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('PORT is not a valid port number');
  }

  const usageIngest = loadUsageIngest(env);

  return {
    upstreamBaseUrl,
    port,
    bodyLimitBytes: boundedIntEnv(
      env,
      'MAAS_PROXY_MAX_BODY_BYTES',
      BODY_LIMIT_DEFAULT,
      BODY_LIMIT_MIN,
      BODY_LIMIT_MAX,
    ),
    upstreamHeaderTimeoutMs: boundedIntEnv(
      env,
      'MAAS_PROXY_UPSTREAM_TIMEOUT_MS',
      UPSTREAM_TIMEOUT_DEFAULT,
      UPSTREAM_TIMEOUT_MIN,
      UPSTREAM_TIMEOUT_MAX,
    ),
    // Review round 2 (availability): the whole-request receive deadline.
    // The in-flight counter alone lets N stalled uploads hold every slot
    // forever; Node closes a request whose headers and body have not fully
    // arrived within this deadline, and the abort releases its slot.
    requestTimeoutMs: boundedIntEnv(
      env,
      'MAAS_PROXY_REQUEST_TIMEOUT_MS',
      REQUEST_TIMEOUT_DEFAULT,
      REQUEST_TIMEOUT_MIN,
      REQUEST_TIMEOUT_MAX,
    ),
    // #230 review A: the public Route's concurrency bound. It is a
    // configuration value, not a general rate limiter: `maxInflight ×
    // bodyLimitBytes` is the worst-case buffered request bytes.
    maxInflight: boundedIntEnv(
      env,
      'MAAS_PROXY_MAX_INFLIGHT',
      MAX_INFLIGHT_DEFAULT,
      MAX_INFLIGHT_MIN,
      MAX_INFLIGHT_MAX,
    ),
    ...(usageIngest === undefined ? {} : { usageIngest }),
  };
}
