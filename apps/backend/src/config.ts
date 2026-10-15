import { readFileSync } from 'node:fs';

import { HARNESS_NAMES, type Harness } from '@agents-jukebox/shared';

export interface BackendConfig {
  gateway: string; // OPENSHELL_GATEWAY, required, e.g. https://127.0.0.1:18080
  clientCert: Buffer; // OPENSHELL_CLIENT_CERT — PEM file PATH, read to Buffer
  clientKey: Buffer; // OPENSHELL_CLIENT_KEY — PEM file PATH, read to Buffer
  caCert?: Buffer; // OPENSHELL_CA_CERT — optional PEM file PATH
  workspace: string; // OPENSHELL_WORKSPACE, default 'default'
  cloneTemplate: string; // OPENSHELL_CLONE_TEMPLATE, default 'repos-clone'
  sharedEnvConfigMap: string; // SHARED_ENV_CONFIGMAP, default 'agents-jukebox-shared-env' — #38 pre-declares; M3-c channel-1 ConfigMap name
  sharedEnvNamespace?: string; // SHARED_ENV_NAMESPACE, optional — absent falls back to the in-cluster SA namespace file
  gitProviderName: string; // GIT_PROVIDER_NAME, required — provider NAME only, never material
  reposRoot: string; // REPOS_ROOT, default '/sandbox/repos' — same root #22's list route scans
  harnessTemplates: Record<Harness, HarnessTemplateConfig>; // D8 defaults; templateName env-overridable per harness
  reposPvcClaim: string; // REPOS_PVC_CLAIM, default 'repos-pvc'
  port: number; // PORT, default 3000
  termMaxFrameBytes: number; // TERM_MAX_FRAME_BYTES, default 65536 — ws maxPayload + JSON-level frame bound
  termStdinWatermarkBytes: number; // TERM_STDIN_WATERMARK_BYTES, default 4194304 — supervisor's 4 MiB pending-stdin bound
  termIdleCloseMs: number; // TERM_IDLE_CLOSE_MS, default 55000 — peer-idle close under the supervisor's 60 s
}

/** Per-harness sandbox workload template (D8, ratified Decision 2026-10-13):
 * image/resources are code constants; only the templateName is env-configurable
 * (`LAUNCH_TEMPLATE_<HARNESS>`). */
export interface HarnessTemplateConfig {
  templateName: string;
  image: string;
  cpu: string;
  memory: string;
}

// D8 five-template table (ratified Decision 2026-10-13). Tags, not digests,
// are the references (index digests recorded in docs/project/status.md).
export const DEFAULT_HARNESS_TEMPLATES: Record<Harness, HarnessTemplateConfig> = {
  ccbox: {
    templateName: 'ccbox-worker',
    image: 'quay.io/guimou/ccbox:2.1.296',
    cpu: '2',
    memory: '4Gi',
  },
  ocbox: {
    templateName: 'ocbox-worker',
    image: 'quay.io/guimou/ocbox:1.19.0',
    cpu: '2',
    memory: '4Gi',
  },
  qcbox: {
    templateName: 'qcbox-worker',
    image: 'quay.io/guimou/qcbox:0.25.1',
    cpu: '2',
    memory: '4Gi',
  },
  cxbox: {
    templateName: 'cxbox-worker',
    image: 'quay.io/guimou/cxbox:0.162.1',
    cpu: '2',
    memory: '4Gi',
  },
  ompbox: {
    templateName: 'ompbox-worker',
    image: 'quay.io/guimou/ompbox:18.10.1',
    cpu: '2',
    memory: '4Gi',
  },
};

/** #39 (M3-c) — the clone flow's sixth template. Image reuses the ccbox D8
 * row's tagged reference (one drifting ccbox tag, not two — the M1 fixture's
 * tagless image at status.md:416 predates D8); resources are the
 * repos-clone precedent. The effective template name is config.cloneTemplate
 * (OPENSHELL_CLONE_TEMPLATE), not this constant's templateName. */
export const DEFAULT_CLONE_TEMPLATE: HarnessTemplateConfig = {
  templateName: 'repos-clone',
  image: DEFAULT_HARNESS_TEMPLATES.ccbox.image,
  cpu: '2',
  memory: '4Gi',
};

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`required environment variable ${name} is missing or empty`);
  }
  return value;
}

/** Positive-integer env with a default — the `PORT` fail-loud pattern
 * generalized (same message shape); used by the three `TERM_*` bounds. */
function positiveIntEnv(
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

export function loadConfig(env: Record<string, string | undefined>): BackendConfig {
  const portRaw = env.PORT ?? '3000';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT value ${portRaw} is not a valid port number`);
  }

  const termMaxFrameBytes = positiveIntEnv(env, 'TERM_MAX_FRAME_BYTES', 65536);
  const termStdinWatermarkBytes = positiveIntEnv(env, 'TERM_STDIN_WATERMARK_BYTES', 4194304);
  const termIdleCloseMs = positiveIntEnv(env, 'TERM_IDLE_CLOSE_MS', 55000);

  const clientCert = readPemFile(env, 'OPENSHELL_CLIENT_CERT');
  const clientKey = readPemFile(env, 'OPENSHELL_CLIENT_KEY');
  if (clientCert === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_CERT is missing or empty');
  }
  if (clientKey === undefined) {
    throw new Error('required environment variable OPENSHELL_CLIENT_KEY is missing or empty');
  }

  const harnessTemplates = {} as Record<Harness, HarnessTemplateConfig>;
  for (const harness of HARNESS_NAMES) {
    const defaults = DEFAULT_HARNESS_TEMPLATES[harness];
    harnessTemplates[harness] = {
      ...defaults,
      templateName: env[`LAUNCH_TEMPLATE_${harness.toUpperCase()}`] ?? defaults.templateName,
    };
  }

  return {
    gateway: requiredEnv(env, 'OPENSHELL_GATEWAY'),
    clientCert,
    clientKey,
    caCert: readPemFile(env, 'OPENSHELL_CA_CERT'),
    workspace: env.OPENSHELL_WORKSPACE ?? 'default',
    cloneTemplate: env.OPENSHELL_CLONE_TEMPLATE ?? 'repos-clone',
    sharedEnvConfigMap: env.SHARED_ENV_CONFIGMAP ?? 'agents-jukebox-shared-env',
    sharedEnvNamespace: env.SHARED_ENV_NAMESPACE || undefined, // empty = unset — SA-namespace fallback still fires (fix r1)
    gitProviderName: requiredEnv(env, 'GIT_PROVIDER_NAME'),
    reposRoot: env.REPOS_ROOT ?? '/sandbox/repos',
    harnessTemplates,
    reposPvcClaim: env.REPOS_PVC_CLAIM ?? 'repos-pvc',
    port,
    termMaxFrameBytes,
    termStdinWatermarkBytes,
    termIdleCloseMs,
  };
}
