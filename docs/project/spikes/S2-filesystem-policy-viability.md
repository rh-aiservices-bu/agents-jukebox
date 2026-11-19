# S2 — Filesystem policy viability (load-bearing)

Status: run (2026-10-10) — **go**: per-sandbox filesystem policy pins the
working repo read-write, denies everything outside it, enforced under
`hard_requirement` (fail-closed), passes the prover as `within_boundary`

## Question

Can a per-sandbox OpenShell filesystem policy realistically pin one
repository under `/sandbox/repos` (a shared RWX PVC mounted read-write into
every sandbox) while leaving tmux/harness state writable?

## What it gates

This is the load-bearing assumption of the project: if no, ADR-003 falls
back to per-repo subPath mounts and clone-via-UI-only.

## Method

- Read the OpenShell policy docs (filesystem rules, per-endpoint policy,
  prover/advisor).
- Build a sandbox against a labeled PVC with a policy restricting to
  `/sandbox/repos/<name>`.
- Confirm the prover/advisor accept the shape; confirm writes outside the
  pinned repo are denied; confirm harness state dirs are writable.

## Success criteria

A policy file that (a) denies reads outside the pinned repo, (b) allows
writes to the pinned repo and harness state, (c) passes the prover, plus
findings recorded here and a go/fall-back decision on ADR-003.

## Findings

**Date:** 2026-10-10 · **Gateway:** OpenShell 0.1.3, `k8s-s5` (mTLS,
`allow_driver_config = true`) · **Cluster:** OpenShift 4.21.35 (same
S4/S5 cluster), workload kernel `5.14.0-570.142.1.el9_6.x86_64` (RHCOS 9.6,
Landlock evidence behavioral — `lsm` list not visible from inside the
boundary) · **Workload identity:** `uid=gid=1000790000` (SCC namespace
range, no override), `restricted-v2` SCC.

**Verdict: go.** A per-sandbox OpenShell filesystem policy on 0.1.3/k8s
pins `/sandbox/repos/repo-a` read-write, denies every read/write outside
it — sibling repo, PVC root, `/.openshell` — keeps `/tmp` (tmux socket
dir) writable, starts and enforces under `hard_requirement` (fail-closed),
and passes the prover as `within_boundary`. ADR-003's shared-PVC +
per-sandbox policy model stands; two constraints for #5 (S6) / #7 (S7)
recorded below.

### 1. Settled policy shape (the worker template)

`candidate.yaml` — exactly what ran and was enforced:

```yaml
version: 1
filesystem_policy:
  read_only:
    - /bin
    - /usr
    - /lib
    - /proc
    - /dev/urandom
    - /etc
    - /var/log
  read_write:
    - /sandbox/repos/repo-a
    - /tmp
    - /dev/null
landlock:
  compatibility: hard_requirement
```

Design points, per the spec:

- `read_write` contains only the pinned repo — OpenShell's schema forbids
  `/` in `read_write`, so the PVC root can never be granted there.
- `/sandbox/repos` itself is deliberately **unlisted**: a read-only
  listing of it would still allow reading `repo-b/`'s files.
- The system ro list mirrors OpenShell's restrictive default (baseline
  paths are auto-added only when the policy has a network rule; this one
  has none, so they are listed explicitly). `/tmp` and `/dev/null` are the
  rw baseline; `/tmp` is the tmux socket dir.
- `hard_requirement`, not the default `best_effort` (Landlock compat
  findings in §4).
- With `filesystem_policy` present, `include_workdir` defaults to
  **false** — the exec cwd (`/sandbox`) is not auto-granted, verified via
  `sandbox get --policy-only`.
- Schema constraints (all verified rejected when violated in other
  probes): paths absolute, no `..`, no duplicate keys/unknown fields,
  ≤256 paths, `read_write` never contains `/`.

The prover boundary ("most access a worker sandbox may have") was
byte-identical to the candidate — the only shape the prover accepts
verbatim (see §5). A wider boundary adding `/home/sandbox` rw still
returned `within_boundary`.

### 2. Enforcement matrix — verified live

Created per-create (step 2):

```sh
openshell sandbox create --name s2-policy --workspace default \
  --policy ./candidate.yaml --detach \
  --driver-config-json '{"kubernetes":{"volumes":[{"name":"repos",
  "persistent_volume_claim":{"claim_name":"spike-s4-repos",
  "read_only":false}}],"containers":{"agent":{"volume_mounts":[{"name":
  "repos","mount_path":"/sandbox/repos","read_only":false}]}}}}'
```

`--policy` + `--driver-config-json` compose per-create (no template);
ready in ~8 s; `ConfigurationReady: True (ConfigurationAccepted)`,
policy source `sandbox`, revision 1; effective policy = candidate
exactly. Pod spec: the CephFS claim at `/sandbox/repos` rw plus OpenShell
runtime mounts — **no workspace PVC** (S4's caller-mount finding holds).

Consolidated enforcement matrix (`openshell sandbox exec s2-policy -- …`):

| Action class | Result |
| --- | --- |
| Read/list/write **outside** the pinned repo: `cat repo-b/README.md`, `ls /sandbox/repos/`, `echo > repo-b/x`, `touch` the PVC root | **DENIED** (`Permission denied`) |
| Write + read-back **inside** the pinned repo, including `.git/objects` | **ALLOWED** |
| Baseline ro paths: `/bin`, `/usr`, `/lib`, `/etc`, `/proc`, `/var/log` reads | **ALLOWED** |
| Baseline ro writes (`touch /etc/x` etc.), `/run` writes | **DENIED** |
| `/.openshell` read/write | **DENIED** — the policy cannot expose it |
| `/tmp` write, `/dev/null`, `/dev/urandom` reads | **ALLOWED** |

Denials are OpenShell's Landlock, not tool absence: the same binaries
succeed on allowed paths, and the supervisor logged the policy as loaded
and enforced — `Isolation boundary attached` / `Isolation boundary
enforcement confirmed` / `OCSF CONFIG:LOADED Acknowledged initial policy
revision as loaded [version:1] [hash:…]`. **Gotcha:** the documented
`Landlock ruleset built` log line was never observed on the v0.1.3 k8s
path — monitor the supervisor's `Isolation boundary enforcement
confirmed` line instead for live verification.

### 3. Harness-state writability (the spike's core question)

| State path | k8s-driver reality | Under the settled policy | To make writable |
| --- | --- | --- | --- |
| `/sandbox/.claude` (Claude Code) | does not pre-exist; parent `/sandbox` unlisted | **DENIED** (mkdir fails) | add `/sandbox/.claude` (or `/sandbox`) to `read_write` |
| `/sandbox/.omp/agent` (ompbox) | does not pre-exist; parent unlisted | **DENIED** | add `/sandbox/.omp/agent` (or `/sandbox`) to `read_write` |
| `/sandbox/.config` | does not pre-exist | **DENIED** | add to `read_write` |
| `/tmp` (tmux sockets) | baseline rw | **ALLOWED** | nothing — works today |
| `/sandbox/repos/repo-a` (pinned repo, incl. `.git/`) | caller PVC mount | **ALLOWED** (rw verified) | nothing |

Key fact: on the k8s path the driver HOME is **`/sandbox`** (not
`/home/sandbox`), and harness state dirs do **not** pre-exist — the
harness must create them, so the policy must list them explicitly (or
grant `/sandbox`; `include_workdir: false` means nothing else leaks in).
The convenient console shape is one `read_write` entry `/sandbox` + the
pinned repo. `/tmp` for tmux sockets is writable today; tmux itself is
not in the k8s-path image (`which tmux` → 127) — socket-at-`/tmp` will
work whenever a harness image carries tmux (ccbox does, per S3).

### 4. Landlock `compatibility` findings

- **`hard_requirement` works on this cluster**: `s2-policy` reached Ready
  with revision `Loaded`, boundary `enforcement confirmed`, every
  expected denial/allow observed. Fail-closed semantics available and
  exercised — had Landlock enforcement failed, the sandbox would not have
  started.
- **`best_effort` control** (`s2-besteffort`, identical policy): Ready,
  and enforcement held **identically** (repo-b denied, repo-a rw,
  `/etc` ro) — no silent weakening occurred and no high-severity
  silent-drop finding was logged, because the kernel/Landlock backport
  enforces fine. The observation is "best_effort + healthy kernel = same
  enforcement", **not** a demonstrated silent drop; the settled shape is
  still `hard_requirement` per invariant #2 (a config that *could*
  silently not apply its rules is unacceptable).
- **Live-change semantics (verified):** `policy set` on a live sandbox —
  Landlock change → rejected (`landlock policy cannot be changed on a
  live sandbox (applied at startup)`); filesystem path removal →
  rejected; filesystem path **addition** → accepted and saved (revision
  2 `Loaded`) but **does not take effect** (startup-only; the newly added
  dir stayed denied). `policy update` changes only `network_policies`.

### 5. Prover results + the 0.1.3 model limit

Candidate vs identical boundary — verbatim result:

```text
result: within_boundary
coverage: domains=filesystem,network_l4,network_rest,process,landlock
```

Success criterion (c) passes with the candidate exactly as settled.
Downgrading `hard_requirement` → `best_effort` in the candidate returns
`exceeds_boundary` with counterexample `{"domain":"landlock",
"boundary":"hard_requirement","candidate":"best_effort"}` — Landlock
strictness is provable; narrowing candidates verify too.

**Model limit (10 experiments recorded):** the prover cannot check a
candidate that adds a filesystem path the boundary does not list — any
non-identical path pair returns `unsupported` (`reason_code:
unresolved_filesystem_path`, exit 3), **never a real verdict and never
`exceeds_boundary` for filesystem additions**. Verified non-verifiable:
candidate `/tmp/cache` under boundary `/tmp` (nested); candidate adding
`/sandbox/repos/repo-b`; repo-b as a `read_only` extra path; identical rw
sets across two files (still flagged). Console consequence for #5/#7: a
"boundary check" for per-worker repo policies must generate
**byte-identical** boundaries (then it verifies shape/self-consistency
only) or treat extra-path candidates as unproven. The "pin stays under
`/sandbox`" property is established by construction (the console
interpolates only validated repo names) plus the live denial test, not
by the prover.

- **Broken-candidate validation (spec item, re-executed 2026-10-10):**
  `read_write: /etc` and `read_write: /sandbox/repos` (whole shared root)
  both return **`unsupported`** (`unresolved_filesystem_path`) — NOT
  `exceeds_boundary`: a deliberately broken filesystem candidate is
  unprovable, not provably-bad, on prover 0.1.3. `exceeds_boundary` fires
  only for the Landlock downgrade (verified counterexample above). The
  real verdict on identical path sets plus the live denial matrix remain
  the enforcement evidence.

### 6. Per-create attachment path (for #5 / S6)

- Mechanism: `--policy ./candidate.yaml` at `sandbox create` — the only
  path that applies filesystem/Landlock/process (startup-only) settings.
  Composes with `--driver-config-json` and `--env`/`--label`; cannot be
  expressed via `--template` alone unless the template carries the policy.
- **Filesystem policy can never change live:** `policy set` additions
  save a revision but never take effect; removals and Landlock changes
  are rejected outright (both verified live). Console consequence: any
  filesystem-policy change (including a pinned-repo change) requires
  **sandbox recreate** — delete + create with the new file. Sandbox
  delete takes ~60 s to fully drain; poll `sandbox get` before recreating.
- Effective-policy readback for the console UI:
  `openshell sandbox get <sb> --policy-only` (the exact enforced shape);
  revision/`Loaded` status via `openshell policy list <sb>`.

### 7. Constraints inherited by #7 (S7)

Central AGENTS.md/CLAUDE.md files live on the repos PVC at
`/sandbox/repos/.config/` (ADR-006). Under the settled S2 shape that path
is unlisted and therefore **unreadable**: S7's wiring needs either a
`read_only: [/sandbox/repos/.config]` entry (an extra path the prover
cannot verify — see §5) or the config baked into the harness image. Also:
driver HOME is `/sandbox` and harness state dirs do not pre-exist (§3),
so a worker policy must list state dirs or grant `/sandbox` or first-run
fails.

### 8. Gotchas

1. CLI path in this container: `/home/coder/.local/bin/openshell`
   (0.1.3) — the brief's `/workspace/.local/bin` was stale.
2. `Landlock ruleset built` log line not observed on the v0.1.3 k8s path;
   monitor `Isolation boundary enforcement confirmed` instead (§2).
3. Sandbox delete takes ~60 s to fully drain (pods CR removal) — poll
   before recreating with a new policy.
4. `include_workdir` defaults false when `filesystem_policy` is present
   — the exec cwd `/sandbox` is not auto-granted.
5. Driver HOME on the k8s path is `/sandbox` (a raw `oc exec` shows
   `HOME=/`; `oc exec` bypasses nothing — Landlock binds the container).

### Cleanup

Sandboxes `s2-policy` and `s2-besteffort` deleted; only S5's `s5-probe`
and S3's `s3-term` remain (untouched). PVC `spike-s4-repos` untouched
(labels intact; `repo-a`/`repo-b` and the S2 write-test file left as
evidence for #7). Gateway Connected / 0.1.3 after the experiment;
admission settings never disabled; no providers created; policy files
secret-free (filesystem-only, no network rules, no credential fields).
Probe artifacts are throwaway in the worktree `probe/` dir (never
committed); prover binary + result log container-ephemeral in `/tmp`.

**Verdict: go — filesystem policy pins the working repo, denies
everything outside it, keeps `/tmp` writable, hard_requirement
fail-closed verified, prover `within_boundary`. ADR-003 stands; S6/S7
inherit two constraints: policy changes require sandbox recreate, and
prover 0.1.3 cannot verify boundary-vs-candidate filesystem additions
(byte-identical boundaries or treat extra-path candidates as unproven).**
