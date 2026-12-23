# S17 — Policy advisor on OpenShell 0.1.10: does the in-sandbox surface exist, and what enables it?

Status: run (2026-11-29, #283) · verdict: **the feature ships in 0.1.10 but
neither half of the surface is usable on this cluster** — the guide files
never reach a sandbox workload (upstream bug, never fixed: #3698 was closed
by the stale bot as *not planned*), and `policy.local` is unreachable
because every mediated `connect()` panics the 0.1.10 sandbox network
broker on the node kernel (5.14) and fails with `EIO`. **No chart key
exists**: the only switch is the `agent_policy_proposals_enabled` setting,
and setting it cannot overcome either defect. Gates: #112, #249 (and,
wider than the advisor, any sandbox egress leg — M19-b).

## Question

On OpenShell **0.1.10**, can the in-sandbox policy-advisor surface
(`/etc/openshell/skills/policy_advisor.md`, `/AGENTS.md`, `http://policy.local`)
be made to exist at all in a Kubernetes sandbox, and if so what enables it?

Already known before this run (not re-derived): with
`agent_policy_proposals_enabled=true` and `proposal_approval_mode=manual`
gateway-global (settings rev 2) and the gateway restarted, a sandbox
created afterwards has no `/etc/openshell`, `policy.local` refuses
connections, and denied egress drafts no chunk (#283, checkpoint 1). The
gateway container is distroless. The console composes a narrow policy
(`read_write /sandbox`, `landlock: hard_requirement`).

## Assumption it gates

- **#112** (advisor gateway-wide, manual approval only) can only be
  designed and accepted if the guide and `policy.local` exist in a
  console-created sandbox.
- **#249** (approve path for gateway-drafted chunks) can only be accepted
  if a denied egress produces a draft chunk at all.
- The M19-a live rows deliberately did not exercise sandbox egress; if the
  defect below is as wide as it looks, the harness live legs planned for
  M19-b are gated too.

## Method

Cheapest first, no chart change until a chart key is shown to exist: read
the 0.1.10 source and chart, then drive the pinned live gateway with a
**bare `openshell sandbox create`** (bypassing the console's composed
policy) so that any console-policy contribution is excluded.

Evidence files: the probe transcript files (`00-…06-*.txt`, gitignored when taken).

## Findings

### 1. Upstream gating: a setting, not a chart key — and a known-broken install path

- **No chart key.** `helm show values oci://quay.io/ai-openshell/charts/openshell
  --version 0.1.10` has no advisor/proposal key at all; `gatewayConfig` is
  only a TOML passthrough for `[openshell.gateway]` tables
  (`chart/openshell/values.yaml` § gatewayConfig). Settings have no
  config-file seed: they are database-scoped through the settings API
  (`crates/openshell-core/src/settings.rs:113-148`, `REGISTERED_SETTINGS`;
  no `settings` field in the rendered `gateway.toml`, read live from the
  `openshell-config` ConfigMap). So the scratch-namespace chart experiment
  in the original plan has nothing to vary — **not run**, with the exact
  commands left in the spike scratch area should a future tag add a
  key.
- **The guide is installed only on a false→true transition, into the
  supervisor's own filesystem.** `install_static_skills()`
  (`crates/openshell-supervisor-process/src/skills.rs:28-47`) writes
  `/etc/openshell/skills/…` at the root of the process that calls it, and
  the only production call site is
  `apply_agent_proposals_enabled` in the settings poll
  (`crates/openshell-supervisor/src/config_runtime.rs:1578-1605`), which
  returns early unless the flag **changes**. The startup flag is seeded
  from the first settings snapshot (`crates/openshell-supervisor/src/lib.rs:1349`,
  `:3400`) with no install call, so a sandbox created while the setting is
  already on installs nothing. Since the RFC-0012 split the supervisor
  runs in its **own pod**, not inside the workload: the Kubernetes driver
  gives that pod `readOnlyRootFilesystem: true`
  (`crates/openshell-driver-kubernetes/src/sandbox_runtime.rs:591`) and
  mounts no `/etc/openshell` volume (`:421-446`); the workload pod mounts
  only `/.openshell/*` control paths (`crates/openshell-driver-kubernetes/src/driver.rs`,
  `SANDBOX_CONTROL_ROOT`).
- **Upstream knows.** [ai-openshell/openshell#3698](https://github.com/ai-openshell/openshell/issues/3698)
  states exactly this ("For a sandbox created while the setting is already
  `true`, OpenShell installs nothing. When the setting changes … OpenShell
  writes the files into the filesystem of the supervisor, which now runs
  outside the workload") and that "the `policy.local` API itself still
  works". It was closed **2026-10-24 as `not_planned` by the stale bot** —
  never fixed, and 0.1.10 (2026-11-24) still has the code above.
- The upstream conformance test hides it: it enables the setting **after**
  sandbox creation (`tests/suites/conformance/src/policy_advisor.rs:264-282`)
  and never checks the guide.

### 2. Live: a bare sandbox created with the setting on has no guide; the transition path fails on a read-only filesystem

Cluster `98hl9` ns `aj-dev`, gateway `quay.io/ai-openshell/gateway:0.1.10`,
supervisor pod `quay.io/ai-openshell/supervisor:0.1.10`
(`readOnlyRootFilesystem=true`), sandbox image `quay.io/ai-openshell/sandbox:0.1.10`,
node `5.14.0-570.154.1.el9_6.x86_64` (RHEL CoreOS 9.6). Settings rev 2
(`agent_policy_proposals_enabled=true`, `proposal_approval_mode=manual`).

```text
$ openshell sandbox create --name spike283-a --policy policy-no-network.yaml \
    --no-auto-providers --no-tty --detach -- bash -c "exec sleep infinity"
$ openshell settings get spike283-a
  agent_policy_proposals_enabled = true (global)
$ openshell sandbox exec --name spike283-a -- bash -lc 'ls -la /etc/openshell; ls -la /AGENTS.md'
ls: cannot access '/etc/openshell': No such file or directory
ls: cannot access '/AGENTS.md': No such file or directory
```

Then the transition, on the running sandbox:

```text
$ openshell settings set --global --key agent_policy_proposals_enabled --value false --yes   # rev 3
$ openshell settings set --global --key agent_policy_proposals_enabled --value true  --yes   # rev 4
[1795968436.983] [sandbox] [INFO] agent-driven policy proposals toggled agent_policy_proposals_enabled=true source=settings poll
[1795968436.983] [sandbox] [WARN] Failed to install sandbox agent skill on toggle-on error=Read-only file system (os error 30)
```

Neither the console policy nor the bare policy matters: the write target is
the read-only supervisor container.

### 3. Live: `policy.local` is unreachable for a second, independent reason — the network broker panics on `connect()`

```text
$ openshell sandbox exec --name spike283-b -- bash -lc 'getent hosts example.com; getent hosts policy.local'
198.18.0.2      example.com
198.18.0.1      policy.local
$ … exec 3<>/dev/tcp/policy.local/80
bash: connect: Input/output error
$ … exec 3<>/dev/tcp/example.com/443        # ALLOWED by the policy (protocol tcp, DNS-mapped)
bash: connect: Input/output error
```

`example.com:443` was explicitly allowed by the sandbox policy and the
supervisor logged the DNS mapping (`CONFIG:PUBLISHED … synthetic=198.18.0.2
ports=443`), so this is not a policy denial. The workload container logs,
on **every** connect (`syscall=42`):

```text
thread 'openshell-network-broker' (16) panicked at rustix-1.1.6/src/backend/linux_raw/param/auxv.rs:269:22:
called `Result::unwrap()` on an `Err` value: ()
ERROR openshell_sandbox::network_broker: sandbox network notification handler panicked (tid=…, syscall=42)
```

The broker answers the panicked notification with `EIO`
(`crates/openshell-sandbox/src/network_broker.rs:347`). `rustix`'s
`init_auxv()` panics when `prctl(PR_GET_AUXV)` is unavailable **and** the
`/proc/self/auxv` fallback also fails; rustix's own comment documents
`PR_GET_AUXV` as Linux ≥ 6.4 and this node is 5.14, so the fallback is
always taken here. Why the fallback itself fails is [INFERENCE], not
observed: the binary's own confined runtime refuses the auxv read (the
same broker-thread work upstream is moving in #5231); the observable is
the deterministic panic on every connect.
The same connect path is what carries `policy.local` (synthetic
`198.18.0.1`, `crates/openshell-supervisor-network/src/policy_dns/mod.rs:193-198`,
`proxy.rs:749`) — it never reaches the supervisor, and no `NET:*` event,
no denial and **no draft chunk** is produced
(`openshell rule get spike283-a --status all` → `No network rules`).

This is the durable break: on 0.1.5 the same cluster produced
`NET:OPEN ALLOWED` events and real draft chunks ([S11](S11-network-policy.md)),
so the 0.1.10 isolation-backend rewrite (RFC 0012, seccomp-notified broker)
regressed egress on this kernel. Upstream work in the area is open, not
merged: [#5231](https://github.com/ai-openshell/openshell/issues/5231)
(move connect-time identity work off the broker thread, panic-contained)
and [#5179](https://github.com/ai-openshell/openshell/issues/5179)
(isolation-core robustness); adjacent kernel-5.14 issues were already hit
before ([#2218](https://github.com/ai-openshell/openshell/issues/2218)
Landlock ABI on RHEL 9.6, [#3417](https://github.com/ai-openshell/openshell/issues/3417)
seccomp `WAIT_KILLABLE_RECV`). Upstream CI runs newer kernels (Ubuntu
k3s ≳ 6.4), which is consistent with the suite staying green.

## Cleanup

`spike283-a` and `spike283-b` deleted; the two pre-existing stopped console
agents untouched; the console-composed policy not modified; global settings
left at `agent_policy_proposals_enabled=true` /
`proposal_approval_mode=manual` (values unchanged from rev 2; the revision
counter moved to 4 through the off/on test). No Helm run, no chart values
changed.

## Verdict

**Not available on this cluster — not by configuration.**

1. The guide is an upstream defect with no switch: on Kubernetes the
   supervisor cannot write it (read-only rootfs) and it is the wrong
   filesystem anyway; a sandbox created with the setting already on never
   enters the install path. Fixing it is upstream work in the supervisor →
   workload handoff.
2. `policy.local` (and all sandbox egress) dies in the 0.1.10 network
   broker on kernel 5.14. Nothing in the chart, policy or settings changes
   that; it needs an upstream fix (or a node kernel ≥ 6.4, which this
   cluster does not offer).

## What it implies

- **#249** stays blocked, and its planned relax-the-#178-check fix would be
  unverifiable: a plain `host:port` rule can never be reached while every
  connect fails in the broker. Do not merge an approval path whose only
  consumer is a draft that is never produced.
- **#112** stays blocked: the enablement machinery is half a feature (the
  settings plumbing exists; the surface cannot appear). Do not build the
  console-side enablement or copy until the surface is observable.
- **Wider:** no sandbox on this cluster can make an outbound TCP
  connection, so any M19-b harness live row (LLM call, provider egress)
  and the deferred #268 rows that need egress are gated on the same
  upstream fix. The M19-a live legs did not cover egress, which is why
  this surfaced only at #283.
- **Proposed, not implemented:** one new issue ("M19 blocker: 0.1.10
  sandbox egress fails with EIO on kernel 5.14 — network broker panic"),
  scoped to (a) the upstream report with this evidence, (b) a preflight
  egress probe in the live-verification recipe so a milestone cannot pass
  four legs without one, and (c) a known-limit note in
  `docs/architecture/deployment.md`. Filing it needs the owner's go.
