import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HARNESS_NAMES,
  type Harness,
  type HarnessInterface,
  isOfferingSourcePath,
  normalizeAgentHost,
  normalizeOfferingRepository,
  SESSION_FILE_MAX_BYTES_CEILING,
} from '@agents-jukebox/shared';
import {
  DEFAULT_APPROVED_OFFERING_REGISTRIES,
  DEFAULT_OFFERING_CACHE_ENTRIES,
  DEFAULT_OFFERING_CACHE_MAX_BYTES,
  DEFAULT_OFFERING_FETCH_TIMEOUT_MS,
  DEFAULT_OFFERING_MAX_DOCUMENT_BYTES,
  DEFAULT_SKILL_BOUNDS,
  MAX_OFFERING_CACHE_ENTRIES,
  MAX_OFFERING_CACHE_MAX_BYTES,
  MAX_OFFERING_MAX_DOCUMENT_BYTES,
  MIN_OFFERING_CACHE_MAX_BYTES,
  MIN_OFFERING_MAX_DOCUMENT_BYTES,
  type OfferingDiscoveryConfig,
  type OfferingSourceConfig,
  type OfferingsConfig,
} from './offerings/types.js';
import {
  SESSION_FILES_MAX_BYTES_DEFAULT,
  SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
} from './sessions/files-limits.js';

/** #366 — an approved registry is a registry/repository prefix: `host[:port]`
 *  plus optional path segments (the shipped default names the console's own
 *  image project, not merely its host). */
export const OFFERING_REGISTRY_PATTERN = /^[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-z0-9._-]+)*$/;

// Provider names only, never values (invariant 3). Empty entries are
// rejected by the pattern; '' as a stored per-harness value means opt-out.
export const PROVIDER_PATTERN = /^[a-z0-9._-]{1,128}$/;

export interface BackendConfig {
  gateway: string; // OPENSHELL_GATEWAY, required, e.g. https://127.0.0.1:18080
  clientCert: Buffer; // OPENSHELL_CLIENT_CERT — PEM file PATH, read to Buffer
  clientKey: Buffer; // OPENSHELL_CLIENT_KEY — PEM file PATH, read to Buffer
  caCert?: Buffer; // OPENSHELL_CA_CERT — optional PEM file PATH
  oidcIssuer?: string; // OIDC_ISSUER — optional; presence (with clientId + secretPath) enables the gateway bearer credential
  oidcClientId?: string; // OIDC_CLIENT_ID — optional; non-secret identifier
  oidcClientSecretPath?: string; // OIDC_CLIENT_SECRET_PATH — optional; mounted-Secret file PATH, never the material (invariant 6)
  oidcAudience?: string; // OIDC_AUDIENCE — optional; the gateway's resource-server client name (ADR-007)
  workspace: string; // OPENSHELL_WORKSPACE, default 'default'
  sharedEnvConfigMap: string; // SHARED_ENV_CONFIGMAP, default 'agents-jukebox-shared-env' — ConfigMap NAME only, read by M3-c via the backend SA (ADR-006 channel 1)
  sharedEnvNamespace?: string; // SHARED_ENV_NAMESPACE, optional, no default — in-cluster consumer falls back to the SA namespace file; host-side operator flows set it explicitly
  harnessCatalog: Record<Harness, HarnessRuntimeConfig>; // D8 defaults (image/resources only, #80: templates removed)
  providers: Record<Harness, string>; // D6 defaults (DEFAULT_PROVIDERS); LAUNCH_PROVIDER_<HARNESS> env-overridable per harness; '' = attach none
  networkGlobalAllow: readonly string[]; // AGENT_NETWORK_GLOBAL_ALLOW — JSON array; ['*'] default = open ceiling
  // #192 — the admin-save live push's bounds (deploy-time only): how many
  // running agents one save pushes to, and the wall-clock budget for
  // STARTING new pushes.
  networkPolicyPushMaxAgents: number; // AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS, default 100, accepted 1-1000
  networkPolicyPushBudgetMs: number; // AGENT_NETWORK_POLICY_PUSH_BUDGET_MS, default 45000, accepted 1000-80000
  port: number; // PORT, default 3000
  staticDir: string; // STATIC_DIR, default DEFAULT_STATIC_DIR; a relative value resolves against cwd
  termMaxFrameBytes: number; // TERM_MAX_FRAME_BYTES, default 65536 — ws maxPayload + JSON-level frame bound
  termStdinWatermarkBytes: number; // TERM_STDIN_WATERMARK_BYTES, default 4194304 — supervisor's 4 MiB pending-stdin bound
  termIdleCloseMs: number; // TERM_IDLE_CLOSE_MS, default 55000 — peer-idle close under the supervisor's 60 s
  // #353 — the session channel's per-channel token bucket (frames/s; burst
  // 2x). Optional with the compiled default (the `appProxy` precedent) so
  // the many literal test `BackendConfig` objects stay unchanged.
  sessionChannelFrameRate?: number; // SESSION_CHANNEL_FRAME_RATE, default 100
  // #354 — how long the session host waits for a permission decision
  // (`JUKEBOX_PERMISSION_TIMEOUT_S`); #356 ships the chart value and the
  // sweeper. Optional with the compiled default (the `appProxy` precedent).
  sessionPermissionTimeoutS?: number; // SESSION_PERMISSION_TIMEOUT_S, default 300
  // #375 — how long the chat shows the waking state before reporting a wake
  // failure (SESSION_WAKE_TIMEOUT_S). Served in the message 202; the server
  // never expires the stored message. Optional with the compiled default
  // (the `sessionPermissionTimeoutS` precedent), so literal test configs
  // stay unchanged.
  sessionWakeTimeoutS?: number; // SESSION_WAKE_TIMEOUT_S, default 300
  // #379 — file transfer limits (SESSION_FILES_*): per file, per upload
  // request and per user per minute. Optional with the compiled defaults so
  // the literal test configs stay unchanged; a bound violation fails loud at
  // load (never clamped).
  sessionFilesMaxBytes?: number; // SESSION_FILES_MAX_BYTES, default 104857600
  sessionFilesMaxPerRequest?: number; // SESSION_FILES_MAX_PER_REQUEST, default 20
  sessionFilesRatePerMinute?: number; // SESSION_FILES_RATE_PER_MINUTE, default 60
  // #355 — open SSE stream bounds per agent and per non-admin user
  // (`SESSION_MAX_STREAMS_PER_AGENT` / `SESSION_MAX_STREAMS_PER_USER`).
  // Optional with the compiled defaults so literal test configs stay
  // unchanged; positiveIntEnv rejects 0/non-integers at boot.
  sessionMaxStreamsPerAgent?: number; // SESSION_MAX_STREAMS_PER_AGENT, default 3
  sessionMaxStreamsPerUser?: number; // SESSION_MAX_STREAMS_PER_USER, default 8
  // #607 — per-agent byte cap for stored session events (sum across all
  // sessions of one agent); `0` = no cap (the credentialMaxPerAgent pattern).
  // Optional with the compiled defaults (the sessionMaxStreamsPer* precedent)
  // so literal test BackendConfig objects stay unchanged.
  sessionEventLimitBytes?: number;
  // #362 — how long conversation content is kept after the session's last
  // activity (SESSION_RETENTION_DAYS); 0 = keep everything. Required:
  // `loadConfig` always computes it from the compiled default, and the
  // sweep's pool floor is validated against it at load time. Deliberately
  // NOT positiveIntEnv (which rejects 0).
  sessionRetentionDays: number;
  // #201 — the presence poll interval; `0` = presence polling off.
  presencePollMs: number; // PRESENCE_POLL_MS, default 5000
  // #181 — per-call deadlines for every console→gateway RPC (reads/lists
  // and the start/stop/delete admission legs vs create/import/update).
  rpcTimeoutMs: number; // GATEWAY_RPC_TIMEOUT_MS, default 15000
  rpcCreateTimeoutMs: number; // GATEWAY_RPC_CREATE_TIMEOUT_MS, default 30000
  // #182 — the /api/ready DB leg's self-bound timeout. Must stay below the
  // chart's readiness probe timeoutSeconds (5s).
  readyDbTimeoutMs: number; // READY_DB_TIMEOUT_MS, default 2000
  // #184 — abuse bounds. credentialMaxPerAgent 0 = the cap is disabled;
  // termMaxSocketsPerAgent / termMaxSocketsPerUser are positive ints (a
  // terminal bound of 0 would be nonsense — those loaders REJECT 0 via
  // positiveIntEnv).
  credentialMaxPerAgent: number; // CREDENTIAL_MAX_PER_AGENT, default 20, 0 = off
  termMaxSocketsPerAgent: number; // TERM_MAX_SOCKETS_PER_AGENT, default 3
  termMaxSocketsPerUser: number; // TERM_MAX_SOCKETS_PER_USER, default 8
  // #388 — the internal usage ingest's bearer, read ONCE at boot from
  // USAGE_INGEST_SECRET_PATH's content (a mounted-Secret file PATH in
  // chart/env; the value never appears in either — invariant 3/6). Absent =
  // the ingest route answers 404 and the proxy starts no flusher.
  usageIngestSecret?: string;
  // #113 — the proxied-app surface's bounds. Optional with the compiled-in
  // defaults below as the production values (the `statusMapCacheMs`
  // precedent), so the many literal test `BackendConfig` objects stay
  // unchanged. No chart value: a deployment that needs different bounds
  // sets the env vars.
  appProxy?: AppProxyConfig;
  // #365 — approved offering sources, the trusted discovery location and the
  // bounded fetch settings. Optional with `DEFAULT_OFFERINGS_CONFIG` for the
  // many literal test `BackendConfig` objects (the `appProxy` precedent);
  // `loadConfig` always computes it.
  offerings?: OfferingsConfig;
}

/** #353 — the compiled production default of `SESSION_CHANNEL_FRAME_RATE`. */
export const SESSION_CHANNEL_FRAME_RATE_DEFAULT = 100;

/** #354 — the compiled production default of `SESSION_PERMISSION_TIMEOUT_S`. */
export const SESSION_PERMISSION_TIMEOUT_S_DEFAULT = 300;

/** #375 — the compiled production default of `SESSION_WAKE_TIMEOUT_S`. */
export const SESSION_WAKE_TIMEOUT_S_DEFAULT = 300;

/** #355 — the compiled defaults of the SSE stream caps. */
export const SESSION_MAX_STREAMS_PER_AGENT_DEFAULT = 3;
export const SESSION_MAX_STREAMS_PER_USER_DEFAULT = 8;

/** The compiled default of `DATABASE_POOL_MAX` (`db/connection.ts` uses it
 *  too). #362's retention sweep holds one client for its advisory lock while
 *  its batches use others, so an enabled sweep needs at least 2. */
export const DATABASE_POOL_MAX_DEFAULT = 10;

/** #607 — per-agent session event byte cap (sum of stored payload JSON bytes
 *  across all sessions of one agent). `0` = no cap. Default 50 MiB; operator
 *  sizes the PostgreSQL volume as `2Gi infra + agents*limit + headroom`.
 *  The chart's `sessions.eventLimitBytes` and env `SESSION_EVENT_LIMIT_BYTES`
 *  drive it; see `loadSessionEventLimitBytes` below. */
export const SESSION_EVENT_LIMIT_BYTES_DEFAULT = 52_428_800; // 50 MiB
export const SESSION_EVENT_LIMIT_BYTES_MAX = 1_073_741_824; // 1 GiB

/** #362 — the compiled default and accepted ceiling of
 *  `SESSION_RETENTION_DAYS` (0 = keep everything). */
export const SESSION_RETENTION_DAYS_DEFAULT = 90;
export const SESSION_RETENTION_DAYS_MAX = 3650;

/** #113 — the console reverse proxy's bounds (see `config.ts` env names). */
export interface AppProxyConfig {
  /** #606 — the master switch: off = every /apps request short-circuits to
   *  404 without touching catalog/status/endpoint (off by default). */
  enabled: boolean;
  /** ws `maxPayload` on both legs (`APP_PROXY_WS_MAX_PAYLOAD_BYTES`). */
  wsMaxPayloadBytes: number;
  /** Upstream HTTP/websocket handshake deadline (`APP_PROXY_UPSTREAM_TIMEOUT_MS`). */
  upstreamTimeoutMs: number;
  /** The exposure decision cache's TTL (`APP_PROXY_ENDPOINT_CACHE_MS`). */
  endpointCacheMs: number;
  /** Per-agent concurrent HTTP proxied requests (`APP_PROXY_MAX_INFLIGHT_PER_AGENT`). */
  maxInflightPerAgent: number;
  /** Per-agent open proxied websockets (`APP_PROXY_MAX_SOCKETS_PER_AGENT`). */
  maxSocketsPerAgent: number;
  /** Per-user open proxied websockets, admins exempt (`APP_PROXY_MAX_SOCKETS_PER_USER`). */
  maxSocketsPerUser: number;
}

/** The compiled-in production values of the block above (16 MiB / 10 s /
 *  30 s / 64 / 8 / 24). One source: the loader defaults and every consumer
 *  that runs with an absent block. */
export const APP_PROXY_DEFAULTS: AppProxyConfig = {
  enabled: false,
  wsMaxPayloadBytes: 16_777_216,
  upstreamTimeoutMs: 10_000,
  endpointCacheMs: 30_000,
  maxInflightPerAgent: 64,
  maxSocketsPerAgent: 8,
  maxSocketsPerUser: 24,
};

/** Per-harness sandbox runtime shape (D8 as amended by #80/ADR-014: the
 *  gateway workload template is gone — image/resources ride the inline
 *  create spec, `agents/runtime.ts` `composeAgentCreateRequest`). Code
 *  constants only, no per-harness env override (the old
 *  `LAUNCH_TEMPLATE_<HARNESS>` templateName override went with the
 *  template it named). */
export interface HarnessRuntimeConfig {
  image: string;
  cpu: string;
  memory: string;
}

/** #354 — the compiled seed shape: runtime fields plus the chat declaration.
 *  `config.harnessCatalog` stays the runtime-only bag; only
 *  `seedHarnessCatalog` reads this wider shape. */
export interface HarnessCatalogDefault extends HarnessRuntimeConfig {
  interfaces: HarnessInterface[];
  sessionCommand: string[];
  sessionResume: boolean;
  /** #381 — home-relative memory directory; null = no repository. */
  memoryDir: string | null;
}

// D8 six-entry catalog (ratified Decision 2026-10-13, sixth key #378),
// pins updated for #68 (invariant 5: `tag@sha256` digest, not a bare tag).
// The six harness images are built in this repository (#398, #357, #378);
// ocbox and hmbox also carry the session host.
//
// #354 — the chat declaration: `interfaces` names how the harness can be
// used (`web` is accepted, unused in M23), `sessionCommand` is the argv the
// session host runs (delivered as JSON in `JUKEBOX_SESSION_COMMAND`), and
// `sessionResume` records that the host can reload a harness session (S19).
// Six rows declare chat: ocbox and hmbox natively, cxbox through the pinned
// Codex ACP adapter its image carries (#384), qcbox through Qwen Code's own
// `--acp` server (#386), ccbox through the pinned Claude Code ACP adapter
// with its Agent SDK child pinned to the image CLI (#385) and ompbox through
// omp's own `acp` server behind the model-flag wrapper (#387).
export const DEFAULT_HARNESS_CATALOG: Record<Harness, HarnessCatalogDefault> = {
  ccbox: {
    // #385 — chat through the pinned Claude Code ACP adapter
    // (@zed-industries/claude-code-acp 0.16.2). The image pins the adapter's
    // Agent SDK child to the image CLI (CLAUDE_CODE_EXECUTABLE); the SDK's
    // bundled cli.js stalls under the MaaS proxy while the CLI answers. Wire
    // recorded at M28 (scratch capture, not committed).
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:2.1.303-49@sha256:ad3edea6c3c61d617eb895aab583fd46ca3f0f6f6ebb2d0ce6fc224eec04046a',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['/usr/local/bin/claude-code-acp'],
    sessionResume: true,
    memoryDir: null,
  },
  ocbox: {
    // #522 — rebuilt on session host 0.1.0-33 (the first carrying the
    // ended-turn permission guard); harness-images run 48341053308.
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/ocbox:1.19.3-50@sha256:12ae8e3e4d2388426eb5d139b2fcde0ad56a93358a0632e09e5f01c610b9ed5d',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['opencode', 'acp'],
    sessionResume: true,
    memoryDir: null,
  },
  qcbox: {
    // #386 — chat: Qwen Code 0.29.6 is its own ACP server (`--acp`); the
    // image also carries session host 0.1.0-31. Wire record:
    // the M28 386 wire capture (scratch, not committed).
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/qcbox:0.29.6-47@sha256:5c81b1434e24fc57b3b3b97279a1c6b5888a1ddf3019507ccc4c0a1ed9bb45aa',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['qwen', '--acp'],
    sessionResume: true,
    memoryDir: null,
  },
  cxbox: {
    // #384 — chat through the pinned ACP adapter (codex-acp 0.16.0) the image
    // carries; the `cxbox-session` wrapper writes the references-only Codex
    // provider config and execs the adapter (the wire record is
    // the M28 384 wire capture (scratch, not committed)). The image also carries session host 0.1.0-31.
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/cxbox:0.163.0-44@sha256:a6ee6fd0a7929b25005168b5448f975eba23983b2b257c1bad0d9505aa5fb63e',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['/usr/local/bin/cxbox-session'],
    sessionResume: true,
    memoryDir: null,
  },
  ompbox: {
    // #387 — chat through omp's own ACP server: the image carries the
    // `ompbox-session` wrapper, which expands JUKEBOX_LLM_MODEL into the
    // `aiand/<model>` flag a bare `omp acp` lacks. The MaaS proxy's
    // `/v1/models` lists publisher-style ids (`publishers/prelude-maas/...`),
    // so omp's discovered `aiand` catalog resolves them and turns complete
    // (M28 387 wire capture, scratch, not committed; live rows on 18.12.2-48).
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:18.12.2-52@sha256:16764d7f36c708745486a0e608646dd74cb0a130c731f80d8720186d90a3b072',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['/usr/local/bin/ompbox-session'],
    sessionResume: true,
    memoryDir: null,
  },
  hmbox: {
    // #378: built in this repository; #522 rebuilt it on session host
    // 0.1.0-33 (the first carrying the ended-turn permission guard),
    // harness-images run 48343043328. A catalog image change is audited
    // (#194).
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/hmbox:0.19.0-53@sha256:57f53a4f046c04fb9e3ac429ac9445f734b0ecb9f8777dd70e52034ecbc5fe0e',
    cpu: '2',
    memory: '4Gi',
    interfaces: ['terminal', 'chat'],
    sessionCommand: ['/usr/local/bin/hmbox-session'],
    sessionResume: true,
    memoryDir: '.hermes',
  },
};

// M3-b (D6, ratified Decision 2026-10-15): per-harness inference provider
// INSTANCE names on the gateway (== profile ids, S8 §4/§5 flow). Names
// only — never values (invariant 3). Instance name == profile id.
export const DEFAULT_PROVIDERS: Record<Harness, string> = {
  ccbox: 'm8-ccbox-claude-maas',
  ocbox: 'm8-ocbox-opencode-maas',
  qcbox: 'm8-qcbox-qwen-maas',
  cxbox: 'm8-cxbox-codex-maas',
  ompbox: 'm8-ompbox-omp-maas',
  hmbox: 'm8-hmbox-hermes-maas',
};

/** The built SPA, resolved relative to this module: apps/backend/{src,dist}/config.* → apps/frontend/dist
 * (in the image: /app/apps/frontend/dist). STATIC_DIR overrides; empty = default. A relative
 * value resolves against the process cwd, so it can never reach @fastify/static's
 * "root must be an absolute path" abort. */
export const DEFAULT_STATIC_DIR = fileURLToPath(new URL('../../frontend/dist', import.meta.url));

export function resolveStaticDir(env: Record<string, string | undefined>): string {
  const raw = env.STATIC_DIR?.trim();
  return raw ? resolve(raw) : DEFAULT_STATIC_DIR;
}

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`required environment variable ${name} is missing or empty`);
  }
  return value;
}

/** Positive-integer env with a default — the `PORT` fail-loud pattern
 * generalized (same message shape); used by the three `TERM_*` bounds. */
export function positiveIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
): number {
  const raw = env[name] ?? String(defaultValue);
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} value ${raw} is not a valid positive integer`);
  }
  return value;
}

/** #201 — the presence poll interval, `PRESENCE_POLL_MS`. `0` = presence
 *  polling off (the collector never starts; the API's `presence` field
 *  stays absent). Deliberately NOT `positiveIntEnv` (which rejects 0):
 *  the accepted range is 0..1_000_000, pattern
 *  `/^(0|[1-9][0-9]{0,5})$/`, absent/'' ⇒ 5000 (the V5-verified
 *  interval). Fail loud on anything else (the limits.ts:17-31 shape). */
export function loadPresencePollMs(env: Record<string, string | undefined>): number {
  const raw = env.PRESENCE_POLL_MS;
  if (raw === undefined || raw === '') {
    return 5000;
  }
  if (!/^(0|[1-9][0-9]{0,5})$/.test(raw) || Number(raw) > 1_000_000) {
    throw new Error(`PRESENCE_POLL_MS value ${raw} is not an integer between 0 and 1000000`);
  }
  return Number(raw);
}

/** #362 — SESSION_RETENTION_DAYS. 0 = keep everything. Range 0–3650
 *  (`/^(0|[1-9][0-9]{0,3})$/` + the max check); absent/'' ⇒ 90. Fail loud
 *  on anything else — a typo must never silently disable retention. */
export function loadSessionRetentionDays(env: Record<string, string | undefined>): number {
  const raw = env.SESSION_RETENTION_DAYS;
  if (raw === undefined || raw === '') {
    return SESSION_RETENTION_DAYS_DEFAULT;
  }
  if (!/^(0|[1-9][0-9]{0,3})$/.test(raw) || Number(raw) > SESSION_RETENTION_DAYS_MAX) {
    throw new Error(
      `SESSION_RETENTION_DAYS value ${raw} is not an integer between 0 and ${SESSION_RETENTION_DAYS_MAX}`,
    );
  }
  return Number(raw);
}

export function loadSessionEventLimitBytes(env: Record<string, string | undefined>): number {
  const raw = env.SESSION_EVENT_LIMIT_BYTES;
  if (raw === undefined || raw === '') {
    return SESSION_EVENT_LIMIT_BYTES_DEFAULT;
  }
  if (!/^(0|[1-9][0-9]{0,9})$/.test(raw) || Number(raw) > SESSION_EVENT_LIMIT_BYTES_MAX) {
    throw new Error(
      `SESSION_EVENT_LIMIT_BYTES value ${raw} is not an integer between 0 and ${SESSION_EVENT_LIMIT_BYTES_MAX}`,
    );
  }
  return Number(raw);
}

/** #184 — the per-agent credential cap, `CREDENTIAL_MAX_PER_AGENT`.
 *  `0` = the cap is disabled (the AGENT_MAX_PER_USER 0-semantics,
 *  agents/limits.ts). NOT positiveIntEnv (which rejects 0): the accepted
 *  range is 0..1_000_000, pattern `/^(0|[1-9][0-9]{0,6})$/`, absent/'' ⇒ 20.
 *  Fail loud on anything else (the loadPresencePollMs shape). */
export function loadCredentialMaxPerAgent(env: Record<string, string | undefined>): number {
  const raw = env.CREDENTIAL_MAX_PER_AGENT;
  if (raw === undefined || raw === '') {
    return 20;
  }
  if (!/^(0|[1-9][0-9]{0,6})$/.test(raw) || Number(raw) > 1_000_000) {
    throw new Error(
      `CREDENTIAL_MAX_PER_AGENT value ${raw} is not an integer between 0 and 1000000`,
    );
  }
  return Number(raw);
}

function readPemFile(env: Record<string, string | undefined>, name: string): Buffer | undefined {
  const path = env[name];
  if (path === undefined || path.trim().length === 0) {
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${name} file ${path} is not readable: ${(err as Error).message}`);
  }
  if (content.trim().length === 0) {
    throw new Error(`${name} file ${path} is empty`);
  }
  return Buffer.from(content);
}

/** #388 — a secret file's CONTENT (trimmed), read once at boot. The KEY and
 *  PATH may appear in an error; the content never does (invariant 3). An
 *  absent/empty env value = undefined (the ingest stays off). Deliberately
 *  local: `db/connection.ts`'s `readSecretFileAt` imports this module, a
 *  cycle. */
function readSecretTextFile(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const path = env[name];
  if (path === undefined || path.trim().length === 0) {
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${name} file ${path} is not readable: ${(err as Error).message}`);
  }
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new Error(`${name} file ${path} is empty`);
  }
  return trimmed;
}

/** #86 — the admin ceiling for agent egress, `AGENT_NETWORK_GLOBAL_ALLOW`
 * (a JSON array; config values are not secrets, the offending value is
 * included in the message — the PORT/LAUNCH_PROVIDER_* fail-loud shape).
 * absent/'' → ['*'] (the open ceiling, the compiled-in default identical
 * to the Helm default). Throws: a JSON parse failure, a non-array, `[]`
 * (an empty ceiling would silently deny every host — a deploy error, not
 * a policy), a non-string member, a member failing `normalizeAgentHost`
 * (a bare `*` is legal ALONE — special-cased, the pattern rejects it),
 * or `*` mixed with other entries (the composer refuses the mix). */
export function loadNetworkGlobalAllow(env: Record<string, string | undefined>): readonly string[] {
  const raw = env.AGENT_NETWORK_GLOBAL_ALLOW;
  if (raw === undefined || raw.trim().length === 0) {
    return ['*'];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`AGENT_NETWORK_GLOBAL_ALLOW value ${raw} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`AGENT_NETWORK_GLOBAL_ALLOW value ${raw} is not a JSON array`);
  }
  if (parsed.length === 0) {
    throw new Error(
      'AGENT_NETWORK_GLOBAL_ALLOW value [] is an empty ceiling — it would deny every host',
    );
  }
  const entries: string[] = [];
  for (const member of parsed) {
    if (typeof member !== 'string') {
      throw new Error(
        `AGENT_NETWORK_GLOBAL_ALLOW carries a non-string member: ${JSON.stringify(member)}`,
      );
    }
    entries.push(member);
  }
  const hasStar = entries.includes('*');
  if (hasStar && entries.length > 1) {
    throw new Error(
      `AGENT_NETWORK_GLOBAL_ALLOW value ${raw} mixes * with other entries — a bare * must be alone`,
    );
  }
  if (!hasStar) {
    // Normalize each entry (trim + lowercase) into the stored ceiling: the
    // composer compares composed hosts (already lowercase) exactly, so a
    // mixed-case ceiling entry would silently deny its host instead of
    // admitting it.
    const normalized: string[] = [];
    for (const entry of entries) {
      const host = normalizeAgentHost(entry);
      if (host === undefined) {
        throw new Error(
          `AGENT_NETWORK_GLOBAL_ALLOW entry ${JSON.stringify(entry)} is not a hostname or *.domain pattern`,
        );
      }
      normalized.push(host);
    }
    return normalized;
  }
  return entries;
}

/** #192 — the admin-save live push's count bound,
 *  `AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS` (the `loadAgentLockConfig`
 *  shape: unset/empty → default, pattern miss or out-of-range → throw
 *  naming the env and the accepted window). Accepted 1-1000. */
const PUSH_MAX_AGENTS_DEFAULT = 100;
const PUSH_MAX_AGENTS_MIN = 1;
const PUSH_MAX_AGENTS_MAX = 1000;
// A plain decimal integer of 1-4 digits; the range check below narrows it
// to the accepted window (the agent-lock pattern shape).
const PUSH_MAX_AGENTS_PATTERN = /^[1-9][0-9]{0,3}$/;

export function loadNetworkPolicyPushMaxAgents(env: Record<string, string | undefined>): number {
  const raw = env.AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS;
  if (raw === undefined || raw === '') {
    return PUSH_MAX_AGENTS_DEFAULT;
  }
  const value = Number(raw);
  if (
    !PUSH_MAX_AGENTS_PATTERN.test(raw) ||
    value < PUSH_MAX_AGENTS_MIN ||
    value > PUSH_MAX_AGENTS_MAX
  ) {
    throw new Error(
      `AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS value ${raw} is not an integer between ${PUSH_MAX_AGENTS_MIN} and ${PUSH_MAX_AGENTS_MAX}`,
    );
  }
  return value;
}

/** #192 — the admin-save live push's wall-clock budget,
 *  `AGENT_NETWORK_POLICY_PUSH_BUDGET_MS`: the same fail-loud shape as the
 *  count bound above. Accepted 1000-80000; the values comment carries the
 *  route arithmetic that must stay inside `route.timeoutSeconds`. */
const PUSH_BUDGET_MS_DEFAULT = 45_000;
const PUSH_BUDGET_MS_MIN = 1000;
const PUSH_BUDGET_MS_MAX = 80_000;
// A plain decimal integer of 4-5 digits (1000-99999); the range check
// below narrows it to the accepted 1000-80000 window (the
// AGENT_LOCK_WAIT_TIMEOUT_MS pattern).
const PUSH_BUDGET_MS_PATTERN = /^[1-9][0-9]{3,4}$/;

export function loadNetworkPolicyPushBudgetMs(env: Record<string, string | undefined>): number {
  const raw = env.AGENT_NETWORK_POLICY_PUSH_BUDGET_MS;
  if (raw === undefined || raw === '') {
    return PUSH_BUDGET_MS_DEFAULT;
  }
  const value = Number(raw);
  if (
    !PUSH_BUDGET_MS_PATTERN.test(raw) ||
    value < PUSH_BUDGET_MS_MIN ||
    value > PUSH_BUDGET_MS_MAX
  ) {
    throw new Error(
      `AGENT_NETWORK_POLICY_PUSH_BUDGET_MS value ${raw} is not an integer between ${PUSH_BUDGET_MS_MIN} and ${PUSH_BUDGET_MS_MAX}`,
    );
  }
  return value;
}

// #365 — the offering sources are platform configuration: a JSON array of
// approved repositories plus a trusted discovery location (#365's contract
// rule) and the bounds of the one outbound fetch. Token entries are mounted-
// Secret PATHS, never material (invariant 3). Fail loud on anything else: a
// silently ignored source would answer `source_not_approved` at runtime.
function optionalConfigJson(env: Record<string, string | undefined>, name: string): unknown {
  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

function absoluteFilePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new Error(`${label} must be an absolute file path`);
  }
  return value;
}

export function loadOfferingsConfig(env: Record<string, string | undefined>): OfferingsConfig {
  const sourcesRaw = optionalConfigJson(env, 'OFFERING_SOURCES');
  const sources: OfferingSourceConfig[] = [];
  if (sourcesRaw !== undefined) {
    if (!Array.isArray(sourcesRaw)) {
      throw new Error('OFFERING_SOURCES must be a JSON array');
    }
    for (const [index, entry] of sourcesRaw.entries()) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(`OFFERING_SOURCES[${index}] must be a JSON object`);
      }
      const record = entry as Record<string, unknown>;
      const repository = normalizeOfferingRepository(record.repository);
      if (repository === null) {
        throw new Error(
          `OFFERING_SOURCES[${index}].repository must be https://github.com/<owner>/<repo>`,
        );
      }
      if (sources.some((source) => source.repository === repository)) {
        throw new Error(`OFFERING_SOURCES[${index}] duplicates ${repository}`);
      }
      const source: OfferingSourceConfig = { repository };
      if (record.tokenPath !== undefined) {
        source.tokenPath = absoluteFilePath(
          record.tokenPath,
          `OFFERING_SOURCES[${index}].tokenPath`,
        );
      }
      sources.push(source);
    }
  }

  let discovery: OfferingDiscoveryConfig | undefined;
  const discoveryRaw = optionalConfigJson(env, 'OFFERING_DISCOVERY');
  if (discoveryRaw !== undefined) {
    if (typeof discoveryRaw !== 'object' || discoveryRaw === null || Array.isArray(discoveryRaw)) {
      throw new Error('OFFERING_DISCOVERY must be a JSON object');
    }
    const record = discoveryRaw as Record<string, unknown>;
    const repository = normalizeOfferingRepository(record.repository);
    if (repository === null) {
      throw new Error('OFFERING_DISCOVERY.repository must be https://github.com/<owner>/<repo>');
    }
    if (!isOfferingSourcePath(record.path)) {
      throw new Error(
        'OFFERING_DISCOVERY.path must be a repository-relative path without .. or a leading slash',
      );
    }
    discovery = { repository, path: record.path };
  }

  const tokenPathRaw = env.OFFERING_SOURCE_TOKEN_PATH;
  const tokenPath =
    tokenPathRaw === undefined || tokenPathRaw.trim().length === 0
      ? undefined
      : absoluteFilePath(tokenPathRaw.trim(), 'OFFERING_SOURCE_TOKEN_PATH');

  const fetchTimeoutMs = positiveIntEnv(
    env,
    'OFFERING_FETCH_TIMEOUT_MS',
    DEFAULT_OFFERING_FETCH_TIMEOUT_MS,
  );
  if (fetchTimeoutMs < 1000 || fetchTimeoutMs > 120_000) {
    throw new Error(
      `OFFERING_FETCH_TIMEOUT_MS value ${fetchTimeoutMs} is not an integer between 1000 and 120000`,
    );
  }
  const maxDocumentBytes = positiveIntEnv(
    env,
    'OFFERING_MAX_DOCUMENT_BYTES',
    DEFAULT_OFFERING_MAX_DOCUMENT_BYTES,
  );
  if (
    maxDocumentBytes < MIN_OFFERING_MAX_DOCUMENT_BYTES ||
    maxDocumentBytes > MAX_OFFERING_MAX_DOCUMENT_BYTES
  ) {
    throw new Error(
      `OFFERING_MAX_DOCUMENT_BYTES value ${maxDocumentBytes} is not an integer between ${MIN_OFFERING_MAX_DOCUMENT_BYTES} and ${MAX_OFFERING_MAX_DOCUMENT_BYTES}`,
    );
  }
  const cacheEntries = positiveIntEnv(
    env,
    'OFFERING_CACHE_ENTRIES',
    DEFAULT_OFFERING_CACHE_ENTRIES,
  );
  if (cacheEntries > MAX_OFFERING_CACHE_ENTRIES) {
    throw new Error(
      `OFFERING_CACHE_ENTRIES value ${cacheEntries} must be within 1-${MAX_OFFERING_CACHE_ENTRIES}`,
    );
  }
  const cacheMaxBytes = positiveIntEnv(
    env,
    'OFFERING_CACHE_MAX_BYTES',
    DEFAULT_OFFERING_CACHE_MAX_BYTES,
  );
  if (
    cacheMaxBytes < MIN_OFFERING_CACHE_MAX_BYTES ||
    cacheMaxBytes > MAX_OFFERING_CACHE_MAX_BYTES
  ) {
    throw new Error(
      `OFFERING_CACHE_MAX_BYTES value ${cacheMaxBytes} is not an integer between ${MIN_OFFERING_CACHE_MAX_BYTES} and ${MAX_OFFERING_CACHE_MAX_BYTES}`,
    );
  }

  // #366 — the approved image registries. Absent = the shipped default (the
  // registry/repository the console's own harness images come from); an
  // explicit empty array is a valid lockdown (every offering image refused),
  // never a silent fallback to the default.
  const approvedRaw = optionalConfigJson(env, 'OFFERING_APPROVED_REGISTRIES');
  let approvedRegistries: readonly string[] = DEFAULT_APPROVED_OFFERING_REGISTRIES;
  if (approvedRaw !== undefined) {
    if (!Array.isArray(approvedRaw)) {
      throw new Error('OFFERING_APPROVED_REGISTRIES must be a JSON array');
    }
    const registries: string[] = [];
    for (const [index, entry] of approvedRaw.entries()) {
      if (typeof entry !== 'string') {
        throw new Error(`OFFERING_APPROVED_REGISTRIES[${index}] must be a string`);
      }
      const registry = entry.trim().replace(/\/+$/, '').toLowerCase();
      if (!OFFERING_REGISTRY_PATTERN.test(registry)) {
        throw new Error(
          `OFFERING_APPROVED_REGISTRIES[${index}] must be a registry/repository prefix`,
        );
      }
      if (registries.includes(registry)) {
        throw new Error(`OFFERING_APPROVED_REGISTRIES[${index}] duplicates ${registry}`);
      }
      registries.push(registry);
    }
    approvedRegistries = registries;
  }

  // #368 — the owner's skill-delivery bounds (decision 2026-12-03). Each is a
  // deploy setting; a value outside its sanity range fails boot, never a
  // silent clamp (a bound is an error, never a truncation).
  const skillMaxBytes = positiveIntEnv(
    env,
    'OFFERING_SKILL_MAX_BYTES',
    DEFAULT_SKILL_BOUNDS.maxBytesPerSkill,
  );
  if (skillMaxBytes < 1024 || skillMaxBytes > 64 * 1024 * 1024) {
    throw new Error('OFFERING_SKILL_MAX_BYTES value must be an integer between 1024 and 67108864');
  }
  const skillMaxFiles = positiveIntEnv(
    env,
    'OFFERING_SKILL_MAX_FILES',
    DEFAULT_SKILL_BOUNDS.maxFilesPerSkill,
  );
  if (skillMaxFiles > 1000) {
    throw new Error('OFFERING_SKILL_MAX_FILES value must be within 1-1000');
  }
  const skillMaxDepth = positiveIntEnv(
    env,
    'OFFERING_SKILL_MAX_DEPTH',
    DEFAULT_SKILL_BOUNDS.maxDepthPerSkill,
  );
  if (skillMaxDepth > 32) {
    throw new Error('OFFERING_SKILL_MAX_DEPTH value must be within 1-32');
  }
  const skillsMax = positiveIntEnv(
    env,
    'OFFERING_SKILLS_MAX',
    DEFAULT_SKILL_BOUNDS.maxSkillsPerOffering,
  );
  if (skillsMax > 200) {
    throw new Error('OFFERING_SKILLS_MAX value must be within 1-200');
  }
  const skillsMaxBytes = positiveIntEnv(
    env,
    'OFFERING_SKILLS_MAX_BYTES',
    DEFAULT_SKILL_BOUNDS.maxBytesPerOffering,
  );
  if (skillsMaxBytes < 1024 || skillsMaxBytes > 256 * 1024 * 1024) {
    throw new Error(
      'OFFERING_SKILLS_MAX_BYTES value must be an integer between 1024 and 268435456',
    );
  }

  return {
    sources,
    discovery,
    tokenPath,
    approvedRegistries,
    fetchTimeoutMs,
    maxDocumentBytes,
    cacheEntries,
    cacheMaxBytes,
    skills: {
      maxBytesPerSkill: skillMaxBytes,
      maxFilesPerSkill: skillMaxFiles,
      maxDepthPerSkill: skillMaxDepth,
      maxSkillsPerOffering: skillsMax,
      maxBytesPerOffering: skillsMaxBytes,
    },
  };
}

export function loadConfig(env: Record<string, string | undefined>): BackendConfig {
  const portRaw = env.PORT ?? '3000';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT value ${portRaw} is not a valid port number`);
  }

  const termMaxFrameBytes = positiveIntEnv(env, 'TERM_MAX_FRAME_BYTES', 65536);
  const termStdinWatermarkBytes = positiveIntEnv(env, 'TERM_STDIN_WATERMARK_BYTES', 4194304);
  const termIdleCloseMs = positiveIntEnv(env, 'TERM_IDLE_CLOSE_MS', 55000);
  const sessionChannelFrameRate = positiveIntEnv(
    env,
    'SESSION_CHANNEL_FRAME_RATE',
    SESSION_CHANNEL_FRAME_RATE_DEFAULT,
  );
  const sessionPermissionTimeoutS = positiveIntEnv(
    env,
    'SESSION_PERMISSION_TIMEOUT_S',
    SESSION_PERMISSION_TIMEOUT_S_DEFAULT,
  );
  const sessionWakeTimeoutS = positiveIntEnv(
    env,
    'SESSION_WAKE_TIMEOUT_S',
    SESSION_WAKE_TIMEOUT_S_DEFAULT,
  );
  // #379 — the file transfer limits: per file (bounded by the shared ceiling
  // the host enforces), the declared count of one upload request, and the
  // per-user POST rate. Fail loud, never clamp (the OFFERING_SKILL_* rule).
  const sessionFilesMaxBytes = positiveIntEnv(
    env,
    'SESSION_FILES_MAX_BYTES',
    SESSION_FILES_MAX_BYTES_DEFAULT,
  );
  if (sessionFilesMaxBytes > SESSION_FILE_MAX_BYTES_CEILING) {
    throw new Error(
      `SESSION_FILES_MAX_BYTES value must be at most ${SESSION_FILE_MAX_BYTES_CEILING}`,
    );
  }
  const sessionFilesMaxPerRequest = positiveIntEnv(
    env,
    'SESSION_FILES_MAX_PER_REQUEST',
    SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  );
  if (sessionFilesMaxPerRequest > 100) {
    throw new Error('SESSION_FILES_MAX_PER_REQUEST value must be within 1-100');
  }
  const sessionFilesRatePerMinute = positiveIntEnv(
    env,
    'SESSION_FILES_RATE_PER_MINUTE',
    SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
  );
  if (sessionFilesRatePerMinute > 600) {
    throw new Error('SESSION_FILES_RATE_PER_MINUTE value must be within 1-600');
  }
  // #355 — the SSE stream caps: positive ints (positiveIntEnv rejects 0).
  const sessionMaxStreamsPerAgent = positiveIntEnv(
    env,
    'SESSION_MAX_STREAMS_PER_AGENT',
    SESSION_MAX_STREAMS_PER_AGENT_DEFAULT,
  );
  const sessionMaxStreamsPerUser = positiveIntEnv(
    env,
    'SESSION_MAX_STREAMS_PER_USER',
    SESSION_MAX_STREAMS_PER_USER_DEFAULT,
  );
  // #607 — per-agent caps for stored session events (0 = no cap).
  const sessionEventLimitBytes = loadSessionEventLimitBytes(env);
  const presencePollMs = loadPresencePollMs(env);
  // #362 — the content retention window: 0 = keep everything.
  const sessionRetentionDays = loadSessionRetentionDays(env);
  // The sweep holds one pool client for its advisory lock while its batch
  // queries use others; a one-client pool can never sweep. Fail loud at load
  // (this loader family's principle) instead of a self-healing hourly miss.
  if (sessionRetentionDays > 0) {
    const poolMax = positiveIntEnv(env, 'DATABASE_POOL_MAX', DATABASE_POOL_MAX_DEFAULT);
    if (poolMax < 2) {
      throw new Error(
        `DATABASE_POOL_MAX value ${poolMax} is too small: SESSION_RETENTION_DAYS needs at least 2 pool clients`,
      );
    }
  }
  // #181 — per-call RPC deadlines (the same positive-integer fail-loud
  // `positiveIntEnv` pattern the TERM_* bounds use).
  const rpcTimeoutMs = positiveIntEnv(env, 'GATEWAY_RPC_TIMEOUT_MS', 15_000);
  const rpcCreateTimeoutMs = positiveIntEnv(env, 'GATEWAY_RPC_CREATE_TIMEOUT_MS', 30_000);

  const readyDbTimeoutMs = positiveIntEnv(env, 'READY_DB_TIMEOUT_MS', 2000);
  // #606 — the /apps proxy is off by default; operators turn it on
  // explicitly (APPS_ENABLED=true). The risk is stated in values.yaml.
  // #113 — the proxied-app bounds (positive ints, the TERM_* fail-loud
  // shape; the defaults ARE the production values).
  const appProxy: AppProxyConfig = {
    enabled: env.APPS_ENABLED === 'true' || env.CONSOLE_APPS_ENABLED === 'true',
    wsMaxPayloadBytes: positiveIntEnv(
      env,
      'APP_PROXY_WS_MAX_PAYLOAD_BYTES',
      APP_PROXY_DEFAULTS.wsMaxPayloadBytes,
    ),
    upstreamTimeoutMs: positiveIntEnv(
      env,
      'APP_PROXY_UPSTREAM_TIMEOUT_MS',
      APP_PROXY_DEFAULTS.upstreamTimeoutMs,
    ),
    endpointCacheMs: positiveIntEnv(
      env,
      'APP_PROXY_ENDPOINT_CACHE_MS',
      APP_PROXY_DEFAULTS.endpointCacheMs,
    ),
    maxInflightPerAgent: positiveIntEnv(
      env,
      'APP_PROXY_MAX_INFLIGHT_PER_AGENT',
      APP_PROXY_DEFAULTS.maxInflightPerAgent,
    ),
    maxSocketsPerAgent: positiveIntEnv(
      env,
      'APP_PROXY_MAX_SOCKETS_PER_AGENT',
      APP_PROXY_DEFAULTS.maxSocketsPerAgent,
    ),
    maxSocketsPerUser: positiveIntEnv(
      env,
      'APP_PROXY_MAX_SOCKETS_PER_USER',
      APP_PROXY_DEFAULTS.maxSocketsPerUser,
    ),
  };
  // #184 — abuse-bound knobs: the credential cap allows 0 (= off, the
  // loadCredentialMaxPerAgent pattern); the two terminal socket bounds
  // are positive ints (positiveIntEnv rejects 0).
  const credentialMaxPerAgent = loadCredentialMaxPerAgent(env);
  const termMaxSocketsPerAgent = positiveIntEnv(env, 'TERM_MAX_SOCKETS_PER_AGENT', 3);
  const termMaxSocketsPerUser = positiveIntEnv(env, 'TERM_MAX_SOCKETS_PER_USER', 8);
  // #182 — the ready check must answer with its own 503 verdict, never run
  // into the kubelet's probe timeout: the chart pins timeoutSeconds: 5
  // (console-deployment.yaml), so anything ≥ 5000 silently degrades the
  // documented self-bound into probe timeouts. Fail loud at the same
  // boundary that already rejects 0/non-integers (values.yaml documents
  // the enforced ceiling).
  if (readyDbTimeoutMs >= 5000) {
    throw new Error(
      `READY_DB_TIMEOUT_MS value ${readyDbTimeoutMs} must stay below 5000 (the readiness probe's timeoutSeconds)`,
    );
  }
  const clientCert = readPemFile(env, 'OPENSHELL_CLIENT_CERT');
  const clientKey = readPemFile(env, 'OPENSHELL_CLIENT_KEY');
  if (clientCert === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_CERT is missing or empty');
  }
  if (clientKey === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_KEY is missing or empty');
  }
  // #113 — the proxied-app dialer and the gRPC facade both assume an https
  // gateway (the gateway has no plaintext listener, S12). Reject anything
  // else AT BOOT with a fixed message instead of surfacing a per-request
  // 502 later. The string keeps its original spelling (no trailing slash)
  // so the SDK and the proxy see exactly what the operator wrote.
  const gateway = requiredEnv(env, 'OPENSHELL_GATEWAY');
  let gatewayUrl: URL;
  try {
    gatewayUrl = new URL(gateway);
  } catch {
    throw new Error(`OPENSHELL_GATEWAY value ${gateway} is not a valid URL`);
  }
  if (gatewayUrl.protocol !== 'https:') {
    throw new Error(
      `OPENSHELL_GATEWAY value ${gateway} must use https:// (the gateway has no plaintext listener)`,
    );
  }

  const harnessCatalog = {} as Record<Harness, HarnessRuntimeConfig>;
  for (const harness of HARNESS_NAMES) {
    // The runtime-only bag: the chat declaration stays in the compiled seed
    // shape (`DEFAULT_HARNESS_CATALOG`), never on `BackendConfig`.
    const { image, cpu, memory } = DEFAULT_HARNESS_CATALOG[harness];
    harnessCatalog[harness] = { image, cpu, memory };
  }

  const providers = {} as Record<Harness, string>;
  for (const harness of HARNESS_NAMES) {
    const envName = `LAUNCH_PROVIDER_${harness.toUpperCase()}`;
    const raw = env[envName];
    const value = raw === undefined ? DEFAULT_PROVIDERS[harness] : raw.trim();
    // '' (opt-out) passes; anything else must be a valid provider name —
    // the PORT fail-loud pattern (config.ts:108-112).
    if (value !== '' && !PROVIDER_PATTERN.test(value)) {
      throw new Error(`${envName} value ${raw} is not a valid provider name`);
    }
    providers[harness] = value;
  }

  // #51 — the OIDC triple must arrive together; a partial set is a deploy
  // error, fail loud at boot (the requiredEnv message shape, generalized
  // across the three vars). audience is deliberately out of the guard —
  // the SDK treats it as optional (oidc.d.ts:10); it rides along when the
  // triple is set.
  const oidcSet = [env.OIDC_ISSUER, env.OIDC_CLIENT_ID, env.OIDC_CLIENT_SECRET_PATH].filter(
    (v) => v !== undefined && v.trim().length > 0,
  ).length;
  if (oidcSet > 0 && oidcSet < 3) {
    throw new Error(
      `OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET_PATH must be set together (got ${oidcSet} of 3)`,
    );
  }

  return {
    gateway,
    clientCert,
    clientKey,
    caCert: readPemFile(env, 'OPENSHELL_CA_CERT'),
    workspace: env.OPENSHELL_WORKSPACE ?? 'default',
    sharedEnvConfigMap: env.SHARED_ENV_CONFIGMAP ?? 'agents-jukebox-shared-env',
    sharedEnvNamespace: env.SHARED_ENV_NAMESPACE || undefined, // empty = unset — SA-namespace fallback still fires (fix r1)
    oidcIssuer: env.OIDC_ISSUER || undefined,
    oidcClientId: env.OIDC_CLIENT_ID || undefined,
    oidcClientSecretPath: env.OIDC_CLIENT_SECRET_PATH || undefined,
    oidcAudience: env.OIDC_AUDIENCE || undefined,
    harnessCatalog,
    providers,
    networkGlobalAllow: loadNetworkGlobalAllow(env),
    networkPolicyPushMaxAgents: loadNetworkPolicyPushMaxAgents(env),
    networkPolicyPushBudgetMs: loadNetworkPolicyPushBudgetMs(env),
    port,
    staticDir: resolveStaticDir(env),
    termMaxFrameBytes,
    termStdinWatermarkBytes,
    termIdleCloseMs,
    sessionChannelFrameRate,
    sessionPermissionTimeoutS,
    sessionWakeTimeoutS,
    sessionFilesMaxBytes,
    sessionFilesMaxPerRequest,
    sessionFilesRatePerMinute,
    sessionMaxStreamsPerAgent,
    sessionMaxStreamsPerUser,
    sessionEventLimitBytes,
    sessionRetentionDays,
    presencePollMs,
    rpcTimeoutMs,
    rpcCreateTimeoutMs,
    readyDbTimeoutMs,
    credentialMaxPerAgent,
    termMaxSocketsPerAgent,
    termMaxSocketsPerUser,
    usageIngestSecret: readSecretTextFile(env, 'USAGE_INGEST_SECRET_PATH'),
    appProxy,
    offerings: loadOfferingsConfig(env),
  };
}
