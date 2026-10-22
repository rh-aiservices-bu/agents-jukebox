# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-22 — **Phase 3 (Agent portal) opened; redirection
recorded.** Phases 0–2 are closed. The code on `dev` (0.3.3) is still
the Phase 0–2 launcher; it is the starting point Phase 3 reshapes, not
the target.

## Current phase / milestone

Phase 3 — plan drafted in [`plans/phase-3.md`](plans/phase-3.md),
decisions in ADR-010 to ADR-013, GitHub milestones M6–M11 with one issue
per plan item. **Next: M6 — Harness runs** (ccbox images usable by the
sandbox uid, harness started at launch, first real LLM answer).

M7 in progress on `milestone/m7-platform`: 7.1 single image (#72) — one
Fastify image serves API, websocket and SPA; chart = one
Deployment/Service/Route. 7.2 PostgreSQL store (#73) — `pg` pool,
advisory-locked migrations, chart StatefulSet; live DB deploy verify on
cluster. 7.3 Keycloak login on the console (#74) — OIDC Authorization
Code + PKCE flow, HttpOnly session cookie, a single global `/api/*` auth
gate with CSRF Origin check, admin role from the groups claim,
single-use `/term` tickets; `console.auth.*` chart values; live gateway
login verify still pending (not yet exercised against a real Keycloak
realm from the console — tracked before this item is marked done end to
end).

## What works today (0.3.3 on `dev`, live-validated 2026-10-19/22)

- Deployable with the Helm chart into the `openshell` namespace next to
  the gateway: backend + frontend images, Route, repos PVC, shared-env
  ConfigMap, mTLS client cert, OIDC service credential wiring for the
  gateway (`backend.openshell.oidc` in 0.3.3; `console.openshell.oidc` since #72).
- Sandbox create / list / status / logs / stop / start / delete through
  the backend facade over `@nvidia/openshell-sdk`, deterministic
  requestIds with the bump-once retry.
- Per-sandbox filesystem policy composed on every launch
  (`hard_requirement`, `/dev/pts`, state dirs).
- tmux + xterm.js terminal bridge over `/term/<name>`.
- Provider attachment by name (`m8-*` MaaS providers; `github-clone`),
  substitution verified end to end with `curl`.
- Keycloak realm, clients and group mapper documented
  (`docs/architecture/keycloak-configuration.md`).
- Console login (#74) implemented and unit/integration-tested against a
  fake IdP: OIDC code+PKCE flow, session cookie, auth gate, admin role,
  `/term` tickets — not yet exercised against a real Keycloak realm from
  the console (no login page yet either; reachable via
  `/api/auth/login` until the UI shell lands, #75).

## What does not work or is not kept

- **No harness has ever run through the console**: the default command
  is a login shell and the ccbox `claude` binary is not executable by
  the sandbox uid (`lessons.md` § ccbox images). M6 closes this.
- Repo list, clone flow and sweeper, `<harness>-<repo>` naming, second
  worker warning, editor Select, central `.config/AGENTS.md` symlink:
  retired by ADR-010; removed in M8 item 8.7.
- Six sandbox templates and `seedHarnessTemplates`: retired by ADR-010;
  removed in M8 item 8.4.
- Issue #36 (exec-stream truncation on large clones): closed as not
  planned; the finding is in `lessons.md`.
- PR #33 (spike S10, Omnigent gap analysis): docs-only; merge or close
  is the user's call.

## Dev cluster state

Rebuilt from scratch 2026-10-19 (`lessons.md` § Stack). Gateway in
`openshell` with `allow_driver_config=true`, resource admission on,
unauthenticated (mTLS registration) until the OIDC enable (#52, carried
into M7). Six profiles imported `--global`; providers `github-clone` and
five `m8-*` exist. `repos-pvc` created by the chart; `.config/AGENTS.md`
seeded. Console release rev at backend 0.3.3 / frontend 0.3.3.

## Known limitations / debt

- Shared agents will share storage, credentials and session (ADR-011).
- `sub_path` mount variant untested (not needed by ADR-010).
- S3 residuals unobserved: 4 MiB pending-stdin and 60 s idle bounds.
- Harness Select renders bare text (cosmetic; the shell is replaced in
  M7 anyway).
- `.omp/` orchestration skills and `docs/development/agent-profile.md`
  describe the Phase 0–2 layout (repos PVC, templates); refresh when
  the Phase 3 code lands.
- Console admin detection (#74) is unverified on the dev realm: the
  `agents-jukebox-admins` group does not exist yet (only
  `agents-jukebox-users` does, #52), and the console client's groups
  mapper needs its **Add to ID token** flag confirmed ON (not just the
  claim existing) or every user — including admins — gets `roles: []`.
  The backend logs a warning naming the missing claim if this is
  wrong; check that log first if admin detection looks broken.
