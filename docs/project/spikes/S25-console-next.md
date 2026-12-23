# Spike S25 — console-next: a second, themeable, chat-first frontend

Status: **recorded 2026-12-08; live rows run 2026-12-09 (M36 closed)** —
design audit, throwaway prototype and the implementation are complete, and
the live comparison ran on `aj-dev` against the deployed console-next image
`sha256:d6827b10…c5b87`. The rows it passed and the few that stay OWED are
in [Live rows (2026-12-09)](#live-rows-2026-12-09) and
[What remains OWED](#what-remains-owed). The pre-run question, gated
assumption, method and success criteria below were committed before the
prototype was built; findings, verdict and follow-ups follow.

Related: [issue #522](https://github.com/rh-aiservices-bu/agents-jukebox/issues/522)
(M36), ADR-013 and its 2026-11-27 amendment (PatternFly-only console),
ADR-011 (login handled by the backend), the agent-authored HTML rule
(`docs/architecture/api.md:1146-1154`; the issue attributes it to
ADR-012), ADR-016 (session layer), invariants 3, 4, 7 and 9 in
`AGENTS.md`, `docs/project/plans/phase-5.md` § Order of the open
milestones (2026-12-08).

Numbering: the issue body still says S24; the 2026-12-08 correction
(issue comment) makes this spike **S25**, and S24 stays the 28.5 Telegram
spike (#390). The milestone title and the plan carry S25.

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

## What was run

| Step | What happened | Evidence |
|---|---|---|
| Contract audit | Read the auth routes, Origin checks, session/files/term API, the reuse modules, the classic shell and chat, ADR-013 and the HTML rule | `path:line` citations in [Findings](#findings) |
| Same-origin path proof | Audited the OIDC redirect and every Origin check | [Finding 1](#1-delivery-same-origin-is-forced-and-next-is-a-path-route) |
| Throwaway prototype | Static page under `/tmp/s25-console-next/`, no repository workspace, no dependency: one DOM, theme files applied as CSS custom properties, grouping switch, workspace, Files/Preview dock, terminal sample | [Prototype artifacts](#prototype-artifacts-and-reproducibility) |
| Browser run | Chromium at 1440x900 and 1024x768: Red Hat and Daylight switching, third theme mounted after boot, grouping (*By agent* / *Recent*), stopped and running agents, drop-to-wake, message-to-wake, Files/Preview, hostile-HTML probe, keyboard check | measurements below |
| Theme checks | A token lint (no colour/font/pixel-radius literals outside theme data; every used token supplied) and a text-pair contrast check, both run; the lint was proven to fail on an injected violation | [Finding 5](#5-theme-as-data-works-the-token-contract-needs-textfill-roles) |
| Not run in this pass | Live agents, the same-host path Route on a real router, Helm rendering, the image build, `tmux info`, real Keycloak round trip, the examples gallery through the real route (code judgement only), real uploads/downloads, Firefox/Safari — run later in the 2026-12-09 live pass except the OWED subset | [Live rows](#live-rows-2026-12-09), [What remains OWED](#what-remains-owed) |

The prototype is deliberately not product code: it has no backend calls
except a stub `/api/auth/me` used to test the origin boundary, no real
conversation content, and no storage beyond the four settings keys. Its
purpose was to judge the theme mechanism and the board-E structure, not to
implement console-next.

## Findings

### 1. Delivery: same origin is forced, and `/next` is a path Route

The issue's finding is confirmed by the code. The OIDC `redirect_uri` and
the post-login redirect come from one `config.publicUrl`
(`apps/backend/src/auth/routes.ts:68`, `:169`, `:248`), and the session
cookie is host-only with `Path=/` (`apps/backend/src/auth/routes.ts:240-248`).
Every unsafe API request and every `/term` and `/apps` upgrade compares the
request `Origin` with `config.publicOrigin`
(`apps/backend/src/auth/plugin.ts:364-367`,
`apps/backend/src/apps/routes.ts:47`,
`apps/backend/src/upgrade.ts:183`). A second host therefore needs either a
proxy that rewrites `Origin` or a Keycloak change; neither is acceptable.

The same-host path Route is the only no-backend-change delivery:

- `/next/*` reaches the static image; `/api`, `/term`, `/apps` and `/`
  stay on the console Route. The browser sees one origin, so the cookie,
  the Origin checks, SSE and the websocket work unchanged.
- The static image never sees an API request; its access log cannot carry
  conversation content. This makes invariant 9 trivial on that path and
  keeps invariant 4 untouched: the image serves assets only and has no
  proxy route. The browser calls `/api` directly, and the router sends it
  to the console.
- The router does not rewrite the path: nginx must serve under `/next/`.
  The prototype was served under `/next/` with relative theme fetches and
  showed no absolute-path leak; Vite `base: '/next/'` and router
  `basename="/next"` cover the real build. The real router behavior is
  OWED (no cluster commands in this run).

### 2. Reuse: the client logic is reusable; the chat and terminal UI is not

The seven modules the issue names are PatternFly-free and self-contained.
Their only imports are React, `@agents-jukebox/shared` and each other:

| Module | LOC | Notes |
|---|---:|---|
| `apps/frontend/src/lib/api.ts` | 119 | `apiFetch` / `apiJson`, 401 event; no PF |
| `apps/frontend/src/lib/agentApi.ts` | 710 | lifecycle, offerings, network requests, term ticket; no PF |
| `apps/frontend/src/lib/agentStore.ts` | 246 | `useSyncExternalStore`; no PF |
| `apps/frontend/src/lib/sessionApi.ts` | 314 | session/file/permission routes, `mapSessionError`; imports `agentApi` + `api` |
| `apps/frontend/src/lib/useNetworkRequests.ts` | 203 | polling hook; imports `agentApi` + `api` |
| `apps/frontend/src/chat/useSessionStream.ts` | 337 | seq-cursored `EventSource`, reconnect budget; imports `sessionApi` |
| `apps/frontend/src/chat/viewModel.ts` | 275 | pure event fold, no React, no I/O |
| **Total** | **2,204** | with **2,016** lines of existing tests |

Moving them into a small package (for example `packages/client-logic`)
is a mechanical import rewrite in `apps/frontend`, no behaviour change.
Copying them instead is the failure mode: the two frontends drift on
stream reconnect, permission decisions, error mapping and wake semantics.

The UI is a different story. `apps/frontend/src` is 20,789 production
TS/TSX lines, 21,247 test lines and 828 CSS lines across 162 files; 59
files import PatternFly. The chat components alone are 3,115 production
lines with 5,114 lines of tests (`Chat.tsx` 1,477, `Chat.test.tsx` 3,343),
the terminal is 597, the shell 340 and the agent page 888. Those are not
shareable with a non-PatternFly workspace:

- `chat/Chat.tsx` owns the session list, wake banner, stream states, the
  permission UI and the Files drawer (`chat/Chat.tsx:453-565`,
  `:515-540`). A restyle must reimplement that state machine, even with
  `useSessionStream` and `viewModel` reused underneath.
- `term/Terminal.tsx` has a single PatternFly import (the Alert used for
  non-running states, `:61`), but its palette is read from `--pf-t--`
  tokens (`lib/theme.ts:70-174`). The ticket, socket, resize and
  reconnect logic is the reference; the component is not importable as is.
- The shell is PatternFly `Page`/`Masthead`/`Nav`
  (`App.tsx:207-239`, `routes.tsx:22-33`); the workspace header is a
  `Tabs` block (`pages/AgentPage.tsx:712-856`).

The honest plan is therefore: move 2.2k lines of tested logic, rewrite
the UI layer, and treat the existing chat as the behavioural specification
and test oracle, not as a component library.

### 3. Navigation is the strongest experience gain

The classic console's sidebar is a route table with two entries, *Agents*
and *Administration* (`apps/frontend/src/routes.tsx:22-33`,
`App.tsx:207-239`). Sessions and the terminal live inside the agent page:
Chat, Terminal, Sharing, Configuration and Policy are tabs
(`pages/AgentPage.tsx:712-856`), and the session list is a trigger inside
the chat header with a drawer (`chat/Chat.tsx:453-565`). Reaching a past
conversation is: Agents → agent → Chat → sessions → pick.

The prototype's persistent tree removes that path: agents with their
sessions nested, one pinned terminal entry per agent, and a *Recent*
grouping by day. This is the clearest gain in the whole experiment, and
it is independent of the theme and of the second design system.

Nothing blocks the data behind the switch: `AgentSummary.primaryInterface`
is computed by the list route (`packages/shared/src/agents.ts:250`), and
`GET /api/harnesses` is available to any session, not only admins
(`docs/architecture/api.md:2246-2250`), so the declared `interfaces` can
drive the Chat/Terminal switch without a new backend route. An agent
whose primary is `web` gets an "Open app" link to its `/apps/:id/` path;
the proxied-app surface already exists (ADR-011's 2026-11-30 amendment),
so that is a link, not new code.

One part of the issue's surface was not prototyped: the bundled examples
gallery. The judgement rests on code: `examples/offerings/data-analysis/`
is a tracked 44 kB offering (agent document, instructions, two skills and
a sample CSV) and `POST /api/agents/from-offering` accepts
`offering.document` with a name (`docs/architecture/api.md:325-345`), so
the gallery is a static index plus the existing call. It is a first-run
gain, not a technical risk; the live journey through it is part of the
gate.

One specification ambiguity surfaced: a terminal is one persistent tmux
session per agent and has no date (the console keeps no terminal session
list), so it cannot literally be grouped by day like a chat session.
The prototype puts terminal entries under an *Open terminals* group in
*Recent*; the implementation should confirm that choice rather than
invent a date for a terminal.

### 4. Files are parity; Preview is new, and it must share the stopped gate

The classic console already has the Files surface: uploads and outputs
through the session channel, drag and drop, limits, and the disabled
message (`chat/FilesPanel.tsx:53`, `:235-270`;
`docs/architecture/api.md:1074-1087`). Console-next's Files pane is
therefore parity, not a new capability; its gain is placement (a dock
beside chat **and** terminal) and the preview that follows.

Preview is new: no `iframe`, `sandbox` or preview exists in
`apps/frontend/src` today. The file bytes come from the same download
route, which travels over the session channel
(`docs/architecture/api.md:1077`), so Preview needs the same stopped
gate as Files. The issue specifies the gate for Files but not for
Preview; the prototype initially left Preview live while the agent was
stopped, which is wrong for the product. Preview must show the same
"Agent is stopped" state and start only on an explicit action.

Drop-to-wake is feasible without a backend change, but it is client
orchestration: `POST /files` needs a live session channel, so the pane
must start the agent, wait for `running` plus `channelState`
(`packages/shared/src/agents.ts:264`), then upload; the issue's "wake on
action, never on render" rule is satisfied by doing this only in the
drop handler. The upload path itself does not wake an agent. The wake
timeout, retry and channel-unavailable messages are the same ones the
chat already maps.

### 5. Theme-as-data works; the token contract needs text/fill roles

The prototype used one DOM and two complete built-in theme files, plus a
partial third theme mounted after boot. Measurements:

- The two built-in themes and their index are 3.9 kB; the mounted fixture
  adds 305 B.
- Switching Red Hat ↔ Daylight changed the applied custom properties in
  **3.9 ms** with no re-render: the element tree fingerprint (tag,
  class, `aria-pressed`, `aria-current`, 134 nodes) was byte-identical
  before and after. A theme changes the look, not the layout.
- A third theme file and its `themes/extra/index.json` appeared in the
  picker after a reload, with no rebuild and no app change. A partial
  theme merged over the default theme: provided tokens won, missing
  tokens fell back, and an invalid `mode` fell back.
- The token lint found zero colour literals, literal font names or pixel
  radii in the app source; an injected violation produced exactly three
  findings and exit 1. The stylesheet used 42 `--aj-*` tokens and every
  one was supplied by both built-in themes, so a missing token is a build
  error rather than an invisible default.
- The contrast check over 12 declared text pairs passed in both themes.
  The non-text fills are deliberately not held to 4.5:1: in the Red Hat
  theme the accent fill is 2.82:1 and the accent mark 4.03:1 against the
  background, while `onAccent` on the accent mark is 4.53:1. A blanket
  all-pairs check would warn about the fill and train people to ignore
  the warning.

The design consequence is a token contract, not a palette: each colour
token declares whether it is text or fill/edge, and the contrast check
runs over the text pairs only. The schema check must validate **values**
as well as presence (a token present with an unparsable value would not
fall back); the prototype's merge only covers missing keys. Fonts are
bundled and loaded before the terminal fits, never fetched; the prototype
used system fallbacks because it ships no font files.

The terminal setting is independent of the app theme, as specified: in
the prototype's terminal sample a light terminal stayed light while the
Red Hat dark theme was applied, and a dark terminal stayed dark in
Daylight. The switch writes the terminal palette custom properties
without recreating the sample; the real engine must call its in-place
`setTheme`, never remount, for the same reason as ADR-013's 2026-11-27
amendment (no scrollback loss, no socket reconnect).

### 6. The Preview sandbox construction works in Chromium

The prototype implemented the issue's construction: a served
`/next/sandbox.html` with its own CSP, an
`<iframe sandbox="allow-scripts">` (no `allow-same-origin`), bytes
fetched by the app, and `postMessage` into the shell, which writes the
document with `document.open()`/`document.write()`/`document.close()`.
The hostile fixture reported, from inside the frame:

| Probe | Result |
|---|---|
| `self.origin` | `null` (opaque) |
| `parent.document` | blocked |
| `document.cookie` | blocked |
| `fetch('/api/auth/me', {credentials:'include'})` | blocked |
| `top.location.href = …` | blocked |
| a benign report's inline script | ran (`report-ready` received) |

The top-level app in the same run could fetch `/api/auth/me` with the
session cookie (200), so the difference is the frame, not the server.
The two responses carried different CSP headers: the app policy
(`default-src 'self'`, `frame-src 'self'`, `frame-ancestors 'none'`) and
the sandbox policy (`sandbox allow-scripts`, `default-src 'none'`,
`script-src 'unsafe-inline'`, `frame-ancestors 'self'`). Serving the
shell separately is what lets the report's inline scripts run while the
app stays under `script-src 'self'`.

Two caveats for the product test. First, the fetch was blocked by the
sandbox's `connect-src 'none'`, which is the intended primary layer; the
opaque origin and CORS are the second. The acceptance test should assert
server-side that no `/api` request arrived from the frame, not only that
the frame could not read a response. Second, `document.write` replaces
the shell document (and its listener); that is acceptable for a one-shot
report, but a report that needs to stream updates must post to the parent
directly. The issue's rule stands: agent-authored HTML is never rendered
on the console origin (`docs/architecture/api.md:1146-1154`; the issue
attributes this to an ADR-012 amendment, but the authoritative text is
this API rule); the frame satisfies it.

### 7. Login: the new-tab workaround is needed without a console or backend change; the clean fix is small

The issue's premise is correct, but the reason is worth recording
precisely. The console already remembers an internal path in
`sessionStorage` and restores it at `/`
(`apps/frontend/src/lib/loginReturn.ts:11-33`,
`apps/frontend/src/App.tsx:70-73`). That restore is a React Router
`<Navigate>`, i.e. a `history.replaceState`, not a document load: it
cannot load `/next/`, which is a server-served app under a different
path. Writing the key from console-next therefore does **not** work by
itself.

The options are:

- **Issue's workaround (works, no console/backend change).** A button
  opens `/api/auth/login` in a new tab (a user gesture, so not blocked),
  console-next polls `/api/auth/me` every second, and on 200 closes the
  tab it opened. The Keycloak callback lands on `/` in that tab; the
  cookie is host-wide, so the `/next` tab continues. Cost: one extra
  tab, a one-second poll, a brief console flash. No security change:
  the cookie is already host-only and the login is the normal backend
  flow.
- **Small console change (recommended at adoption).** When the
  remembered path is outside the console's route table (or starts with
  `/next/`), use `window.location.replace(target)` instead of
  `Navigate`; one branch in `RootRedirect`, no backend change, no popup.
  This needs an explicit owner decision because it touches the classic
  console.
- **Backend `return` parameter.** A validated same-origin return path on
  `/api/auth/login` is the general fix, but it is a backend change and
  out of this spike.

For the spike, keep the popup; for the adopted product, schedule the
console branch (or the backend parameter) rather than ship the poll. Do
not use an open redirect: only a validated internal path.

### 8. Terminal: xterm 6 is the default; ghostty-web is not justified yet; true colour is likely not passed

The current console uses `@xterm/xterm` 6.0.0 with `FitAddon` only, and
the source explicitly records "no renderer/ligature addon"
(`apps/frontend/src/term/Terminal.tsx:62-63`, `:199-201`). Console-next's
engine A (WebGL, web-links, unicode, search, font preload, debounced fit,
in-place theme) is a real upgrade path over that, and it keeps the
existing ticket/WebSocket semantics (`Terminal.tsx:405-441`).

Engine B, `ghostty-web`, is a real package (npm 0.4.0, `coder/ghostty-web`,
2.2 MB unpacked, npm metadata modified 2026-11-18) that puts Ghostty's parser in
WebAssembly. It needs `'wasm-unsafe-eval'` in the app's `script-src`,
adds a new dependency and has no in-repo usage. Verdict: **xterm 6 with
the engine seam**; trial ghostty-web behind `src/term/engine.ts` only if
the live Claude Code / Oh My Pi screens show xterm falling short, and do
not relax the CSP before that trial. Rendering quality, input latency,
resize, copy/paste and scrollback are OWED live for both.

True colour: no image sets a tmux configuration, and the base image
installs `tmux` without a config file (`images/base/Containerfile:54`).
tmux 3.4's default `terminal-features` is
`xterm*:clipboard:ccolour:cstyle:focus:title,screen*:title,rxvt*:ignorefkeys`
— no `RGB` ([`tmux` 3.4 `options-table.c:405-412`](https://github.com/tmux/tmux/blob/3.4/options-table.c#L405-L412)). The host's
`xterm-256color` terminfo carries neither `RGB` nor `Tc` (`infocmp -x`);
the image's terminfo is not pinned in the repo, so this must be checked
in a running agent with `tmux info | grep -E "RGB|Tc"`. The likely
finding is that 24-bit colours are downgraded to 256 by tmux. The fix is
one line in a tmux config in `images/base` (after the live check):

```tmux
set -as terminal-features 'xterm*:RGB'
```

The pattern must match the client `TERM` that the live check reports; the
image's tmux package is unpinned (`dnf install tmux`), so the check is
part of the implementation gate, not a one-time assumption.

Terminal palette contrast is a separate, expected caveat: the light
palette's ANSI slots 10-14 sit between 3.0:1 and 4.0:1 on that palette's
background, and the dark palette's slots 0 and 8 are 1.0:1 and 3.7:1 on
its background. ANSI palettes are not prose, and the default terminal
mode is dark; if a strict contrast target is required, offer a
high-contrast terminal palette rather than distorting the standard one.

### 9. Accessibility, storage and privacy checks

- All interactive elements in the prototype had an accessible name
  (aria-label, text or a label); real buttons, a native select and a
  labelled textarea are used throughout.
- Keyboard: focusing the *Recent* grouping button and pressing Space
  switched the grouping, moved focus with the control and showed a solid
  focus outline; the theme and terminal selects are native.
- Contrast: 12 text pairs per theme at or above 4.5:1. The Red Hat
  `onAccent`/`accentMark` pair is 4.53:1, borderline but passing; the
  Daylight `idle`/background pair is 5.65:1.
- At 1024x768 the dock hides, the header wraps to two rows, there is no
  horizontal overflow (`scrollWidth === innerWidth`), and every control
  stays reachable.
- Storage: the only key is `aj-next.settings`, and its value is exactly
  `{ theme, sidebarGrouping, terminalMode, dock }`. No message text, file
  name or session title was stored, logged or put in a URL. The shared
  stream client drops malformed frames silently, as the console does
  today (`chat/useSessionStream.ts:17-19`).
- The prototype's `/api` stub is a test harness only; the real image has
  no API code path (invariant 4). The real nginx access log must omit
  query strings, and the plan's `no-store`/`nosniff`/`Referrer-Policy`
  headers are the same class the current console uses.

## Comparison with the classic console

| Dimension | Classic console (code) | console-next prototype | Assessment |
|---|---|---|---|
| Sidebar | Two route entries (`routes.tsx:22-33`); sessions live inside the agent page | Persistent agent/session tree, *By agent* / *Recent*, terminal entries, approval count | **Clear gain**; lower navigation depth |
| Agent workspace | Tabs: Chat, Terminal, Sharing, Configuration, Policy (`AgentPage.tsx:712-856`) | One header; Chat/Terminal switch; small Settings; admin stays classic | **Gain in focus**, at the cost of a deliberate split; the classic link must be visible |
| Chat | Mature state machine, wake banner, permissions, files drawer (`Chat.tsx:453-565`) | Same stream/view-model logic available; UI must be rebuilt | **Parity risk**: 1,477 LOC + 3,343 test LOC of UI state to reimplement |
| Terminal | xterm 6 + Fit only (`Terminal.tsx:62-63`, `:199-201`) | xterm 6 with addons planned; same ticket/WS | **Potential gain**, unproven; live engine comparison OWED |
| Files | Files drawer inside Chat (`FilesPanel.tsx`), uploads/outputs, disabled message | Dock beside chat and terminal; drop-to-wake; same API | **Placement gain**; wake orchestration is new client work |
| Preview | Absent | Text/Markdown/image/CSV/HTML in a sandboxed frame | **New capability**, high value for the data-analysis offering |
| Themes | PatternFly light/dark class; terminal follows PF tokens (`lib/theme.ts`) | Two data themes, instant switch, third theme without rebuild, independent terminal mode | **Visual range gain**; a second styling system is the cost |
| New agent | From an offering file only (`CreateFromOfferingModal`) | Bundled examples gallery + file | **Clear first-run gain** |
| Login | Backend redirect then a client-side return at `/` (`App.tsx:70-73`) | Popup + poll (no change) or a one-branch console fix | Workable; the popup is not polished |
| Delivery | One image, one Deployment (`ADR-013:33-34`) | Static image behind `/next` on the same host | Small, removable increment; no backend change |

The classic console is not a strawman: it is functional, tested and
PatternFly-compliant. The prototype's advantage is information
architecture, visual range and the observation surface (Preview). Its
weakness is that the chat/terminal UI is a rewrite, not a restyle.

### Live comparison on real agents — OWED

No console-next image is deployed, and this run's assignment barred
cluster commands, so the live comparison was not run. It is not simulated
here. The implementation now exists (branch `feat/522-console-next`) with
its runbook in `docs/development/console-next-demo.md`. The commissioned
rows ran on 2026-12-09 (see [Live rows](#live-rows-2026-12-09)): chat,
permissions, terminal palette, Files, the hostile-HTML preview, both
themes and the classic-console comparison on real agents. Rows still
OWED (Helm on a cluster, true colour, ghostty-web, Firefox/Safari, large
files, the gallery click-through, the theme ConfigMap) are recorded in
[What remains OWED](#what-remains-owed); the verdict below applies to the
surfaces the live rows exercised.

## Verdict

**Adopt with changes.**

The experience gain is clear on the things that decide daily use: a
persistent agent/session tree with a grouping switch, a single chat or
terminal workspace without admin tabs, Files available beside either
view, a sandboxed Preview for generated reports, and an examples gallery
that removes the "bring your own offering file" first step. The theme
mechanism is demonstrably cheap: two small data files, an instant switch,
a third theme without a rebuild, and a mechanical lint plus a text-pair
contrast check. The static image and the same-host path Route keep the
backend untouched.

The maintenance cost is acceptable **only** under three conditions:

1. **Share the client logic, do not copy it.** Move the seven modules
   (2,204 production lines, 2,016 test lines) into a package and update
   the classic console's imports; no behaviour change.
2. **Freeze the classic chat and terminal after parity.** Keep the
   classic console for administration, sharing, configuration, save
   points and deletion, with a visible *Classic console* link. If both
   chat UIs keep evolving, every chat change is done twice and the
   second frontend is not worth it. The chat UI state machine is the
   expensive part (1,477 production + 3,343 test lines), not the image.
3. **Pass the live gate before rollout.** Real agents, both themes, the
   data-analysis journey, the terminal engine on Claude Code and Oh My
   Pi, the true-colour check, drop-to-wake and the hostile-HTML test on
   the real cluster. The spike could not run these (no cluster commands
   in this run); until they pass, the verdict is conditional.

If condition 2 is refused, **drop** the second frontend and lift the
pieces that pay for themselves into the classic console: the session
sidebar/grouping, the Files+Preview dock, and the examples gallery.
Do not lift the theme mechanism into the classic console as a cheap
win: that is a PatternFly replacement, not a component addition.

## Implementation record (2026-12-09)

The adopt-with-changes condition was implemented in full on
`feat/522-console-next`:

- **Condition 1 shipped:** the eight PatternFly-free modules and their six
  suites moved (with `git mv`) into `packages/client-logic`
  (`@agents-jukebox/client-logic`, subpath exports, consumed through
  `dist/`); the classic console imports the package and its suite stays
  green. `apps/frontend/AGENTS.md` and `packages/client-logic/AGENTS.md`
  record the rule.
- **Condition 2 declared:** the classic chat and terminal are frozen at
  parity (`apps/frontend/AGENTS.md`). New chat/terminal UX lands in
  `apps/console-next/` only.
- **Condition 3 OWED:** the live gate has not been run. The static image
  (`apps/console-next/Containerfile`), the off-by-default `consoleNext.*`
  chart block with three gated templates, the same-host `/next` Route, the
  image workflow and the chart test all exist; no container runtime was
  available in the implementation environment, so the image build, the
  deploy and the browser rows wait for the owner.

## Maintenance cost

| Item | Cost |
|---|---|
| Moved logic | 2,204 production + 2,016 test lines; one package, import-only changes; no behaviour change |
| New UI | ~3.1k chat + ~0.6k terminal + ~0.3k shell + workspace/home/dialogs; roughly 4-5k production lines with proportional tests, about +20-25% of the current 20.8k production TS/TSX surface |
| Delivery | One workspace, one Containerfile/nginx, three gated chart templates, one image workflow; no backend, session-host or image change |
| Themes | Two data files (3.9 kB) plus the lint/contrast checks; new themes are data-only |
| Ongoing | If the classic chat freezes: one UI to evolve, shared logic changed once. If it does not: every chat/session UX change lands twice. This is the decision point, not the image build. |

## Live rows (2026-12-09)

Run on `aj-dev` against the implemented frontend, served on the console
Route at `/next/`, image `sha256:d6827b10…c5b87` built from `dev`. Agents:
`b-522-live` (hmbox 0.19.0-38, chat + files) and `b-m33-firsttask` (ocbox
1.19.3-21, terminal). Evidence tables and screenshots in the issue's closure
comment and a gitignored scratch dir; no message text, file name or credential is
reproduced here.

| Row | Result |
|---|---|
| Two themes, one DOM | **PASS** — `data-theme` and body background flip (`rgb(21,21,21)` ↔ `rgb(242,242,242)`), layout identical (288 px sidebar, 1077 px main), 410 sampled text nodes none below the contrast floor, choice persisted across reload |
| Chat + permission | **PASS** — the card offered exactly `allow_once`/`deny` (no permanent allow); decided 5.0 s after the request, turn continued and ended 8.1 s after send, composer usable, the written file appeared in `outputs/` |
| Terminal palette | **PASS** — Dark→Light→Dark on the viewport: background `rgb(21,21,21)`→`rgb(255,255,255)`→`rgb(21,21,21)`; mean canvas luminance 28.17→46.54→28.13, 14.1 % of the region's pixels changed, scrollback intact. The `/term` bridge's idle close is the backend's existing #122 behaviour ("session preserved in tmux", reconnect restores the frame) |
| Files | **PASS** — upload 14 B listed under `uploads/`, download 24 B byte-identical; opening the pane started or stopped nothing |
| Hostile-HTML preview | **PASS** — `sandbox="allow-scripts"` frame on `/next/sandbox.html` with `default-src 'none'`: opaque origin, `/api/auth/me` fetch fails, cookie unreadable, top window not navigated; the blocked-external notice appears for a document that references an external origin |
| Classic console unchanged | **PASS** — `/` list and agent chat render normally; no console errors on either frontend |
| Live comparison | **PASS** — `/next` gains session deep links, the grouped cross-agent sidebar, an in-workspace session switcher, the Files/Preview dock and inline decision cards; remaining gaps vs classic: per-message timestamps, an Idle chip, pending network requests only in agent Settings, and the home Approvals count is not a list |
| Same-host path Route | **PASS** — `/next` answers `301` to `/next/`, `/next/` and `/next/healthz` answer `200`, on the console host over edge TLS |
| Image build | **PASS** — `.github/workflows/console-next-image.yml` published the digest above from `dev`; deployed on the cluster |
| Login round trip | **PASS** — the sign-in popup plus `/api/auth/me` polling completes a real Keycloak round trip and returns to `/next/` |

Three defects surfaced live and were fixed before M36 closed (PR #566):

- the terminal palette changed the surrounding surface but left the canvas
  dark (the WebGL atlas was stale — the engine now drops it and refreshes
  the viewport in place);
- the preview's blocked-external notice never appeared: the shell fills the
  frame with `document.write`, which drops the window listeners registered
  before it, so its CSP listener could not fire (the notice is now decided
  from the document source; the dead listener is gone);
- a permission decided after its turn ended made the session host emit
  `status working`, leaving both frontends showing a turn that never ended
  (the host now reports `working` only while it holds an open turn; the
  live row for that fix is OWED until the next session-host image).

## What remains OWED

The rows below were not run in either pass; none of them is a fabricated
result.

- **Helm rendering on a cluster.** The chart templates are covered by the
  repository's helm tests, and the live deployment used `kubectl set image`
  (chart drift, reconciled by the next release deploy). A chart install
  with `consoleNext.enabled=true` is owner-run and OWED.
- **True colour in a running agent.** The harness base image ships
  `xterm*:RGB`, but `tmux info | grep -E "RGB|Tc"` was not measured on a
  live agent in this pass.
- **The ghostty-web engine comparison.** The live terminal rows used xterm 6
  with its addons; ghostty-web remains desk-assessed behind the engine seam.
- **Firefox and Safari.** The live rows ran in Chromium only; font loading
  and `document.write` behaviour there are untested.
- **Preview with large files.** The 5 MiB cap, the CSV row/column caps and
  abort behaviour were exercised with small fixtures only.
- **Examples gallery journey.** The from-offering route was exercised
  through the API; clicking through the bundled gallery is OWED.
- **Theme ConfigMap mount.** The chart's `extraThemes` mount and the
  `themes/extra/index.json` merge on a cluster are OWED.
- **Session-host status-guard live row.** Covered by a host test; it rides
  the next session-host image build (harness lane workflow).

## Follow-up issue drafts

These are drafts, not filed issues. Each is one schedulable slice.

1. **console-next: extract the shared client-logic package.**
   Move `lib/api.ts`, `lib/agentApi.ts`, `lib/agentStore.ts`,
   `lib/sessionApi.ts`, `lib/useNetworkRequests.ts`,
   `chat/useSessionStream.ts` and `chat/viewModel.ts` with their tests
   into a small package, update `apps/frontend` imports, and prove the
   existing frontend suite is unchanged. This is the precondition for
   every other slice; copying instead of moving is the failure mode.

2. **console-next: workspace skeleton, base path and theme engine.**
   Add `apps/console-next/` (React 19, Vite, TypeScript, router with
   `basename="/next"`, Vite `base: '/next/'`), the theme index/loader
   with schema validation and default-theme fallback, the settings store,
   the token lint, the text-pair contrast check, and the two built-in
   theme files with bundled fonts. Record the ADR-013 exemption in the
   area `AGENTS.md`; no colour, font or radius literal outside theme
   data.

3. **console-next: shell, grouping and home.**
   Build the board-E shell: brand, *New agent*, *By agent* / *Recent*
   switch, agent/session/terminal tree, approval count, settings, user
   menu with sign-out and *Classic console*. Home shows agent cards,
   quota and recent sessions. Keyboard, focus and 1024px layout are part
   of the acceptance.

4. **console-next: agent workspace, chat and terminal.**
   Build the header (state, keep-running, start/stop, Chat/Terminal
   switch, Files, Settings), chat parity on the shared stream/view-model
   (wake, reconnect, permissions, composer, cancel), and the terminal
   wrapper with the engine seam. The terminal mode is independent of the
   app theme; the engine defaults to xterm 6 with addons, and
   ghostty-web stays a trial behind the seam.

5. **console-next: files dock and sandboxed preview.**
   Build the Files/Preview dock on the existing uploads/outputs API,
   including the stopped state, drop-to-wake (start, wait for
   `channelState`, then upload; never on render), the 413/429 mappings,
   the output refresh after a turn, and text/Markdown/image/CSV/HTML
   preview. Serve `/next/sandbox.html` with its own CSP and prove with a
   hostile fixture that the frame cannot read the parent, the cookie or
   the API and cannot navigate the top window; assert server-side that
   no request arrives.

6. **console-next: new-agent examples gallery.**
   Bundle `examples/offerings/data-analysis/` under
   `public/examples/`, add the examples index, the *From an offering
   file* path (same behaviour as `CreateFromOfferingModal`), the setup
   follow and the Record Store link when the console would show it. A
   422 or setup failure shows the server's message.

7. **console-next: image and CI workflow.**
   Add the multi-stage Containerfile (pinned Node build, digest-pinned
   unprivileged nginx, port 8080), the nginx config (base path, SPA
   fallback, immutable assets, no-store for index/themes/examples,
   `/next/healthz`, CSP and sandbox headers, access log without query
   strings), and `.github/workflows/console-next-image.yml` modelled on
   `console-image.yml`, publishing the console-next repository and never
   triggered by console changes.

8. **console-next: Helm templates and the `/next` Route.**
   Add `consoleNext.enabled` (default `false`), `image` (digest-pinned),
   `host` (required when enabled) and `extraThemes`; render the
   Deployment, Service and same-host path Route with the console's TLS
   and HSTS annotations. Prove the disabled chart is byte-identical and
   the enabled chart leaves `/` unchanged; owner-run, no automatic
   deploy.

9. **console-next: login return without the popup.**
   Land the popup + poll for the spike if needed, then replace it with a
   full-page return: a one-branch console change in `RootRedirect` for a
   `/next/…` remembered path, or a validated `return` parameter on
   `/api/auth/login`. Acceptance: login from a deep `/next/` page returns
   to that page, the path is internal-only, and no open redirect exists.

10. **console-next: live acceptance gate.**
    Run the issue's verification rows on `aj-dev`: both themes, the
    data-analysis journey from the gallery through upload/chat/HTML
    preview, Chat ↔ Terminal on an `ocbox` agent, a terminal-only agent,
    stop + drop-to-wake, the hostile-HTML test, the true-colour check,
    the engine comparison, and the chart regression. This gate is the
    condition on the verdict.

## ADR-013 exemption and invariants

ADR-013 § Decision says PatternFly 6 only, `--pf-t--` tokens, never
hardcoded colours (`docs/architecture/adrs/ADR-013-single-image-postgresql-ui-pattern.md:33-34`).
The owner's 2026-12-08 decision exempts `apps/console-next/` **for the
duration of this spike**; `apps/frontend` keeps every existing rule and
ADR-013 is not amended unless the spike is adopted. The exemption is
scoped to the new workspace and its own `AGENTS.md`; it does not license
PatternFly-free code in the classic console. The implementation carries
that exemption verbatim in `apps/console-next/AGENTS.md`; ADR-013 and the
root `AGENTS.md` are unchanged.

The replacement rule is stricter in the one place that matters: no
colour, font or radius outside the theme data. The prototype's lint
proves that rule is mechanical, and the theme files are the only place
where values live. If the spike is adopted, ADR-013 gets an amendment
recording the second workspace and the token-only rule; if it is
dropped, the exemption dies with the workspace.

The invariants the issue names still hold:

- **3 (credentials):** the static image carries no secret and no
  configuration beyond the listen port; themes and examples are
  non-secret data; no credential is stored or templated.
- **4 (nothing unauthenticated):** the /next server serves static assets
  only; it has no proxy route. The browser calls the authenticated
  `/api` and `/term` on the console Route, and the backend stays the only
  authorization gate (invariant 8).
- **7 (no direct pushes):** the work stays on `spike/console-next` and
  reaches `dev` only through a PR with permission.
- **9 (no content in logs, storage or URLs):** the settings key holds four
  enum values; no message text, file name or session title is stored,
  logged or put in a URL; the shared stream client drops malformed
  frames silently; the nginx log omits query strings; the static image
  never sees an API request.

## Prototype artifacts and reproducibility

The prototype is throwaway and is **not** in this repository (the
assignment forbids adding a workspace for the spike). It lived at
`/tmp/s25-console-next/`:

| File | Purpose |
|---|---|
| `index.html`, `app.js`, `styles.css` | One DOM, token-only styles, grouping/workspace/dock, theme loader and settings |
| `themes/index.json`, `themes/redhat.json`, `themes/daylight.json` | Built-in theme index and the two complete themes |
| `themes/extra/index.json`, `themes/extra/fixture.json` | The third theme, added while the server was running, to prove no rebuild |
| `samples/report.html`, `samples/hostile.html` | The benign report and the isolation probe |
| `sandbox.html` | The served preview shell |
| `serve.py` | Static server under `/next/`, separate CSP headers, `/api/auth/me` stub |
| `lint-tokens.mjs`, `contrast.mjs` | The two mechanical checks |

Commands that produced the recorded numbers:

```sh
node lint-tokens.mjs
node contrast.mjs
python3 serve.py   # http://127.0.0.1:8765/next/
```

The browser run used Chromium at 1440x900 and 1024x768, with the page
under `/next/`; the measurements quoted above are from that run
(theme-switch timing is local wall time including one theme fetch).
No repository dependency was added or installed for the spike; the
worktree has no `node_modules`.

## Out of scope (recorded, not started)

Any backend, session-host or harness-image change; administration,
sharing, credentials, agent configuration, save points and deletion;
a full file tree, rename, delete or browsing outside `uploads/` and
`outputs/`; a second deployment host or a proxy that rewrites `Origin`;
and the board-B cockpit elements (tiled panes, status rail, status bar).
