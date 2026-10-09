---
name: domain-rules
description: agents-jukebox's hard invariants and documentation rules as a review checklist — OpenShell-native workers, repos PVC + filesystem policy, credential handling, gateway auth, one image per harness, no ConfigMap/Secret mounts, PR-only git flow. Preloaded into the implementer, blueprint-implementer and reviewer agents via their autoloadSkills frontmatter; load it when writing or reviewing changes outside those agents.
hide: true
---

# agents-jukebox Domain Rules — Review Checklist

These are the non-negotiable rules for this repository. Every change must
comply. Violations break the product's integrity.

> **See also:** the `AGENTS.md` invariants (numbered 1–7) and the ADRs in
> `docs/architecture/adrs/` — these rules restate them as review checks.

## 1. OpenShell-native workers (ADR-001)

Workers are OpenShell sandboxes on the gateway's Kubernetes driver. Never
Apptainer-in-container, never plain pods bypassing OpenShell, never a
launch path that bypasses the OpenShell SDK.

**Check:** any sandbox-creation code path goes through the gateway's
Kubernetes driver via `@nvidia/openshell-sdk`. No local container runtimes
in the launch path.

## 2. Repos PVC + filesystem policy (ADR-003)

Every worker sandbox mounts the repos PVC at `/sandbox/repos` AND carries a
per-sandbox filesystem policy pinning the one working repository. No launch
path skips the policy.

**Check:** every create request the console composes includes the repos PVC
mount and the per-sandbox filesystem policy. A create without both is a
high finding.

## 3. Credential isolation (ADR-006)

Harness/LLM credentials never live in the console backend or sandbox env.
They attach per create via OpenShell providers (git, inference), injected
only for provider-profile-authorized endpoints. Secrets never go through
`--env` or volume mounts — the Kubernetes driver does not support
caller-selected ConfigMap/Secret mounts; do not add them.

**Check:** no secret value, token or API key in backend code, sandbox env
composition, or config files. Shared non-secret env is injected by the
backend at create time from its ConfigMap. A hardcoded credential or a
`--env` secret is a high finding.

## 4. Gateway authentication (ADR-001, invariant 4)

The gateway is never exposed unauthenticated: browser traffic via OIDC,
backend-to-gateway via service credential.

**Check:** no unauthenticated route to the gateway in UI code, backend
client code or Helm values. An anonymous access path is a high finding.

## 5. One image per harness (ADR-005, invariant 5)

Sandbox templates (`quay.io/guimou/<box>:<tag>`) are one per ccbox image.
Never bundle harnesses into one image; never hardcode an image that belongs
in a template value.

**Check:** harness-to-template mapping is data (template names), not
baked-in image logic. Five harnesses, five templates.

## 6. Git permissions (`.omp/RULES.md`)

Committing is allowed without asking — on the correct branch per
`CONTRIBUTING.md` (never `main`, never direct pushes to `dev`). Pushing to
any remote and creating a PR ALWAYS require the user's explicit permission
in the current conversation. NEVER force-push. NEVER amend and push a
branch the user has already reviewed without asking again.

**Check:** no push, no PR, no `git commit` on `main`/`dev`, no force-push
in any agent instruction or code path. Issue closing is the user's.

## 7. Documentation is the project's memory (`docs/README.md`)

`AGENTS.md` stays lean (index + invariants + instructions); knowledge lives
in `docs/` pointed at from there. ADRs are admission-gated — a decision
record exists only if a future engineer could plausibly get it wrong at
real cost without it. Spikes are recorded under `docs/project/spikes/`;
an unrun spike gates the surfaces that depend on it.

**Check:** a behavior/design change updates `docs/architecture/`,
`docs/project/status.md`, and ADRs where admission applies; obsolete docs
are removed. No gated surface built before its spike lands.

## 8. Verification discipline (`AGENTS.md` instructions)

Lint + typecheck + tests before completing work; UI changes verified in the
browser; sandbox behavior changes exercised against a real gateway, not
mocks only.

**Check:** completion claims carry gate evidence; a UI change without
browser verification or a sandbox change without real-gateway exercise is
a finding (stated as not-locally-verifiable when the runtime is absent).
