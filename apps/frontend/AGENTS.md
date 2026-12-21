# Frontend — agents-jukebox

## Context

- React 19 + PatternFly 6 + Vite 7; `react-router` 7 (declarative mode —
  `BrowserRouter`, imports from `'react-router'`, never
  `'react-router-dom'`) landed with the M7 UI shell (#75). No other
  state or i18n libraries.
- **UI pattern is sardeenz** (ADR-013): the shell and contexts were
  ported from `rh-aiservices-bu/sardeenz` `apps/frontend/src/`
  (`App.tsx` masthead + sidebar, `contexts/AuthContext.tsx`,
  `NotificationContext.tsx`, `ConnectionContext.tsx`,
  `components/NotificationDrawer.tsx`, `AlertToastGroup.tsx`,
  `ProtectedRoute.tsx`, `pages/Login.tsx`, `AccessDenied.tsx`). Ported to
  React 19, Biome and `fetch`; sardeenz is React 18 + eslint + axios.
  Sardeenz's `OAuthCallback.tsx` has no port here: this console's login
  is a single redirect to `/api/auth/login` and the Keycloak callback is
  handled entirely by the backend (ADR-011), so there is no SPA-side
  callback route or page.
- Icons: deep per-icon imports only, e.g.
  `@patternfly/react-icons/dist/esm/icons/bell-icon`; never the
  `@patternfly/react-icons` barrel import.
- Routes (`src/routes.tsx`): `/agents` → `Agents`, `/administration` →
  `Administration` (`requiredRole: 'admin'`); `/login` is outside the
  route table (handled directly in `App.tsx`); unmatched paths, including
  the retired `/terminal/<name>`, render `NotFound`. `/agents/:id` →
  `AgentPage` is also registered directly in `App.tsx`, inside the shell
  but outside the route table, so it has no nav entry (the sidebar's
  "Agents" link stays highlighted by prefix match).
- Every `/api/*` call except the auth bootstrap (`/api/auth/*`,
  `/api/health`) goes through `lib/api.ts`
  (`apiFetch`/`apiJson`), which dispatches the `auth:unauthorized` window
  event on a 401; `AuthContext` listens for it and ends the session. The
  per-agent terminal ticket (`getAgentTermTicket`, #81) goes through
  `apiJson` like every other agent route — it is not an exception.
- `@agents-jukebox/shared` is consumed through its built `dist/` output
  — run `pnpm -C packages/shared build` (or the root build) before
  relying on fresh shared-type changes in the frontend; a stale `dist/`
  silently serves old types.
- `@agents-jukebox/client-logic` (#522) is the shared, PatternFly-free
  client logic: `lib/api`, `lib/agentApi`, `lib/agentStore`,
  `lib/agentValidation`, `lib/sessionApi`, `lib/useNetworkRequests`,
  `chat/useSessionStream` and `chat/viewModel` live there now. Import
  `@agents-jukebox/client-logic/<module>`; never copy one of those modules
  back into the app (one change serves both frontends). Consumed through its
  built `dist/` too — run `pnpm -C packages/client-logic build` after
  changing it. The chat and terminal UI are **frozen at parity** with
  console-next (S25 verdict condition): new chat/terminal UX lands in
  `apps/console-next/` only; the classic console keeps administration,
  sharing, credentials, configuration, save points and deletion.
- Test helpers live in `src/test/`: `api.ts` (`stubApi`), `fixtures.ts`
  (`ME_USER`, `ME_ADMIN`, `AUTH_INFO`, `authenticatedApi()`,
  `anonymousApi()`, `makeAgent()`, `AGENT_OWNED`, `AGENT_SHARED`,
  `AGENT_ADMIN_VIEW` — `authenticatedApi()` defaults `GET /api/agents` to
  the empty `{ agents, total, truncated }` envelope),
  `renderWithProviders.tsx` (wraps a component in the full
  provider stack plus a location probe for route assertions — it answers
  `/api/health` itself, `{ health: 'failed' }` to fail it, and answers every
  other path from the `fetch` mock installed *before* render, else a
  `route_not_found` 404, so a stub-less test never reaches the network).
- PatternFly 6 rules: `pf-v6-` class prefix only, semantic `--pf-t--`
  tokens only, never hardcoded colors; spacing and typography come from PF
  utilities/tokens, except a fixed layout constant PF offers no utility for
  (a terminal pane's `60vh` height with a `20rem` floor — the
  `pages/AgentPage.css` `.aj-agent-terminal-pane` exemplar), which lives in
  a page-local CSS file with a comment and no color/token values; test
  both themes (`pf-v6-theme-dark` on `<html>`), ARIA labels on every
  control. For component guidance use sardeenz's
  `docs/development/pf6-guide/` and patternfly.org, not generic LLM memory
  of PatternFly 4/5.
- The global PatternFly stylesheet is imported once in `src/main.tsx`
  (`@patternfly/patternfly/patternfly.css`); never import component CSS
  individually.
- Path alias `@/` → `src/`.
- Shared types may be imported from `@agents-jukebox/shared` (the
  ADR-005 mirror rule is dropped by ADR-013).
- Session token: never in `localStorage`. The only key the SPA writes to
  `localStorage` is the theme preference (`agents-jukebox-theme`); the
  session itself lives solely in the HttpOnly `aj_session` cookie and
  the SPA never reads or writes it.
- Tests: Vitest + Testing Library in `happy-dom`; setup in
  `src/test/setup.ts`. UI changes are also verified in the browser, both
  themes, screenshots in the PR.
- Dev server: port 5173, bound `0.0.0.0`, proxies `/api` and `/term/` to
  the backend; logs teed to `logs/frontend.log`. Keep the trailing slash
  on `/term/`: Vite matches proxy keys by prefix, so `/term` would also
  capture any SPA path starting with `/term`, e.g. the retired
  `/terminal/<name>`. Logging in through the dev server needs the
  backend's `AUTH_PUBLIC_URL=http://localhost:5173` (`CONTRIBUTING.md`),
  or the logout Origin check answers 403.
- Terminal: `term/Terminal.tsx` takes `agentId`/`label` (#81) for the
  live per-agent terminal (`AgentPage.tsx`'s Terminal tab). It mints the
  ticket (`getAgentTermTicket`) before each websocket open
  (`/term/<agentId>`); a 401 shows a "not signed in" banner with no retry, and any other
  unexpected close or mint failure runs the exponential-backoff
  reconnect state machine (1 s base, doubling, capped at 15 s, 5
  attempts; the budget resets only after a socket stays open 15 s —
  output, resizes and keystrokes never count, #152; a recovered
  automatic attach clears the reconnecting banner on its first output
  frame, #159) before giving up with a manual Reconnect button; a live
  `4403` instead shows the
  access-removed notice (unshared or deleted) with no Reconnect, while a
  mint-time 404 keeps the generic not-shared copy (#225). In production
  the backend serves the built SPA (single image).

- Chat: `chat/` (`Chat`, `MessageList`, `Message`, `Thinking`,
  `ToolActivity`, `Composer`, `SessionList`, `FilesPanel`, `useSessionStream`,
  `useIsNarrow`, `ApprovalPrompt`) is the AgentPage Chat tab (#359/#361).
  **Wake on intent (#587):** mounting the page or the Chat tab starts
  nothing; a stopped agent wakes on the composer's first focus/keystroke,
  choosing/creating a session, or the explicit lifecycle Start. The status is
  read at the gesture, never watched (an idle stop stays stopped), and the
  typed draft survives the wake.
  The surface fills the remaining viewport: a two-pane rail/transcript layout
  (the rail becomes a left `Drawer` at `60rem`, the Files panel is a header
  `Drawer`), a transcript capped at `48rem`, and a pinned composer. Message
  rows are role-aware (agent full-width, user right bubble); `kind:
  'thinking'` message events fold into the same compact, collapsed
  `ExpandableSection` shape as tool calls; keep the hidden polite live region
  to final agent text only. `ApprovalPrompt` (#360) renders a pending
  permission request with one button per offered option (never a fourth or
  a remember control) and waits for the stream's `decided` event instead of
  rendering optimistically (409 = already answered, timeout = expired);
  pending network rules render through the Configuration tab's own
  `lib/useNetworkRequests.ts` poll, with the server-computed gating, the
  Administration advisory wording for pending API-origin proposals and,
  after a decision, one shared note that says either that an advisor
  proposal was recorded but does not take effect (the proposed host stays
  denied) or — a denial draft on a ceiling-blocked host — that the rule is
  live now and the next apply closes it again. A decided request names the
  deciding user (username, subject fallback on pre-existing events), and a
  409 already-answered answer reconnects the stream from the last seq so
  the winner's `decided` event arrives; the pane's empty state stays off
  while any prompt or notice renders. The chat
  list takes the agent and session ids. `useSessionStream` takes an
  injectable `SessionStreamFactory` because happy-dom has no
  `EventSource`; cursor rules: `?after=` on every deliberate reconnect
  (`Last-Event-ID` only when the browser reconnects on its own), dedupe by
  `seq`, one source per mounted view. Backoff: 1 s base, doubling, 15 s
  cap, five attempts, and the budget resets only after a source stayed open
  15 s.
  Agent messages render as Markdown through `react-markdown` +
  `remark-gfm` + `rehype-sanitize` with raw HTML dropped (`skipHtml`,
  no `rehype-raw`, never `dangerouslySetInnerHTML`), a chat-local
  sanitiser schema that also drops `img` elements (markdown images would
  only be blocked by the app CSP — a beacon surface), and links
  `target="_blank" rel="noopener noreferrer"`; user text, tool
  summaries and permission descriptions stay plain text. Privacy:
  message text never enters `localStorage`/`sessionStorage`, the URL,
  notifications or logs; a malformed stream frame is dropped silently.

- Configuration tab: `AgentConfigTab` + its three sections
  (`AgentAllowedHostsSection`, `AgentEnvSection`,
  `AgentCredentialsSection`) consume `GET|PUT /api/agents/:id/config`
  (#85), `GET /api/agents/:id/effective-policy` (#86 — optional; a
  failure keeps the agent's own hosts) and `GET|POST
  /api/agents/:id/credentials` + `DELETE …/credentials/:credId` (#87 —
  `credId` is the credential uuid, fetched by `AgentCredentialsSection`
  itself). Hosts + env are one draft with one Save (the PUT replaces the
  document); the credential value is `type="password"`, never
  pre-filled, cleared on success/close, never rendered (invariant 3).
- The Configuration tab also hosts `NetworkRequestsList` (#111): the
  gateway's pending network rules, mounted outside `canManage` because
  shared-with users decide too (ADR-012). Its data and decision path lives
  in `lib/useNetworkRequests.ts`, shared with the chat's inline approvals
  (#360); its admin gate is the session
  flag `useAuth().isAdmin` passed down from `AgentPage`, **never**
  `agent.role` — `decideAgentAccess` projects owner precedence, so an
  admin who owns an agent is `role: 'owner'`. A disabled control that
  carries the reason must use the sibling-ref tooltip on a focusable
  wrapper (`AgentAllowedHostsSection`'s `BlockedHostLabel`): PF renders a
  disabled inner button with no focus path, so a child-cloning tooltip is
  unreachable.
- A list that mirrors server state needs the guards `NetworkRequestsList`
  has: an in-flight load guard with a queued reload for decision-driven
  refetches, a load-sequence/decision-epoch check so a pre-decision poll
  cannot resurrect a decided row, and every row locked while a decision
  is in flight.

## Commands

- `pnpm -C apps/frontend dev` / `build` / `test` / `typecheck` (gate
  commands: `CONTRIBUTING.md` § Quality gate).
