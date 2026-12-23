# M27 live gate — Everyone (0.9.0)

The live half of issue #383 (M27 item 27.6). Rows run on `aj-dev` against
the M27 console and hmbox images with the M27 code deployed; static gates
are CI's. Judged by the independent verifier/acceptance seat, never by
the implementer alone.

Scope: prove that a person who is not a developer gets the data-analysis
agent from its offering file, drops a file, and receives a report with a
chart — with no terminal at any point — and that the five coding
harnesses still work.

Rows that need the cluster are `OWED (M27 gate)` until the owner-run
deploy happens and the row is actually run.

## Discipline

- `aj-dev` only. Take the shared cluster lock before any live
  action and hold it; one sandbox at a time; no deletes in unattended
  runs. Agents used here carry the `b-` prefix.
- **No secret, token, cookie, file content or message text in this file,
  the gate report or any committed file.** Read secrets in-cell, never in
  argv; never `echo` a token.
- **Helm upgrade and namespace deletion are owner-run.** Capture values
  (`helm get values agents-jukebox -n aj-dev > values.yaml`), edit, hand
  over the one-liner with `-f values.yaml --reset-values`.
- **Image digests come from a run log/job summary, never `curl -I`.**
- **A row not run is `OWED (M27 gate)`, never "passed".** A failed egress
  preflight makes every network row `OWED` with the failure quoted.

Preconditions: #378/#379/#380/#381/#382/#135 merged on the milestone branch;
the session-host image rebuilt and pinned (`images/ocbox/session-host.pin`)
and **both** ocbox and hmbox rebuilt from it; `DEFAULT_HARNESS_CATALOG`
pins the final hmbox digest; the console image built from the final
milestone ref and deployed by the owner; the live `harnesses` rows saved
with the new pins (the boot seed is insert-only); `org-model-default`
registered as a shared provider; `rh-aiservices-bu/agents-jukebox` approved
as an offering source with a mounted read-only token; `console.recordStoreUrl`
set for row 7; `/api/ready` 200; egress preflight per
`docs/architecture/deployment.md` § Sandbox egress.

## Rows

The **0.9.0 re-run (2026-12-08)** on the release build: console
`quay.io/rh-aiservices-bu/agents-jukebox:dev-91f3273@sha256:438fb01564a46ed75025451a45326688a650dc43b7531528377b4f61ccd98f06`
(built from `dev` `91f3273d3`), catalog `ocbox 1.19.3-37@sha256:9340b337…`
and `hmbox 0.19.0-38@sha256:de70c3c2…` (base `stream10-38@sha256:f8e1dadd…`),
session host `0.1.0-28`. Independent verifier `M27GateVerify`; the full
per-row evidence and artifacts were kept in the gate work area at the time
(gitignored, since pruned). A row is marked passed only with quoted evidence.

| Row | Probe | Expected | Observed (verbatim) | Verdict |
| --- | --- | --- | --- | --- |
| 0 | image + deploy | `/api/health`, `/api/ready` 200; the console pod image is the digest built from the final milestone ref; `GET /api/harnesses` returns six rows with hmbox `0.19.0-38@sha256:de70c3c2…` and ocbox `1.19.3-37@sha256:9340b337…`; the live `harnesses` rows were saved, not just seeded | `health=200`, `ready=200`; pod `imageID` = the digest above; six rows; ocbox/hmbox `updatedAt` `2026-12-08T16:23:23Z` (saved, not seeded) | PASS |
| 1 | egress preflight | the session host reports `CONNECTED`; a `POLICY_LOCAL` probe opens no external connection | `CONNECTED`; `POLICY_LOCAL`; out-of-policy `/dev/tcp/example.net/443` → `Permission denied`; `auxv_panic_matches=0`; gateway 0.1.11 | PASS |
| 2 | non-developer create | a test user with no admin role creates the data-analysis agent from `examples/offerings/data-analysis/agent.yaml` through **Create from file**; no harness, model or key is asked; the card shows the recorded offering name/role; setup reports no missing entry after `org-model-default` is attached | `201` from the release-tree document by `console-user2` (`roles:[]`); `GET /setup` → `{"ready":true,"missing":[]}`; card `Data Analysis` / `Data Analysis Assistant` | PASS |
| 3 | chat + tool + approval | the first message is answered through MaaS; a tool runs; an approval is handled inline and offers exactly allow once / allow for this session / deny (never a permanent allow); the answer and the fold are correct | MaaS turn + tool `terminal:` / `execute`; options exactly `["allow_once","deny"]` (no permanent allow; the harness offered no session option — deviation recorded); `Allowed once` / `Denied` folds correct | PASS (deviation: no allow-for-this-session offered by the harness) |
| 4 | files | upload `sample-sales.csv` (and a tens-of-MB file); the agent is told with the fixed notification; `uploads/` and `outputs/` list; a produced file downloads as an attachment (no inline render); `../`, an absolute path and a `.jukebox` segment are refused; the size/count/rate caps answer `413`/`429`; a stranger gets 404 and a non-owner admin 403; exactly one `file.upload` line with sizes/counts and no name or content | `201` for 576 B and for 25 MiB (1.3 s); fixed notification event; both dirs list; download `200` `content-disposition: attachment` byte-identical; traversal/absolute/`.jukebox` → `400`; caps → `413`/`429`; stranger `404`, admin `403`; one `file.upload` audit line per upload (bytes/count only) | PASS |
| 5 | sleep and wake | the agent idles to sleeping (the *Sleeping* card state), then its next message wakes it and continues the most recently active session with its memory intact | wake leg: `POST …/stop` → `off`; message → `202`; SSE `lifecycle resumed harnessSessionId <same>` … agent answered the pre-stop facts, memory intact. Idle leg: `idleStopMinutes: 120` read back from `/api/quotas`; the window cannot elapse in-gate | OWED (idle leg: 120-min window) — wake PASS |
| 6 | save points | a changing turn creates a save point (`turn <sessionId> <n>`); revert restores the tree and adds a commit (history kept); tag shows; `outputs/` exports as a tar and imports into a second agent from the same offering; a push to a plain git remote succeeds with the relayed credential; a non-owner admin is 403 on writes and the remote/archive routes | turn save point (`turn 1`, 1 file), tag, revert (history kept), export/import, admin `403` all PASS. Push: was `502 {"code":"network"}` twice — the rule listed only the harness binaries, so git's HTTPS helper was denied (#514) | PARTIAL — policy fixed by #514 (live OCSF `ALLOWED git-remote-http -> github.com:443`, push reaches GitHub and fails only auth with a bogus token); the WRITE sub-check is OWED on a real PAT. Other sub-checks PASS |
| 7 | My agents home | Home groups *Mine* / *Shared with me*; cards show the offering name and role, a presence-first status and last activity; *Open* leads to the chat; the configured Record Store link is the primary *New agent*; both themes and keyboard-only use work | Groups `Mine` / `Shared with me`; cards `Data Analysis Assistant` / `From Data Analysis` / presence / `Updated …`; `Open` → `?tab=chat`; Record Store unset → only `Create agent` + `Create from file`; both themes; 12-Tab keyboard walk + Enter | PASS |
| 8 | no terminal | no terminal socket or terminal page is opened at any point in rows 2–7 | rows 2–7 ran over HTTP+SSE with no `/term/` socket (row 6's diagnostics used the chat shell tool) | PASS |
| 9 | coding harnesses | the five coding harnesses (`ccbox`, `ocbox`, `qcbox`, `cxbox`, `ompbox`) still open their terminals; one chat round trip still works on a chat-declared harness (`ocbox`); a terminal-only harness is unchanged | ccbox/ocbox/qcbox/cxbox terminals `UPGRADE 101`; ocbox chat exact echo; ompbox `507 storage_quota_exceeded` (namespace PVC 34/34) | PASS 4/5 — ompbox OWED (PVC quota) |
| 10 | username sharing | an owner shares with an exact Keycloak username; list/detail/sharing show `ownerName`/`principalName`; a missing or ambiguous username answers the same 404; no listing/prefix search exists; a group shows its full path and no name | exact lookup `200`; missing/empty/wildcard identical `404`; `ownerName`/`principalName` on list/detail/shares; group full path (`400` on a bare leaf) | PASS |

### 0. Build and deploy

Session-host image from the milestone ref (`session-host.yml`), pin its
`quay.io/...` ref in `images/ocbox/session-host.pin`, dispatch
`harness-images.yml` for `ocbox` (version empty) and `hmbox`, read the
`Pinned ref` lines, update `DEFAULT_HARNESS_CATALOG` and the offering
document's image pin, build the console image from the final ref, and
hand the owner the Helm values edit.

Rollback: the previous console `tag`/`digest` and catalog pins captured
in `values.yaml` and the gate evidence.

### Row notes

- **Row 2** — the document requires the deployment to approve
  `rh-aiservices-bu/agents-jukebox` as an offering source with a read-only
  token (the skills are fetched from `codeload.github.com`) and to register
  `org-model-default`; without both the agent never reaches ready.
- **Row 4** — the effective limits are read back from `GET /files/list`, not
  from a remembered default; the large-file round trip is what proves the
  streaming/backpressure path.
- **Row 6** — the git remote is a plain HTTPS repository outside the cluster;
  the credential is saved on the agent through the existing credential form
  and must not appear in any log, audit line or the remote row.
- **Row 7** — Record Store link only when `console.recordStoreUrl` renders;
  unset must keep exactly the manual create actions.
- **Row 10** — `user-lookup` is 10/min per caller; the never-signed-in and
  ambiguous cases are deliberately indistinguishable.
