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

- `aj-dev` only. Take `/workspace/logs/cluster.lock` before any live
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

Every row below is `OWED (M27 gate)`: nothing has been run against a
deployed M27 image. A row is marked passed only with the verifier's quoted
evidence in the Observed column.

| Row | Probe | Expected | Observed (verbatim) | Verdict |
| --- | --- | --- | --- | --- |
| 0 | image + deploy | `/api/health`, `/api/ready` 200; the console pod image is the digest built from the final milestone ref; `GET /api/harnesses` returns six rows with hmbox `0.19.0-34@sha256:e531cad6…` and ocbox `1.19.3-33@sha256:bd952cb6…`; the live `harnesses` rows were saved, not just seeded | | OWED (M27 gate) |
| 1 | egress preflight | the session host reports `CONNECTED`; a `POLICY_LOCAL` probe opens no external connection | | OWED (M27 gate) |
| 2 | non-developer create | a test user with no admin role creates the data-analysis agent from `examples/offerings/data-analysis/agent.yaml` through **Create from file**; no harness, model or key is asked; the card shows the recorded offering name/role; setup reports no missing entry after `org-model-default` is attached | | OWED (M27 gate) |
| 3 | chat + tool + approval | the first message is answered through MaaS; a tool runs; an approval is handled inline and offers exactly allow once / allow for this session / deny (never a permanent allow); the answer and the fold are correct | | OWED (M27 gate) |
| 4 | files | upload `sample-sales.csv` (and a tens-of-MB file); the agent is told with the fixed notification; `uploads/` and `outputs/` list; a produced file downloads as an attachment (no inline render); `../`, an absolute path and a `.jukebox` segment are refused; the size/count/rate caps answer `413`/`429`; a stranger gets 404 and a non-owner admin 403; exactly one `file.upload` line with sizes/counts and no name or content | | OWED (M27 gate) |
| 5 | sleep and wake | the agent idles to sleeping (the *Sleeping* card state), then its next message wakes it and continues the most recently active session with its memory intact | | OWED (M27 gate) |
| 6 | save points | a changing turn creates a save point (`turn <sessionId> <n>`); revert restores the tree and adds a commit (history kept); tag shows; `outputs/` exports as a tar and imports into a second agent from the same offering; a push to a plain git remote succeeds with the relayed credential; a non-owner admin is 403 on writes and the remote/archive routes | | OWED (M27 gate) |
| 7 | My agents home | Home groups *Mine* / *Shared with me*; cards show the offering name and role, a presence-first status and last activity; *Open* leads to the chat; the configured Record Store link is the primary *New agent*; both themes and keyboard-only use work | | OWED (M27 gate) |
| 8 | no terminal | no terminal socket or terminal page is opened at any point in rows 2–7 | | OWED (M27 gate) |
| 9 | coding harnesses | the five coding harnesses (`ccbox`, `ocbox`, `qcbox`, `cxbox`, `ompbox`) still open their terminals; one chat round trip still works on a chat-declared harness (`ocbox`); a terminal-only harness is unchanged | | OWED (M27 gate) |
| 10 | username sharing | an owner shares with an exact Keycloak username; list/detail/sharing show `ownerName`/`principalName`; a missing or ambiguous username answers the same 404; no listing/prefix search exists; a group shows its full path and no name | | OWED (M27 gate) |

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
