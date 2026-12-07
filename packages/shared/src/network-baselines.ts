import type { Harness } from './index.js';

// Per-harness network egress baselines (issue #71 / plan item 6.4): the
// minimum hosts each harness needs to function (package registries, vendor
// APIs, auth, telemetry), lifted from ccbox's firewall-domains*.txt. M9
// (9.3) composes the effective allowlist as baseline ∪ agent hosts ∩ admin
// allowlist (ADR-012); this file provides the baseline as data only — no
// policy composition here.
//
// Provenance: github.com/guimou/ccbox @ 0bb228a93124e9f2d650ad3658b08b5a335236d5
// (firewall-domains.txt, firewall-domains-{claude,opencode,qwencode,codex,omp}.txt).
// Refresh with `node packages/shared/scripts/refresh-network-baselines.mjs <ccbox-checkout>`
// against a newer ccbox commit, review the diff, and update the SHA above.
//
// Conservative reading (per issue handoff): the common list is kept
// separate from each harness's own list, not merged in. Callers that want
// the effective per-harness baseline use `harnessNetworkBaseline`.

// firewall-domains.txt — common to every harness.
export const HARNESS_NETWORK_BASELINE_COMMON: readonly string[] = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
];

// firewall-domains-{claude,opencode,qwencode,codex,omp}.txt — one list per harness.
export const HARNESS_NETWORK_BASELINE: Record<Harness, readonly string[]> = {
  // firewall-domains-claude.txt
  ccbox: [
    'api.anthropic.com',
    'sentry.io',
    'statsig.anthropic.com',
    'statsig.com',
    'claude.ai',
    'code.claude.com',
  ],
  // firewall-domains-opencode.txt
  ocbox: [
    'opencode.ai',
    'api.opencode.ai',
    'models.dev',
    'api.anthropic.com',
    'api.openai.com',
    'openrouter.ai',
    'generativelanguage.googleapis.com',
  ],
  // firewall-domains-qwencode.txt
  qcbox: [
    'chat.qwen.ai',
    'portal.qwen.ai',
    'dashscope.aliyuncs.com',
    'dashscope-intl.aliyuncs.com',
    'coding.dashscope.aliyuncs.com',
    'coding-intl.dashscope.aliyuncs.com',
    'api-inference.modelscope.cn',
    'openrouter.ai',
  ],
  // firewall-domains-codex.txt
  cxbox: [
    'api.openai.com',
    'auth.openai.com',
    'chatgpt.com',
    'openrouter.ai',
    'api.anthropic.com',
    'generativelanguage.googleapis.com',
  ],
  // firewall-domains-omp.txt
  ompbox: [
    'api.anthropic.com',
    'api.openai.com',
    'auth.openai.com',
    'chatgpt.com',
    'generativelanguage.googleapis.com',
    'openrouter.ai',
    'api.groq.com',
    'api.mistral.ai',
    'api.x.ai',
    'api.deepseek.com',
    'omp.sh',
    'my.omp.sh',
  ],
  // #378 — documented minimal list, NOT imported: no upstream
  // `firewall-domains-hermes.txt` exists at the pinned ccbox commit, so
  // this row is derived from spike S24. Hermes's compiled default provider
  // is OpenRouter; the generated `$HERMES_HOME/config.yaml` points at the
  // deployment's MaaS host, which is deployment policy (the agent's
  // approved hosts), not a static vendor baseline. Update checks against
  // PyPI/GitHub are already in HARNESS_NETWORK_BASELINE_COMMON. The
  // refresh script stays ccbox-only; do not invent a mapping.
  hmbox: ['openrouter.ai'],
};

// Effective baseline for a harness: common ∪ harness-specific, deduped.
// Policy composition with agent hosts / admin allowlist is M9's job (9.3).
export function harnessNetworkBaseline(harness: Harness): readonly string[] {
  return Array.from(
    new Set([...HARNESS_NETWORK_BASELINE_COMMON, ...HARNESS_NETWORK_BASELINE[harness]]),
  );
}
