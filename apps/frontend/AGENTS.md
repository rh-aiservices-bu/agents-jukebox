# Frontend — agents-jukebox

## Context

- React 19 + PatternFly 6 + Vite 7; `react-router` arrives with the M7
  shell. No other state or i18n libraries.
- **UI pattern is sardeenz** (ADR-013): port the shell and contexts from
  `rh-aiservices-bu/sardeenz` `apps/frontend/src/` (`App.tsx` masthead +
  sidebar, `contexts/AuthContext.tsx`, `NotificationContext.tsx`,
  `ConnectionContext.tsx`, `components/NotificationDrawer.tsx`,
  `AlertToastGroup.tsx`, `ProtectedRoute.tsx`, `pages/Login.tsx`,
  `OAuthCallback.tsx`, `AccessDenied.tsx`). Port to React 19, Biome and
  `fetch`; sardeenz is React 18 + eslint + axios.
- PatternFly 6 rules: `pf-v6-` class prefix only, semantic `--pf-t--`
  tokens only, never hardcoded colors or spacing, test both themes
  (`pf-v6-theme-dark` on `<html>`), ARIA labels on every control. For
  component guidance use sardeenz's `docs/development/pf6-guide/` and
  patternfly.org, not generic LLM memory of PatternFly 4/5.
- The global PatternFly stylesheet is imported once in `src/main.tsx`
  (`@patternfly/patternfly/patternfly.css`); never import component CSS
  individually.
- Path alias `@/` → `src/`.
- Shared types may be imported from `@agents-jukebox/shared` (the
  ADR-005 mirror rule is dropped by ADR-013).
- Session token: never in `localStorage`.
- Tests: Vitest + Testing Library in `happy-dom`; setup in
  `src/test/setup.ts`. UI changes are also verified in the browser, both
  themes, screenshots in the PR.
- Dev server: port 5173, bound `0.0.0.0`, proxies `/api` and `/term` to
  the backend; logs teed to `logs/frontend.log`. In production the
  backend serves the built SPA (single image, M7).

## Commands

- `pnpm -C apps/frontend dev` / `build` / `test` / `typecheck` (gate
  commands: `CONTRIBUTING.md` § Quality gate).
