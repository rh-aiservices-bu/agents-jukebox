# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-06 (**M24 — Chat interface is merged into `dev`**; the
0.7.0 stable step follows). `dev` = `eaa4a5ae` = `origin/dev` (PR #441);
`main` = `d010411d` with tag **`v0.6.0`** until the 0.7.0 release PR. The
version surfaces on `dev` are 0.7.0; `aj-dev` runs the M24 gate console
image (`86cb9f5`, rev 26), gateway **OpenShell 0.1.11**.

## Repository

- `dev` = `eaa4a5ae` = `origin/dev` — PR #441 merged
  `milestone/m24-chat-interface` (`86cb9f57`; base `9bdd01d3`), 2026-12-06,
  CI green (Quality + Test incl. the `postgres:16` job). Earlier Phase 5
  merges: M23 PR #435 (`ec06dda4`) + #436, M22 (`6cf3395f`), M32
  (`7e8247ef`).
- `milestone/m24-chat-interface` — #359–#363 + #438; the five feature
  issues closed with the merge, #363 closes with the stable step.
  Milestone #28.
- `main` = `d010411d`, annotated tag `v0.6.0`. The 0.7.0 release PR
  (`dev` → `main`), tag and back-merge are the remaining release steps.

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

- Console runs the M24 gate image
  (`quay.io/rh-aiservices-bu/agents-jukebox:milestone-m24-chat-interface-86cb9f5@sha256:afa1d72c…`,
  helm rev 26); `/api/health` and `/api/ready` 200; the boot log shows
  `session presence tiers cleared`.
- The ocbox catalog row was updated through the admin API (audited):
  `ocbox:1.19.3-15@sha256:0a7c6a09…` with the chat interface and the
  session command; the previous row is saved in the gate evidence.
- Gate agents: `a-m24-ocbox` (stopped; kept as the demo agent), the
  qcbox test agent deleted, the egress probe deleted. No `m32-*` agents
  remain.
- Gateway **OpenShell 0.1.11**, `maasProxy` enabled; the `aj-dev`
  registration and port-forward are session artifacts of the ephemeral
  container.

## Known limitations and open work

- **#373** — declarative lifecycle/reconciler: the M24 gate's cold start
  (image pull > 30 s) left the session host unstarted until a recreate;
  also the console-restart-during-host-start window.
- **#445** — Chat session sidebar layout overlap (gate finding).
- **#423** — browser rows that load the console URL from a sandbox fail
  DNS resolution; **#424** — `install.sh profiles` rewrites only ccbox for
  the MaaS proxy.
- **#393** (advisor API proposals approve to an inert rule), **#343**
  (relayed-credential collision), **#323** (`helm_converge`), **#275**,
  **#274**, **#271**, **#135** remain backlog.
- 200 DB-gated backend tests skip in-container; CI's `postgres:16` job is
  their evidence.
- Reload with no session id opens the newest session (a recorded
  limitation of the no-persistence decision).

## Owner actions

1. **0.7.0 stable step** — dev → main PR, tag `v0.7.0`, release image,
   deploy and the demonstration scenario (open an agent, talk, approve,
   reload, find the history). Lane A holds the owner's 2026-12-06 grant
   for this run.
2. Nothing else outstanding; the next milestones are M26 (lane A) and
   M30/M25/M33 (lane B).
