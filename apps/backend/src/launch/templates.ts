import { HARNESS_NAMES } from '@agents-jukebox/shared';
import type { BackendConfig, HarnessTemplateConfig } from '../config.js';
import { composeReposMount } from '../driver-config.js';
import type { GatewayClient, TemplateCreateRequest } from '../gateway/client.js';

/**
 * Pure per-harness template spec — the exact `repos-clone` shape
 * (status.md:150-160): the template name, the D8 image, the D8 resources,
 * and the S4-verified repos-PVC driver config (invariant 2). The harness
 * name rides inside `entry.templateName` (two args: the config entry +
 * claim); the config lookup lives in `seedHarnessTemplates`.
 */
export function composeHarnessTemplateSpec(
  entry: HarnessTemplateConfig,
  claimName: string,
): TemplateCreateRequest {
  return {
    metadata: { name: entry.templateName },
    spec: {
      workload: {
        image: entry.image,
        resources: { cpu: entry.cpu, memory: entry.memory },
      },
      driverConfig: composeReposMount(claimName),
    },
  };
}

/**
 * Seed all five harness workload templates (operator-invoked, Q2: SDK-created
 * cluster fixtures, never wired into app startup). Delete + re-create per
 * template in `HARNESS_NAMES` order — idempotent (delete tolerates a missing
 * template via the facade's `allowMissing`; there is no template Update RPC —
 * status.md:209-210, so delete + re-create is the only maintenance path).
 */
export async function seedHarnessTemplates(
  gateway: GatewayClient,
  config: BackendConfig,
): Promise<void> {
  for (const harness of HARNESS_NAMES) {
    const entry = config.harnessTemplates[harness];
    await gateway.deleteTemplate(entry.templateName, config.workspace);
    await gateway.createTemplate(
      composeHarnessTemplateSpec(entry, config.reposPvcClaim),
      config.workspace,
    );
  }
}
