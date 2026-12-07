# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-07 (**0.8.1 is released; M27 — Everyone is delivered on its
milestone branch and 0.9.0 is owed behind the live gate**).
`main` = `0778a4caf` with tag **`v0.8.1`**; `dev` = `7e99385a2`;
`milestone/m27-everyone` carries #378, #379, #380, #381, #382, #135 and the
issue #383 documentation/version surfaces, based on `dev` `7dcc09c67` —
`dev` has since moved to `7e99385a2` with the #462 stop/wake fixes, so a
forward merge of `dev` into the milestone is part of the release. `aj-dev`
still runs the last recorded M26 console image — the M27 console image has
**not** been built from the final milestone ref or deployed, so every M27 live
row is **OWED** (`docs/development/m27-gate.md`). Gateway **OpenShell 0.1.11**.

## M27 — Everyone (delivered on the milestone branch)

M27 is the non-developer milestone: a person who cannot use a terminal
provisions a data-analysis agent from its offering file, uploads a file in the
chat, and receives a report with a chart — with no harness, model or key
choice and no terminal window.

- **#378 — Hermes, the sixth harness (`hmbox`).** A repository-built image
  (`images/hmbox/`) with `hermes-agent[acp]==0.19.0` in a Python 3.12 venv,
  the shared session host and a data-analysis venv at
  `/usr/local/bin/data-python`. `$HERMES_HOME=/sandbox/home/.hermes` is
  reserved and forced for hmbox; `hmbox-init` writes a references-only
  `config.yaml` (`${OPENAI_BASE_URL}`, `${OPENAI_MODEL}`,
  `${OPENAI_API_KEY}`) idempotently, so no credential value is ever on disk.
  The catalog row declares `terminal` + `chat` with `hmbox-session` as the
  session command and `.hermes` as the memory directory. The session-host ACP
  adapter maps Hermes's options by id and offers only allow once, allow for
  this session and deny — never a permanent allow. The messaging gateway and
  cron scheduler are not started.
- **#379 — Files.** The chat gains a Files panel: uploads stream over the
  agent's authenticated session channel (never the gRPC exec stream) into
  `uploads/` in 128 KiB chunks, staged beside the target, SHA-256 verified and
  renamed atomically, with one fixed notification to the agent; `outputs/`
  downloads as `Content-Disposition: attachment` with `nosniff`, so an
  agent-authored HTML file never renders on the console origin. Containment is
  descriptor-anchored in the session host and re-checked in the console. The
  new `SESSION_FILES_MAX_BYTES` (100 MiB), `SESSION_FILES_MAX_PER_REQUEST` (20)
  and `SESSION_FILES_RATE_PER_MINUTE` (60) settings bound a transfer with
  `413`/`429`; one `file.upload` audit line carries sizes and counts only.
- **#380 — My agents home.** Non-admins land on a Home view with *Mine* /
  *Shared with me* cards (admins default to the dense *All agents* view),
  showing the offering's recorded name and role, a presence-first status and
  last activity; *Open* follows the server-computed `primaryInterface` (chat,
  terminal or the proxied web path). The header and empty state offer a
  primary *New agent* link to the Record Store when `console.recordStoreUrl`
  is set. Offering labels are recorded in migration `037`; pre-037 agents
  carry none and are never backfilled.
- **#381 — Save points, memory remote and archives.** `$HERMES_HOME` is one
  git repository the session host commits after each changing turn; the
  console lists, reverts (history kept), tags and pushes it to a plain git
  remote, and exports/imports a directory as a validated ustar archive
  (regular files and directories only, size cap both ways, 10,000 entries, 8
  levels). Six routes with the owner/read matrix, `agent_memory_remote`
  (migration `039`) holding only `{url, credential_name, last_push_at,
  last_error_code}`, and four audit events; a push credential is relayed once
  and never stored.
- **#135 — Exact username lookup and display names.** An owner/admin
  `GET /api/agents/:id/user-lookup?username=` (exact, case-sensitive, 10/min,
  no listing; zero and multiple matches share one 404 `user_not_found`),
  `ownerName` on summaries and `principalName` on user shares resolved in one
  batch per response for principals the caller already reads (never a group,
  never a per-UUID endpoint), and a Sharing tab that accepts a username or a
  sub and explains the never-signed-in case.
- **#382 — The data-analysis offering.** `examples/offerings/data-analysis/`
  is the first real non-coding example: chat-only on `hmbox`, no network
  opening, one required organization model binding (`org-model-default`), two
  commit-pinned skills (CSV/XLSX profiling and a self-contained HTML report
  with a matplotlib chart), and a pinned hmbox image that carries the matching
  data software. An offline test validates the document, its paths, its skill
  pins and the manifest/Containerfile agreement; the fake-gateway route test
  provisions it through `POST /api/agents/from-offering`. The live row needs
  the deployment steps in the offering README.

### Images pinned in the tree

- `hmbox` `0.19.0-28@sha256:e88c5855…` (harness-images `Pinned ref`), base
  `stream10-28@sha256:ed7c00e0…`.
- session host `0.1.0-23@sha256:afb4a172…` (`images/ocbox/session-host.pin`);
  `ocbox` rebuilt from it `1.19.3-25@sha256:0b592515…`.
- `DEFAULT_HARNESS_CATALOG` (`apps/backend/src/config.ts`) carries all six
  rows; a deployed release does not re-seed catalog rows (the boot seed is
  `ON CONFLICT DO NOTHING`), so an existing install switches a row through
  `PUT /api/admin/harnesses/:key`.

## Live state (`aj-dev`)

- Last recorded deploy: the M26 console image
  (`milestone-m26-declarative-lifecycle-c4e813d@sha256:b67a2a53…`, Helm rev
  32), `/api/health` and `/api/ready` 200. It predates M27 entirely.
- The M27 console image must be built from the final milestone ref (the
  catalog default is compiled in) and deployed by the owner; until then no M27
  surface is exercised live.
- The `aj-dev` shared-provider registry is empty: `org-model-default` still
  has to be created on the gateway and registered. The offering source
  repository also has to be approved with a mounted read-only token.
- Gateway **OpenShell 0.1.11**; the egress preflight still gates every network
  row and is run inside the gate (never `curl -I` for a digest).

## Repository

- `main` = `0778a4caf` — the 0.8.1 release merge (PR #469) with tag
  **`v0.8.1`**.
- `dev` = `7e99385a2` — 0.8.1 plus the M26 stop/wake fixes (#462) merged from
  `fix/462-stop-wake` (PR #475).
- `milestone/m27-everyone` — this branch: #378 (two rounds of acceptance
  fixes), #379, #380, #135, #381 (fix + integration rounds), #382 and the
  issue #383 docs, version and gate surfaces; based on `7dcc09c67`. Not
  merged and not tagged — forward-merge `dev` and re-run the full gate before
  the release PR.

## Next

The M27 live gate and the **0.9.0** tag first; then **M28 — Scale out**: chat
for the remaining harnesses, more than one console replica, usage metering and
a first messaging channel. Until the gate passes, no new milestone work
starts on top of this branch.

## Known limitations and open work

- **Live rows are OWED.** Every cluster row in
  `docs/development/m27-gate.md` is `OWED (M27 gate)` until the owner deploys
  and the independent verifier runs it. Nothing in this milestone is
  live-verified for M27.
- **Image chain.** `aj-hold` and the session-host changes ride ocbox/hmbox;
  the tree's pins must be what the deploy actually serves, and the live
  `harnesses` rows must be saved with the new pins as described in the gate.
- **Offering source is private.** The data-analysis skills are fetched from
  `codeload.github.com` at a pinned commit; without the approved source and
  its read-only token the agent never becomes ready.
- **Chat has no persistence of the selection:** a reload opens the newest
  session (recorded no-persistence decision).
- **Administrator stays metadata-only** on chat content, Files and save
  points; the owner/shared matrix is enforced in the backend.
- **Proxied web agent UI runs on the console origin** — accepted limitation
  (ADR-012 amendment 2026-11-30): agent app code can call `/api/*` with the
  viewer's session.
- An offering's model connection cannot bind the harness's own platform
  provider (the #342 guard refuses the duplicate env var); it binds a
  registered provider whose key differs, as `org-model-default` does.
- 200 DB-gated backend tests skip in-container; CI's `postgres:16` job is
  their evidence.

## Owner actions

1. Review and merge `milestone/m27-everyone` into `dev` (PR), then `dev` into
   `main` for the release.
2. Build the console image from the final milestone ref and deploy it on
   `aj-dev` (Helm is owner-run; use the captured values handover, never an
   improvised `--set`).
3. Save the live `harnesses.hmbox`/`harnesses.ocbox` rows with the new pins
   (boot seed is insert-only).
4. Create `org-model-default` on the gateway, register it as a shared
   provider, and approve `rh-aiservices-bu/agents-jukebox` as an offering
   source with a mounted read-only token.
5. Run the M27 gate rows (`docs/development/m27-gate.md`) with the
   independent verifier; only then tag **0.9.0** and record the gate evidence.
