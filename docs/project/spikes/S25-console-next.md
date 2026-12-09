# Spike S25 — console-next: a second, themeable, chat-first frontend

Status: **pre-run recorded 2026-12-08 (M36 spike)** — the question, the
assumption it gates, the method and the success criteria below were
committed before the prototype was built. Findings and verdict follow in
the same file.

Related: [issue #522](https://github.com/rh-aiservices-bu/agents-jukebox/issues/522)
(M36), ADR-013 and its 2026-11-27 amendment (PatternFly-only console),
ADR-011 (login handled by the backend), ADR-012 amendment 2026-11-30
(agent-authored HTML never renders on the console origin), ADR-016
(session layer), invariants 3, 4, 7 and 9 in `AGENTS.md`,
`docs/project/plans/phase-5.md` § Order of the open milestones
(2026-12-08).

## Question

Does a second frontend served beside the console under `/next/` — its own
small static image, no backend change, PatternFly dropped in that
workspace only, two swappable theme files (Red Hat dark, Daylight light)
over one shared structure, a sidebar grouping switch (*By agent* /
*Recent*), chat on the live session API, a polished terminal with its own
dark/light setting, Files on `uploads/` and `outputs/`, a sandboxed
Preview and a bundled offerings gallery — give a **clearly better
experience** than the current console, at a **maintenance cost we accept
to carry**?

## Assumption it gates

The owner is choosing the next UI investment. Today's console is the only
frontend; if console-next is adopted it becomes a second frontend to
build, test, theme, ship and keep in step with every backend change until
the classic console is retired (or forever). This spike gates that
decision, and the two design choices that decide most of the cost:

- **Themes are data, not code.** Theme files under `public/themes/` are
  CSS custom properties applied at runtime, so a new theme needs no
  rebuild, no component edit and no colour literal outside `src/theme/`.
- **Structure is shared and cheap to keep.** If the shell, chat and
  terminal logic cannot be reused from `apps/frontend` without a fork,
  the maintenance cost doubles and the answer should be "adopt pieces in
  the existing console", not "run two frontends".

The decision is **adopt**, **adopt with changes**, or **drop** (with the
parts worth lifting into the classic console named).

## Method

Narrowed to what answers the experience/maintenance question in one
timeboxed run; this spike builds no workspace, no image and no chart.

1. **Contract and constraint audit from the repository** (no cluster
   commands in this run):
   - same-origin necessity and the `/next` path Route, from the OIDC
     redirect and Origin checks in `apps/backend/src/auth/routes.ts`,
     `apps/backend/src/auth/plugin.ts`, `apps/backend/src/apps/routes.ts`
     and `apps/backend/src/upgrade.ts`;
   - the API surface console-next would consume, from
     `docs/architecture/api.md` and `packages/shared` path builders;
   - the reuse units: every module in the issue's reuse table checked for
     PatternFly imports and transitive dependencies, plus the terminal
     transport in `apps/frontend/src/term/Terminal.tsx`;
   - the cost surface: current console size and PatternFly footprint,
     and the deliverable count (workspace, Containerfile, nginx, three
     chart templates, one image workflow).
2. **A throwaway prototype under `/tmp/s25-console-next/`** (not in the
   repository, no new dependency): a static page with the board-E
   structure and the two theme files. It must show, on the same DOM:
   instant theme switching, a third theme added by dropping files in
   `themes/extra/` (no rebuild), the grouping switch, the
   Chat/Terminal-switched workspace and the Files/Preview dock. The page
   is driven in a real browser and screenshotted; a contrast check runs
   over the token pairs, and a colour-literal lint over the prototype's
   CSS proves the enforcement rule can be mechanical.
3. **Comparison against the current console by code evidence**: the
   shell (`App.tsx`), the agent page tabs (`AgentPage.tsx`), the chat
   layout (`chat/chat.css`, `chat/Chat.tsx`) and the measured
   PatternFly/LOC footprint, row by row against the prototype.
4. **Live comparison on real agents is OWED.** This run is explicitly
   barred from cluster commands and the worktree has no deployed image,
   so no real-agent row can be claimed. What a live run would add is
   listed in the record's *What remains OWED* section so the owner can
   commission it rather than read a fabricated result.
5. **Terminal engine comparison by evidence available without a live
   agent**: xterm 6 is already pinned and used in
   `apps/frontend`; `ghostty-web` is assessed from its advertised
   contract and the cost it adds (WASM policy, new dependency, no
   in-repo usage). Rendering quality on harness TUIs is an OWED live
   measurement, and the record says so.
6. **Findings with `path:line` evidence**, the ADR-013 exemption stated
   explicitly, and follow-up issue drafts (titles and one paragraph
   each) in this record — not filed.

## Success criteria

- A verdict — **adopt**, **adopt with changes**, or **drop** — with the
  experience gain named concretely and the two-frontend maintenance cost
  estimated from measured code, not adjectives.
- The theme mechanism demonstrated: one DOM, both themes switching
  instantly, a third theme loadable without a rebuild, and no colour,
  font or radius literal outside the theme data in the prototype.
- The structure demonstrated: one shared layout; *By agent* and *Recent*
  groupings; Chat and Terminal as views of one workspace; Files and
  Preview in one dock.
- The reuse approach stated per module: import unchanged, move to a
  shared logic package, or rewrite; with `path:line` evidence for each.
- The ADR-013 exemption is explicit and scoped, and invariants 3, 4, 7
  and 9 are each addressed by the design.
- The terminal question has a verdict: engine choice, the true-colour
  finding from the harness image, and the exact live measurement still
  owed.
- Follow-up issues drafted for implementation, the image workflow and
  the chart templates, each small enough to schedule.
- Any live row that could not be run is recorded as OWED **with the
  reason**, never simulated.
