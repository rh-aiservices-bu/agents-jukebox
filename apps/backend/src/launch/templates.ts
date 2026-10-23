import { isDeepStrictEqual } from 'node:util';

import { HARNESS_NAMES } from '@agents-jukebox/shared';
import {
  type BackendConfig,
  DEFAULT_CLONE_TEMPLATE,
  type HarnessTemplateConfig,
} from '../config.js';
import { composeReposMount } from '../driver-config.js';
import {
  errorCode,
  type GatewayClient,
  type TemplateCreateRequest,
  type TemplateDetail,
} from '../gateway/client.js';
import { harnessTemplateEnv } from './inference-env.js';

/**
 * Pure per-harness template spec — the exact `repos-clone` shape (the
 * `repos-clone` fixture section in status.md) PLUS the shared
 * non-secret env (ADR-006 channel 1) and the per-harness derived
 * inference env (#70, `inference-env.ts`): the template name, the D8
 * image, the D8 resources, the S4-verified repos-PVC driver config
 * (invariant 2), and — when the caller's `sharedEnv` argument is
 * non-empty — the `spec.workload.environment` map (a copy; an empty map
 * omits the key entirely). The parameter is named `sharedEnv` for
 * history, but the caller may pass any env map; the harness templates'
 * callers pass shared ∪ derived (`harnessTemplateEnv`), the clone
 * template's caller passes the shared env alone. The harness name rides
 * inside `entry.templateName`; the config lookup and the env merge live
 * in the caller.
 */
export function composeHarnessTemplateSpec(
  entry: HarnessTemplateConfig,
  claimName: string,
  sharedEnv: Record<string, string>,
): TemplateCreateRequest {
  const workload: {
    image: string;
    resources: { cpu: string; memory: string };
    environment?: Record<string, string>;
  } = {
    image: entry.image,
    resources: { cpu: entry.cpu, memory: entry.memory },
  };
  if (Object.keys(sharedEnv).length > 0) {
    // Copy — six creates must not alias one object.
    workload.environment = { ...sharedEnv };
  }
  return {
    metadata: { name: entry.templateName },
    spec: {
      workload,
      driverConfig: composeReposMount(claimName),
    },
  };
}

/**
 * Seed all SIX workload templates: the five `HARNESS_NAMES` harness
 * templates plus the clone flow's `config.cloneTemplate` template
 * (the sixth delete+create pair — #39, so the clone sandboxes carry
 * the shared env like the workers do). Operator-invoked (Q2:
 * SDK-created cluster fixtures, never wired into app startup). Delete
 * + re-create per template in order — idempotent (delete tolerates a
 * missing template via the facade's `allowMissing`; there is no
 * template Update RPC — status.md:209-210, so delete + re-create is
 * the only maintenance path).
 * operator path: `ops/cli.ts templates` (dev-install)
 */
export async function seedHarnessTemplates(
  gateway: GatewayClient,
  config: BackendConfig,
  sharedEnv: Record<string, string>,
): Promise<void> {
  for (const harness of HARNESS_NAMES) {
    const entry = config.harnessTemplates[harness];
    await gateway.deleteTemplate(entry.templateName, config.workspace);
    await gateway.createTemplate(
      composeHarnessTemplateSpec(
        entry,
        config.reposPvcClaim,
        harnessTemplateEnv(harness, sharedEnv),
      ),
      config.workspace,
    );
  }
  // The clone flow's sixth template — image/resources from
  // DEFAULT_CLONE_TEMPLATE (ccbox D8 tag), the effective name from
  // config.cloneTemplate (OPENSHELL_CLONE_TEMPLATE-overridable).
  const cloneEntry = { ...DEFAULT_CLONE_TEMPLATE, templateName: config.cloneTemplate };
  await gateway.deleteTemplate(config.cloneTemplate, config.workspace);
  await gateway.createTemplate(
    composeHarnessTemplateSpec(cloneEntry, config.reposPvcClaim, sharedEnv),
    config.workspace,
  );
}

export interface EnsureTemplatesResult {
  created: string[];
  recreated: string[];
  unchanged: string[];
}

/** The fields `ensureHarnessTemplates` compares to decide drift —
 * `TemplateDetail`'s read projection against the composed
 * `TemplateCreateRequest`, exactly the fields `composeHarnessTemplateSpec`
 * sets (name, image, cpu/memory, the baked shared env, the repos-PVC
 * driver config). An absent `environment` key on the desired side (empty
 * shared env) compares against the gateway's always-present (possibly
 * empty) map. */
function templateMatches(live: TemplateDetail, desired: TemplateCreateRequest): boolean {
  return (
    live.name === desired.metadata.name &&
    live.image === desired.spec.workload.image &&
    live.resources.cpu === desired.spec.workload.resources.cpu &&
    live.resources.memory === desired.spec.workload.resources.memory &&
    isDeepStrictEqual(live.environment, desired.spec.workload.environment ?? {}) &&
    isDeepStrictEqual(live.driverConfig, desired.spec.driverConfig)
  );
}

/** The six desired templates — the same set `seedHarnessTemplates`
 * writes: the five `HARNESS_NAMES` harness templates plus
 * `config.cloneTemplate`'s clone-flow template. */
function desiredHarnessTemplates(
  config: BackendConfig,
  sharedEnv: Record<string, string>,
): Array<{ name: string; spec: TemplateCreateRequest }> {
  const desired = HARNESS_NAMES.map((harness) => {
    const entry = config.harnessTemplates[harness];
    return {
      name: entry.templateName,
      spec: composeHarnessTemplateSpec(
        entry,
        config.reposPvcClaim,
        harnessTemplateEnv(harness, sharedEnv),
      ),
    };
  });
  const cloneEntry = { ...DEFAULT_CLONE_TEMPLATE, templateName: config.cloneTemplate };
  desired.push({
    name: config.cloneTemplate,
    spec: composeHarnessTemplateSpec(cloneEntry, config.reposPvcClaim, sharedEnv),
  });
  return desired;
}

/** `getTemplate`, with the gateway's `not_found` mapped to `undefined`;
 * every other error propagates. */
async function getLiveTemplate(
  gateway: GatewayClient,
  name: string,
  workspace: string,
): Promise<TemplateDetail | undefined> {
  try {
    return await gateway.getTemplate(name, workspace);
  } catch (err) {
    if (errorCode(err) === 'not_found') {
      return undefined;
    }
    throw err;
  }
}

export interface CheckTemplatesResult {
  missing: string[];
  drifted: string[];
  inSync: string[];
}

/**
 * #118 — read-only content check for `ops/cli.ts status`: the same
 * per-template comparison `ensureHarnessTemplates` makes, with no writes,
 * so "in sync" here means an `ensure` run would make no calls. Names only.
 */
export async function checkHarnessTemplates(
  gateway: GatewayClient,
  config: BackendConfig,
  sharedEnv: Record<string, string>,
): Promise<CheckTemplatesResult> {
  const result: CheckTemplatesResult = { missing: [], drifted: [], inSync: [] };
  for (const { name, spec } of desiredHarnessTemplates(config, sharedEnv)) {
    const live = await getLiveTemplate(gateway, name, config.workspace);
    if (live === undefined) {
      result.missing.push(name);
    } else if (templateMatches(live, spec)) {
      result.inSync.push(name);
    } else {
      result.drifted.push(name);
    }
  }
  return result;
}

/**
 * #118 (dev-install ops CLI) — idempotent sibling of `seedHarnessTemplates`:
 * the same six desired templates, but `get`-before-write instead of
 * unconditional delete+create — a converged dev-install re-run performs no
 * gateway writes at all (the idempotency contract, #118). Per template:
 * missing → create; present and drifted (`templateMatches` above) →
 * delete + create; present and matching → left alone. `sharedEnv` is the
 * shared-env ConfigMap read (`readSharedEnv`), exactly as the
 * `seedHarnessTemplates` re-seed one-liner passes it (deployment.md) — a
 * caller that passed `{}` would see every template drift and re-create
 * them without the shared env.
 */
export async function ensureHarnessTemplates(
  gateway: GatewayClient,
  config: BackendConfig,
  sharedEnv: Record<string, string>,
): Promise<EnsureTemplatesResult> {
  const result: EnsureTemplatesResult = { created: [], recreated: [], unchanged: [] };
  for (const { name, spec } of desiredHarnessTemplates(config, sharedEnv)) {
    const live = await getLiveTemplate(gateway, name, config.workspace);
    if (live === undefined) {
      await gateway.createTemplate(spec, config.workspace);
      result.created.push(name);
    } else if (templateMatches(live, spec)) {
      result.unchanged.push(name);
    } else {
      await gateway.deleteTemplate(name, config.workspace);
      await gateway.createTemplate(spec, config.workspace);
      result.recreated.push(name);
    }
  }
  return result;
}
