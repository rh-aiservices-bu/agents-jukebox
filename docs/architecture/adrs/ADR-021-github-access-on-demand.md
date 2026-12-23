# ADR-021 — GitHub access on demand from a running agent

Status: decided (2026-12-22, M43) · implements #636 (43.2) · amends
ADR-012 (a relay that lands on a running sandbox) and ADR-020 (the
token service becomes per-agent and repository-scoped) · builds on
ADR-015 (audit), ADR-016 (session channel), ADR-017 (delegated path
as prior art for a bearer shape the console rejects elsewhere),
invariants 3 (never persist a credential), 4 (nothing unauthenticated
except the reviewed health/ready/auth paths), 5 (digest-pinned image
per harness), 6 (secrets are files), 8 (backend-enforced authorization)
and 9 (no conversation content in logs, audit or the DB outside the session
tables) · evidence: spike
[S26](../../project/spikes/S26-mid-session-github-access.md) (desk
verdict 2026-12-22, live rows OWED on the stable cluster), spike
[S22](../../project/spikes/S22-short-lived-credentials.md) (read rows
2026-12-07, nine providers static), spike
[S18](../../project/spikes/S18-session-channel.md) (dial-out), the
owner orientations of 2026-12-18 in #636, and the code cited per decision
below.

## Context

M43 lifts what `docs/project/overall-plan.md` § Not in this phase called
"a user-facing 'Connect GitHub' flow" out of the deferred list and makes
it a first-class product path: the agent, through `git` or `gh`, asks for
a repository; the user answers in the console; the request completes
without leaving the console and without an operator. Three positions in
the existing records block that without counter-argument.

First, ADR-020's token service is deliberately the narrow one: one token
per App installation, installation-wide, chart-fixed, no database, no
per-agent scope, a second Deployment of the same image that owns the
mint loop and writes one provider instance per connection named in the
chart. For the orchestra that shape is sufficient — exactly one
installation, exactly one bound repository, the operator installs the App
— and the ADR closes with "narrowing is a later feature". M43 is that
later feature.

Second, ADR-012's relay is "relayed once to OpenShell providers and
referenced by name afterwards". The path is `POST
/api/agents/:id/credentials` for harness/LLM credentials: the caller
POSTs name/env/hosts/value, the backend creates the provider, records
the reference and never logs the value, rotation is delete+create. What
ADR-012 does not say is whether a credential that changes every hour, or
a user token entered on a card mid-push, can be applied to a sandbox
that already runs without recreating it. The invariant the ADR keeps is
that the sandbox never holds a value, only the placeholder
`openshell:resolve:env:<NAME>`, and the supervisor substitutes at
authorized host + path + binaries.

Third, `overall-plan.md` deferral was honest when it was written:
S22 stopped at the read rows, the token service had no live proof that a
running sandbox keeps working across a renewal ("two hours
uninterrupted"), and no measurement existed of whether an in-place
provider update reaches a running process. Spike S26 was created to
settle exactly that before the build — its live rows are still owed
because the task's guard forbids touching the live cluster.

The orientations the owner settled on 2026-12-18 (in #636) are taken as
given here and are not re-argued: the request is raised by `git` through
a credential helper, not by the model; the agent may ask for any
repository and only its owner's click grants it; the sandbox holds only
the placeholder in both App and PAT cases; the console learns of changes
on GitHub by polling while a request is pending, so no new
unauthenticated route (invariant 4) is introduced — no webhook.

## Options

1. **Keep ADR-020 unchanged; M43 works with the installation-wide provider the token service already writes.** Rejected: every agent that attaches the provider would reach every repository in the installation, and granting a second repository would require the operator to edit the chart and roll the token service — exactly the operator step M43 exists to remove.
2. **Keep the one-shot relay (delete+create, next-start only) and teach the card to delete the provider, recreate it and ask the user to re-run `git push`.** Rejected: the owner's experience requirement is "one click when the App already covers the repo"; a push that always fails once before the next push works does not meet it when S26's Q1 is expected to PASS, and it makes the long-lived `git` wait in #639 impossible.
3. **Gateway-managed `github-app-installation` refresh** (`configureProviderRefresh` / `getProviderRefreshStatus`, `ProviderCredentialRefreshStrategy.GITHUB_APP_INSTALLATION = 7` in `@ai-openshell/sdk@0.1.11`). Rejected for the same custody reason as in ADR-020: the App private key would live a second time in the gateway's refresh state, outside the one Secret the owner restricted to `tokenService.githubAppSecretName`. ADR-020's revisit clause still applies: if S26's live rows prove that no in-place update can keep a running process working, the strategy is re-evaluated. Not today.
4. **One provider per agent, one token per agent scoped to its granted repositories, in-place `updateProvider` with expiry, console as the grant store, helper over the session channel (chosen).** The token service learns (agent, installation, repository set) at run time and mints `POST /app/installations/{id}/access_tokens` with `repositories` (and optionally reduced permissions); the console polls GitHub while a request is pending, records which installations belong to which user, which repositories each agent may use, and the pending request itself; the helper waits on the session host over the existing channel. A PAT follows the same card, the same provider slot and the same `updateProvider` call, verified where the decision below allows.
5. **User tokens (OAuth refresh tokens) as the App alternative.** Rejected on invariant 3: a refresh token is long-lived and, once held by the console or the token service, can mint fresh access tokens indefinitely — a secret the console would have to persist or relay with rotation machinery of its own. M43 picks the one-shape solution the owner asked for: the sandbox holds only the placeholder, and the only long-lived material the token service holds is the one App private key per connection that already exists in its mount.
6. **A per-repository provider per grant (one provider, one repo).** Rejected: every new grant would mean a new provider instance + a new network rule + a new env var, and the harness would need to know which var to present per remote — more surface, no stronger confinement than one token scoped to the granted set.

## Decision

### 1. Provider slot: one per agent, attached at creation, updated in place

Every agent gets a GitHub provider at creation (`apps/backend/src/agents/runtime.ts:composeAgentCreateRequest` already does the per-agent network-policy attachment for the channel host; M43 adds the same for `github.com` and `api.github.com`). The provider is the stable, always-present slot — its **initial** credential is a non-functional sentinel so an anonymous clone of a public repo (which never calls the helper) still works, and a private `git push` without a grant fails with GitHub's ordinary authentication error (S26 Q2). After any grant — App or PAT — the backend calls `updateProvider` on that same instance with `credentialExpirationTimes` = `expires_at` for App tokens and no expiry for a PAT. The in-place wording is load-bearing: the helper's bound wait (S26 Q1 expectation) is valid only if the next handshake carries the new substitution; S26's `--wait = new processes only` phrasing is recorded and its `git push` live row is OWED.

**Fallback if Q1 FAILs:** the card states "restart required" and the helper returns a console-named error; the user's second `git push` (new process) succeeds. No other M43 issue moves — the fallback is one extra push, not a different architecture.

### 2. Token service: per-agent, repository-scoped, chart connections stay

The token service gains a run-time input the console owns — the set of `(agent, installation, repositories)` — through a **console internal API** the token service polls (`GET /internal/github-grants` — gateway-mTLS + OIDC client-credentials bearer, no new unauthenticated route, see §3). A direct database read was considered and rejected: it would give the token service a Postgres dependency and a second write surface, amending ADR-020's "no database" guarantee in the wrong direction. The chosen surface is therefore `no DB stays, add one internal, mTLS-guarded read-only API` — ADR-020's "no database" guarantee stands, with one new internal route named explicitly. The mint request carries `repositories: [{id}]` (and optional reduced permissions); a grant naming a repository outside the installation is refused by the console before the mint with a fixed code, so S26 Q5's `repositories` narrowing is exercised.

Each agent has one logical provider (one instance when `tokenService.profile`'s single profile authorizes both `github.com:443` and `api.github.com:443`; two instances when the gateway's profile validation refuses a dual-host profile — the two shapes are indistinguishable to the console and the token service updates both together). Renewal, lead, poll, expiry-forwarding and "at most one renewal in flight per connection" are ADR-020's, lifted from connection-scoped to agent-scoped. Removing a grant drops it from the next mint; removing the last grant (or stopping/deleting the agent) stops renewals. Whether GitHub revokes the live token is GitHub's own expiry — S26 Q1's OWED live row measures the wall-clock and the "existing TLS session" note, and the M43 guide records what is observed, not what is hoped.

The **chart-configured connections** of ADR-020 keep working unchanged for the coding orchestra (two Apps, 16-slot boot list, `github-https` default profile, `github-api` owner-run profile for the REST leg). The per-agent path is additive.

### 3. Console: installations, grants and pending requests; no new unauthenticated route

The deployment's App is configured by reference — `clientId`, `slug`, `clientSecret` read from a mounted Secret file (invariant 6; `console.auth.clientSecretPath` already exists for the OIDC confidential-client path). Off by default; with it unset nothing changes for a deployment without the App.

A user's installation is recorded **only after GitHub confirms it belongs to them**: the console runs the App's OAuth exchange (Setup URL → callback) once, then `GET /user/installations` with the one-time user token to prove that `installationId` belongs to the signed-in `sub`; the user token is dropped immediately and never stored, the `installationId` is stored (not a secret). Repository grants are `(agentId, installationId, repository)` triples: `list`, `add`, `remove`, owner-or-admin (invariant 8) and one audit line per write carrying ids only (ADR-015). A migration adds `github_installations`, `github_repo_grants` and `github_pending_requests` (no `token` column anywhere).

A pending request is created when the **session host** reports that `git` asked for `owner/repo` (S26 Q4: the helper speaks to the host over `credential.useHttpPath=true`, the host relays over the session channel in a new frame type; protocol version is bumped, older hosts are refused clearly). The console resolves it to one of `{allowed, needs_grant, not_in_installation, app_not_installed, waiting_for_org_owner, not_possible}` by polling the installation while the request is pending (no webhook — invariant 4). The poll interval and the per-agent pending cap are deployment settings; a request expires after a bounded wait. Every agent's GitHub provider and its per-sandbox network policy exist from creation, so a later grant changes only the value.

### 4. Identity: the agent acts as the App bot; the user is co-author on commits

The App installation token's actor is the bot (`app[bot]`), not the signed-in user; the harness's commit hook adds the user as `Co-authored-by` (`TRAILER` line) when the provider was minted as an App token, and does nothing when it carries a PAT (the PAT already acts as the user). User-token minting with refresh tokens is not introduced — invitation 3, second paragraph, applies: a long-lived refresh token would violate invariant 3 without a new persistence and rotation story, and the owner did not ask for it.

### 5. Personal access token: one mode per agent, same provider slot

The card's second branch — fine-grained PAT — opens a secret field with a link to `github.com/settings/tokens?type=beta` and the advice "limit it to this repository, Contents + Pull requests in write" (S26 Q7 expectation). The value passes through the console once, into the agent's GitHub provider slot (invariant 3 — relayed once, never stored, never logged, never in audit; the scrubber path in `credentials/scrub.ts` and `token-service/server.ts` covers it, and no token, key, JWT or PAT value appears in `S26-…md` or a log). Invariant 9 holds: the token never traverses the chat.

Before relaying, the console proves the token can push to the requested repository by an authenticated `GET /repos/{owner}/{repo}` (and a permission probe where the GitHub API allows without side effect) under the token; the refusal is a fixed code that names the console, not GitHub's body. The waiting `git` completes subject to S26 Q1; if not, the card shows "restart needed" (Q1 fallback). One mode per agent: a PAT replaces the App's token and the token service skips the agent; picking the App later replaces the PAT. An expired/revoked token brings the card back at the next push. The owner can remove the token from the agent's settings; the write and the removal are each audited once, with ids only. The card states that a PAT is not narrowed by the console — the agent reaches everything the token reaches.

This does not create a "PAT per user": storing a user's vaulted PAT and reusing it across agents would make the console a secret store with the rotation and scoping duties ADR-012 exists to avoid. One PAT per agent, one relay, one audit line.

### 6. Separation from the orchestra Apps

The deployment's App (M43) is separate from the two orchestra Apps the owner commissioned for #402: different installation ids, different provider instance names, different chart keys (`orchestra.apps` vs `tokenService` + the new `console.auth.githubApp`). An implementer cannot mint with the deployment's App and a user cannot use the orchestra's provider by naming it — the former is a provider-name mismatch, the latter a grants check.

### 7. Channel, images and contract

The helper's protocol rides the existing session channel (`apps/session-host/src/channel/` + `apps/backend/src/sessions/channel.ts`): one new frame type for "may this agent use `owner/repo`?", a protocol `SESSION_PROTOCOL_VERSION` bump, `useHttpPath` so `owner/repo` is delivered, SSH rewrites via `url.<base>.insteadOf`, `gh` raising the same request on API 401. The six images (`images/<key>`) ship `git` configured with the helper for `https://github.com` + the path passthrough, a `gh` wrapper and the co-author hook; `docs/architecture/harness-image-contract.md` gains entries 17–19 and the digest pins in `harnesses` (invariant 5) are updated.

## Consequences

- **Amended records.** ADR-012: a relay may land on a running sandbox via `updateProvider` (one provider per agent, sentinel → real token → PAT, same audit shape). ADR-020: the token service has a run-time, per-agent, per-repository surface and mints with `repositories` (plus a console API, chart connections unchanged). `overall-plan.md` and `phase-5.md` move the Connect GitHub experience from "Not in this phase" to M43. `AGENTS.md`'s ADR index and `docs/README.md` gain the ADR.
- **Custody and logs.** The second Deployment (token service) still reads each App private key once from its one Secret and never writes a token to env/log/DB/chart (ADR-020 custody). The console never persists a token either (App token: token service holds ≤1 h; PAT: one relay, then only the expiry the gateway stores). The `token-service: installation token delivered` and `github.access-request` / `github.grant` audit lines carry ids, codes and sizes only (invariants 3 and 9; `__tests__/audit-coverage.test.ts` gains the two cases).
- **Network and profiles.** The operator imports the one profile the token service needs (`github-https` by default; dual-host `github-https+api` if the gateway accepts it, else two profiles and two instances) and admits `github.com:443` + `api.github.com:443` for credentialed traffic (the #212 L4 rule, `deployment.md` § Credentialed hosts). Without it every agent start answers `502 credential_rule_l4_only` — BLOCKED on prerequisite, not a code defect.
- **Scope of narrowing.** One agent's token reaches exactly its granted repositories (S26 Q5). Cross-repo data exfiltration is bounded by that set, not by goodwill; revoking a grant shortens the next token, and GitHub enforces expiry.
- **Live rows are OWED.** Q1 wall-clock + existing-session behaviour, Q2 anonymous clone + auth error, Q3 dual-leg profile, Q4 helper blocking + `useHttpPath`, Q5 repo-scoped refusal, Q6 Setup URL callback on update, Q7 PAT parity — each behind the § Sandbox egress preflight — plus "three renewals uninterrupted", "no value in env/log/DB" and "revoke within one period" live with M43's operator guide. Until quoted evidence lands, the spike's "one-retry fallback" is the documented path.
