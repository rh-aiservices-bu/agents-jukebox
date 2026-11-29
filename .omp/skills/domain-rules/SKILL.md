---
name: domain-rules
description: agents-jukebox's hard invariants and documentation rules as a review checklist — OpenShell-native agent sandboxes, agent volume + filesystem policy, credentials relayed never persisted, authenticated console and gateway, one image per harness, no ConfigMap/Secret mounts, backend-enforced authorization, PR-only git flow. Preloaded into the implementer, blueprint-implementer and reviewer agents via their autoloadSkills frontmatter; load it when writing or reviewing changes outside those agents.
hide: true
---

# agents-jukebox Domain Rules — Review Checklist

These are the non-negotiable rules for this repository. Every change must
comply. Violations break the product's integrity.

> **See also:** the `AGENTS.md` invariants (numbered 1–8) and the ADRs in
> `docs/architecture/adrs/` (ADR-010 to ADR-014 are the Phase 3
> decisions) — these rules restate them as review checks. Verified
> platform facts are in `docs/project/lessons.md`.

## 1. OpenShell-native agent sandboxes (ADR-001, invariant 1)

Agents run as OpenShell sandboxes on the gateway's Kubernetes driver.
Never Apptainer-in-container, never plain pods bypassing OpenShell, never
a create path that bypasses the OpenShell SDK.

**Check:** any sandbox-creation code path goes through the gateway facade
(`apps/backend/src/gateway/`, the only SDK runtime connection; importing
the `SdkError` class to classify a facade error is allowed and opens no
connection). No local container runtimes, no direct pod creation.

## 2. Agent volume + filesystem policy (ADR-010, invariant 2)

Every agent sandbox mounts its agent PVC at `/sandbox/home` (plus the
optional shared volume at `/sandbox/shared/<name>`) AND carries a
per-sandbox filesystem policy granting `/sandbox` (the parent of both
mount points) under `hard_requirement`. A mount at `/sandbox` itself is
rejected by the 0.1.10 driver. No create path skips the policy.

**Check:** every create request the console composes includes the agent
volume mount and the policy; `read_write` never contains `/`; policy
changes trigger a recreate (filesystem policy is startup-only). A create
without both is a high finding.

## 3. Credentials never persisted (ADR-012, invariant 3)

Harness/LLM/tool credentials are never persisted by the console: not in
the database, env, logs or chart values. They are relayed once to
OpenShell providers and referenced by name afterwards. Secrets never go
through `--env` or volume mounts — the Kubernetes driver does not support
caller-selected ConfigMap/Secret mounts; do not add them (invariant 6).

**Check:** the relay route stores only `{name, provider_name, hosts,
env_var}`; its body is excluded from request logging; a log-scrubber test
exists; no secret value in backend code, migrations, sandbox env
composition, chart values or config files. Shared non-secret env rides the
inline spec `environment` only. A persisted or logged secret is a high
finding.

## 4. Nothing unauthenticated (ADR-011, invariant 4)

Every `/api/*` route except `/api/health`, `/api/ready` (#182) and
`/api/auth/*`, and every `/term` websocket upgrade, requires the Keycloak
session (session JWT or single-use ticket). Backend-to-gateway uses the
service credential.

**Check:** new routes register `authenticate` (or `requireAdmin`); the
websocket rejects before upgrade; no anonymous path to the gateway in UI,
backend or Helm values. An anonymous access path is a high finding.

## 5. One catalog entry per harness (invariant 5)

Each harness key has one catalog row carrying a full digest-pinned image
(`<registry>/<repo>:<tag>@sha256:<digest>`); two keys may share an image;
never bundle several harnesses into one image. The registry is an
administrator's choice (a private mirror is legitimate) — the digest pin
is the supply-chain guarantee — and the shipped defaults come from
`quay.io/guimou/<box>`. A catalog image change is security-sensitive and
audited (#194).

**Check:** harness-to-image mapping is catalog data, not baked-in logic;
every image is a registry-qualified digest pin; no check or document
treats the registry as the rule.

## 6. Backend-enforced authorization (ADR-011, invariant 8)

Every agent operation is authorized in the backend against owner,
shared-with principals (user or group) and the admin group. The UI is
never the only gate.

**Check:** every agent route resolves the agent through the shared
authorization helper before acting; route tests cover owner / shared user
/ shared group / admin / stranger / unauthenticated. A route that trusts a
client-supplied owner or role is a high finding.

## 7. Git permissions (`.omp/RULES.md`)

Committing is allowed without asking — on the correct branch per
`CONTRIBUTING.md` (never `main`, never direct pushes to `dev`). Pushing to
any remote and creating a PR ALWAYS require the user's explicit permission
in the current conversation. NEVER force-push. NEVER amend and push a
branch the user has already reviewed without asking again.

**Check:** no push, no PR, no `git commit` on `main`/`dev`, no force-push
in any agent instruction or code path. Issue closing is the user's.

## 8. Documentation is the project's memory (`docs/README.md`)

`AGENTS.md` stays lean (index + invariants + instructions); knowledge lives
in `docs/` pointed at from there. ADRs are admission-gated and superseded,
never deleted. Verified platform facts go to `docs/project/lessons.md`.
Spikes are recorded under `docs/project/spikes/`; an unrun spike gates the
surfaces that depend on it (S11 gates the network allowlist composition).

**Check:** a behavior/design change updates `docs/architecture/`,
`docs/project/status.md`, `lessons.md` and ADRs where admission applies;
obsolete docs are removed. No gated surface built before its spike lands.

## 9. UI pattern (ADR-013)

PatternFly 6 only, `pf-v6-` classes, `--pf-t--` tokens, no hardcoded
colors; the shell and contexts follow `rh-aiservices-bu/sardeenz`; both
themes verified; session token never in `localStorage`.

**Check:** a UI diff with a `pf-v5`/bare `pf-` class, a hex color outside
assets, or a new shell component that duplicates a sardeenz one is a
finding.

## 10. Verification discipline (`AGENTS.md` instructions)

Lint + typecheck + tests before completing work; UI changes verified in
the browser in both themes; sandbox behavior changes exercised against a
real gateway, not mocks only.

**Check:** completion claims carry gate evidence; a UI change without
browser verification or a sandbox change without real-gateway exercise is
a finding (stated as not-locally-verifiable when the runtime is absent).
