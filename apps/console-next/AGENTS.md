# console-next — agents-jukebox

The second frontend (#522, M36/S25), served beside the console at
`https://<console host>/next/`. It is a pnpm workspace: React 19 + Vite +
TypeScript, **no PatternFly**, `react-router` 7 with `basename="/next"`, and
a static image of its own. Removing the demo = delete this workspace, its
image workflow and the three gated chart templates; `packages/client-logic`
stays (the classic console uses it).

## UI pattern — ADR-013 exemption (issue #522)

`apps/console-next/` is EXEMPT from ADR-013's "PatternFly 6 only, `pf-v6-`
classes, `--pf-t--` tokens, never hardcoded colors" rule for the duration of
the console-next build (owner decision 2026-12-08/09, recorded in
`docs/project/spikes/S25-console-next.md` § ADR-013 exemption). The exemption
is scoped to this workspace only.

The replacement rule is stricter where it matters:

- No colour, font-family or pixel-radius literal in `src/**` outside
  `src/theme/` and `src/styles/fonts.css`; every value comes from the active
  theme's data file. `pnpm -C apps/console-next lint:theme` fails the build on
  a violation, and `scripts/check-contrast.mjs` enforces the text pairs.
- Components use only `var(--aj-…)` custom properties for colour, font and
  radius; the terminal palette reaches the engine through `setTheme`, never a
  literal.
- `apps/frontend` keeps every existing ADR-013 rule. This exemption does not
  license PatternFly-free code in the classic console, and neither ADR-013 nor
  the root `AGENTS.md` is amended unless console-next replaces the classic
  console.
- A theme changes the look, never the layout: one shared structure, one DOM;
  theme switching only writes CSS custom properties and `data-mode`.

## Hard rules

- **Same origin, root-absolute API paths.** The app is served at `/next/`;
  every API call uses the shared path builders (already `/api/...` and
  `/term/<id>`) through `@agents-jukebox/client-logic/api`. Never prefix an
  API path with the Vite base, never hand-write one. Static assets go through
  `themeAssetUrl()`.
- **No backend change.** This workspace consumes the existing API; it adds no
  route, no Keycloak client and no session handling. Login is the accepted
  popup + poll workaround (S25 Finding 7), kept in `src/auth/`.
- **No secret, no proxy.** The image is static files only: `/next/*` and
  `/next/healthz`. There is no `/api` or `/term` handler in its nginx config
  (invariant 4).
- **Storage:** exactly one key, `localStorage['aj-next.settings']`, with the
  four enum values `theme`, `sidebarGrouping`, `terminalMode`, `dock`. Never
  a message, session title, file name or dock width (invariant 9).
- **Wake on explicit action only.** A stopped agent starts on a Start click,
  the first composer focus/keystroke, choosing or creating a session, a Send
  (the backend's wake), or an explicit file drop/attach — the file surfaces
  start it, wait for `running` plus the live session channel, then upload.
  Rendering or re-opening a page, pane or tab never starts anything (#587).
- **Themes are data.** A theme changes tokens only; one shared layout. A
  third theme is a file under `public/themes/extra/` mounted from a
  ConfigMap — no rebuild.
- **Preview is a security boundary.** HTML renders only in the served
  sandbox shell (`public/sandbox.html`, `sandbox="allow-scripts"`, no
  `allow-same-origin`), whose own CSP blocks every external origin. The app
  posts only to its own `contentWindow` and accepts messages only from it.
- **Shared logic:** import `@agents-jukebox/client-logic/*`, never copy it.
  The package and `@agents-jukebox/shared` are consumed through `dist/` — run
  `pnpm -C packages/shared build && pnpm -C packages/client-logic build`
  before `dev`/`typecheck` after changing either.
- **Freeze after parity:** the classic chat and terminal are frozen once
  console-next reaches parity; new chat/terminal UX lands here only, and the
  shared logic changes once (S25 verdict condition).

## Commands

```sh
pnpm --filter @agents-jukebox/console-next dev        # localhost:5174/next/, proxies /api and /term
pnpm --filter @agents-jukebox/console-next lint:theme
pnpm --filter @agents-jukebox/console-next typecheck
pnpm --filter @agents-jukebox/console-next test
pnpm --filter @agents-jukebox/console-next build
```

The image: `podman build -f apps/console-next/Containerfile -t <ref> .`
(context = repo root). The workflow builds and pushes it; the chart block
(`consoleNext.*`) is off by default and requires the console Route's host
verbatim. The owner-run live rows are in
`docs/development/console-next-demo.md`.
