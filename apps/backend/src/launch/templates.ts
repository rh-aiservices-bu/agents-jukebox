import { HARNESS_NAMES } from '@agents-jukebox/shared';
import {
  type BackendConfig,
  DEFAULT_CLONE_TEMPLATE,
  type HarnessTemplateConfig,
} from '../config.js';
import { composeReposMount } from '../driver-config.js';
import type { GatewayClient, TemplateCreateRequest } from '../gateway/client.js';

/**
 * Pure per-harness template spec — the exact `repos-clone` shape (the
 * `repos-clone` fixture section in status.md) PLUS the shared
 * non-secret env (ADR-006 channel 1): the template name, the D8
 * image, the D8 resources, the S4-verified repos-PVC driver config
 * (invariant 2), and — when `sharedEnv` is non-empty — the
 * `spec.workload.environment` map (a copy; an empty map omits the key
 * entirely). The harness name rides inside `entry.templateName`; the
 * config lookup lives in `seedHarnessTemplates`.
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
      composeHarnessTemplateSpec(entry, config.reposPvcClaim, sharedEnv),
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
