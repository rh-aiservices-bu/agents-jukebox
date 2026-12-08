# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-08 (**0.9.0 is released — the stable step: M27 Everyone,
M29 Coding orchestra, and the #488 session-channel repair with rebuilt
images**). `main` carries tag **`v0.9.0`** (the release merge of `dev` `3858ff56f`);
`dev` = `3858ff56f`.

## 0.9.0 — the stable step

- **M27 — Everyone.** A non-developer creates the data-analysis agent from
  its offering file, uploads a file in the chat and receives a report with a
  chart, with no harness, model or key choice and no terminal: the sixth
  harness (`hmbox`, Hermes), Files over the agent's authenticated session
  channel (upload/download/export/import with SHA-256, containment and the
  deployment caps), the My agents home, git-backed save points with a plain
  git remote, exact-username sharing with display names, and the first
  non-coding offering.
- **M29 — Coding orchestra.** Agent home volumes on single-attach storage
  (#401), distributed milestone mode for the skills (#403), the seats'
  model-profile contract (#404), the second independent instance on one
  cluster (#400, offline half), the tool-guard hardening (#492) and the
  serial database integration suites (#487). Live items #400/#402/#405 stay
  **OWED** (owner-run) — not claimed.
- **#488 — the session channel repair.** Node reports a ws write's success
  as `null`; the registry and the session host read `null !== undefined` as a
  failure, so every file send reported false, the routes answered `502`
  while the host had received the frame, and the delivered answer closed the
  channel `4410 unexpected_frame`. Fixed on both sides; a stale host file
  frame is now consumed (never channel-fatal) and the close line names the
  frame type. The rebuild also re-pinned the CentOS Stream 10 base (the old
  digest was garbage collected upstream): session host `0.1.0-28`,
  `ocbox 1.19.3-37`, `hmbox 0.19.0-38`.
- Also in the tree: the offering provisioning race fixes (#456/#457), the
  network-opening actionability fix (#503), the cold-start spike S23.

## M27 live gate on the release build

Console `dev-91f3273@sha256:438fb015…` (built from `dev` `91f3273d3`, the
release tree), catalog rows PUT and audited. Report:
[`docs/development/m27-gate.md`](../development/m27-gate.md) and
`logs/m34/gate-report.md`.

| Row | Verdict |
| --- | --- |
| 0 image + deploy | PASS |
| 1 egress preflight | PASS |
| 2 non-developer create | PASS |
| 3 chat + tool + approval | PASS (deviation: the harness offers no session-allow option) |
| 4 files | PASS (576 B + 25 MiB, attachment download, caps, audit) |
| 5 sleep and wake | wake PASS; idle leg OWED (`idleStopMinutes: 120`) |
| 6 save points | OWED — push `502 {"code":"network"}` (policy gap, #514); other sub-checks PASS |
| 7 My agents home | PASS |
| 8 no terminal | PASS |
| 9 coding harnesses | PASS 4/5; ompbox OWED (namespace PVC 34/34) |
| 10 username sharing | PASS |

M33 row 9 (old-way agent start and channel acceptance): **PASS** — the old-way skills-free agent starts and the channel accepts it with zero install frames; #371 and the M33 milestone close on it.

## Live state (`aj-dev`)

- Console `quay.io/rh-aiservices-bu/agents-jukebox:dev-91f3273@sha256:438fb015…`
  deployed with `kubectl set image`; the Helm release's `console.image`
  still names the M27 tag — converging it is the owner's step.
- `GET /api/harnesses`: six rows; `ocbox` `1.19.3-37@sha256:9340b337…`,
  `hmbox` `0.19.0-38@sha256:de70c3c2…` (base `stream10-37/38@sha256:f8e1dadd…`).
- Gateway **OpenShell 0.1.11**; egress preflight PASS (`CONNECTED`,
  `POLICY_LOCAL`, out-of-policy denied, 0 `panicked`) — `logs/m34/gate/1/`.
- `org-model-default` registered; the offering source works without a token
  (public repository); `console.launchProviders.hmbox` is `""`;
  `storageQuota.persistentVolumeClaims` 34 (in use ~27).
- PVC/CPU stay the operational limit: five simultaneous harness terminals
  can exceed the quota (stop idle gate agents before row 9).

## Debt / OWED

- **#423** — a sandbox browser cannot resolve the console Route (the console
  host rule is endpoint-scoped to the session-host binary; general DNS is
  not intercepted). Finding posted; gateway/product decision, OWED.
- **#445** — the chat session rail's drawer lets a long title run under the
  kebab and past the column (#445 reproduced on 0.9.0); CSS fix in review.
- **#424** — the cxbox MaaS proxy profile rewrite landed (#398 era); the live
  cxbox MaaS answer row still to record.
- M29 live #400/#402/#405 (owner); the M26/M27 rows that depend on them.

## Next

**M28 — Scale out** (lane B's plan: more than one console replica / usage
metering) and the **M35** offerings residuals (#499/#501/#502, queued behind
the 0.9.0 tag); a 0.9.1 with those and #445. Phase 5 plan:
[`plans/phase-5.md`](plans/phase-5.md).
