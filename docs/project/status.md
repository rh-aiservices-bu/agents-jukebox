# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-07 (**0.8.0 is released; M24, M25 and M26 are merged;
M33 is complete on its milestone, 0.8.1 next**).
`main` = `6d877edb8` with tag **`v0.8.0`**; `dev` = `a4606d4f7` (M25, then
the M26 merge, then the release merge). `aj-dev` runs the M26 console
image `milestone-m26-declarative-lifecycle-c4e813d@sha256:b67a2a53…`
(helm rev 32) — boot evidence only: it predates the last idle-guard fixes,
and the M26 live gate rows are **owed** by the owner
(`.omp/plans/m26-gate-runbook.md`). Gateway **OpenShell 0.1.11**.

Open on the M26 side: **#462 (HIGH)** — two narrow claimed-stop/wake
interleavings (#374 stays open); **#461 (LOW, UI)** — a late Retry can
restore the wake banner for a deleted session; **#377** stays open until
the seven live rows have quoted evidence. Everything else in M26 is
merged and CI-green.

## Repository

- `dev` = `a4606d4f7` — M24 (PR #441), the 0.7.0 release docs (#446),
  M30 (PR #448), M25 (PR #459) and M26 (PR #453). `main` = `6d877edb8`
  (0.8.0). CI green at each merge.
- `milestone/m30-credential-guards` — #275, #343, #342 and #443; merged by
  PR #448; milestone #34 closed 4/4.
- `milestone/m25-offerings` — #364, #365, #366, #367 and #417; merged by PR
  #459; milestone #29 closed 5/5.
- `milestone/m33-offerings-on-sessions` — M33 (#368 skill delivery, #369
  first task + setup page, #370 reference client + create-from-file + guide,
  #371 the release); session-host `0.1.0-15` and ocbox pinned from the
  milestone tip; the 0.8.0 release is cut from it.
- `main` = `a17e7d129` — the 0.7.0 release merge (PR #447) with annotated
  tag `v0.7.0`; the tag built the release console image
  (`quay.io/rh-aiservices-bu/agents-jukebox:0.7.0@sha256:0f5cb6bf…`) and
  the release session host.
- `milestone/m24-chat-interface` — #359–#363 + #438; merged by PR #441.
  Milestone #28: all issues closed.

## M33 — Offerings on sessions (delivered on the milestone)

M33 makes an offering agent's skills real and finishes the creation journey.
The console fetches each offering skill once as a pinned
`codeload.github.com/<repo>/tar.gz/<commit>` tarball (its own dependency-free
ustar/PAX reader, caps enforced while scanning) and installs it over the
agent's authenticated channel (`install_skills` → chunks → `skill_installed`
ACKs, protocol v2): the console's registry is not executable until every
skill confirms, so the first prompt queues in the outbox and flushes only
then; the host anchors the store under the agent home and replaces only its
own marked version leaves with an atomic link swap. A rejected fetch, an
unsupported host or a refused archive is a typed `skill_install_failed` /
`skill_install_unsupported`, never cleared except by confirmation. The
provisioning `firstTask` is stored once (`first_tasks`, migrations 033/035),
delivered exactly once from a live executable channel once the setup is
ready (dispatched as `session_new` then `prompt`), and its text is scrubbed
with the originating session's content. The setup page (`/agents/:id/setup`)
lists every required connection by state, closes each gap through the
existing credential route (the connection id fixed as the read-only name),
and offers Start or Finish later; the agent page links to it while setup is
incomplete. A console "Create from file" action and a reference client
(`scripts/offering-client/`) provision from a YAML/JSON document with a
client-generated idempotency key; the guide is
`docs/architecture/provisioning-guide.md`. The live gate is
`docs/development/m33-gate.md`; ADR-017 records the decisions (§6–§7).

## M25 — Offerings and delegated identity (delivered)

Merged by PR #459 (`35c4ccfc4`); milestone #29 closed 5/5. A trusted client
(`record-store-artie`) can act for a signed-in user on a reviewed route list
with a Keycloak access token whose audience is exactly `agents-jukebox-api`
(`azp` allow-listed, never admin, `via` on the audit binding; the cookie
path and its Origin rule are unchanged). The console resolves and validates
a Record Store v0.2 offering itself (platform-configured sources, a pinned
40-hex commit, the vendored schemas at `df1085a3`, strict YAML, a bounded
input-pattern subset), records the release on the agent (migration 025:
offering id/version/source, image pin, resources, interface list, skill
revisions, filesystem baseline) and composes the recorded image/resources on
create and recreate (approved registries, no catalog fallback for offering
agents). `POST /api/agents/from-offering` takes the document or a reference
with an idempotency key backed by `provision_requests` (migration 027: claim
token, holder fencing, states `pending`/`created`/`failed`, 409 on a
different body, same-key resume), attaches shared providers through the one
env-var guard under the per-agent lock, records ceiling-refused openings as
setup entries (never grants), is cap-aware on start and reports
`GET /api/agents/:id/setup` names-only. ADR-017 (`decided`) amends ADR-011
(bearer path) and ADR-010 (provenance). Gate 2026-12-06 on the branch image
(rev 31): realm reconciled, delegated exchange + identical agent list,
provision from an offering (recorded release, pinned pod image, running),
unsupported 422, recreate keeps the release across a catalog change, old-way
agent starts, 409 / 403 off-list / 401 wrong-audience negatives. The
follow-ups (#454–#458) cover the binding-ref column, the credential link,
an actionable pending request, and the provisioning retry/fencing edge
cases.

## M30 — Credential and audit guards (delivered)

Merged by PR #448 (`3e7ba070f`); milestone #34 closed 4/4. Every audited
route now keeps its line after a committed write whatever the HTTP answer:
the config PUT's post-commit span emits `agent.config` exactly once before
rethrowing today's 500, the shared-providers PUT and the credential
create/delete routes write their line before the `config_version` bump
(#275, #443; ADR-015 gained the 2026-12-06 amendment). One pure
`taken-env-vars` function composes every variable already taken on an
agent — existing relayed credentials, the session channel's reserved key,
the platform provider's committed and stored keys, and attached shared
providers — and both the credential create and the shared-provider attach
refuse collisions with `400 credential_env_var_conflict` /
`shared_provider_env_var_conflict`, naming the variable and a non-secret
source (#343, #342). The attach path holds the per-agent lock, an empty
replace performs no gateway read, registration warns via
`platformEnvConflicts` (admin UI, both themes) instead of refusing, and the
guards read a provider instance's stored credential key names (values
redacted by the gateway, never read). Gate 2026-12-06 on the branch image
(rev 29): four credential rows and the provider rows — colliding attach
refused, non-colliding attach + start `running`, warning UI in both themes.
No schema, runtime-composition or chart change.

## M24 — Chat interface (delivered)

The agent page opens on a **Chat** tab for chat-declared harnesses and
talks to the agent over M23's session layer: incremental streaming of the
assistant reply (#438), folded tool activity, inline approvals (allow
once / allow for this session / deny, decided-by attribution, expiry,
409 on a second decision) and pending network rules (#360), a session
switcher with titles, history after reload or from another browser,
attribution and owner delete (#362), and a session presence tier that
follows the harness instead of the screen, cleared on close (#361).
Retention expires conversation content hourly (`SESSION_RETENTION_DAYS`,
default 90, `0` keeps; the row and its sequence stay, the title is
cleared) under an advisory lock in bounded batches; a non-owner
administrator sees metadata with a blank title and no content view.
Deep links carry the session id (`?session=`) and are validated by id
before any fallback.

Gate 2026-12-06 (console `milestone-m24-chat-interface-86cb9f5`, rev 26;
ocbox `1.19.3-15`, session-host `0.1.0-10`): egress preflight PASS on both
shells; rows 1–14 — create/start and channel open, streaming, tool fold,
reload mid-turn (seq 66→96), close/reopen (10/10 messages once), console
restart mid-turn (seq 139→188, 14/14 once), allow-once/deny/409/cancel,
shared user sees the same history, stranger 404, terminal-only qcbox
unchanged, both themes, session list/deep links/owner delete/retention.
Presence event→chip 80 ms (working) and 66 ms (idle). Real 90-day expiry
is DEFERRED to `session-retention.integration.test.ts` in CI.
Gate-found, on the issues: a cold-start image pull can exceed the 30 s
session-host readiness deadline and the fire-and-forget start is not
retried (#373 supervision); the session sidebar has a layout overlap
(#445).

## M23 — Session layer (delivered)

Merged by PR #435 (`ec06dda4`), milestone #27 closed 8/8. The console
composes a per-agent channel provider and a `platform` network rule;
inside the sandbox the session host owns the harness over ACP, journals
events and dials the console over an authenticated WebSocket; seven
session routes expose chat with an authenticated SSE stream
(`Last-Event-ID`/`after`, 15 s heartbeat). Values:
`consoleLimits.sessionMaxStreamsPerAgent` (3),
`consoleLimits.sessionMaxStreamsPerUser` (8),
`sessions.permissionTimeoutSeconds` (300), `sessions.retentionDays` (90).
Gate rows on the M23 issues.

## M32 — Harness images (delivered)

Merged as `7e8247ef`; milestone #36 closed 4/4. Jukebox builds and
publishes its harness images on CentOS Stream 10
(`.github/workflows/harness-images.yml`, contract check before push),
with the written contract in
[`architecture/harness-image-contract.md`](../architecture/harness-image-contract.md).
Keys: `base`, `ccbox`, `qcbox`, `cxbox`, `ompbox` (+ the browser variant)
and the in-repo `ocbox` that carries OpenCode and the session host.

## M22 — Session spikes (merged, closed)

PR #420 merged `milestone/m22-session-spikes` as `6cf3395f` (five issues
closed); its spike resources were deleted by the owner. The spoils are
ADR-016 and S18/S19.

## Live state (`aj-dev`)

- Console runs the **M30 milestone image**
  (`milestone-m30-credential-guards-2612a2a@sha256:17e69d94…`, chart 0.7.0,
  helm rev 29) — the 0.7.0 release image was rev 28; `/api/health` and
  `/api/ready` 200, no ERROR in the boot log.
- The 0.7.0 demonstration passed on this deploy: open the ocbox agent,
  talk, approve once, reload, find the history (session `b928e279…`, seq
  1–18 before and after).
- The ocbox catalog row is `ocbox:1.19.3-15@sha256:0a7c6a09…` with the
  chat interface and the session command; the session-host pin is
  `0.1.0-10`. The previous row is saved in the gate evidence.
- Gate agents: `a-m24-ocbox` (the demo agent); the qcbox test agent and
  the egress probe were deleted.
- Gateway **OpenShell 0.1.11**, `maasProxy` enabled; the `aj-dev`
  registration and port-forward are session artifacts of the ephemeral
  container.

## Known limitations and open work

- **#450** — the first message of a brand-new session can fail with
  `session_not_loaded` (the outbox can deliver before the host loads the
  session; a resend works) — seen once in the 0.7.0 demo.
- **#373** — declarative lifecycle/reconciler: the M24 gate's cold start
  (image pull > 30 s) left the session host unstarted until a recreate;
  also the console-restart-during-host-start window.
- **#445** — Chat session sidebar layout overlap (gate finding).
- **#423** — browser rows that load the console URL from a sandbox fail
  DNS resolution; **#424** — `install.sh profiles` rewrites only ccbox for
  the MaaS proxy.
- **#393** (advisor API proposals approve to an inert rule), **#323**
  (`helm_converge`), **#274**, **#271**, **#135** remain backlog. **#444**
  (a DB constraint for one env var per agent, for the multi-replica work)
  is in M28; the standalone #334 platform guard stays profile-based while
  the #342 shared-provider guards read stored credential names.
- **#454–#458** — M25 offering follow-ups: a logical `binding_ref` on the
  registry, a credential-to-connection link, an actionable pending network
  request for a refused opening, and the provisioning retry/fencing edge
  cases (the last two from #367's acceptance).
- An offering's `model` connection cannot bind to the harness's own platform
  provider (the #342 guard refuses the duplicate env var); it must bind a
  registered provider whose key differs. Documented in the M25 gate notes.
- 200 DB-gated backend tests skip in-container; CI's `postgres:16` job is
  their evidence.
- Reload with no session id opens the newest session (a recorded
  limitation of the no-persistence decision).

## Owner actions

None outstanding for 0.7.0, M30 or M25. The next milestones are M26
(declarative lifecycle, lane A) and M33 (offerings on sessions) then M27
(lane B); the gate findings #445 (sidebar layout), #450 (first-message race),
the #373 supervision gap and #454–#458 are backlog.
