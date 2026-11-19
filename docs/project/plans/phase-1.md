# Phase 1 detailed plan — Core console

The executable plan for Phase 1. Created after Phase 0 finished (2026-10-11);
**the user revises this plan before execution starts** — nothing is built
from it until the revision is agreed.

Read with: [`../overall-plan.md`](../overall-plan.md) (where Phase 1 sits),
[`../status.md`](../status.md) (current state, handoff bullets),
[`../../architecture/adrs/`](../../architecture/adrs/) (decisions),
[`../spikes/`](../spikes/) (verified findings).

---

## Goal

A console that lists the team's repos, clones new ones through
credential-carrying one-shot sandboxes, launches a working sandbox from a
(repo × harness) pair, and manages it — status, terminal, stop, delete —
from the browser.

Phase 1 = **M1 + M2**. Phase 0 proved every mechanism this phase composes;
nothing here needs a new spike.

## Milestones

### M1 — Repos + clone flow (milestone 2 on GitHub)

**Goal:** the shared repos tree exists, the console lists it, clones into
it, and the AGENTS.md bootstrap works.

| # | Issue | Wave | Depends on |
|---|---|---|---|
| #21 | Repos PVC wiring | 1 | — |
| #22 | Repo list backend | 2 | #21 |
| #23 | Clone flow | 2 | #21, #22 |
| #24 | AGENTS.md bootstrap | 3 | #23 |

Wave structure: #21 alone (cluster + chart), then #22/#23 in parallel
(backend work, different files: list route vs create path), then #24
(consumes the clone command). #24 is small — a bootstrap step in the clone
command plus a validation pass; it could fold into #23 if #23 lands early
and clean, kept separate for the reviewable diff.

**Shared groundwork:** the backend's gateway client (SDK wiring, credential
attachment) is first needed by #23 and reused by everything in M2. Build it
in #23, structurally, not as a throwaway.

**Exit criteria:** a repo cloned through the console lands in
`/sandbox/repos/<name>` on the cluster, `AGENTS.md` resolves in it, and the
backend lists the tree.

### M2 — Launch + terminal (milestone 3 on GitHub)

**Goal:** launch a sandbox from (repo × harness), jail it to its repo, and
drive it from the console — terminal included.

| # | Issue | Wave | Depends on |
|---|---|---|---|
| #25 | Sandbox launch (templates) | 1 | M1 |
| #26 | Filesystem policy | 2 | #25 |
| #27 | Terminal bridge | 2 | #25 |
| #28 | Lifecycle panel | 3 | #25, #26, #27 |

Wave structure: #25 alone (the create path), then #26/#27 in parallel
(policy is a pure compose function + cluster check; terminal is SDK ⇄ ws ⇄
xterm — different files, both hang off the launch), then #28 (the panel that
integrates all three).

**Shared groundwork:** the gateway client from M1 (#23) carries the policy
overlay (#26) and the exec stream (#27). The frontend's sandbox store
(state from #28) is first touched by #27's terminal tab — build the store
in #28, keep #27's tab a thin client.

**Exit criteria:** a launched sandbox is jailed to its repo (policy
verified on the cluster, fail-closed path included), drives a terminal in
the browser, and the panel manages it end to end.

## Execution order

M1 → M2, strictly: M2's launch (#25) consumes M1's PVC (#21) and clone
(#23). Within each milestone, the wave order above. M0 leftovers with no
Phase 1 dependency (#13, #14 — docs, consumed by M5) stay out of the
milestones.

## Risks and open questions

- **Gateway SDK surface gaps** — the stop/delete surface of gateway 0.1.3
  is unverified (S6 confirmed create/get/list/delete for templates, not
  sandbox stop). #28 verifies against the protobufs before building; a
  missing stop means delete + re-create only. *(Listed as a risk, not an
  open question — the verification is part of #28.)*
- **`sub_path` mount variant untested** (S4 residual) — M1 mounts the whole
  PVC, so no dependency; ADR-003's per-repo fallback would need it only if
  the policy shape (M2, #26) fails on the cluster, which S2 verified go.
- **Local-vs-cluster divergence** — the backend runs outside the cluster in
  dev; the PVC scan (#22) and clone flow (#23) must work against a locally
  mounted tree with the real path exercised on the cluster. The issues
  carry both validations.
- **Latency residuals** — S3's numeric latency/reconnect sampling re-runs
  at the start of #27, before the UI builds on them (the S3 spike's own
  instruction).

Nothing here requires a new spike: every mechanism is M0-verified. Open
questions go to the issues as the item author derives specs.

## Plan provenance

- Milestone/issue creation: 2026-10-11, before this plan (the tracker was
  empty for Phase 1; the user's standing rule — fully documented issues at
  creation time, plan as the revision artifact, not the source).
- Issue bodies carry the M0 handoff constraints verbatim (status.md handoff
  bullets → constraints sections).
- `plan-milestone M1` runs after this plan is agreed, to spec-comment each
  issue against the code and label the pipeline.
