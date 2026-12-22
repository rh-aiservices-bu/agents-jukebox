# Stable backup and restore runbook (#612)

> Status: owner-run. The stable cluster backs up two PostgreSQL databases
> — the console database (`agents-jukebox-postgresql` in `NS`) and the
> Keycloak database (`keycloak-pgsql` in `KEYCLOAK_NAMESPACE`). There is
> no HA and no database operator — just `pg_dump` from a `CronJob` into
> object storage.

## Destination

- **Proposed: S3** (owner decision 2026-12-16). A volume on the same
  cluster disappears with the cluster; copy off-cluster. A PVC or another
  volume on the same cluster is useful only as a quick extra copy before
  an upgrade.
- The S3 credentials live in a **Kubernetes Secret** referenced by name
  (e.g. `stable-backup-s3` in `NS`), never in a Helm value or a params
  file.
- The bucket is **private**; lifecycle expiry is set on the bucket
  (not in the CronJob). Decide the bucket region and endpoint at
  provisioning time and keep it with the owner-run steps.
- **Conversations** — every chat, terminal session and tool result that
  survives retention lives in `session_events` and friends inside the
  console database. Backups therefore contain full conversation content.
  Access to the bucket is the access control: only the owner and the
  cluster service account that writes the backup hold it; the bucket
  policy denies listing without the role the runbook names.

## CronJob (once per stable cluster)

One `CronJob` per database, both scheduled daily (e.g. `02:00 UTC`),
`successfulJobsHistoryLimit: 3`, `failedJobsHistoryLimit: 5`, with a
retention period of N daily dumps (e.g. 7 or 30 — set on the bucket
lifecycle, not in the job).

Each job:

- mounts the PostgreSQL password Secret (the console's
  `agents-jukebox-postgresql` Secret `password` key, or the Keycloak
  `keycloak-pgsql-user` Secret `password` key) and `DATABASE_URL` via a
  projected Secret — never templated into the spec,
- mounts the S3 credentials Secret (`stable-backup-s3`) — keys
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and `AWS_ENDPOINT` when
  using an S3-compatible endpoint on the same cluster — document it),
- runs a minimal image with `pg_dump` + `aws`/`mc` (e.g.
  `registry.redhat.io/rhel9/postgresql-16` + sidecar, or a dedicated
  backup image in this repo — keep it to one `CronJob` manifest),
- dumps with `pg_dump --no-owner --format=custom` (compressed,
  restorable with `pg_restore`), then `aws s3 cp` to
  `s3://<bucket>/<cluster>/<db>/<date>.dump`,
- logs only the dump path and byte size; never a credential value,
  token, header or conversation text (invariant 9).

Example skeleton (fill `image:`, `bucket:`, `retention:` in the owner
handover):

```yaml
apiVersion: batch/v1
kind: CronJob
metadata: { name: stable-backup-console, namespace: agents-jukebox-stable }
spec:
  schedule: "0 2 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: backup
              image: registry.redhat.io/rhel9/postgresql-16:1-1754433677
              envFrom:
                - secretRef: { name: agents-jukebox-postgresql }
              # plus S3 credentials Secret
```

`retention:` is enforced by the **bucket lifecycle rule** (e.g. expire
after 30 days) — the CronJob does not prune.

## What is backed up — and what is not

| Backed up | By | How |
|---|---|---|
| Console DB (`agents-jukebox`) | CronJob in `NS` | `pg_dump` → S3 |
| Keycloak DB (`keycloak`) | CronJob in `KEYCLOAK_NAMESPACE` | `pg_dump` → S3 |

| Not backed up as a dump | What to keep instead |
|---|---|
| Gateway state (workspaces, sandboxes) | Durable only as long as the gateway runs — `install.sh settings` + `profiles` re-creates provider catalog entries; provider **instances** (the `m8-*` credentials) must be recreated by the owner after a rebuild (see `infra/dev-install/providers.md`) — the gateway's internal store is otherwise ephemeral |
| Kubernetes Secrets by name | The names are fixed: `agents-jukebox-postgresql`, `agents-jukebox-session`, `agents-jukebox-oidc`, `agents-jukebox-console-client` (when confidential), `openshell-client-tls`, `keycloak-initial-admin`, the S3 backup Secret and any private CA Secret. The *values* are not in a dump — the runbook keeps which Secret holds which credential and how to rotate it |
| Agent volumes (`agent-*` PVCs) | Each PVC is `ReadWriteOnce` on the console's RWO class — not part of a DB dump. The DB records their names; the actual volume data is rebuilt by creating a new agent (or by a cluster-level volume backup if the platform offers one — see below) |
| Helm release history | `helm list -n $NS` + `helm get values` — the runbook captures the last deployed revision per release so an upgrade can be rolled back |

## Restore rehearsal (timed, and #609 must pass)

1. Create an **empty namespace** `agents-jukebox-stable-restore` (and a
   fresh `keycloak` namespace if Keycloak is being rebuilt alongside).
2. Restore the Keycloak DB first — create the PostgreSQL StatefulSet
   (or let the Keycloak operator do it), then `pg_restore` the Keycloak
   dump into it; confirm `/realms/<REALM>/.well-known/openid-configuration`
   answers.
3. Restore the console DB — `pg_restore` the console dump into a fresh
   `agents-jukebox-postgresql` StatefulSet; wait for the pod Ready.
4. Re-create the **named Secrets** listed above with the same keys
   (values from the owner's handover — never committed), then run
   `install.sh gateway oidc-secret oidc-enable console console-secrets settings profiles verify`
   against the restore params file (point `KUBECONFIG` at the restore
   cluster, or the restore namespace).
5. Run `scripts/smoke-check.sh` against the restored console — it must
   **pass 11/11** (egress preflight + OIDC + chat + terminal).
6. Record the wall-clock time of the full rehearsal (dump fetch +
   `pg_restore` + Secret re-create + `install.sh` converge + smoke) —
   that is the RTO to publish in the runbook.

## Upgrade instructions (prefix, every time)

1. **Back up first** — trigger the CronJob's `Job` manually
   (`kubectl create job --from=cronjob/stable-backup-console ...`) or
   confirm today's scheduled dump reached S3.
2. Then proceed with the upgrade (`helm upgrade ...` / `install.sh console`
   / migrations).

## Cluster backup tool alternative

If the stable cluster exposes a backup integration (e.g. Velero,
OADP), it may **replace** the CronJob only when it captures both
databases plus the Secrets above and the restore has been timed the
same way (including #609). Do not record "we have Velero" as done
until that timing and that smoke exist.

## Verification

- `CronJob` exists and has a recent successful `Job` (`kubectl -n $NS get cronjob,job`).
- The bucket contains today's dump and the lifecycle rule is set
  (`aws s3 ls s3://<bucket>/...` plus bucket lifecycle output — quote
  the bucket name only, never a key).
- A rehearsal has been timed and its smoke passed — attach the
  `smoke-check` output (or the CI run link) and the wall-clock time.
