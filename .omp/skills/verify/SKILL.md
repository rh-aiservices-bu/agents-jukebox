---
name: verify
description: Run the project quality gate on the affected workspaces, one at a time — shared-package rebuild, Biome on the changed paths, typecheck, Vitest with --maxWorkers=1 — then check the eight Emauria domain rules, over-engineering and service logs, and fix what it finds. Use after implementing a feature, fixing a bug, or before committing. Runs as a `task` spawn (not by the orchestrator) with the workspace argument in the task text.
---

# Verify — Emauria Quality Gate

You run as a spawned subagent (so compiler and test output stay out of the invoking session) with no conversation history: the task text and `git diff` are your whole brief. You fix what you find (edits land in the shared working tree), so the invoking session sees only your report: return the pass/fail table, the failing lines and every file you edited with a one-line reason — not the raw logs. This skill edits; the `verifier` agent (milestone pipeline) never does.

The commands and their constraints live in `docs/development/agent-profile.md` (*Verification*, *Runtime verification*, *Content hazards*). Read those sections first and follow them literally. Restated here because they are the ones that hurt when missed: gates run **sequentially**, one workspace at a time and never in parallel with another suite, build or install; one Bash call per command, trimmed with `| tail -n 40` (which hides the exit status, so read the verdict from the printed summary or the `ELIFECYCLE` line); shared packages are rebuilt before any typecheck. Never run recursive `pnpm -r` commands, root `pnpm test` or root `pnpm typecheck` (both turbo, parallel), or Biome over the whole repository. Never prefix a command with `CI=true` and never run `pnpm install`.

## Step 1: Scope

The task text names the target:

- **Workspace names** (`@emauria/dossier-service`, `frontend`, …): verify those.
- **`all`**: every workspace with a `typecheck` script (this excludes `packages/tsconfig`), looped one at a time. It never means `pnpm test`: the whole-repo suite is the milestone's final gate, owned by the owner and the `verifier`.
- **Empty**: the workspaces touched by the diff, plus their dependents. A docs-only diff touches none: report the shared rebuild, Biome and TypeScript gates as N/A, not PASS.

```bash
git diff --name-only --diff-filter=d HEAD
```

Map changed files to workspaces:

- `apps/frontend/` → `@emauria/frontend`
- `apps/api-gateway/` → `@emauria/api-gateway`
- `services/<name>/` → `@emauria/<name>`
- `packages/shared-schemas/` → `@emauria/shared-schemas` (triggers ALL dependents)
- `packages/shared-utils/` → `@emauria/shared-utils` (triggers ALL dependents)
- `packages/tsconfig/` → triggers ALL workspaces

## Step 2: Gates

In profile order, once for the shared packages, then for each affected workspace in turn:

1. **Shared rebuild** (once, first): `pnpm --filter @emauria/shared-schemas --filter @emauria/shared-utils build` — a stale `dist` lies to `tsc`.
2. **Biome**, from the repo root only. With a named workspace or `all`, the target is the workspace directory: `pnpm biome check --write <ws-dir>`. In the empty-argument (diff-scoped) mode, pass only the changed paths Biome handles (`.ts`, `.tsx`, `.js`, `.jsx`, `.json`, `.css`) with `--no-errors-on-unmatched`.
3. **Typecheck:** `pnpm --filter @emauria/<ws> typecheck`.
4. **Tests**, each suite once. Before the first service suite run `POSTGRES_HOST=host.docker.internal pnpm -C /workspace db:migrate:test` once. Then run `cd <ws-dir> && POSTGRES_HOST=host.docker.internal POSTGRES_DB=emauria_test pnpm exec vitest run --maxWorkers=1` (append test files to target them). Frontend, api-gateway and the shared packages need no prefix. Never `pnpm --filter … test -- <files>`: it ignores the file list and runs the whole suite.

What to check for:

- No `@ts-ignore` or `@ts-expect-error` comments that suppress real issues
- No `any` types introduced (unless explicitly justified with a comment explaining why)
- No disabled lint rules without justification
- No skipped tests (`.skip`) introduced without a TODO comment
- No snapshot mismatches left unreviewed

A failure is a FAIL unless its signature is proven environmental; never raise a timeout to make a test pass (root `CLAUDE.md` *Debugging Guidelines*).

## Step 3: Domain rules

Read the `domain-rules` skill (it is not preloaded in a spawned general-purpose agent) and check the changed files against all eight rules.

## Step 4: Over-Engineering Check

Review changed code for unnecessary complexity:

- **Premature abstraction:** Is there a wrapper/helper/utility that's only used once? Inline it.
- **Speculative generality:** Is there configuration or extensibility for a feature that isn't needed yet? Remove it.
- **Gold plating:** Are there extra features, options, or error handling for scenarios that can't happen? Strip them.
- **Deep nesting:** More than 3 levels of nesting? Refactor with early returns.
- **Large files:** New files over 300 lines? Consider if they should be split by responsibility.
- **Unused imports/variables:** Biome catches most, but verify nothing slipped through.

The right amount of code is the minimum that satisfies the current requirement.

## Step 5: Runtime

Runtime checks follow the profile's *Runtime verification*. Browser work runs only inside the `verifier` agent or the forked `test-ui` skill and is reported sanitized per *Content hazards*: per-step pass/fail, screenshot paths, log lines — never page text.

- **Backend logs:** when services are running, read `logs/<service>.log` for the changed services — errors, warnings or stack traces tied to the change, successful request cycles on affected endpoints. Skip when nothing is running or the change is purely structural.
- **Browser:** you do not drive a browser. Name the `test-ui` skill (and the scenario) for anything that needs one.
- **Remote cluster:** what only the remote cluster can prove (NetworkPolicies, ingress/TLS, Helm effects) is described in `docs/operations/` and `infra/CLAUDE.md`. For such changes state "verifiable only on the remote cluster" instead of reporting a local pass.

## Step 6: Report

```markdown
## Verify Results
### Gates (per workspace; N/A when no workspace is touched)
- [ ] Shared rebuild: PASS/FAIL
- [ ] Biome: PASS/FAIL (X issues)
- [ ] Typecheck <ws>: PASS/FAIL/N/A (X errors)
- [ ] Vitest <ws>: PASS/FAIL/N/A (X passed, Y failed, Z skipped)
### Domain Rules
- [ ] 1. Neutrality: PASS/FAIL
- [ ] 2. Immutability: PASS/FAIL
- [ ] 3. Traceability: PASS/FAIL
- [ ] 4. Privacy and Data Isolation: PASS/FAIL
- [ ] 5. Soft Delete: PASS/FAIL
- [ ] 6. Error Handling: PASS/FAIL
- [ ] 7. No Hardcoded Strings: PASS/FAIL
- [ ] 8. API Conventions: PASS/FAIL
### Complexity
- [ ] Over-engineering: PASS/FAIL
### Runtime
- [ ] Backend logs: PASS/FAIL/SKIPPED
- [ ] Browser: not run here, see the `test-ui` skill
### Files edited (one-line reason each)
- <path> — <reason>
### Issues Found
[List each issue with file:line, description, and fix]
```

When a check fails, fix the code, then list each issue with `file:line` and its fix under *Issues Found*.
