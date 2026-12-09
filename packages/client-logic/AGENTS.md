# client-logic — agents-jukebox

`@agents-jukebox/client-logic` (#522): the PatternFly-free client logic the
classic console and console-next share. It was extracted with `git mv` from
`apps/frontend/src/lib` + `apps/frontend/src/chat` — the module bodies and
their test assertions moved unchanged.

## Rules

- **Pure client logic only:** API wrappers, stores, hooks and view-model
  folds. No React components, no PatternFly, no DOM layout, no CSS.
- **Both frontends import it** through subpath exports
  (`@agents-jukebox/client-logic/api`, `/agentApi`, `/agentStore`,
  `/agentValidation`, `/sessionApi`, `/useNetworkRequests`,
  `/useSessionStream`, `/viewModel`, `/testing`). There is no barrel: two
  modules export the same constant names on purpose.
- **Never copy a module into an app.** A change here is one change for both
  frontends; a change to a moved behaviour needs both apps' suites (the
  classic console and console-next).
- **Tests move with the modules.** The six extracted suites live beside
  their modules and their assertions are not edited by extraction.
- **Consumed through `dist/`:** run `pnpm -C packages/shared build && pnpm
  -C packages/client-logic build` after changing the package before testing
  an app (a stale `dist` serves old code to `tsc` and Vite).

## Commands

```sh
pnpm --filter @agents-jukebox/client-logic build
pnpm --filter @agents-jukebox/client-logic test
pnpm --filter @agents-jukebox/client-logic typecheck
```
