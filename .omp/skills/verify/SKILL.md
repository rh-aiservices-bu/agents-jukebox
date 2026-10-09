---
name: verify
description: Run the repository quality gate on the changed paths — docs and agent-config gates (link sweep, frontmatter parse, `git diff --check`) now; pnpm workspace gates (Biome, typecheck, Vitest) once M0 lands — then fix what it finds. Use after implementing a feature, fixing a bug, or before committing. Runs as a `task` spawn (not by the orchestrator) with the target argument in the task text.
---

# Verify — agents-jukebox Quality Gate

You run as a spawned subagent (so command output stays out of the invoking
session) with no conversation history: the task text and `git diff` are your
whole brief. You fix what you find (edits land in the shared working tree),
so the invoking session sees only your report: return the pass/fail table,
the failing lines and every file you edited with a one-line reason — not
the raw output. This skill edits; the `verifier` agent (milestone pipeline)
never does.

The gates and their constraints live in `docs/development/agent-profile.md`
(*Verification*, *Runtime verification*). Read those sections first. This
repository is documentation and agent configuration until M0 lands; the
code gates (Biome, typecheck, Vitest) arrive with the M0 workspace (#9).
Never invent commands for code that does not exist — run the docs gate and
report the code gates N/A, not PASS.

## Step 1: Scope

The task text names the target:

- **Paths or "all"**: verify the changed files.
- **Empty**: the files touched by the diff.

```bash
git diff --name-only --diff-filter=d HEAD
```

## Step 2: Gates (docs / agent config, always available)

Run sequentially, one command per call:

1. **Docs link sweep** — for each changed `.md` file under `docs/`,
   `AGENTS.md`, `CONTRIBUTING.md`, `CHANGELOG.md`: extract markdown links
   and verify each relative target exists:

   ```bash
   grep -oP '\]\(\K[^)#]+' <file> | while read -r p; do test -e "$(dirname <file>)/$p" || echo "BROKEN: <file> -> $p"; done
   ```

2. **Frontmatter parse** — for each changed `.omp/skills/*/SKILL.md` and
   `.omp/agents/*.md`: the YAML frontmatter must parse and carry `name` +
   `description` (a description containing a bare `X: Y` colon inside a
   plain scalar fails the parse — quote it or use an em-dash).
3. **Reference sweep** — grep the changed symbols/paths across `.omp/` and
   `docs/` to confirm no stale references remain (a renamed file must not
   survive as a reference anywhere).
4. **Whitespace:** `git diff --check`.

What to check for:

- No broken relative links; no references to files that do not exist.
- No stale cross-references between skills, agents and the profile after a
  rename.
- Frontmatter `name` matches the directory/agent filename.
- Spike/ADR status vocabulary consistent (`decided` / `provisional` /
  `superseded by ADR-X`).

A failure is a FAIL unless its signature is proven environmental.

## Step 3: Code gates (after M0, #9)

Once the M0 workspace exists, run per the profile *Verification* for the
touched area — frontend, backend, shared types — sequentially, one suite at
a time, never in parallel with another suite, build or install; shared
packages rebuilt before a typecheck. Until then report this step N/A.

## Step 4: Over-Engineering Check

Review changed docs and config for unnecessary complexity:

- A section no skill or agent references (dead weight — prune it).
- Duplicated template content that drifted apart (one source of truth).
- ceremony beyond what the skill references (an agent that reads five
  sections to do one job).

The right amount of documentation is the minimum that satisfies the
referencing consumers.

## Step 5: Runtime

- **No runtime yet** (no code before M0). After M0, runtime checks follow
  the profile's *Runtime verification*: `pnpm dev` for the console, browser
  verification of changed UI reported sanitized, real-gateway exercise for
  sandbox behavior changes (hard instruction, `AGENTS.md`), `helm lint` /
  `helm template` for Helm changes with deploy-only effects stated as such.

## Step 6: Report

```markdown
## Verify Results
### Docs/config gates
- [ ] Link sweep: PASS/FAIL (X broken)
- [ ] Frontmatter parse: PASS/FAIL (X files)
- [ ] Reference sweep: PASS/FAIL (X stale)
- [ ] Whitespace: PASS/FAIL
### Code gates (post-M0)
- [ ] Typecheck: PASS/FAIL/N/A
- [ ] Tests: PASS/FAIL/N/A
- [ ] Lint: PASS/FAIL/N/A
### Over-engineering
- [ ] Dead weight: PASS/FAIL
### Runtime
- [ ] Runtime checks: SKIPPED (no runtime pre-M0)
### Files edited (one-line reason each)
- <path> — <reason>
### Issues Found
[List each issue with file:line, description, and fix]
```

When a check fails, fix it, then list each issue with `file:line` and its
fix under *Issues Found*.
