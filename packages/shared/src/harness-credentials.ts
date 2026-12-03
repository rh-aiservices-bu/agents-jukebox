// Per-harness platform-provider credential env keys (#334, M21). Values are
// the `credentials[].env_vars` entries of each harness's committed
// inference profile in `infra/openshell/profiles/*.yaml`
// (`ccbox-claude.yaml`, `ocbox-opencode.yaml`, `qcbox-qwen.yaml`,
// `cxbox-codex.yaml`, `ompbox-omp.yaml`); `github-https.yaml` is a
// source-control profile, not a harness carrier.
// `profiles-consistency.test.ts` pins the equality, so the table cannot
// drift from the committed YAML. The credential create guard reads THIS
// table (the authority), not a live provider instance.
import type { Harness } from './index.js';

export const HARNESS_PLATFORM_ENV: Record<Harness, readonly string[]> = {
  ccbox: ['ANTHROPIC_AUTH_TOKEN'],
  ocbox: ['OPENCODE_API_KEY'],
  qcbox: ['OPENAI_API_KEY'],
  cxbox: ['CODEX_API_KEY'],
  ompbox: ['AIAND_API_KEY'],
};
