# The coding orchestra — distributed milestone execution

The coding orchestra runs a milestone across several agent sandboxes instead
of one workstation: a **pilot** plans, reviews and integrates through GitHub,
and **implementer seats** each take one issue per fresh harness session.
This page is the operating model (item 29.5, #403). The permission changes
are in [`.omp/RULES.md`](../../.omp/RULES.md) § The coding orchestra; the
transport is [`scripts/orchestra/worker-loop.sh`](../../scripts/orchestra/worker-loop.sh)
([README](../../scripts/orchestra/README.md)).

The workstation contract in [`parallel-sessions.md`](parallel-sessions.md)
stays valid for sessions that share one checkout. It does not describe the
orchestra, where every seat has its own sandbox and no common disk.

## Seats and routing

- **One pilot.** It plays the orchestrator of
  [`implement-milestone`](../../.omp/skills/implement-milestone/SKILL.md)'s
  distributed mode. It writes nothing on a milestone branch.
- **Four implementers:** three free seats (`worker/omp-1` … `worker/omp-3`)
  and one strong seat (`worker/strong`).
- **Routing is by label, never by assignee.** Issues labelled `security`
  and issues a free seat could not finish within its review rounds go to
  `worker/strong`; everything else goes to a free seat. The pilot adds one
  routing label per issue when it labels a wave.
- **`worker/in-progress`** is the in-work claim: the loop adds it when it
  takes an issue and it stays until the pull request merges. Two seats
  never take the same issue.

## Model profiles and cost

- **A seat's model roster comes from its launch profile, never the
  repository.** The free profile serves the three free implementer seats
  (`worker/omp-1` through `worker/omp-3`); the standard profile serves the
  strong implementer seat (`worker/strong`) and the pilot. Both live in
  the OMP launch configuration outside this repo: the repository is
  profile-agnostic and
  `scripts/harness/profile-agnostic.test.sh` refuses a model id under
  `.omp/` (AGENTS.md § Invariant). They are not committed here.
- `worker-loop.sh next`/`wake` always start a session with
  `omp --config <seat overlay>`; the overlay is the seat's launch profile.
  Nothing else starts a harness, and a prompt never names a model.
- **The pilot decides the seat; the agent never edits its model
  configuration at all** (no add, replace, reorder, effort raise or
  fallback). On a model error (`model not found`, a provider refusal) the
  implementer stops and reports on the issue instead of repairing its
  configuration — a
  free seat that reaches a paid model is a cost breach. With one
  model-service key per group (owner decision 2026-12-03), any paid usage
  on the free group's key is the drift signal.
- **Read-only provider configuration — recorded reason, OWED:** the
  harness's provider configuration lives in the seat's sandbox home, not
  the repository. Making it read-only is a sandbox-image/filesystem-policy
  action on the ompbox image (owner/infra, #400-adjacent). Until then the
  restriction is by configuration — accepted as a cost control, not a
  security boundary (29.6 decision).

## Identities

- Two GitHub Apps: one for the implementers, one for the pilot (merge
  rights on `milestone/*`). They are created, installed on this repository
  and their branch rules set by the owner (item 29.4, #402).
- The Apps' private keys live in a cluster Secret that only the token
  service reads. No key or token appears in this repository, in an issue or
  in a sandbox.
- A pull request that touches `.github/` **always** gets the security
  reviewer, whichever seat wrote it.

## Branches and merges

- An issue branch is cut from the milestone branch (`milestone/<name>`),
  pushed by its implementer, and opened as a pull request against the
  milestone branch.
- The **pilot** reviews and merges issue pull requests into the milestone
  branch (squash, one commit per issue). It runs the gates on the milestone
  branch after each merge. A real conflict or a failed gate sends the pull
  request back to its author as a new pull request; the pilot never commits
  a fix.
- The **owner** merges the milestone branch into `dev` and owns `main`,
  the release tags, the stable namespace, Helm uninstall, the GitHub Apps
  and the secrets. The owner approves the milestone plan.
- Branch rules: `milestone/*` needs one approving review and green checks;
  `dev` and `main` are the owner's.

## The work cycle

1. **Plan (pilot, owner-approved).** The pilot reads every issue, orders
   them into waves of at most three, and posts the plan as a comment on
   the milestone's **tracking issue**. The tracking issue is the pilot's
   whole state — a restarted pilot continues from it.
2. **Reserve numbers (pilot, per wave).** Migration, ADR and spike numbers
   are reserved per wave and written into each issue as a dated decision
   comment before it is labelled.
3. **Label (pilot).** Each issue gets its `worker/<seat>` label; its spec
   and Decision comments are the implementer's only contract.
4. **Work (implementer seats).** `worker-loop.sh next` takes the seat's
   oldest labelled issue, claims it, and starts one fresh harness session
   (`omp -p`) whose prompt names the issue, the milestone branch and the
   spec/Decision comments. The session follows the `implement` skill's
   Distributed mode: one issue, one branch, one pull request, then it
   stops. Sessions never keep context between issues.
5. **Review and merge (pilot, woken by a poll).** `worker-loop.sh wake`
   starts one fresh pilot session per state change. The pilot reviews the
   open pull requests with fresh reviewer sub-agents, merges the passing
   ones, and re-runs the milestone branch gates.
6. **Wrap-up (a separate issue).** Documentation sync, `status.md` and the
   changelog are implemented by an implementer seat and reviewed by the
   pilot — the pilot writes no files.

## Conflict points

| Point | Rule |
|---|---|
| Changelog | Assembled in the milestone's wrap-up issue: each issue carries its entry as a paragraph in its pull request description; the wrap-up author composes `CHANGELOG.md` once. No issue branch edits `CHANGELOG.md`. |
| Migration, ADR and spike numbers | Reserved by the pilot per wave and written into the issue as a dated decision comment. An implementer never invents a number. |
| Shared tables, shared-package exports, shared docs | One issue owns each change; a wave never puts two issues on the same file where avoidable. The pilot resolves trivial conflicts at merge; a real conflict goes back to the author as a pull request. |

## Sequencing

Two related issues never run in the same wave: the pilot runs them in
sequence and the second starts from a milestone branch that already
contains the first. Two issues too entangled to separate are a planning
defect — `plan-milestone` merges or re-cuts them.

## The cluster

- Only the **pilot** touches the development cluster: it may dispatch the
  console image build on a milestone branch, deploy to the **development**
  namespace, and delete, in that namespace only, the agents it created
  under the `gate-<issue>-…` prefix. The stable namespace, its gateway and
  the cluster-wide sandbox controller stay with the owner.
- The live-row lock is a Kubernetes Lease
  (`agents-jukebox-orchestra-lock`) in the development namespace, held and
  released only by the pilot (`worker-loop.sh lock …`). A held or
  unexpired lock refuses a second pilot.
- The tool guard (`.omp/hooks/pre/safety.js`) grants the pilot seat this
  exception from `JUKEBOX_SEAT=pilot` and `JUKEBOX_DEV_NAMESPACE`
  (default `aj-dev`); everything else it blocks stays blocked for every
  seat.
- No shared storage and no storage snapshots: nothing in the orchestra may
  require a `ReadWriteMany` volume or a `VolumeSnapshotClass`.
- The orchestra will move to another cluster later; nothing assumes it
  shares one with the development namespace — it reaches that namespace as
  an external client.

## State and restarts

An issue's whole state is the issue (body, spec, Decision comments), its
branch and its pull request. A restarted implementer reads them and
continues; a restarted pilot reads the tracking issue. Nothing lives on a
sandbox disk.

## Validation

The dry runs need two Apps, four seats and the cluster (owner actions);
until they run, the rows are **OWED**, never a pass:

- two unrelated issues run in one wave on two implementers and both merge;
- two related issues run in sequence, the second pull request based on the
  first's merge;
- two issues that each add a changelog paragraph merge with no manual
  conflict resolution;
- an implementer restarted mid-issue resumes from the issue and pull
  request alone.

The workstation mode of the skills and the tool guard's existing rules are
covered by their offline tests
([`worker-loop.test.sh`](../../scripts/orchestra/worker-loop.test.sh),
`node --test .omp/hooks/pre/safety.test.mjs`).
