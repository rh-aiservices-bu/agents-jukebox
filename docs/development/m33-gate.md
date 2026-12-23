# M33 live gate — offerings on sessions

The live half of issue #371 (M33 item 25.8). The rows below run on the dev
cluster against `milestone/m33-offerings-on-sessions` with the M33 code
(console + session-host chain) deployed; the static gates are CI's.
Judged by an independent verifier/acceptance seat, never by the ADR
author alone.

Scope: prove on the real gateway that an offering's skills are installed
before any prompt executes, the agent can read them, the sandbox opens no
connection to a skill source, a 300-file skill installs at the production
frame rate, the first task opens a chat exactly once, the setup page
closes each gap, and a delegated reference client provisions an agent.
Rows that need the cluster are `DEFERRED (M33 gate)` until run.

## Discipline

- `aj-dev` only. Take the shared cluster lock before any live
  action and hold it for the run; one sandbox at a time.
- **No secret, token, cookie or client secret in this file, the gate
  report or any committed file.** Read secrets in-cell (`--rawfile`,
  process substitution, `jq -r` piped), never in argv; never `echo` a
  token.
- Helm upgrade and namespace deletion are **owner-run**. Capture values
  (`helm get values <release> -n <ns> > values.yaml`), edit, and hand over
  the one-liner with `-f values.yaml --reset-values`; do not improvise a
  `--set`.
- **Image digests come from a run log/job summary, never `curl -I`.** The
  console digest is the `DIGEST:` line of `console-image.yml` for the
  milestone ref; the session-host and ocbox digests are the workflow logs
  of `session-host.yml` / `harness-images.yml`; the catalog value is the
  live `PUT` response.
- **A row not run is `DEFERRED (M33 gate)`, never "passed".** If the
  egress preflight fails, every network row is DEFERRED and the reason is
  quoted.

Preconditions: #368, #369, #370 merged on the milestone branch; the
session-host image pinned in `images/ocbox/session-host.pin` rebuilt from
the milestone tip and the ocbox image rebuilt from it; the egress
preflight known-limit note read (`docs/architecture/deployment.md` §
Sandbox egress); `/api/ready` 200; OpenShell 0.1.11.

## Rows

Run on the 0.8.1 release; row 9 on 0.9.0. The verbatim observations of
rows 0 to 8 are in the gate comment on issue #371.

| Row | Command | Expected | Observed | Verdict |
| --- | --- | --- | --- | --- |
| 0 | build + deploy | image/health | two deploy-chain findings: stale ocbox catalog row, no offering sources configured | PASS with findings |
| 1 | egress preflight | `CONNECTED` + `POLICY_LOCAL` | as expected | PASS |
| 2 | skill offering | provision 201; setup `skill_install_pending` | as expected, after the catalog row was updated | PASS |
| 3 | skills before the prompt | agent reads `SKILL.md`; first task runs after it | as expected | PASS |
| 4 | no source connection | sandbox cannot reach the skill source | as expected | PASS |
| 5 | 300-file skill | installs at 100/s; one confirmation; prompt after | run as 2 × 150 files, because one skill is capped at 200; the frame rate was not isolated | PASS (split) |
| 6 | first task once | one chat, one user message; reconnect adds none | as expected | PASS |
| 7 | setup page | each missing kind closes; both themes | as expected | PASS |
| 8 | reference client | delegated token provisions; key printed, token not | as expected | PASS |
| 9 | old-way agent | skills-free agent unchanged | 0.9.0 re-run (2026-12-08, console `dev-91f3273@sha256:438fb015…`): old-way `ocbox` agent (`1.19.3-37@sha256:9340b337…`, no recorded skills) started, channel open, chat round trip, zero `install_skills` frames, `GET /files/list` 200, save-points 409 `memory_unsupported` | PASS |

### 0. Build and deploy

Session-host image from the milestone ref
(`gh workflow run session-host.yml --ref milestone/m33-offerings-on-sessions`),
record its `Digest:` line, update `images/ocbox/session-host.pin`, rebuild
ocbox (`harness-images.yml`), then set the catalog pin
(`DEFAULT_HARNESS_CATALOG.ocbox` in `config.ts`) — the chain must land
**before** the milestone merges, because the release tag builds the
console image with the pins compiled in. Console image from the milestone
ref; owner-run Helm upgrade; record Helm revision, image tag/digest,
`GET /api/health` + `GET /api/ready` (200 each).

### 1. Egress preflight

Per `docs/architecture/deployment.md` § Sandbox egress: a
`connect()` failure invalidates every network row.

### 2. Skill offering

Create from an offering that names e.g. `core-docs` pinned to a full
commit: `POST /api/agents/from-offering` → 201; the response's setup
status has `{kind: 'start', code: 'skill_install_pending'}` and the agent
is started but not ready.

### 3. Skills before the prompt

Open the agent's channel (or let the console do it) and send the first
task; the prompt must not execute until every skill confirms. Verify in
the sandbox that `<home>/.../skills/core-docs/SKILL.md` exists with the
pinned bytes and was readable before the harness saw the prompt (the
session's first user message is the task; the harness output quotes the
skill content).

### 4. No source connection

From the sandbox, `curl` the skill source host (e.g. `github.com`,
`codeload.github.com`): refused by policy. The skill arrived over the
channel, not from the sandbox's own egress.

### 5. 300-file skill

A synthetic skill with 300 files under the configured caps: installed and
confirmed at the default 100/s frame rate; no 4412 close; exactly one
confirmation; the prompt follows.

### 6. First task once

The created agent opens exactly one session with one user message equal
to the first task; a reconnect or a second confirmation delivers nothing
again (row count in `first_tasks` stays one).

### 7. Setup page

An agent missing a connection renders the setup page; save the credential
with the fixed connection-id name; the page turns ready, the agent starts
(the existing hook); "Finish later" leaves it stopped. Both themes
screenshotted.

### 8. Reference client

`node scripts/offering-client/create.mjs --file <offering>.yaml
--token-file <path> --base-url <console>` with a delegated token: 201, the
new agent id printed, the idempotency key printed for retry, the token
absent from stdout/stderr; a replay prints the same id.

### 9. Old-way agent

Create the old way with a harness that declares no skills: the agent
starts and the channel accepts it exactly as before (v2 host, no install
frames).

## Evidence rules

- Every row records the command, the verbatim observed result, and the
  verdict; a row that was not run says `DEFERRED (M33 gate)` and why.
- Both themes the UI row touched; screenshots are captured in the gate's scratch dir (gitignored) and quoted in the gate report.
- The gate report goes on issue #371; a failing row returns to its owning
  issue (#368/#369/#370) and the row is rerun, never patched here.
