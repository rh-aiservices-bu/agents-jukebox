# S7 — Central AGENTS.md wiring

Status: open · gates: ADR-006 (shared configuration), clone flow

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

(to be filled after running)
