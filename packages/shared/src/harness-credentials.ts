// Per-harness platform-provider credential env keys (#334, M21). Values are
// the `credentials[].env_vars` entries of each harness's committed
// inference profile in `infra/openshell/profiles/*.yaml`
// `ccbox-claude.yaml`, `ocbox-opencode.yaml`, `qcbox-qwen.yaml`,
// `cxbox-codex.yaml`, `ompbox-omp.yaml`, `hmbox-hermes.yaml`); `github-https.yaml`
// is a source-control profile, not a harness carrier.
// `profiles-consistency.test.ts` pins the equality, so the table cannot
// drift from the committed YAML. The credential create guard reads THIS
// table (the authority), not a live provider instance.
import { HARNESS_NAMES, type Harness } from './index.js';

export const HARNESS_PLATFORM_ENV: Record<Harness, readonly string[]> = {
  ccbox: ['ANTHROPIC_AUTH_TOKEN'],
  ocbox: ['OPENCODE_API_KEY'],
  qcbox: ['OPENAI_API_KEY'],
  cxbox: ['CODEX_API_KEY'],
  ompbox: ['AIAND_API_KEY'],
  hmbox: ['OPENAI_API_KEY'],
};

// #394, M21 — variables the harness ITSELF consumes for its own auth
// path, independent of any profile. `ANTHROPIC_API_KEY` makes Claude Code
// (ccbox) send an `x-api-key` header, which overrides the platform
// provider's bearer `ANTHROPIC_AUTH_TOKEN` and fails the turn
// (`403 Credential is not authorized for this request endpoint`;
// docs/project/lessons.md § credential relay). This is harness behaviour,
// not a profile declaration, so the table is deliberately NOT pinned to
// `infra/openshell/profiles/*.yaml` and profiles-consistency does not
// read it. Every other harness leaves this empty: its native auth key is
// already in HARNESS_PLATFORM_ENV above. A harness added here with a
// different header also needs the conflict message revisited — the copy
// names `x-api-key`.
export const HARNESS_CONSUMED_ENV: Record<Harness, readonly string[]> = {
  ccbox: ['ANTHROPIC_API_KEY'],
  ocbox: [],
  qcbox: [],
  cxbox: [],
  ompbox: [],
  hmbox: [],
};

/**
 * #342 (M30 30.3) — the harnesses whose platform or harness-consumed env
 * table contains `envVar`, in `HARNESS_NAMES` order. One pure derivation so
 * the shared-provider registration warning (admin list, registration
 * response) and the registration modal cannot disagree. Non-empty =
 * an agent of that harness cannot attach a provider whose env var is
 * `envVar`: its platform provider (or the harness itself) already supplies
 * the name, and the gateway would refuse the sandbox create.
 */
export function platformEnvConflicts(envVar: string): Harness[] {
  return HARNESS_NAMES.filter(
    (harness) =>
      HARNESS_PLATFORM_ENV[harness].includes(envVar) ||
      HARNESS_CONSUMED_ENV[harness].includes(envVar),
  );
}
