# ADR-020 — Short-lived GitHub App installation tokens: a singleton token service beside the console

Status: decided (2026-12-08, M29 28.4) · **amended 2026-12-22** (§ Amendment: per-agent, repository-scoped mint on GitHub App tokens, #637, ADR-021 — live rows OWED) · implements #389 · builds on
ADR-012 (relay, never persist), ADR-015 (structured audit lines) and the
invariants 3 (credentials never persisted by the console) and 6 (secrets are
files, never env values) · evidence: spike
[S22](../../project/spikes/S22-short-lived-credentials.md) (partial verdict,
2026-12-07) · the owner's 2026-12-03 decision on #389 (one Kubernetes Secret,
two Apps, a sandbox holds only a placeholder).

## Context

Agents that work around the clock need GitHub access that does not outlive a
bounded window: a GitHub App installation token expires within one hour by
GitHub's own rule, and the private key it is minted from must never reach a
sandbox, a log, the database or the console's chart values (invariant 3).
Spike S22 established on OpenShell 0.1.11 that:

- the gateway itself offers a `github-app-installation` refresh strategy and
  the pinned SDK exposes `configureProviderRefresh` / `getProviderRefreshStatus`;
- the console has **no provider-instance update path** (`createProvider`,
  `getProvider`, `deleteProvider`, `listProviders` only) — `updateProvider`
  would be new facade surface;
- the gateway's refresh write rows remain unverified (they need a throwaway
  App key and a provider write the owner had not authorised), and the
  strategy makes the **gateway** the minting authority: the App private key
  would be handed to it as material and stored there — a second long-lived
  copy outside the one Secret the owner restricted.

The console's relay is a one-shot write (ADR-012): a credential is delivered
once and referenced by name afterwards, so it cannot carry a value that must
change every hour.

## Options

1. **Gateway-managed `github-app-installation` refresh.** The console
   configures the strategy through the SDK and the gateway mints and
   rotates. Pros: no new workload. Cons: a second long-lived copy of the
   App key lives in the gateway's refresh state (against the owner's
   one-Secret custody rule), the write path is unproven on 0.1.11, and no
   code of ours calls GitHub, so a fake GitHub API cannot test it.
2. **A token service that mints and delivers the token itself.** A
   singleton workload of the console image owns the minting loop, reads the
   App key from the one mounted Secret, and writes one provider instance's
   credential value with `createProvider` / `updateProvider` and a
   per-credential expiry. Pros: the owner's custody boundary holds exactly;
   the fake-API seam is testable; the value the gateway stores always lives
   ≤1 h. Cons: one more workload and a new facade member.
3. **No service — a manually rotated PAT** (the status quo,
   `infra/dev-install/providers.md` § 3). Pros: nothing new. Cons: it is the
   expert step this issue exists to remove, the value is long-lived, and it
   cannot meet "no key in a sandbox" with a rotation cadence.

## Decision

**Option 2.** A second Deployment of the same image runs
`apps/backend/dist/token-service.js` in the release namespace, opt-in
(`tokenService.enabled=true`, default **off** so the default render is
unchanged):
one replica, `strategy: Recreate`, no database, no ServiceAccount token, no
Service, no Route, no console API — its only surface is the kubelet's
`GET /health`. It reads each GitHub App private key once at boot from ONE
existing Kubernetes Secret mounted at `tokenService.keyDir` (the env carries
the directory PATH only), registers the keys and every minted token with the
existing log scrubber, mints an RS256 App JWT (`jose`, already a dependency)
and exchanges it at `POST /app/installations/{id}/access_tokens`, then
delivers the token into one OpenShell provider instance per configured
connection under the profile's credential-key names, together with
`credentialExpirationTimes` = GitHub's `expires_at`. Each connection has its
own wake-up, at most `tokenService.pollMs` apart and shortened to land on its
own renewal point, so a slow delivery for one never delays another; it
re-mints when at most `tokenService.renewBeforeMs` remain — refusing to boot
when that lead is below twice the poll, so a wake-up can never step over the
point — and allows at most one in-flight renewal per connection. The console keeps the
**binding** half: an admin registers the instance
(`POST /api/admin/shared-providers`) and an owner attaches it
(`PUT /api/agents/:id/shared-providers`), unchanged (ADR-012).

The gateway-managed strategy (option 1) stays the documented revisit if the
owner-gated live rows show that an in-place `updateProvider` cannot keep a
running process working across renewals ("two hours uninterrupted") — the
decision point is the live row's evidence, not a rewrite of this ADR.
Option 3 is rejected: it is the expert step the issue removes.

## Consequences

- **Custody.** One Kubernetes Secret, mounted by the token-service pod only,
  read into memory, never written back, never logged, never an env value,
  never a chart value, never in the database (the service has none), never
  in a sandbox spec. The gateway only ever holds ≤1 h tokens.
- **One image.** The service is a second entrypoint of the console image
  (ADR-013), not a new app, image or release lane; it reuses
  `createGatewayClient`, `buildLoggerOptions` (which installs the scrubber)
  and `loadShutdownConfig`.
- **One new facade member.** `updateProvider` (`UpdateProviderRequest`) and
  the optional `credentialExpirationTimes` on `ProviderInit` are added to
  `gateway/client.ts`; the token service is the first caller and sends only
  the fields it owns (no `config`, no credential handles).
- **Renewal, not revocation API.** Removing a connection from the chart and
  rolling the Deployment stops every renewal; the last token dies at
  GitHub's own `expires_at` (≤60 min) — "within one renewal period",
  enforced by GitHub. Deleting the provider instance is the immediate cut;
  the supervisor-snapshot caveat (`docs/project/lessons.md` § Credential
  relay) means the live-cut behaviour is only claimed once observed.
- **No audit event.** The token service is a separate Fastify instance
  outside the console's route table — the same named exclusion as the maas
  proxy (ADR-015). Its trail is its own fixed delivery log line
  (`token-service: installation token delivered` with connection, provider,
  expiry and target count; failures carry the fixed code vocabulary).
- **No database, no migration.** The config is the chart; "does the
  provider exist" is a gateway read; the last mint's expiry is in memory. A
  restart mints and re-delivers — the correct behaviour, not a loss.
- **Prerequisites the operator owns.** The chosen provider profile
  (`github-https` by default) imported platform-scoped, and the gateway
  admitting credentialed `github.com:443` rules (ADR-012 § Amendment
  2026-11-27, `deployment.md` § Credentialed hosts and L4-only rules):
  without it every start that attaches the provider answers
  `502 credential_rule_l4_only`.
- **The sandbox holds a placeholder only.** The profile substitutes at the
  endpoint; the sandbox env carries `openshell:resolve:env:<NAME>`, never the
  token (S18/S22 lessons). The token service writes to no sandbox.
- **Not narrowed per repository or per agent.** The installation token is
  installation-wide; the App is installed on the orchestra's one repository
  (#402). Narrowing is a later feature.
- **Live rows are owner-gated and OWED.** Deployment, an agent working >2 h
  across ≥3 renewals, removal-within-one-period, the no-value-surfaces row
  and a mid-window pod restart are recorded in #389; none is claimed before
  quoted evidence, each behind the egress preflight.

## Amendment 2026-12-22 — per-agent, repository-scoped mint (M43 43.3, #637, ADR-021)

Context: ADR-020 fixed one token per installation, installation-wide, chart-listed, no database. M43 needs one token per agent scoped to its granted repositories, changing while the agent runs, with a second leg (PAT) on the same slot. The narrow shape of #389 is still correct for the orchestra.

Decision:

- **Two paths through one service.** Chart-listed connections stay: boot-fixed, installation-wide, no run-time input — the orchestra's two Apps. The per-agent path is additive: the token service learns `(agent, installation, repositorySet)` at run time from a console API it polls, carries `repositories: [{id}]` (and optional reduced permissions) on `POST /app/installations/{id}/access_tokens`, and delivers into **one logical provider per agent** (one instance when `tokenService.profile`'s single profile authorizes both `github.com:443` and `api.github.com:443`; otherwise two instances written together).
- **Renewal stays ADR-020's, per agent.** Each agent has its own wake-up at most `pollMs` apart and shortened to its renewal point; renewal lead, one in-flight per agent, expiry forwarded as `credentialExpirationTimes`. Removing a grant drops it from the next mint; removing the last grant (or stopping/deleting the agent) stops renewals; an agent that carries a PAT is skipped by the service.
- **No database on the token service.** The grant store is the console (the `github_installations` / `github_repo_grants` / `github_pending_requests` migration of #638); the token service reads it through a console endpoint scoped to its own call, never directly.
- **Custody unchanged.** One Secret (`tokenService.githubAppSecretName` mounted at `tokenService.keyDir`, PATH only), scrubber-covered mints, ≤1 h tokens on the gateway.

Consequences: the service's `connections` is still validated 1..16; the per-agent mint body is covered by the fake GitHub API seam (`apps/backend/src/token-service/github-app.ts`); `deployment.md` and the token-service runbook add the dual-host profile alternative (S26 Q3) and the `repositories` payload. The "Not narrowed" row above is struck for the per-agent path.

Evidence: ADR-021, S26 (desk, live rows OWED).
