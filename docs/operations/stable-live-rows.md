# Outstanding live checks ledger (#613)

> Single place for the rows closed as "owed" in 0.9/0.10. A failure
> becomes an issue. A row without quoted output is owed, never passed.
> Depends on #400 (stable install) — before #400, rows that need a
> fresh node are marked `OWED (stable not yet installed)`.

| # | Check | Result / reason | Evidence |
|---|---|---|---|
| 509/S23-E/F | **Before the first agent:** cold image pull, pre-pull DaemonSet (#509), spike S23 cold rows E+F | OWED — needs nodes that have never pulled the images; run once on the fresh stable cluster, before any other agent | — |
| 401 | Agent volumes on single-attach storage, for each binding mode the stable cluster offers (#401) | OWED — needs the stable namespace with its real storage classes; verify with `oc get storageclass` + a create/start that reaches Bound | — |
| 271 | Two console replicas (`replicaCount: 2`; `logs/m28/runbook-two-replica.md`) | OWED — needs the stable console at `replicaCount: 2` and a browser row | — |
| 514/M27-6 | Save points pushed to a real Git remote with a real token (M27 gate row 6) | OWED — needs the stable console and a reachable Git remote | — |
| 388 | Usage counts compared with the provider's own dashboard (#388) | OWED — needs at least one completed chat turn on the stable instance and the provider's usage export | — |
| 387/M27-9 | An ompbox terminal (M27 gate row 9, #387) | OWED — needs the stable instance and a started ompbox agent | — |
| 390 | Telegram rows L1–L8 (#390) | OWED or **N/A**: if the channel is off on the stable instance, record "not enabled — no Telegram bot" with a written reason; otherwise run `docs/architecture/deployment.md#telegram*` rows L1–L8 | — |
| 566 | Ended-turn permission guard (#566) — recorded as not reproducible live if that is still the case | OWED — re-probe on the stable instance; if not reproducible, record the negative result with the observed output | — |

The token-service rows have their own issue in M29 (#615) and the
console-next rows belong to #546 — they are not part of this ledger.

`status.md` no longer carries a separate list; this file is the list.
