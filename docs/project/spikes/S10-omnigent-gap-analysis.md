# S10 — Omnigent gap analysis: meta-harness vs agents-jukebox

Status: recorded (2026-10-12), pre-run — this is a **desk spike**: the
question is answered from product documentation and the Omnigent source
tree, not from cluster execution. An unrun spike gates the surfaces that
depend on it; here the gated surfaces are roadmap decisions (build vs
adopt, and the Phase 2 gap-closure scope), not code.

## Question

Is it worth building agents-jukebox to completion, or should we embrace
[Omnigent](https://omnigent.ai) on OpenShift as the way to log in, spawn
agents, and access them? What are our real differentiators if we close
every functional gap — framed as business-added value for **large
companies that must handle everything properly** (the ratified target),
not as engineering niceties?

Omnigent is a **meta-harness**: a Python runner lives *inside* the
sandbox, wraps the agent loop itself, proxies MCP/LLM requests, and
intercepts every action to enforce policies in-session. agents-jukebox is
an **orchestration console**: the harness (ccbox image) runs unmodified,
and the console drives sandbox lifecycle + terminal from outside via the
OpenShell gateway. Every finding below follows from that root difference.

## Assumption it gates

ADR-005's stack decision and the Phase 2 roadmap: if Omnigent covered our
slice with our differentiators intact, the build-vs-adopt question would
reopen. This spike records why it does not, and what we build to close
gaps that are worth closing.

## Method

- Read Omnigent's published product documentation end to end
  (omnigent.ai: features, policies, omnibox, cloud-sandbox-host,
  kubernetes sandbox provider, cloud-sandbox configuration reference,
  collaborate, deploy, auth, builtin-agents).
- Read the Omnigent host-image Dockerfile (`deploy/docker/Dockerfile`,
  `host` target, `main`) for the tools-in-image question.
- Compare dimension by dimension against our ratified architecture
  (`docs/architecture/overview.md`, ADR-001…ADR-007) and spike-verified
  facts (S1–S9).
- The tool question (ffmpeg et al.) was answered concretely: see
  Findings §3.

## Success criteria

- A dimension-by-dimension gap table with Omnigent's mechanism, ours, and
  the plan impact — grounded in cited product docs, not assumptions.
- The differentiators that survive **after closing every gap**, framed as
  business value for large-company buyers.
- An explicit do-not-build list (gaps we close by ADR, not code) with the
  architectural reason each is out of scope.
- A future-spike brief (the actionable output): what to verify on our
  cluster once the base layout of the application exists — before
  committing Phase 2 scope.

## Findings

**Date:** 2026-10-12 · **Source basis:** Omnigent product docs (site +
docs tree, accessed 2026-10-12) and `omnigent-ai/omnigent` `main`
Dockerfile · **Our reference:** `docs/architecture/overview.md`,
ADR-001…ADR-007, spikes S1–S9.

### 1. Root architectural difference

Omnigent's runner wraps the harness; our console does not.

| | Omnigent | agents-jukebox |
|---|---|---|
| Harness execution | Python runner inside the sandbox wraps the agent loop, proxies MCP/LLM calls | ccbox harness image runs **unmodified**; tmux inside the sandbox |
| Policy enforcement | ALLOW/ASK/DENY on every tool call/LLM request, in-runner, stateful; session/config/server levels | Sandbox boundary only: filesystem policy, per-sandbox NetworkPolicy, credential substitution |
| Session history | Every message/tool call persisted server-side (Postgres/SQLite); resumable, forkable | Harness state on the repos PVC (ccbox `.state/` layout); console keeps no transcripts |
| Cluster primitive | `agent_sandbox` provider = kubernetes-sigs Agent Sandbox controller (v1.0.0 + extensions); `kubernetes` provider = plain runner Pod | Same controller (v1.0.6) via the OpenShell gateway k8s driver |
| OpenShell | Shipped as a sandbox **provider extra** | The **only** worker runtime (invariant 1) |
| Images | One opinionated-minimal host image for everything | One image per harness (five ccbox images; invariant 5) |

The close-concepts list confirms the demo intuition: same Agent Sandbox
controller, same PVC-mount mechanics (`sandbox.kubernetes.pvc_mounts`
references pre-created claims, as our caller mounts do), same
placeholder-credential trick inside Omnibox, multi-repo clone
convenience (up to 10 repos per sandbox vs our one-pinned-repo model),
OIDC auth, bubblewrap/seccomp ↔ Landlock/seccomp as OS-level boundaries.

### 2. Functional gaps — Omnigent has it, we don't

| Capability | Omnigent | Our plan |
|---|---|---|
| Action-level policies | Stateful cost budgets, rate limits, risk scoring, PII, model routing, CEL/LLM custom policies; 3 levels (session/config/server) | **None** — no in-session interception without wrapping the harness |
| Multi-user collaboration | Share live session by URL, Read/Edit grants, co-drive, pending-prompt answering, server-wide sharing policy, fork/clone | Single-user v1 (ADR-005); team mode is coarse Later |
| Server-side session history | Postgres/SQLite persistence, resumable, forkable | Harness state on PVC; no console session DB |
| Cost/spend governance | Per-session, per-user daily/weekly/monthly budgets | Nothing |
| Multi-agent orchestration | Polly (worktree fan-out), Debby (debate), custom YAML agents | One harness per session (jukebox model) |
| MCP proxy | Server-side MCP proxy with policy enforcement | None |
| Warm pools | `agent_sandbox` warm pool: pre-pulled pods claimed on request | Fresh pod pair per session; latency unmitigated |
| REST API | Full `/v1` API (sessions, policies, sharing, forks) | Internal backend only |
| Client surface | Desktop app, iOS/Android, terminal UI, web | Web only; editor deep-links planned M3 |
| Sandbox host breadth | Modal, Daytona, Blaxel, Islo, Gensee, Boxlite, e2b, kubernetes, agent_sandbox, OpenShell, plugin registry | OpenShell only — deliberate invariant |
| Rotation-friendly secrets | `secret_mounts` project k8s Secrets as kubelet-refreshed files | Invariant 6 forbids Secret mounts; placeholders + supervisor substitution |

Filling every row of this table is **not** the business case: parity
features neutralize a disadvantage, they don't win a deal (see §4).

### 3. The tools-in-image question (ffmpeg et al.)

The official Omnigent host image has **no ffmpeg**. Verified against
`deploy/docker/Dockerfile` (`host` target): the baked apt set is `git
tmux procps lsof bubblewrap curl ca-certificates unzip bzip2 iproute2
nftables`, plus Node 22, harness CLIs (claude/codex/pi/kiro-cli), `agy`,
and `gh`. `EXTRA_HARNESS_CLIS` is a build-arg for harness CLIs only;
`OMNIGENT_EXTRAS` adds provider SDKs to the *server* image.

Consequences for a standard user who needs ffmpeg:

- **No per-harness image selection.** Omnigent's image choice is
  deployment-wide server config (`sandbox.<provider>.image`); a
  video-agent and a plain coding agent share one host image. Our
  five-templates model picks the right environment per launch.
- **In-session installs are the alternative, and they are fragile.** The
  Kubernetes provider's runner Pod uses an `emptyDir` (destroyed with the
  Pod); `agent_sandbox` keeps a durable HOME PVC (so `$HOME`-local
  installs survive suspension but `/usr` apt installs are lost on cold
  restart); the OpenShell provider retains its volume on dormancy but
  resume is a cold restart; and the OpenShell provider runs the agent as
  a non-root `sandbox` user (UID 1000660000) behind the policy proxy —
  so in-session `apt-get` needs root it doesn't have plus an egress
  allowlist for apt mirrors. The only clean route is a derived host
  image + a deployment-wide config change.
- **Our model bakes the environment:** ffmpeg ships in the box image,
  every session from that template is identical, environments are
  registry-owned and deterministic. This is a differentiator for buyers
  who need reproducible, certified agent environments (see §4 row 1).

### 4. Differentiators that survive gap closure — business value for large companies

If we fill every gap in §2, these are what remain. Framed for the
ratified audience (large companies handling everything properly), not
engineers:

| # | Differentiator | What a standard user feels | Who buys it |
|---|---|---|---|
| 1 | **Certified, pinned per-harness environments** | "ffmpeg is always there. Yesterday's environment is today's. Nothing was silently swapped overnight." Omnigent's host image is deliberately unpinned and tracks `latest` | User trust; support/QA; regulated industries |
| 2 | **Compute-surface-never-sees-keys credentials** | "I connect my own GitHub/model accounts once, per provider — the console backend and the sandbox never hold my keys." Keys rest only in the OpenShell gateway's provider store; the sandbox gets placeholders substituted on the wire. Omnigent's cloud sandboxes put real credentials into the sandbox env (Daytona: env vars copied from server; Modal: secrets injected into the runner) | Security/compliance review; the sharpest adoption test |
| 3 | **Structural isolation** | "An agent physically cannot touch anything but my project. A second person on the same repo gets warned." One pinned repo + `hard_requirement` + recreate-on-change (ADR-003); Omnigent offers up to 10 repos per sandbox by convenience, fs isolation opt-in per user, and its own docs warn that Edit-share co-driving grants arbitrary code execution on the host | Risk owners. Invisible when nothing goes wrong — which is why it must be structural |
| 4 | **Central instruction governance** | Rarely noticed directly; noticed when every agent in the org follows the same per-harness playbook on every repo without anyone configuring anything (S7 clone-time bootstrap from `/sandbox/repos/.config/`). Omnigent instructions are per-user/per-agent YAML with no central governance | Org consistency/compliance |
| 5 | **Turnkey OpenShift** | Nothing — until deployment day. We ship Route+OIDC (Keycloak, S1-verified), ODF CephFS RWX, OVN NetworkPolicy verified by spike, admission-labeled PVCs, Helm chart. Omnigent's k8s docs punt: "Networking is yours. Provide production NetworkPolicy objects yourself"; storage/scheduling decisions are the operator's | Platform team/procurement |
| 6 | **Compute governance with machinery orgs already have** | Nothing — until the bill or the access review: namespace-per-user, per-template quotas, RBAC via the gateway's `roles_claim=groups` (S1 group-mapping finding). Omnigent governs LLM spend, not who spawns how many sandboxes of what size on which nodes | Platform/FinOps |
| 7 | **Workstation ⇄ console continuity** | "Start on the laptop, continue on my phone — same project, same harness state." ccbox `.state/` layout on the shared PVC means CLI and console interoperate. Omnigent replaces the local workflow with `omni`; its persistence is per-sandbox, not a shared working estate | User continuity |
| 8 | **Vendor-faithful harnesses** | "It behaves exactly as Claude Code/Codex ships." Harnesses run unmodified; Omnigent's own code shows heavy per-harness behavioral coupling that can drift | User fidelity. Weakest differentiator, honestly |
| 9 | **Supply-chain and roadmap control** | Our registry, our pins, our cadence — no third-party runner image or release velocity we don't control | Procurement/strategic |
| 10 | **Productization into the OpenShift AI stack** | A supported product (PatternFly UX, Keycloak, OpenShift Route) — not a community tool with an install script | Strategic; arguably the actual business given the AI-services BU home |

**What filling the gaps does NOT buy:** sharing, co-drive, warm pools,
REST, desktop/phone are table stakes once built — Omnigent already ships
them, so they neutralize a disadvantage and win no deal. Fund them as
parity, not as strategy.

### 5. Do-not-build list (close by ADR, not code)

These gaps stay open **by design**; each requires a runner inside the
sandbox wrapping the harness — contradicting ADR-001 (OpenShell-native,
unmodified harnesses) and the ccbox interop rationale:

1. **Action-level policy interception** (tool-call/LLM-level
   ALLOW/ASK/DENY, cost budgets, model routing). Not reachable from the
   console side. If ever demanded, the compatible path is an MCP proxy
   behind the central `.config/` wiring (S7): harness MCP config points
   at an in-sandbox proxy, harness stays unmodified — new spike then,
   not now.
2. **Server-side message transcripts.** The harness owns its state on
   the shared PVC in ccbox layout (`.state/`) — that is the
   workstation-continuity differentiator (§4 row 7). The console
   persists **lifecycle** records (launches: who/when/template/repo/
   status, logs) — folded into M2's lifecycle panel — but never message
   content.
3. **Credentials in the backend** (invariant 3): never a feature, never
   a setting. The provider-store + substitution path is the only
   channel.

Multi-user/team mode and multi-agent orchestration are also non-goals
for the ratified v1, already recorded in ADR-005 and the roadmap's
"Later" section — pull forward only on real demand.

### 6. Security-posture divergences to state in any adoption debate

1. **Creds at rest:** Omnigent's standard server/cloud config holds
   provider credentials in the server env or secret store (e.g.
   `DAYTONA_API_KEY`, Modal secrets with LLM keys). Our invariant 3
   forbids this for harness/LLM credentials.
2. **Secret mounts:** their kubernetes provider embraces projected
   Secrets (`secret_mounts`, kubelet-refreshed); our invariant 6 forbids
   caller-selected Secret mounts and routes via supervisor substitution.
3. **Co-drive code execution:** their docs warn Edit-share executes
   arbitrary code on the host; sandboxing it is optional
   (`enforce_sandbox` policy). Ours is unconditional (sandbox boundary,
   ADR-001/ADR-003).

## Design impact

None on M1/M2 scope — this spike changes no behavior of the settled
composition (S6) or the clone flow. It settles the **roadmap posture**:

- **Pursue, don't adopt.** The ratified target (large companies) buys
  differentiators §4 rows 1–6 and 10 — precisely what Omnigent's
  convenience-first, per-user, one-image meta-harness thesis cannot
  offer without abandoning its own product.
- Phase 2 gap-closure work is scoped as **parity** (desktop/phone app,
  durable lifecycle records, read-only spectating, REST docs), sequenced
  after M2; the verdict test for each is §4's "does NOT buy" rule.
- The verdict test for adopting Omnigent on any future debate: **how
  did it handle credentials?** If the demo needed provider keys in
  server env/secret store and the org accepts that, differentiators 2,
  3, and half of 5 weaken and adoption gets attractive. If the org's
  answer is "keys never rest in the compute surface," we are building
  the only console on this gateway that can honestly make that claim.

## Future spike: S11 — Omnigent-on-OpenShift reality check (after the base layout exists)

Once the base application layout (M1/M2 console: launch, terminal,
lifecycle) runs against the real gateway, run a **hands-on spike**
deploying Omnigent on the same cluster to validate this desk analysis
against its actual behavior — before committing Phase 2 scope. This is
the actionable follow-up: it converts §1–§3 from documentation reading
into observed behavior.

### Method

- [ ] Deploy the Omnigent server on the target OpenShift cluster
      (kustomize `deploy/kubernetes/overlays/sandbox-runners` or Docker
      Compose in a test namespace) — read-only toward our fixtures:
      dedicated namespace, no operator/gateway state changes (same
      etiquette as S9's cleanup rules).
- [ ] Wire its `openshell` sandbox provider against **our** gateway
      (`OPENSHELL_GATEWAY` / `openshell.gateway select`) and confirm the
      launch path: server-managed session → OpenShell sandbox create →
      runner dials back.
- [ ] Exercise the three buyer-critical claims from §4 on their stack:
      1. **Credentials** — where does the provider credential rest in
         this deployment? (Expect: server env/secret store, not a
         zero-knowledge provider store — confirm against invariant 3.)
      2. **Isolation** — what filesystem/network policy does an
         OpenShell-provider sandbox actually carry by default? Is the
         one-pinned-repo model expressible at all?
      3. **Images** — confirm the derived-host-image requirement for
         harness tooling (ffmpeg test: is it present? what does an
         in-session install cost?).
- [ ] Exercise the collaboration/terminal surfaces for the parity
      comparison: terminal streaming latency vs our S3 bridge,
      multi-user share flow, session resume behavior.
- [ ] Measure spawn latency cold vs our pod-pair path (the warm-pool
      gap §2 row 7) — this doubles as S12 (below) input if Omnigent's
      `agent_sandbox` provider claims warm pods on our controller
      version (v1.0.6).
- [ ] Record observed credential flow, policy defaults, image posture,
      and latency numbers here (Findings section), and re-score §4's
      differentiators against the observations.

### Success criteria

- A verdict on build-vs-adopt grounded in **observed behavior on our
  cluster**, not documentation: the §4 differentiator table re-scored
  with evidence per row.
- Credential-handling facts for the ratified invariant-3 posture
  (placeholder-only sandbox env? where do keys rest? rotation story?).
- A latency comparison table (Omnigent cold/warm vs our cold path).
- Go/no-go recorded for each Phase 2 parity item in light of the
  findings (build it, defer it, or consume Omnigent's for the demo).

### Gates

- Gated on the base application layout existing (M1/M2): the comparison
  needs our console's real terminal/lifecycle surfaces to compare
  against.
- Cluster access: same S4/S5/S9 etiquette — dedicated namespace, cleanup
  on completion, no gateway reconfiguration, no fixture interference
  (the other session's M1 work shares this cluster).
- Omnigent version pinned at spike time and recorded; their release
  cadence is fast enough that findings must state the version.

## Companion spike: S12 — spawn latency / warm pools on the gateway

Split from §2's warm-pool gap because it is independently actionable and
may be no-go without Omnigent involvement:

- **Question:** can OpenShell-sandbox spawn latency on our pod-pair path
  be materially reduced by warm pools — does the OpenShell gateway
  expose `SandboxWarmPool` claiming (the controller v1.0.6 ships the
  CRDs), or is pre-warming invisible behind the gateway's create API?
  Possibly no-go — genuine spike.
- **Method:** inspect gateway 0.1.3 surface for warm-pool/RPC support;
  if exposed, measure claimed-vs-cold spawn latency with a pre-warmed
  pool in a test namespace; record the console-side compose change
  needed (claim-a-warm-sandbox vs create).
- **Gates:** nothing in M1/M2; a positive finding feeds the Phase 2
  parity backlog (spawn-latency mitigation in the lifecycle panel's
  launch path).
- **Cleanup rules:** same cluster etiquette as S9 (dedicated namespace,
  delete pooled pods on completion, no operator/gateway state).

## References

- `docs/architecture/overview.md` — our system description (this
  spike's comparison baseline)
- `docs/architecture/adrs/ADR-001-openshell-native-workers.md` — the
  unmodified-harness decision the do-not-build list protects
- `docs/architecture/adrs/ADR-005-single-user-five-harnesses-stack.md` —
  ratified v1 scope and audience
- `docs/architecture/adrs/ADR-006-shared-configuration-channels.md`,
  `docs/architecture/adrs/ADR-003-repo-isolation-policy.md` — credential
  channels and isolation posture
- `docs/project/spikes/S1-oidc-source.md` … `S9-kata-runtime-class.md` —
  the verified fact base this analysis stands on
- [Omnigent](https://omnigent.ai) — product site; docs tree
  (`/docs/policies/overview`, `/docs/omnibox`,
  `/docs/deploy/cloud-sandbox-host`,
  `/docs/reference/configuration/kubernetes`,
  `/docs/reference/configuration/cloud-sandbox`, `/docs/collaborate`,
  `/docs/deploy/overview`, `/docs/collaborate/auth`,
  `/docs/use/builtin-agents`)
- [`omnigent-ai/omnigent` Dockerfile](https://github.com/omnigent-ai/omnigent/blob/main/deploy/docker/Dockerfile)
  — host-image tool set (§3)
