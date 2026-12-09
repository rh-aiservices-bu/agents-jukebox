# Spike S23 — cold-start latency: where the time goes and how to cut it

Status: **recorded 2026-12-08 (M35, lane B), partially run** — four of the six
matrix rows are measured; the two cold-image rows are OWED (reason in
[Rows](#rows)). Owner decision 2026-12-07: optimise the cold path as far as it
goes **before** any warm pool.

Related: ADR-016 (session layer, §7 session host from the image), ADR-018
(declarative lifecycle), ADR-010 (agent volume), spike S14 (stop/start
continuity), spike S10 § companion (warm pools — out of scope).

## Question

Where does the time go between "the user wants this agent" and "the agent
answers", and which changes cut it the most?

The cold path is both the first start of a new agent and every wake of a
stopped one (Stop deletes the pod, the volume stays — S14), so it is the
latency a user meets many times a day once idle stop is on.

## Method

Live on `aj-dev`: one gateway (`quay.io/ai-openshell/gateway:0.1.11`), one
node (`control-plane-cluster-98hl9-1`, Kubernetes 1.34.9). Console image at
run time: `agents-jukebox:fix-488-unexpected-frame-8393a52@sha256:7f06ca40…`
— a lane-A branch image for #488, whose diff touches the session channel's
send-failure predicate only; the reconciler, the start path and the session
host boot are the released M27 code. This deviation is recorded because the
released image was replaced by the branch deploy for the #488 proof.

Egress preflight first (`docs/architecture/deployment.md` § Sandbox egress):
a bare `egress-probe` sandbox with the spike policy returned `CONNECTED`
(example.com:443) and `POLICY_LOCAL` and no `panicked` line at 15:52:03Z.

Agents were plain `b-s23-*` agents (no offering, no skills) created by the
admin user, harness `ocbox` and `hmbox`, started manually. Timestamps come
from:

- the console API poll (250 ms) for the row's status transitions;
- Kubernetes events (`kubectl get events -o json`: `SandboxPodCreated`,
  `Scheduled`, `SuccessfulAttachVolume`, `Pulled`, `Created`, `Started`,
  `SandboxReady`);
- the console log for the reconciler's `session host ensure` line and the
  session service's `session channel open` line;
- the console log for the `session channel closed` line;
- PostgreSQL `session_events` (`type`, `created_at`, no payload) for the chat
  session's lifecycle and message timestamps.

No message content, token or cookie is recorded. One sandbox was live at a
time.

Environment facts that matter to the numbers:

- The node was at **30.1 / 32 CPU requests** when the window started (idle
  leftovers from the 2026-12-07 gate runs). Six stale `b-*` test agents were
  stopped and six stale ones deleted **with their volumes** (17:00–18:00Z the
  day before; `b-` prefix is this lane's test namespace) to free capacity;
  without that, a 2-CPU sandbox would have stayed Pending.
- Catalog pins: `ocbox:1.19.3-33@sha256:bd952cb6…` (445 MiB compressed),
  `hmbox:0.19.0-34@sha256:e531cad6…` (464 MiB compressed). Both were already
  on the node (`Pulled … already present on machine`), so the warm rows are
  genuinely warm.
- Idle-stop quotas at run time: chat 120 min, terminal 120 min.

## Rows

Legend: all deltas in seconds, from the timestamp named in the first column.
"running" is the console's own observation of the row (250 ms poll);
"channel" is the session service's `session channel open` line.

### A — `ocbox`, first start, image cached (agent `b-s23-ocbox-warm`)

| Phase | Timestamp (UTC) | Delta |
|---|---|---|
| 1–2 Intent → reconciler claim: create POST accepted | 15:55:59.893 | — |
| create row + PVC → start POST (manual) | 15:56:01.252 | **1.359** from create |
| 3 Gateway create accepted → `SandboxPodCreated` | 15:56:01.952 | 0.700 |
| 3 `Scheduled` | 15:56:02.000 | 0.748 |
| 4 `SuccessfulAttachVolume` | 15:56:02.000 | 0.748 |
| 5 Image: `already present on machine` | 15:56:11 | — (cached) |
| 6 `Created`/`Started` container agent | 15:56:11 | 9.000 after Scheduled |
| 6 `SandboxReady` | 15:56:12.850 | 0.850 after Started |
| 6 Console observes `running` | 15:56:15.157 | **13.905** after start POST |
| 7 Reconciler `session host ensure` | 15:56:36.209 | **21.052** after running |
| 7 `session channel open` | 15:56:36.493 | **0.284** after ensure |
| — | | **35.241** start POST → channel |
| — | | **36.600** create POST → channel |

Chat turn, same agent, after the row was up (phase 9):

| Event (`session_events`) | Timestamp | Delta |
|---|---|---|
| Session row created (browser "Start session") | 16:01:54.246 | — |
| `lifecycle` event (ACP session ready) | 16:02:01.279 | **7.033** (ACP initialize) |
| User `message` persisted | 16:02:18.381 | — |
| Assistant `message` (the answer) | 16:02:21.713 | **3.332** |
| `usage`/`status`/`lifecycle` turn done | 16:02:21.713 | 3.332 |

The browser sent the message at 16:02:18.338 and the assistant message landed
3.34 s later, so the perceived send → answer is **≈3.4 s** including the model
round trip.

### B — `ocbox`, wake with a populated home (same agent)

Home populated before the stop with 2,000 files / 1 MB under
`/sandbox/home/project` (10 directories × 200 files). Stop requested
15:57:30.470 → row `off` at 15:57:42 (11.6 s; pod `SandboxSuspended` at
15:57:37.270).

| Phase | Timestamp (UTC) | Delta |
|---|---|---|
| 1 Intent: start POST | 15:57:50.311 | — |
| 2 Console observes `starting` | 15:57:50.948 | 0.637 |
| 3 `SandboxPodCreated` / `Scheduled` | 15:57:50.770 | 0.459 |
| 4 `SuccessfulAttachVolume` | 15:57:51 | 0.689 |
| 5 Image cached | 15:57:54 | — |
| 6 Container agent `Started` | 15:57:54 | 3.689 |
| 6 `SandboxReady` | 15:57:55.501 | 5.190 |
| 6 Console observes `running` | 15:57:57.386 | **7.075** after start |
| 7 `session host ensure` | 15:58:18.889 | **21.503** after running |
| 7 `session channel open` | 15:58:19.153 | **0.264** after ensure |
| — | | **28.842** start POST → channel |

The populated home did not change the wake cost versus the empty home of row A
(both ≈7.1–7.4 s to `running`): the volume attach event is sub-second on this
storage class, and the 2,000-file home added no measurable mount/relabel time
at this size.

### C — `hmbox`, first start, image cached (agent `b-s23-hmbox-warm`)

| Phase | Timestamp (UTC) | Delta |
|---|---|---|
| 1–2 create POST | 15:59:03.685 | — |
| create row + PVC → start POST | 15:59:05.540 | **1.855** from create |
| 2 Console observes `starting` | 15:59:05.648 | 0.108 |
| 3 `SandboxPodCreated` / `Scheduled` | 15:59:05.779 | 0.239 |
| 4 `SuccessfulAttachVolume` | 15:59:06 | 0.460 |
| 5 Image cached | 15:59:15 | — |
| 6 bootstrap `Started` | 15:59:14 | 8.221 |
| 6 agent `Started` | 15:59:15 | 9.221 |
| 6 `SandboxReady` | 15:59:16.798 | 1.798 after agent start |
| 6 Console observes `running` | 15:59:18.924 | **13.384** after start |
| 7 `session host ensure` | 15:59:40.056 | **21.132** after running |
| 7 `session channel open` | 15:59:40.560 | **0.504** after ensure |
| — | | **35.020** start POST → channel |
| — | | **36.875** create POST → channel |

### D — `hmbox`, wake with a populated home (same agent)

Home populated with 2,000 files; stop requested after 16:00:00 → `off` at
16:00:23.

| Phase | Timestamp (UTC) | Delta |
|---|---|---|
| 1 start POST | 16:00:35.219 | — |
| 2 Console observes `starting` | 16:00:35.773 | 0.554 |
| 3 `SandboxPodCreated` / `Scheduled` | 16:00:35 | 0.1–0.8 |
| 4 `SuccessfulAttachVolume` | 16:00:36 | 0.8 |
| 6 bootstrap `Started` / agent `Started` | 16:00:37 / 16:00:38 | 1.8 / 2.8 |
| 6 `SandboxReady` | 16:00:39.129 | 3.910 |
| 6 Console observes `running` | 16:00:42.622 | **7.403** after start |
| 7 `session host ensure` | 16:01:03.790 | **21.168** after running |
| 7 `session channel open` | 16:01:04.054 | **0.264** after ensure |
| — | | **28.835** start POST → channel |

### E/F — cold image rows: OWED

Both catalog pins were already on the node in this environment, so a "first
start with a cold image" could not be produced without evicting the image from
the node's CRI cache. The run's guard permits neither `kubectl delete` for a
node-debug pod nor a daemon-set eviction, and the image is shared by the
running agents of another lane; evicting it would have invalidated the
concurrent #488 proof. The rows are therefore **OWED, not estimated**: the
previous gates' pod-level figure (≈2 min up to ≈4.5 min for the older 5.4 GB
images, `lessons.md`) is a bound for the *old* images, and the current pins are
445/464 MiB compressed, so a cold pull should sit at the low end of that
range — but no number was measured here.

What is measured instead: with the image present, the container start is
**9.0 s (ocbox)** and **9.2 s (hmbox)** after `Scheduled`, i.e. the pod's
OpenShell bootstrap and volume mount, not the image, dominate the warm path.

## Where the time goes (warm rows)

| Phase | ocbox first start | ocbox wake | hmbox first start | hmbox wake |
|---|---|---|---|---|
| Create row + PVC | 1.36 | — | 1.86 | — |
| Intent → pod created + scheduled | 0.70 | 0.46 | 0.24 | ≤0.8 |
| Volume attach | <0.1 | 0.7 | <0.1 | 0.8 |
| Scheduled → container started (cached image) | 9.00 | 3.69 | 9.22 | 2.8 |
| Container started → sandbox ready | 0.85 | 1.4 | 1.80 | 1.1 |
| Ready → console observes `running` | ~2.3 | ~1.6 | ~2.1 | ~3.1 |
| **Running → channel open (the grace)** | **21.34** | **21.77** | **21.64** | **21.43** |
| Total start POST → channel | **35.24** | **28.84** | **35.02** | **28.84** |

**The reconciler's 20 s channel grace is 61–75 % of the measured cold path.**
It is deliberate (`RECONCILE_CHANNEL_GRACE_MS` applies to a fresh
create/recreate as well as a dropped channel), and the session host itself
boots in **0.26–0.50 s** after the exec (ensure → channel open) — the host is
not the cost.

## Candidate verdicts

| # | Candidate | Verdict | Gain (measured or bounded) | Cost / touches |
|---|---|---|---|---|
| 1 | **Start the session host from the image** (ADR-016 §7) instead of the exec after the grace | **adopt** | **≈20.5 s off every start and wake** (running → channel is 21.1–21.8 s, of which ≈20 s is the grace and ≈1 s the poll/exec; the host boot is 0.26–0.50 s) | Image entrypoint for ocbox/hmbox; keep the grace for a *dropped* channel; terminal must stay on the tmux path. ADR-016 §7 |
| 2 | **Warm the ACP session at host hello** instead of on the first chat open | **adopt** | **≈7.0 s off the first prompt** (session created → ACP lifecycle 7.033 s on ocbox) | Session host; a `session/new` at hello for a chat-declared harness, no content |
| 3 | **Shorter pending poll / wake on intent** | **adopt (bounded)** | ≤1–2 s per transition (starting observed 0.11–0.64 s; running observed ~0–3 s after `SandboxReady`) | Backend reconciler; a 1 s pending interval or an in-process notify; a gateway watch does not exist in SDK 0.1.11 (needs upstream) |
| 4 | **A "connecting" state between `running` and chat-ready** | **adopt** | Perceived only: today the user sees *Running* at +13.9 s (ocbox) or +7.1 s (wake) while chat is not ready until +35.2 / +28.8 s | Frontend; the channel state is already projected |
| 5 | **Wake on open** (agent page / composer focus) | **adopt** | The user's think time (seconds to minutes); does not change the wake cost | Backend intent on page open; cap-aware; M26/M27 have no such wake |
| 6 | **Pre-pull the catalog pins** on pin change | **adopt for cold only** | Minutes on a cold pull (not measured here); zero on the warm path | Infra: DaemonSet/job + node disk; pairs with a release rollout |
| 7 | **Smaller / better-layered images** | **reject as the primary lever** | The warm path is OpenShell bootstrap, not the pull; sizes are 321–471 MiB compressed and the base is shared | Image work has no warm-path gain; cold-only |
| 8 | **Volume attach / mount tuning** | **reject for this cluster** | Attach 0.1–0.8 s; a 2,000-file home did not move the wake | A larger home (a real repo with deps) is untested; revisit if it grows |
| 9 | **Scheduling headroom** (placeholder pods / capacity guard) | **adopt (infra)** | Unbounded when the node is request-full: a 2-CPU sandbox stays Pending (the node was 30.1/32; six stale agents had to be stopped) | Cluster capacity; a low-priority placeholder is a policy/cost decision |
| 10 | **OpenShell's own start-up** | **needs upstream** | 9.0–9.2 s between `Scheduled` and the agent container starting with the image cached and the volume attached | OpenShell driver/bootstrap; not a console lever |
| 11 | **Session host boot (SEA code cache, snapshot)** | **reject** | The host boots in 0.26–0.50 s; nothing to win | — |
| 12 | **Harness boot / ACP initialise** | **adopt (in #2)** | ocbox ACP session 7.0 s; hmbox's Python import was not timed (no hmbox chat row) | Session host + image |
| 13 | **Skills re-fetch on wake** | **OWED** | The plain rows carry no skills; M33's gate covered the install-once behaviour. A skills row is a separate measurement | — |
| 14 | **First channel dial backoff** | **reject** | No backoff observed: the host dialed 0.26–0.50 s after the exec in all four rows | — |
| 15 | **Idle policy (stop less often / never)** | **needs a follow-up** | Live observation: 9 agents had past-due idle deadlines (14:22) and the sweep logged `candidates 9, stopped 0, waiting 1, held 0, cleared 3, failed 0` for hours; they held 12 CPU requests and blocked the node | A defect investigation (separate issue), not a latency lever |

## Proposed budget

Wake → chat ready, cached image, with candidates 1–3 adopted:

- **p50 ≈ 8 s**, worst case **≈ 12 s** for a wake (7.1–7.4 s to `running`
  measured + ≈0.3 s host boot + ≤1 s poll/ACP warm).
- First start adds the row/PVC creation: **p50 ≈ 15 s**, worst case **≈ 25 s**
  (the 9 s OpenShell bootstrap is the variance).
- Today, before the changes: wake **28.8 s**, first start **35.0–35.2 s**.
- Send → first answer token, chat already up: **≈3.4 s** measured (model round
  trip included).

If only candidate 1 lands, the wake p50 is ≈8.4 s and the first start
≈16 s; candidates 2–3 shrink the first prompt and the transition jitter.

## Follow-ups (ordered by gain per effort)

1. **Start the session host from the image** (ADR-016 §7) — ≈20.5 s off every
   start and wake. Console + two images; the grace stays for a dropped
   channel.
2. **Warm the ACP session at host hello** — ≈7 s off the first prompt.
   Session host.
3. **1 s pending reconcile interval / wake-on-intent** — ≈1–2 s per
   transition. Backend.
4. **"Connecting" chat state** — perceived latency between `running` and the
   channel. Frontend.
5. **Pre-pull catalog pins on pin change** — cold path only; infra.
6. **Investigate the idle sweep not stopping past-due agents** — it held 12
   CPU requests and blocked this measurement; file as a defect.
7. **Scheduling headroom policy** (placeholder / capacity guard) — infra,
   larger.

Filed as #505 (host from the image), #506 (warm ACP), #507 (pending
interval / wake-on-intent), #508 (connecting state), #509 (pre-pull), #510
(idle sweep defect).

## Out of scope (recorded, not started)

- A warm pool of pre-started sandboxes claimed at provisioning (the volume of
  the warm sandbox would become the agent's volume) — it helps the first
  start only.
- A home synchronised to object storage (e.g. a companion SeaweedFS) so a
  wake could also claim a warm sandbox.
- Permanent per-user runner pods hosting micro-VMs.

If the cold path cannot reach the proposed budget after candidates 1–3, these
numbers are the input for reopening the warm-pool discussion.

## Refinement 2026-12-09 — where "Scheduled → Started 3.7–9 s" actually goes

The M37 follow-ups landed (session host from the image, warm ACP, 1 s
reconciler), so the residual is the OpenShell pod bring-up. A dedicated
N=5-wakes-per-harness measurement (issue #590, lane `perf-startup`) splits that
span; it is intra-cluster timestamps (gateway log, events, CSI nodeplugin log,
ovnkube log, supervisor log), not the console's poll.

- The work is **the workload Pod's own bring-up after each Start**, because
  OpenShell's suspend deletes the Pod and start recreates it. Per wake
  (p50): intent → driver `StartSandbox` RPC done 0.47–0.52 s; the Pod exists
  ~0.25 s after the intent; then **Pod exists → kubelet issues CSI
  `NodeStageVolume` 2.5 s (hmbox) / 6.7 s (ocbox), range 1.3–7.7 s**; the CSI
  stage+publish itself is 0.10 s; CNI ADD 0.22 s; init + agent container start
  0.2–1.2 s; supervisor boundary 0.13 s; `SandboxReady` 0.4–1.0 s after the
  CR's `Ready` condition.
- **Candidate 10 in the table above is therefore refined, not confirmed as
  written**: the 3.7–9 s is not "OpenShell bootstrap" in general and not
  policy/ConfigMap compile (the supervisor fetches the policy *after* the
  workload container starts, 0.11–0.22 s). It is the kubelet's pod-volume
  publish for the agent home. A plain Pod with the same PVC and no OpenShell
  in the path shows the same shape (`scheduled` → `NodeStageVolume` 4.8 s on
  an idle volume), while a plain Pod without a volume starts in ~1 s.
- Upstream ask filed as ai-openshell/openshell#6424 (in-place suspend: keep
  the Pod and its mounts so a start is a resume, not a create).
- Cold-image rows E/F stay OWED; this refinement used cached images.
