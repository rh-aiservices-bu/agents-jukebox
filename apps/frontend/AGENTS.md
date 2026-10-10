# Frontend — agents-jukebox

## Context

- React 19 + PatternFly 6 + Vite 7. Single app; no router, state, or i18n libraries (M0 stub: one PatternFly `Page`).
- Path alias `@/` → `src/` (Vite `resolve.alias` + tsconfig `paths`).
- The global PatternFly stylesheet lives in `@patternfly/patternfly/patternfly.css` and is imported once in `src/main.tsx` — do not import component-level CSS individually.
- Tests: Vitest + Testing Library in `happy-dom`; one setup file (`src/test/setup.ts`) extends matchers.
- Dev server: port 5173, bound `0.0.0.0` (reachable from the host at `host.containers.internal`); logs teed to `logs/frontend.log`.
- No Tailwind/shadcn (ADR-005).

## Commands

- `pnpm -C apps/frontend dev` / `build` / `test` / `typecheck` (gate commands: `CONTRIBUTING.md` § Quality gate).
