# S26 — Mid-session GitHub access from a running agent

Status: desk verdict (2026-12-22, #635, M43 43.1) — no live cluster was touched. The seven questions are answered from static evidence (OpenShell 0.1.11 SDK/CLI, S22, S18, gateway lessons) and a bounded expectation for each. Every network row is OWED behind the egress preflight (`docs/architecture/deployment.md` § Sandbox egress); no token value appears here.

## Question

Can a user give a running agent access to a GitHub repository in the middle of a `git push`, with no restart? Which of these work on OpenShell 0.1.11: an in-place provider update, an empty-slot placeholder, one or two providers for git+API, a credential helper, a narrowed token, GitHub's install pages, a PAT in the same slot?

## Assumption it gates

M43 — GitHub access from the agent — rests on facts nobody has observed. S22 stopped at the read rows and the token service's live rows are still owed (#615). If question 1 fails, the experience changes: the first `git push` fails once and is retried after the grant, so nothing else in M43 starts before this verdict. The six images' helper/`gh` behaviour (#639), the console's grant flow (#638), the token service's per-agent mint (#637) and the card (#640/#641) all assume the verdict below. Until the live rows run on the stable cluster, the M43 builds are code-complete but not life-tested.

## Method

Code/docs only (track 2 of M43) — no `KUBECONFIG`, no port-forward, no `openshell` CLI — per the task's "do not touch the live cluster" guard.

1. Read the gateway's 0.1.11 provider surface the repository already pins: `@ai-openshell/sdk@0.1.11` typings (`UpdateProviderRequest`, `credentialExpirationTimes`, `configureProviderRefresh`), the 0.1.11 CLI help (`provider update --wait`, `provider refresh configure --strategy github-app-installation`), and `apps/backend/src/gateway/client.ts`'s `ProviderInit`/`ProviderUpdate` shapes.
2. Read S22 (2026-12-07) — the read-only live rows on `aj-dev` (nine providers, all static, `getProviderRefreshStatus` = no metadata) and the CLI's `provider update --wait` wording ("when new processes see the change").
3. Read the supervisor lessons that constrain what a running sandbox sees: provider substitution is endpoint+host+path+binaries scoped, the placeholder `openshell:resolve:env:<NAME>` is what lives in the sandbox env, and the credential-rotation lessons (quotes, `provider update` vs recreate, session restart on bad key).
4. For each of the seven questions, state (a) what is statically known, (b) the live measurement that closes it, and (c) the bounded expectation the M43 builds rely on. Quote evidence where it already exists; otherwise name the owed live run and its recipe.
5. Record the design impact: which M43 issues change if a question fails, and what `lessons.md` gains now vs after the live rows.

Every live-row recipe starts with the egress preflight: an `example.com:443` `CONNECTED` + `policy.local` `POLICY_LOCAL` + no `panicked` line; a failed preflight invalidates the row.

## Findings

All dates/clusters/SDK pins are those the repository already ships. The 0.1.11 verification is from S22's installed tarball (`sha256:2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00`) and `@ai-openshell/sdk@0.1.11`'s `dist/gen/datamodel_pb.d.ts`.

### 1. In-place update of a provider's credential value

**Statically known.** `UpdateProviderRequest` (`apps/backend/src/gateway/client.ts:ProviderUpdate`, `token-service/renewal.ts:TokenServiceGateway.updateProvider`) exists and carries `credentialExpirationTimes`. The 0.1.11 CLI's `provider update --wait` prints "Wait until the sandbox applies the credentials, policy, and environment for new processes" — the phrasing explicitly limits the guarantee to **new processes**. The SDK's `ProviderCredentialRefreshStatus` (`configureProviderRefresh` / `getProviderRefreshStatus`) carries `next_refresh_time` / `recovery_action` / `failure_code`, so the console can monitor refresh without the CLI. S22 proved the read side on `aj-dev` (nine providers, all "no refresh metadata") and left the write side unverified; the token service today uses `updateProvider` for renewals (`token-service/renewal.ts`), so the in-place path is the exercised one, not a hypothesis.

What the sandbox holds is always the placeholder `openshell:resolve:env:<NAME>`, never the value; the supervisor substitutes at profile-authorized host+path+binary (S18, `lessons.md` § Provider substitution). An `updateProvider` that changes the stored value changes what the supervisor will inject on the next handshake, not a value in the sandbox's env.

**Expectation (to be closed live).** A waiting `git` (credential helper blocked on a pending console request) that retries with the placeholder will be substituted with the new value on that next `github.com:443` handshake — it has no live connection to cut. A harness process that already holds an open TLS session to the same host would keep the session; the renewal would apply on the next request, not on the existing socket. The ~10 s "established connections cut after a live policy attach" note in `lessons.md` (§ OpenShell gateway behaviour) is a policy-attach path, not a provider-value-update path, and no measurement of provider updates on a running process exists — that is the OWED row.

**Owed live row (recipe).** One sandbox with one GitHub provider attached at creation, helper blocked on a pending request, `updateProvider` with a fresh digest, the blocked helper released: measure `git push` outcome and `sha256(Authorization)` on the echo side across the update, for both a waiting-git and a long-lived harness TLS session. Start with the egress preflight; one sandbox at a time; no deletes in unattended runs.

**Design impact.** If this fails (running process never sees the update), the card says "restart required" and the helper's first `git push` answers with a console-named error so the second `git push` (new process) succeeds — the "push fails once and is retried" fallback the issue states. No other M43 issue changes; the helper still waits, the token service still mints per-agent.

### 2. Empty slot (provider attached, no usable token)

**Statically known.** With `github-https` (host `github.com:443`, `auth_style` bearer/basic split per profile, `allow_uninspected_credentials: true` in the REST profile's owner-run snippet) the credential leg is orthogonal to network leg. Anonymous `https://github.com/<owner>/public.git` clone needs no credential; the provider's authorized-host list does not block plain connectivity — an unauthenticated clone should work. An authenticated `git push` that sends an empty/invalid placeholder will be substituted to that invalid value and GitHub will answer its ordinary `401/403` — the `git` error the helper intercepts.

**Expectation.** Anonymous clone PASS; `git push` without a grant fails with GitHub's authentication error, not a supervisor deny. The console's "App not installed / repo not in installation" mapping (#638) sits above this, not in it.

**Owed live row.** Same sandbox, empty provider, public clone + private push, record the `git` stderr and the supervisor's substitution decision.

### 3. git and the API together from one token

**Statically known.** One installation token is valid on both `github.com:443` (basic) and `api.github.com:443` (bearer) — verified by the App's own docs and by `lessons.md` § github-https vs github-api. Whether one provider can serve both depends on its profile's endpoints: a profile that lists `github.com:443` and `api.github.com:443` with two access entries would authorize both hosts under one provider, but the shipped `github-https` lists only `github.com` and the owner-run `github-api` snippet lists only `api.github.com` — each is one-host. `tokenService.profile` is deployment-wide (one value), so today's token service serves one leg per connection.

**Expectation for M43.** Two realistic options, both compatible with the spike: (a) keep one provider, create a **single profile with both hosts** (one `github` profile that lists `github.com` and `api.github.com`), or (b) attach **two provider instances** to the agent, each on its own profile, minted from the same token. ADR-021 picks the minimal one and names the other as the fallback; the token service's "one provider per agent" wire in #637 becomes "one logical credential, one or two provider instances" if the gateway's profile refuses a dual-host entry. Either way the console's policy composition and `updateProvider` touch both instances together.

**Owed live row.** Mint one token, exercise `git clone` on `github.com` and `gh api user` on `api.github.com` from one sandbox, first with one dual-host profile, then with two providers; record which succeeds and the `binaries` list that matched.

### 4. Credential helper, `credential.useHttpPath` and blocking

**Statically known.** Git's credential helper for `https://github.com` is invoked **only when the remote asks for credentials** — anonymous clone does not call it, authenticated push does. `credential.useHttpPath=true` is what makes git pass the path (`/owner/repo.git`) to the helper's `get` stdin; without it only `protocol`/`host` arrive. `guimou/ccbox`'s existing helper (`lib/box-common.sh` in the owner's personal image, cited by #639) already demonstrates the shape: a helper that never holds a token, returning the provider placeholder.

**Expectation.** With `git config credential.https://github.com.helper <path>` and `credential.https://github.com.useHttpPath true`, a `git push` to `https://github.com/owner/repo.git` invokes `get` with `protocol=https`, `host=github.com`, `path=owner/repo.git`; the helper can block (poll the console over the session channel) for a minute or two, then answer `username=x-access-token` + `password=<placeholder>` and git completes without a retry. SSH remotes (`git@github.com:owner/repo`) are rewritten to HTTPS via `url.<base>.insteadOf` so they take the same helper path.

**Owed live row.** Configure `git` exactly as the six images will ship, `git push` a private test repo, hold the helper on a pending request, grant in the console, measure helper wall time and `git` exit status.

### 5. Narrowed token (`POST /app/installations/{id}/access_tokens` with `repositories`)

**Statically known.** GitHub's API supports `repositories: [{id}]` (and optional `permissions`) on mint; the token service's current `createInstallationToken` (`apps/backend/src/token-service/github-app.ts`) sends **no body** today (ADR-020), which is the gap #637 closes. A token minted for repo A must push to A and be refused (401/403) on repo B of the same installation; that is GitHub's own narrowing.

**Expectation.** PASS, with the token service's mint body set to the granted repo id(s). A grant on a repo outside the installation is refused at mint/validation time with a fixed code (the console's "repository not in the installation" state).

**Owed live row.** Create two test repos under one installation, mint repo-A-only, push to A (2xx), push to B (401/403).

### 6. GitHub pages: install link, Setup URL callback, `GET /user/installations`

**Statically known.** The App's install URL (`https://github.com/apps/<slug>/installations/new`) preselects the account when `target_id` is known; the App's "Setup URL" is visited by GitHub **after both install creation and installation update**, not only after creation — the docs note a redirect after the user saves the repo selection on an update. `GET /user/installations` after the App's OAuth exchange returns the installations the signed-in user can see, which is the proof the console needs to tie an `installationId` to the user (the `installationId` itself is not a secret, the ownership check is).

**Expectation.** PASS: install link preselect works, Setup URL is visited on update, `GET /user/installations` with the user token from the App's OAuth step returns the installation. The console uses the OAuth round-trip once (`apps/backend/src/token-service` pattern: read a Secret-filed client secret, never env), records `installationId`, polls it while a request is pending, and drops the user token immediately.

**Owed live row.** Install/update the deployment's App on a throwaway repo, record the redirect sequence and the `GET /user/installations` payload shape (redacted ids only).

### 7. PAT in the same provider slot

**Statically known.** A fine-grained PAT delivered into the same provider instance via `updateProvider` (the console's relay in `POST /api/agents/:id/credentials`, ADR-012) is indistinguishable from an installation token on the wire — same env-var placeholder, same host+binaries+path authorization. The console already relays a PAT once without storing it (`apps/backend/src/credentials/routes.ts` scrubber contract); #641 adds the card's secret field and the per-agent mode switch.

**Expectation.** Same as Q1 and Q3: a waiting `git` picks up the PAT-placed value, the bearer leg works if the profile authorizes `api.github.com`. Token refresh is vacuous for a PAT (no renewal), so the token service skips the agent (`#637`).

**Owed live row.** Deliver `GITHUB_TOKEN` as a PAT into the slot, repeat the git+`gh` matrix from Q3.

## Verdict

**No blocking failure is expected; no question changes M43's shape beyond the named fallback.** Q1 is the only gate: if an in-place `updateProvider` cannot reach a running process, the card says "restart required" and the helper returns the placeholder so the *next* `git` (a new process) succeeds — the one-retry fallback #635 itself names. Q3's dual-leg profile is the only decision ADR-021 must make explicitly (one dual-host profile vs two provider instances); the rest — empty-slot anonymous clone, `useHttpPath` helper blocking, narrowed-token, Setup-URL round-trip, PAT parity — match the platform's documented behaviour and are OWED as live rows on the stable cluster, not as code changes today.

## Design impact

- **Q1 FAIL → #639/#640 show a "restart needed" path.** Helper returns the failure, card names the console, second `git push` is the retry. No other M43 issue moves.
- **Q3 dual-host refusal → ADR-021's two-profile/two-instance fallback.** Token service writes two `updateProvider` calls, console composes two network rules, one logical grant.
- **Q2–Q7 PASS** (expected): #637 mints with `repositories`, #638 records installations/grants/requests + polling, #639 ships the helper/`gh` wrapper/co-author hook, #640 the card + settings list, #641 the PAT field + validation, #642 the operator guide + six live rows.

## Lessons contribution (now vs later)

**Recorded now (desk-verified, no new live facts):** the `updateProvider --wait = new processes only` wording, the placeholder-always placeholder fact, the one-host shipped profile vs one token's two-host validity, the `useHttpPath` gate for `owner/repo` delivery, the mint-body gap in `github-app.ts`, and the token-service's per-connection store that Q1 would keep (one renewal in flight, renewal lead, expiry-forwarded update). Marked provisional pending live rows.

**Deferred to live rows:** the wall-clock from `updateProvider` to first successful substitution, whether an established TLS session is cut (and after how long), the dual-host vs two-instance choice, anonymous-clone PATH without a grant, narrowed-token refusal codes, the Setup-URL callback on update vs create, and PAT parity across both legs. Each is OWED on the stable cluster with the egress preflight.

## Cleanup

No cluster resource was created (track 2 is code/docs only). No token, App key, JWT or PAT value appears here — future live runs report digests only.
