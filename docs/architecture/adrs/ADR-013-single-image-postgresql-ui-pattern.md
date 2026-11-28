# ADR-013 — Platform: one image serving the SPA from Fastify, PostgreSQL for state, the sardeenz UI pattern

Status: decided (2026-10-22, Phase 3 redirection) · supersedes the stack
and UI parts of ADR-005 (PatternFly + TypeScript are kept) · **amended
2026-10-23** (§ Amendment: the image is built by CI, every deploy names
a tag) · **amended 2026-11-27** (§ Amendment: the console theme has one
source and the terminal palette follows it, #260) · live-verified
2026-10-23 (the single-image console deployed
and driven live: real login, full agent lifecycle, PostgreSQL-backed
migrations; `.omp/reports/verify-80-r3.md`)

## Context

Phases 0–2 shipped two images (nginx serving the SPA and proxying
`/api` + `/term`; the Fastify backend), kept no state (everything was
re-derived from gateway labels), and hand-rolled a PatternFly shell. The
portal needs state (agents, shares, config, catalog), authentication
across the SPA and the websocket, and a UI consistent with the team's
other console, `rh-aiservices-bu/sardeenz`.

## Decision

- **One image.** The backend serves the built frontend with
  `@fastify/static` and an SPA fallback; one `Dockerfile`; the Helm chart
  renders one Deployment, one Service, one Route. nginx and the frontend
  image are removed.
- **PostgreSQL.** `pg` pool from `DATABASE_URL`; numbered SQL migrations
  in `apps/backend/src/db/migrations/`, applied at startup under a
  Postgres advisory lock (safe with several replicas); the chart deploys
  an in-cluster PostgreSQL by default (StatefulSet, PVC, password from an
  existing Secret) or points at an external URL. Runtime projections of
  gateway state (sandbox phase) are not stored; they are read live.
- **UI pattern = sardeenz.** PatternFly 6 only (`pf-v6-` classes,
  `--pf-t--` tokens, never hardcoded colors); the shell is a `Page` with
  a masthead (hamburger, brand, Sun/Moon theme toggle writing
  `pf-v6-theme-dark` on `<html>`, notification badge and drawer, user
  dropdown with logout), a left `Nav` from a routes table with a version
  footer, `react-router`, and `AuthContext` / `NotificationContext` /
  `ConnectionContext`. Components that fit are ported, not rewritten:
  notification drawer and toast group, login, OAuth callback, access
  denied, protected route, theme toggle. Ported to React 19 and Biome
  (the project's toolchain), not to sardeenz's React 18 / eslint.
- Kept from ADR-005: TypeScript across UI and backend, PatternFly, no
  Tailwind/shadcn, Node 22, pnpm + Turborepo, Biome, Vitest.

## Why

- One origin for SPA, API and websocket removes the proxy layer and makes
  cookie or ticket auth straightforward; one image and one Deployment
  halve the version surfaces that drifted in 0.3.x.
- PostgreSQL is the user's choice and sardeenz has a proven migration
  runner and chart template to lift.
- A shared UI skeleton across the team's consoles is a stated constraint;
  it also removes the shell work from this project's critical path.

## Consequences

- The frontend mirror rule from ADR-005's addendum (no
  `@agents-jukebox/shared` dependency in the SPA) is **dropped**: served
  from the same process and built in the same workspace, the frontend
  may import shared types directly.
- Dev mode: Vite dev server proxies `/api` and `/term` to the backend
  (sardeenz pattern); production has no proxy.
- A database becomes a deployment prerequisite; the backend fails loud
  without it.
- Theming and layout decisions defer to sardeenz; when this project
  needs a component sardeenz lacks, build it in PatternFly 6 following
  sardeenz's `docs/development/pf6-guide/` conventions.
- **Database credentials (#73).** The console reads the DB password/URL
  as a mounted-Secret file PATH only (`DATABASE_PASSWORD_PATH` /
  `DATABASE_URL_PATH`), never as an env value — the same pattern as the
  mTLS and OIDC client-secret env (`OPENSHELL_CLIENT_*`,
  `OIDC_CLIENT_SECRET_PATH`). The PostgreSQL pod itself receives
  `POSTGRESQL_PASSWORD` via `secretKeyRef` — the sclorg image's only
  supported channel — which is a Kubernetes reference, never a templated
  value. Neither is a harness/LLM credential, so ADR-012 (which governs
  those) does not apply; nothing is templated in either case.
- **Database ingress (#100).** The in-cluster PostgreSQL admits ingress only
  from the console pod on 5432/TCP (`agents-jukebox-postgresql` NetworkPolicy,
  default on, `postgresql.networkPolicy.enabled`). No egress rule is added,
  and the policy selects only the PostgreSQL pods, so it cannot narrow
  OpenShell's own sandbox policies; an operator's `psql`/job pod is denied by
  design, with the value plus a re-install as the documented way out
  (`deployment.md` § PostgreSQL).
- **UI shell (#75).** The sardeenz shell (masthead, sidebar, login,
  theme toggle, notification drawer) was ported as the SPA's top-level
  structure, using `react-router` 7 in declarative mode and
  `@patternfly/react-icons` deep per-icon imports. Sardeenz's
  `OAuthCallback.tsx` was not ported: this console's login flow is a
  single redirect to `/api/auth/login`, with the Keycloak callback
  handled entirely server-side (ADR-011), so there is no SPA-side OAuth
  callback route.

## Amendment 2026-10-23 — the image is built by CI, every deploy names a tag

Context: during M6 every dev-cluster deploy used an image from
`console-image.yml` (#115). The chart has no image that is safe to fall
back to: a default tag would deploy an unpullable or stale image without
anyone noticing, and a host-built image cannot be traced to a commit.

Decision:

- **The console image is built and pushed by CI only**
  (`.github/workflows/console-image.yml`): a `vX.Y.Z` tag push gives
  image tag `X.Y.Z`, a `workflow_dispatch` on a branch gives
  `<branch-slug>-<shortsha>`, and `latest` is never pushed. A host
  `podman build` stays a local fallback for when CI is unavailable,
  never the source of a cluster image (`CONTRIBUTING.md` § Versioning).
- **The registry token is a BuildKit secret.** The GitHub Packages
  token for `@nvidia/openshell-sdk` reaches the build only as the
  secret mount `npm_token`, never as a build arg or env var, which
  would land in the image history (invariant 3's rule applied to the
  build). *(Amended 2026-11-28, #265: the SDK moved to the public
  `@ai-openshell/sdk`, so the build needs no registry token and the
  Dockerfile no longer mounts one.)*
- **`console.image.tag` has no default.** The chart renders `""` and
  fails with `console.image.tag is required`, so every deploy names a
  tag; `console.image.digest` optionally pins it
  (`repository:tag@digest`), and the dev-install recipe sets both from
  its params file.

Consequences: a deploy is traceable to a commit through the tag and to
exact bytes through the digest; the CI run summary prints the digest to
copy into the values. Changing the chart version never changes the
image that runs.

## Amendment 2026-11-27 — the console theme has one source and the terminal palette follows it

Context: the § Decision theme rule stopped at the toggle — one owner
wrote `pf-v6-theme-dark` on `<html>` and the shell's own CSS was its
only consumer. #260 made a second consumer real: the xterm pane kept
xterm's built-in dark defaults in both themes, while each obvious fix
would add a second theme source, introduce colour literals, or
reconnect a live session on every toggle.

Decision:

- **`useTheme()` in `App.tsx` stays the only state owner.** It keeps
  resolving the initial theme (stored value, else
  `prefers-color-scheme`, else light) and writing the class and
  `localStorage`; no other component tracks, observes or toggles the
  theme.
- **The applied theme travels by context.** `ThemeContext`
  (`apps/frontend/src/lib/theme.ts`), mounted by `App` around everything
  it renders, carries the `'light' | 'dark'` the owner applied. Its
  `'light'` default is deliberately total and non-throwing: only
  `AgentPage` renders `Terminal`, always inside `App`, while the
  terminal tests render `<Terminal>` bare — a bare render must not
  throw, and an un-themed xterm looks like the light default anyway.
  This is the one deliberate exception to the project's
  throwing-context convention (`contexts/ConnectionContext.tsx`).
- **The xterm `ITheme` is resolved at read time.**
  `readTerminalTheme()` maps 22 `ITheme` slots through the bundled
  PatternFly 6.6.1 `--pf-t--` token chains (`[primary, fallback]` per
  slot) for whatever class `<html>` currently holds; a slot that
  resolves empty in both is **omitted**, so xterm keeps its built-in
  value for it — never an invented hex. The chains are verified
  against `@patternfly/patternfly/patternfly.css` (the base `:root`
  block and the `:root:where(.pf-v6-theme-dark)` remap).
- **A flip rewrites `term.options.theme` in place.** The emulator, its
  scrollback and its websocket are never recreated by a theme change:
  the constructor reads the palette once, and the flip effect (keyed on
  the context value) re-reads and reassigns.
- **The class lands in a layout effect.** `useTheme` applies it in
  `useLayoutEffect`, so `<html>` carries the class before any child
  passive effect reads tokens (a child's `useEffect` runs before its
  parent's): a child's first token read sees the applied theme, and a
  dark deep-link does not flash light.

Rejected:

- **A DOM observer on `<html>`'s class as the terminal's theme
  source.** It turns the observed attribute into a second source of
  truth any writer could move, races the layout effect it is meant to
  follow, and observes the class the one owner already carried through
  context.
- **Colour literals for the terminal palette.** § Decision's
  `--pf-t--` rule; a literal palette is wrong in one of the two themes
  by construction, and PF remaps its tokens between versions.
- **Remounting the terminal on a toggle.** It would clear the
  scrollback and reconnect the socket — the pane is a live session, not
  a rendered view.

Consequences: every token-styled canvas surface reads tokens at flip
time; a surface that reads them once at mount keeps the old palette
until remounted, which is why the read is a function, not a constant.
Both themes are verified including the terminal pane (#260's browser
gate reads the palette under each class). The § Decision theme-toggle
and class rule stands unchanged — this amendment only adds the
consumer side.
