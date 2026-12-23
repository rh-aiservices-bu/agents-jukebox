# M37 live gate — Cold start and idle sweep (S23 follow-ups)

The live half of M37 (#505, #506, #507, #508, #510; #509 is infra-only).
Rows run on `aj-dev` against the M37 console image and the re-pinned ocbox
and hmbox catalog images; static gates are CI's. Judged by the independent
verifier seat (`GateM37`), never by the implementer.

## Discipline

- `aj-dev` only. The shared cluster lock held around every live
  step and `cluster: held/FREE` posted on the session bus; one sandbox at
  a time; agents carry the `a-v37-` prefix and were deleted with
  `?deleteData=true` at the end (quota returned to 33/34).
- No secret, token, cookie or message text in this file or the evidence
  files under the gate work area (gitignored; the `/term` transcripts mask the echo
  token; session events quote types/timestamps only).
- Evidence: captured in the gate work area at the time (uncommitted run
  artifacts, quoted below).

## Preconditions (all verified, 2026-12-08 ~23:36–23:41Z)

| Check | Observed | Verdict |
| --- | --- | --- |
| Console pod imageID | `quay.io/rh-aiservices-bu/agents-jukebox@sha256:2c42c73f900a188007748dbe6eeaccb8b76da1557961933e3ebdde63b680282f` (pod `…-bpblc`, Deployment tag `dev-3cc0e16`) — equals the digest named by the operator | PASS |
| `/api/health`, `/api/ready` | `200`, `200` | PASS |
| `GET /api/harnesses` | six digest-pinned rows; ocbox `1.19.3-41@sha256:95854009…` and hmbox `0.19.0-42@sha256:df8666c7…` — the #505 wrapper pins the brief names | PASS |
| Egress preflight | `CONNECTED` + `POLICY_LOCAL`, `panics=0`, probe sandbox deleted — evidence was the `m37/gate/1/` exec/pod-log/delete captures (notes carry the quoted results), run by the orchestrator seat per the division of labor | PASS |

**Console swap during the gate (disclosed):** at `23:54:50Z` another
session (b-product) deployed `dev-5bfe3355` (PR #534 merged), replacing
the console pod. `5bfe3355` is a descendant of `3cc0e16` — every M37
commit is present (verified `git merge-base --is-ancestor`), and the
catalog pins are unchanged (read again after the swap: same six digests).
Row attribution from captured log snapshots: rows A, B and the ocbox leg
of C ran on pod `…-bpblc` (image `2c42c73f`, the gate image); row D and
the hmbox leg of C ran on pod `…-rcd7v` (image `5bfe3355`, the same M37
code plus the #388 metering). No row straddles the swap: each row's
deciding lines carry one hostname.

## Rows

| Row | Probe | Expected | Observed | Verdict |
| --- | --- | --- | --- | --- |
| A | wake → chat ready p50 ≤ 12 s, N=3, ocbox | start → `running` and → `session channel open`; `host_start='image'`; no `session host ensure` exec before the channel | p50 start→running **6.57 s**, start→channel **5.93 s** (runs: 6.08/5.89, 11.84/9.90, 6.57/5.93); `agent_runtime.host_start = image`, `channel_state = connected`; `grep -c "session host ensure" = 0` over the whole window | **PASS** |
| B | first prompt loses the ≈7 s ACP init | session created → `lifecycle started` < 1 s (S23: 7.03 s); send → answer | created `23:48:59.960` → `lifecycle started` `23:48:59.975` = **0.015 s**; prompt `23:49:00.99` → agent answer `23:49:02.989` ≈ **2.0 s** | **PASS** |
| C | `/term` websocket attaches + `echo` round-trips on ocbox AND hmbox | ticket 200, ws open, token echoed back on both harnesses | ocbox: ticket 200 +245 ms, ws open +435 ms, echo token matched +2.9 s; hmbox: ticket 200 +235 ms, ws open +422 ms, echo matched +2.9 s (`echo=YES` both) | **PASS** |
| D | a live idle sweep stops a past-due agent | sweep line `stopped ≥ 1`; row `off` / `stop_reason idle` | `reconciler: idle sweep (candidates 2, stopped 1, waiting 0, held 0, cleared 1, failed 0)` at 23:56:43 (the 23:56:12 sweep shows the designed warning-grace `waiting 1` first); row `status=off stopReason=idle`; quota restored to 120 | **PASS** |
| #509 | pre-pull DaemonSet live cold-node comparison | cold rows measured on a fresh node before/after | **OWED** — the cluster is a single node (`control-plane-cluster-98hl9-1`, Ready, warm — every gate start above scheduled with the image already present), so no fresh/cold node exists to compare on; #509's DaemonSet merged as PR #540 after this gate ran and the issue is closed with this cold row recorded as OWED, not passed | **OWED (no fresh node)** |

## Row A detail

Agent `a-v37-ocbox` (`868bc10e-b476-4bcd-914f-96ca9dc82b98`), created on
the new ocbox pin, stopped, then woken three times (runs 2–4 below; run 1
was invalidated by my own driver racing a stop teardown and is not
counted):

```text
run 2: start 23:43:53.433 → running 23:43:59.511 (6.08 s) → channel open 23:43:59.325 (5.89 s)
run 3: start 23:45:01.520 → running 23:45:13.365 (11.84 s) → channel open 23:45:11.417 (9.90 s)
run 4: start 23:47:47.676 → running 23:47:54.246 (6.57 s) → channel open 23:47:53.609 (5.93 s)
p50: start→running 6.57 s; start→channel 5.93 s
```

The sandbox row (`psql`):

```text
 agent_id = 868bc10e-b476-4bcd-914f-96ca9dc82b98 | host_start = image | channel_state = connected
```

The fallback exec never ran — the console log across every run carries
zero `session host ensure` lines (the pre-#505 behavior was a 20 s grace
then an exec); each channel-open line is the image-started host dialing
home, e.g.

```text
2026-12-08T23:47:53.609Z {"level":30,…,"agentId":"868bc10e-…","msg":"session channel open"}
```

The very first start (23:41:48) is excluded from the wake numbers: it
pulled the new image (events `Pulling … ocbox:1.19.3-41` 23:41:54 →
`SandboxReady` 23:42:25.41), which is exactly the cold path #509 exists
to soften. Even so it reached `running` in 38 s and channel-open in 36.7 s
under the pull.

## Row B detail

On the warm channel (open since 23:48:45.55), one session and its first
prompt; `session_events` types/timestamps only (no content):

```text
seq 1 lifecycle  started      2026-12-08T23:48:59.975Z
seq 2 message    user         2026-12-08T23:49:00.338Z
seq 3 status     working      2026-12-08T23:49:00.347Z
seq 4 lifecycle  turn_started 2026-12-08T23:49:00.348Z
seq 5 message    agent        2026-12-08T23:49:02.989Z
seq 6 usage                   2026-12-08T23:49:02.989Z
seq 7 status     idle         2026-12-08T23:49:02.989Z
seq 8 lifecycle  turn_ended   2026-12-08T23:49:02.989Z
```

Session row `createdAt 23:48:59.960` → `lifecycle started` 15 ms later —
the S23 baseline of 7.03 s (the ACP `session/new` inside the first prompt)
is gone: the warm session created at the host hello (#506) is claimed, so
`started` lands before the prompt is even sent. Send → answer ≈ 2.0 s
(prompt POST 23:49:00.99 → agent message 23:49:02.989), which is the
model turn itself.

## Row C detail

`/term` through a minted ticket (`POST /api/agents/:id/term/ticket` →
`wss://…/term/<id>?ticket=…`), Ctrl-C to the shell, `echo <token>`:

```text
ocbox (a-v37-ocbox, 1.19.3-41@sha256:958540…, host_start=image):
  ticket=200 at +245ms ; ws open at +435ms ; echo round-trip seen at +2899ms (token matched) ; echo=YES
hmbox (a-v37-hmbox, 0.19.0-42@sha256:df8666…, host_start=image):
  ticket=200 at +235ms ; ws open at +422ms ; echo round-trip seen at +2884ms (token matched) ; echo=YES
```

Both transcripts show the tmux pane, the harness CLI exiting on Ctrl-C,
and the shell prompt `[…@default--agent-<id> ~]$ echo <TOKEN>` answering
`<TOKEN>` — the terminal path is unchanged by the image-started session
host. (The hmbox leg ran on the post-swap console pod; see Preconditions.)

## Row D detail

With the agent idle (its only turn ended 23:49:02.989, status `idle`) the
admin quota was set to `idleStopMinutes: 1` (was 120; restored and read
back after). The reconciler's own log:

```text
2026-12-08T23:56:12.099Z … "msg":"reconciler: idle sweep (candidates 2, stopped 0, waiting 1, held 0, cleared 1, failed 0)"
2026-12-08T23:56:43.050Z … "msg":"reconciler: idle sweep (candidates 2, stopped 1, waiting 0, held 0, cleared 1, failed 0)"
```

The first sweep published the deadline (`waiting 1` — the
`IDLE_WARNING_GRACE_MS` defer), the second committed the stop
(`stopped 1`). The row then walked `running` → `stopping` (23:56:47,
`stopReason idle`) → `off` (23:56:53); final read:
`status=off stopReason=idle idleStopAt=None`.

## What was not proven

- **#509 (OWED):** the pre-pull DaemonSet's live cold-node comparison
  needs a fresh node; `aj-dev` is a single warm node, so no cold-pull row
  could run. The DaemonSet itself merged as PR #540 after this gate; its
  rendered-template check is CI's, not a live row. #509 stays open until
  an owner provides a fresh node (or drains/evicts) and the before/after
  cold rows are measured.
- The gate's row-A numbers are warm-node numbers (image cached after the
  first start); the first cold start under the pull (~38 s to `running`)
  is quoted above but is a single observation, not a p50.
- Row D's sweep and row C's hmbox leg executed on the post-swap console
  image `5bfe3355` (same M37 code, plus #388 metering) — disclosed in
  Preconditions; rows A/B/C-ocbox ran on the gate image `2c42c73f`.

## Verdict

**PASS** — every non-OWED row (A, B, C, D) passed with quoted live
evidence; the only OWED row is #509, owed for lack of a fresh node, not
for a failure.
