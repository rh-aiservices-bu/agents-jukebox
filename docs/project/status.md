# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-06 (**0.7.0 is released; M30 is merged**). `main` =
`a17e7d129` with annotated tag **`v0.7.0`** (release console image
`0.7.0@sha256:0f5cb6bf…`); `dev` = `3e7ba070f` (M24, the release
back-merge and M30). `aj-dev` runs the M30 milestone image
(`milestone-m30-credential-guards-2612a2a@sha256:17e69d94…`, chart 0.7.0,
helm rev 29) pending the next dev image; gateway **OpenShell 0.1.11**.

## Repository

- `dev` = `3e7ba070f` = `origin/dev` — the M24 merge (PR #441, `eaa4a5ae`),
  the release docs (#446, `3972a962`), the `main` back-merge (PR #449) and
  M30 (PR #448). CI green throughout.
- `milestone/m30-credential-guards` — #275, #343, #342 and #443; merged by
  PR #448; milestone #34 closed 4/4.
- `main` = `a17e7d129` — the 0.7.0 release merge (PR #447) with annotated
  tag `v0.7.0`; the tag built the release console image
  (`quay.io/rh-aiservices-bu/agents-jukebox:0.7.0@sha256:0f5cb6bf…`) and
  the release session host.
- `milestone/m24-chat-interface` — #359–#363 + #438; merged by PR #441.
  Milestone #28: all issues closed.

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
- 200 DB-gated backend tests skip in-container; CI's `postgres:16` job is
  their evidence.
- Reload with no session id opens the newest session (a recorded
  limitation of the no-persistence decision).

## Owner actions

None outstanding for 0.7.0 or M30. The next milestones are M26
(declarative lifecycle, lane A) and M25 → M33 → M27 (lane B, offerings);
the gate findings #445 (sidebar layout), #450 (first-message race) and the #373 supervision gap are backlog.
