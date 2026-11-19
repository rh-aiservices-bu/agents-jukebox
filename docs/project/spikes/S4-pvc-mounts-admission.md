# S4 — Caller PVC mounts + admission labels on OpenShift

Status: done (2026-10-10) · decision: **go** · gates: ADR-002 (shared PVC model), all launch surfaces

## Question

Do caller-selected PVC mounts (`--driver-config-json`, `volumes[]` +
`volume_mounts[]` with `sub_path`) work end-to-end on OpenShift, with the
repos PVC labeled for external resource admission?

## Method

- Label the repos PVC (`openshell.ai/sandbox-attachable=true` + workspace
  label); create a sandbox with the mount; confirm the workspace PVC is
  replaced.
- Run two concurrent workers on one PVC; confirm correct UID (OpenShift SCC
  namespace annotations vs `sandbox_uid`).
- Exercise an RWX backend (CephFS/ODF vs EFS fsGroup caveat from ccbox
  docs: EFS needs uid/gid 1000 access points).

## Success criteria

Two concurrent workers on one labeled PVC, both reading/writing their own
repos, correct file ownership, findings recorded here.

## Findings

**Date:** 2026-10-10. Same cluster and gateway as S5: OpenShift 4.21.35,
Agent Sandbox controller v1.0.6, OpenShell 0.1.3 (chart/gateway/supervisor/
sandbox/CLI), gateway release `openshell` rev 2 in namespace `openshell`
with `allow_driver_config=true` and `resource_admission.enabled=true`
(verified live via `helm get values` before any create — nothing was
reconfigured).

**Sandbox namespace reality-check:** the gateway resolves caller PVCs in
the **sandbox namespace**, not the caller's choice of namespace — the first
create against a PVC in `default` failed with
`PersistentVolumeClaim 'openshell/spike-s4-repos' does not exist` (error
text prefixes the sandbox namespace). With
`server.sandboxNamespace` unset the sandbox namespace is the release
namespace (`openshell`), so the fixture PVC lives there.

**1. Labeled RWX repos PVC (fixture for #3/#7 — left in place).**
`spike-s4-repos` in `openshell`: CephFS RWX
(`ocs-external-storagecluster-cephfs`, provisioner
`openshift-storage.cephfs.csi.ceph.com`, Immediate binding), 10Gi,
`ReadWriteMany`, labels `openshell.ai/sandbox-attachable: "true"` +
`openshell.ai/sandbox-attachable-workspace: default`. Bound in seconds.

**2. Caller mount replaces the workspace PVC — verified.**
Driver config shape (full mount, no `sub_path`):

```json
{"kubernetes":{"volumes":[{"name":"repos","persistent_volume_claim":
{"claim_name":"spike-s4-repos","read_only":false}}],
"containers":{"agent":{"volume_mounts":[
{"name":"repos","mount_path":"/sandbox/repos","read_only":false}]}}}}
```

The workload pod spec shows the CephFS claim as volume `repos` mounted at
`/sandbox/repos` and **no `workspace` volume/PVC is provisioned for that
sandbox** (contrast S5's `workspace-default--s5-probe` PVC). The CephFS
mount appears inside the sandbox as type `ceph` `rw`. The `/sandbox` root
itself stays driver-owned `0:0` (not writable); writes only work under the
mounted subtree. Mount targets are under `/sandbox` only, per the docs'
path rules (`/opt/openshell`, `/etc/openshell`, `/run/openshell` never
touched).

**`sub_path`:** not exercised to success in this spike — every verified
mount was a full-volume mount (`sub_path` omitted). The field is accepted
by the driver config schema (docs v0.1.3); ADR-003's per-repo `subPath`
fallback still needs one dedicated run before it is relied on.

**Read-only mounts work and are enforced:** the same PVC mounted with
`read_only: true` (both the volume and the volume mount) at `/sandbox/ro`
mounted read-write-backed CephFS as `ro`; `touch` inside fails with
`Read-only file system`.

**3. Persistence across stop/start — verified.** Wrote
`repo-a/README.md` + `repo-b/README.md` under `/sandbox/repos`;
`openshell sandbox stop` → phase `Stopped` → `start` → phase `Ready` →
both files intact. The external PVC is the persistence layer, so nothing
depends on the sandbox record.

**4. Two concurrent workers on one PVC — verified.** `s4-w1` + `s4-w2`
created concurrently with the identical mount, both `Ready` in ~8 s. Each
appended 20 timestamped lines to its own `/sandbox/repos/worker-N.log`
over the same ~40 s window (15:59:01–15:59:39Z): 20/20 lines each,
`grep -c "worker <other>"` = 0 in both logs — **no cross-writes**. Both
read the seeded `repo-a`/`repo-b` files.

**5. UID/ownership (record for #3/#5/#7/#11).** Sandbox processes ran as
`uid=gid=1000790000` — the OpenShift SCC **namespace annotation range**
(`openshift.io/sa.scc.uid-range` = `1000790000/10000`) — **with no
`sandbox_uid`/`sandbox_gid` override** (S5's gotcha confirmed for pods:
the driver reads the namespace annotation itself). File ownership on the
CephFS volume: files/dirs created as `1000790000:1000790000`; the PVC root
directory is `root:1000790000` with the setgid bit — kubelet applied the
pod's `fsGroup: 1000790000` to the volume root. CephFS honors `fsGroup`
(the EFS-ignores-fsGroup caveat from ccbox docs does not apply here); an
EFS backend would still need uid/gid-1000 access points.

**6. Negative admission tests — admission stayed ON, gateway untouched.**
With `resource_admission.enabled=true` (verified before and after):

| Attempt | Result |
| --- | --- |
| Unlabeled PVC, `read_only: false` | **Rejected** pre-create: `PersistentVolumeClaim 'openshell/spike-s4-no-label': external resource not admitted by required labels` |
| Unlabeled PVC, `read_only: true` (both levels) | **Rejected** — read-only mounts still require approval |
| Workspace-label mismatch (`--workspace team-x` against the `default`-labeled PVC) | Unreachable in this gateway: `workspace 'team-x' not found` (only the `default` workspace exists; shared mode). The label binds to the *authorized* workspace, so the mismatch path needs a second workspace to fully exercise — residual for S6/S1 |

No sandbox was ever created against the unlabeled PVC; the control PVC was
deleted after the test.

**Not exercised (deliberate):** per-sandbox filesystem policy (S2/#3 — the
mount exists; policy layers on top of it next), providers/templates/
secrets (no credentials touch this spike), sandbox policy enforcement
(invariant #2 — no product launch path yet).

**Fixtures left in place (plan shared groundwork 4):** `spike-s4-repos`
PVC with seeded `repo-a/` (README) and `repo-b/` (README) for #3 (S2) and
\#7 (S7). Spike sandboxes (`s4-seed`, `s4-w1`, `s4-w2`, `s4-ro`, a
post-cleanup verify sandbox) were all deleted; only S5's `s5-probe`
remains.

**Decision: go.** Caller-selected PVC mounts work end-to-end on OpenShift
0.1.3 with external resource admission enforced: labeled CephFS RWX PVC
mounts at `/sandbox/repos` (replacing the per-sandbox workspace PVC),
RW persistence across stop/start, two concurrent workers with clean
isolation and correct SCC-range ownership, and unlabeled PVCs rejected by
required-label admission. ADR-002's shared-PVC n:m model stands; the
`sub_path` variant remains the one open item before ADR-003's fallback is
trusted.
