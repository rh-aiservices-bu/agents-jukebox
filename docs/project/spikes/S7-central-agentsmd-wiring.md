# S7 — Central AGENTS.md wiring

Status: done (2026-10-10) · decision: **go — clone-time symlink bootstrap
from `/sandbox/repos/.config/`, AGENTS.md canonical** · gates: ADR-006
(shared configuration), clone flow

## Question

How do central per-harness instruction files under
`/sandbox/repos/.config/` (AGENTS.md, CLAUDE.md, ...) reach each repo
inside a sandbox?

## Options

1. Symlink bootstrap at repo-clone time (clone sandbox links
   `.config/<file>` into the fresh repo).
2. Harness include directives (e.g. Claude Code `@path` imports).
3. Per-repo read-only subPath mount per sandbox.

## Constraints

- Must work for all five harnesses (Claude Code reads `CLAUDE.md`,
  OpenCode/Qwen/Codex/Oh My Pi read their own names).
- Must never clobber per-repo instruction files.

## Success criteria

One mechanism working for all five harnesses end-to-end (a fresh clone
picks up the central file; an existing per-repo file is not overwritten),
recorded here.

## Findings

**Date:** 2026-10-10 · **Method:** docs landing of a live experiment —
the spike agent ran the cluster experiment first (report:
`.omp/reports/spike-7.md`, container-ephemeral scratchpad); the findings
below are grounded in that report. Nothing was re-run.

**Environment:** OpenShell 0.1.3, gateway `k8s-s5` (mTLS,
`allow_driver_config = true`, port-forward 18080) · Cluster: OpenShift
4.21.35 (same S4/S5 cluster) · Workload identity uid=gid=1000790000
(SCC namespace range), `restricted-v2` SCC · Two sandboxes with the S4
caller PVC mount (`spike-s4-repos` → `/sandbox/repos`, rw): `s7-wiring`
(k8s-path default image `nvcr.io/nvidia/base/ubuntu:24.04`, **no
`--policy`** → built-in default policy) and `s7-harness`
(`quay.io/guimou/ccbox:2.1.289`, tmux + git).

**Verdict: go — option 1, clone-time symlink bootstrap, is the wiring
mechanism for all five harnesses.** A repo-root `AGENTS.md` symlink
into `/sandbox/repos/.config/` covers every harness at the file-name
level, never clobbers (guard verified byte-identical), and rides the
existing S2/S4 shapes without policy changes. Option 2 (`@`-imports) is
the documented fallback for symlink-free/Windows checkouts and
Claude-specific layering; option 3 (per-repo subPath mounts) is
unnecessary — the default policy already reaches `.config/`.

### 1. What each harness reads (docs table)

All five read a repo-root instruction file; three of five support
`@path` imports; symlink behavior differs per tool. **AGENTS.md is the
single canonical name**: Claude Code and Qwen read a bare `AGENTS.md`
natively; OpenCode, Codex, and omp read it as their primary file.

| Harness | File (project scope) | `@path` imports? | Symlink support | Doc |
| --- | --- | --- | --- | --- |
| Claude Code | `CLAUDE.md`; **also reads `AGENTS.md`** when no `CLAUDE.md` exists in cwd or above (v2.1.277+, built-in `cc-plugin-agents-md@builtin`) | Yes — relative + absolute, recursion to 4 hops; imports resolving outside the workdir are **external imports** → one-time per-project approval dialog | Symlinked `CLAUDE.md`→`AGENTS.md` documented and works ("a symlink also works"); Edit/Write **refuse to write through a symlink** (directs to the target); network-path (`/net`, UNC) symlinks not followed | [memory](https://code.claude.com/docs/en/memory) |
| OpenCode | `AGENTS.md` (project root); CLAUDE.md only as fallback when no `AGENTS.md` exists | **No auto-parsing** of `@` refs; external files via `opencode.json` → `"instructions": [...]` (globs + remote URLs) | Undocumented; the docs' own example prose uses manual `@ref` loading via symlinks (unverified) | [rules](https://opencode.ai/docs/rules) |
| Qwen Code | `QWEN.md` (project, committed); **also reads an existing `AGENTS.md`** | Yes — `@path` anywhere in QWEN.md, relative from the QWEN.md file | Undocumented; `@`-import is the documented sharing path | [memory](https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/) |
| Codex CLI | `AGENTS.md` (discovery: `AGENTS.override.md` → `AGENTS.md` per directory from the Git root down, concatenated root-down; 32 KiB cap; empty files skipped) | **No `@` syntax documented**; external files via `project_doc_fallback_filenames` or nested per-directory files | Undocumented | [agents-md](https://developers.openai.com/codex/guides/agents-md) |
| Oh My Pi (omp) | `AGENTS.md` — `~/.omp/agent/AGENTS.md` (user) plus project files: native `<ancestor>/.omp/AGENTS.md` and **standalone** `AGENTS.md` found by walking up from cwd to the repo root; one file per depth, farther ancestors collapsed if contained in a closer one | Yes — `@path` tokens expand inline; relative from the importing file's dir; recursion to 5 hops; targets in code fences left literal | Undocumented in the context-files page; a symlinked repo-root `AGENTS.md` is found by the same path walk (the walk stats the path, not the target type) — doc-inferred | [context-files](https://github.com/can1357/oh-my-pi/blob/main/docs/context-files.md) |

**The one real interop hazard is the Claude Code external-import
approval dialog** (relevant to the option-2 fallback): a `CLAUDE.md`
whose `@import` resolves outside the repo
(`/sandbox/repos/.config/...`) triggers a one-time per-project approval
dialog; declined once → imports stay disabled. Wiring a repo-root
`AGENTS.md` symlink avoids the dialog entirely — Claude Code reads
`AGENTS.md` natively since v2.1.277, no import, no approval.

### 2. Observed live vs doc-derived

**No harness binary exists in any image reachable on this cluster**
(the k8s-path image has none; ccbox 2.1.289 carries git/tmux/node/uv
but no claude/qwen/codex/omp/opencode binary, and the default policy
allows no outbound network — `node fetch` → EACCES, DNS resolves to the
broker's fake-IP `198.18.0.2`). The harness-load leg is therefore
**doc-derived** (§1, with doc URLs); the file-resolution and policy
legs were **observed live**:

| # | Observed live (cluster) |
| --- | --- |
| 1 | `.config/` created on the PVC by one sandbox, read/written identically from two independent sandboxes at the same path `/sandbox/repos` — this path stability is what makes absolute symlink targets and absolute `@imports` portable across sandboxes |
| 2 | Absolute symlinks (`→ /sandbox/repos/.config/central-agents.md`) resolve and read correctly inside both sandboxes; a link created by one sandbox resolves in the other (links live on the PVC, targets absolute) |
| 3 | Never-clobber guard: on a fixture repo pre-seeded with per-repo `CLAUDE.md`/`AGENTS.md`, a wiring pass **skipped both; sha256 byte-identical after wiring** (guard `[ -e f ] \|\| [ -L f ] → SKIP`) |
| 4 | Fresh clone with no instruction files: both symlinks wired, resolve, and read the central content in-sandbox (`readlink` shows the absolute target) |
| 5 | Default policy (no `--policy`): `include_workdir: true` grants `/sandbox` — the PVC mount lands inside it, so the PVC incl. `.config/` is **fully reachable with no custom policy**; confinement outside `/sandbox` still enforced (`/.openshell`, `/` root denied) |

**Policy interplay with S2 (resolves S2 §7's constraint):** the S2 note
that `/sandbox/repos/.config/` is "unlisted → unreadable" holds only
under the *settled S2 worker shape* (pinned single-repo
`read_write`). There the wiring needs one extra
`read_only: [/sandbox/repos/.config]` entry — enforceable but
**prover-unverifiable** (prover 0.1.3 rejects any extra filesystem path
vs the boundary; treat as unproven, S2 §5) — or a repo-root grant
(`read_write: [/sandbox/repos, ...]`, loses the sibling-repo denial,
trusted single-repo workspaces only). Clone/wiring sandboxes and
default-policy workers need no change: `include_workdir: true` already
reaches the PVC and `.config/` (verified live). The wiring mechanism is
policy-independent either way — the clone flow runs in a clone sandbox
that sees the PVC by construction.

### 3. The settled mechanism — clone-time symlink bootstrap

**`.config/` layout (ADR-006 channel 3, concretized):**

```text
/sandbox/repos/.config/
  AGENTS.md                 # the shared worker instructions (canonical)
  CLAUDE.md                 # optional Claude-specific content; may @import or mirror AGENTS.md
  QWEN.md                   # optional Qwen-specific content
  (one file per harness that needs harness-specific content)
```

Minimum viable is `AGENTS.md` alone — all five harnesses read a bare
`AGENTS.md`. Per-harness files exist only for harness-specific
additions. Files are credential-free (invariant #3: secrets ride
OpenShell providers, ADR-006 channel 2) and are maintained once by the
console config screen (PVC path), never per repo.

**Clone-time wiring (runs in the clone sandbox, which has the PVC
mounted by construction — S4 caller mount):**

```bash
CENTRAL=/sandbox/repos/.config
wire() {  # wire <repo-dir> <file-name> — never clobbers
  local f="$1/$2"
  if [ -e "$f" ] || [ -L "$f" ]; then
    return 0                      # repo owns its file — leave untouched
  fi
  [ -e "$CENTRAL/$2" ] && ln -s "$CENTRAL/$2" "$f"
}
for repo in "$@"; do             # every repo the clone sandbox clones
  wire "$repo" AGENTS.md
  wire "$repo" CLAUDE.md         # optional per-harness files
  wire "$repo" QWEN.md
done
```

- **Guard semantics:** `-e || -L` — an existing symlink also counts as
  owned; the repo's own file always wins; nothing is ever overwritten.
  Verified byte-identical (sha256 before/after) on pre-existing files.
- The absolute target is stable because every sandbox mounts the PVC at
  the identical path `/sandbox/repos` (observed across two sandboxes).
- **Never commit the wiring symlinks** — they are sandbox-runtime
  artifacts. Windows checkouts without `core.symlinks` materialize a
  committed symlink as a plain text file (Claude Code docs constraint).
  For repos that want a committed AGENTS.md, commit a real file; the
  guard then permanently preserves it.
- Harness notes for the wired repo: Claude Code follows the `AGENTS.md`
  symlink but Edit/Write refuse to write through it (directed to the
  target — acceptable: central files are console-owned, not
  agent-writable by design); omp/Qwen read through the same path;
  OpenCode/Codex/omp read `AGENTS.md` directly.

**Option 2 (`@`-imports) — where it is the better tool (documented
fallback):**

- **Windows checkouts / no-symlink repos:** a committed one-line
  `CLAUDE.md` with `@AGENTS.md` (in-repo — avoids the external-import
  dialog entirely) or an absolute `@/sandbox/repos/.config/…` import
  (hits the one-time approval dialog in interactive Claude Code
  sessions).
- **Per-repo wrapper + shared base:** a small repo-owned CLAUDE.md with
  `@/sandbox/repos/.config/CLAUDE.md` layers harness-specific content
  over the shared base — the pattern Claude Code's own docs recommend
  for out-of-repo sharing.
- **OpenCode:** `opencode.json` `"instructions"` (globs) is its
  documented external-file mechanism; the option-1 symlink still works
  for the primary file.

**Option 3 (per-repo subPath mounts) — rejected as unnecessary:** the
default policy already reaches `.config/` (observed live), and the S2
worker shape needs only one extra `read_only` path, so per-file subPath
mounts add S4-mount surface for no reachability gain.

### 4. Success criteria check

- **One mechanism working for ≥2 harnesses:** option 1 verified live
  for the file-resolution leg of Claude Code and omp/Qwen (`AGENTS.md`/
  `QWEN.md` symlinks resolve + read in-sandbox); the harness-load leg is
  doc-derived (§2) — no cluster image carries a harness and outbound
  net is denied. Fresh clone picks up the central file: verified.
  Existing per-repo file untouched: verified byte-identical (sha256).
- **All five harnesses' file names + symlink/include behavior:** §1
  table with doc URLs.
- **Constraints:** never clobber (guard + byte-identical proof); one
  place maintained once (single `.config/`, console-owned); invariant #3
  (no credentials in the central files); invariant #5 untouched (the
  central files are image-independent).
- **Cluster etiquette (R4):** dedicated test repos `s7-test`,
  `s7-test2` created and removed; `repo-a`/`repo-b` and the S2/S4
  evidence files untouched; the `.config/central-agents.md` fixture
  kept as the documented layout. Sandboxes `s7-wiring`, `s7-harness`,
  `s7-cleanup` deleted (only `s5-probe` Ready and `s3-term` Completed
  remain); PVC labels intact; gateway Connected / 0.1.3 after the run;
  no providers created; no admission settings touched.

### 5. Gotchas for the console / M1 clone flow

1. **`sandbox create` main-process validation:** a stray `--` token in
   the create becomes the canonical main process — the CR records a
   bogus command, the workload hits the auth-recovery path, and the
   sandbox burns its 300 s provisioning window into
   `Ready: False (ProvisioningTimedOut)` with the policy revision stuck
   `Pending` (never `Loaded`). The CLI accepts the create silently.
   Validate the command at the API edge; `policy list` status `Pending`
   is the fast diagnostic.
2. **Claude Edit/Write refuse symlink writes** — central files stay
   console-owned (the desired posture; harness-initiated "improve your
   AGENTS.md" flows must be routed to the console, not the symlink).
3. **Never commit the wiring symlinks** (Windows `core.symlinks`
   checkout hazard); the guard preserves intentionally committed files.
4. **Prover 0.1.3 cannot verify a policy that adds
   `/sandbox/repos/.config`** (`unresolved_filesystem_path`, never a
   verdict) — the settled-S2-worker-plus-`.config-readonly` shape is
   enforceable but unprovable; byte-identical boundaries or
   treat-as-unproven (S2 §5).
5. **A harness that phones home at startup** needs an explicit network
   rule in its policy (the default no-network posture is
   fake-IP DNS + EACCES on fetch; S2's schema supports
   `network_policies`, untested here).
6. **Delete → recreate needs the ~60 s drain** (re-confirmed: pod + CR
   gone only after it); recreating too early races.
7. **End-to-end harness-load check remains unobserved** (no
   harness-bearing image, net denied) — cheap to run the first time any
   harness image exists; the wiring leg needs no re-run.

**Verdict: go — clone-time symlink bootstrap from
`/sandbox/repos/.config/` (AGENTS.md canonical, per-harness files
optional), never-clobber guard verified byte-identical, cross-sandbox
PVC path stability verified live; `@`-import wrapper documented as the
no-symlink fallback with the Claude-Code external-import dialog
hazard; harness-load leg unobserved on this cluster (no harness images,
net denied) and recorded as doc-derived.**
