# console-next demo — build, deploy and live comparison runbook

console-next (#522, M36/S25) ships as a second, optional frontend at
`https://<console host>/next/`. This runbook is the owner-run gate: the
implementation is on `dev` only after review, the image build and the Helm
upgrade are owner actions, and every PASSED row quotes its command output.
Anything not run is **OWED with the reason** — never simulated.

The static image is built from `apps/console-next/Containerfile` (context =
repo root) and pushed by `.github/workflows/console-next-image.yml`; the chart
block (`consoleNext.*`) is off by default and adds exactly one Deployment,
one Service and one same-host `/next` Route.

## Preflight

```sh
oc whoami
oc project aj-dev
HOST=$(oc get route agents-jukebox -o jsonpath='{.spec.host}')
curl -sS -o /dev/null -w '%{http_code}\n' "https://$HOST/api/health"   # 200
```

Run the documented sandbox egress preflight
(`docs/architecture/deployment.md` § Sandbox egress) before any row that
sends a message or reaches the network, and paste its output.

## Shared logic and images

1. The extraction PR lands first: `pnpm -C packages/client-logic test`,
   `pnpm -C apps/frontend test` and `pnpm -C apps/frontend typecheck` green.
1. Dispatch `harness-images.yml` for the harnesses under test (the
   `/etc/tmux.conf` true-colour fix). Record the new digests and update those
   catalog rows through the admin UI (`PUT /api/admin/harnesses/:key`) to the
   new pin — no code change — then recreate the test agents.

## Build and enable

1. Dispatch `console-next-image.yml` (or `podman build -f
   apps/console-next/Containerfile -t <ref> .` as the fallback); record the
   tag and digest.
1. Render and confirm two Routes:

   ```sh
   helm template agents-jukebox infra/helm/agents-jukebox \
     --set console.image.tag=<console tag> \
     --set consoleNext.enabled=true \
     --set consoleNext.image.tag=<t> \
     --set consoleNext.image.digest=<d> \
     --set consoleNext.host="$HOST" > /tmp/next.yaml
   ```

1. Owner-run upgrade with those values (capture `helm get values` first and
   apply with `-f` + `--reset-values`, never `--reuse-values`); then
   `oc get deploy,svc,route | grep console-next` and wait for Ready.

## Delivery split — row 1

1. `curl -sS "https://$HOST/next/healthz"` → `ok`.
1. `curl -sS "https://$HOST/next/" | head -c 300` → the console-next document
   with `/next/assets/…`; `curl -sS "https://$HOST/" | head -c 300` → the
   classic console document (untouched).
1. `curl -sS -o /dev/null -w '%{http_code}\n' "https://$HOST/api/auth/me"` →
   401; `curl -sS "https://$HOST/next/api/agents" | head -c 120` → the SPA
   document, not API JSON; the console-next pod log shows no `/api` request.
1. Headers: `curl -sSI "https://$HOST/next/"` shows the CSP,
   `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and
   `X-Frame-Options: DENY`; `curl -sSI "https://$HOST/next/sandbox.html"`
   shows the sandbox policy (`sandbox allow-scripts; default-src 'none'; …`).
1. `curl -sS -o /dev/null -w '%{http_code}\n' "https://$HOST/nextfalse"` →
    the console-next 404 (prefix routing); record it.

## Browser rows

Chromium 1440x900 and 1024x768; no horizontal overflow; one keyboard-only
pass.

1. **Sign-in:** `/next/` signed out → the sign-in screen; Sign in → the popup
    completes the console flow on `/`; `/next` continues within ~1 s; reload
    keeps the session; Sign out returns to the sign-in screen. Record the
    extra-tab cost.
1. **Themes:** Red Hat ↔ Daylight — instant, no layout jump, the choice
    survives reload. Third theme: create a ConfigMap with `index.json` + one
    theme file (`themes/extra/<name>.json`), set `consoleNext.extraThemes`,
    upgrade, reload → the picker lists it; select → its tokens apply (no
    rebuild).
1. **Sidebar:** By agent / Recent; the nesting and day buckets; terminal
    entries; the approvals count; the selection survives reload; *Classic
    console* works.
1. **Gallery:** *New agent* → the data-analysis example card → confirm → the
    agent is created; the success view says ready or names what is missing.
    (The data-analysis offering binds the organization model and fetches its
    instructions/skills from the pinned repository commit; a
    `source_not_approved`, `shared-provider` or `binding` item is the known
    offering-source/provider-profile dependency, not a console-next defect —
    record it.) The file path: pick the same `agent.yaml`, see the summary,
    confirm; 422 refusals show the rule names. The Record Store link appears
    only when configured.
1. **Chat + Files:** open an `ocbox` agent; send a message; record
    connecting/live, streamed text, one-line tools, collapsed thinking;
    request a permission and **deny** it; a stopped agent + a message wakes it
    and the waking notice clears. Upload a CSV to `uploads/`, confirm the
    agent reads it, `outputs/` refreshes after the turn, and an output appears
    as a chip. Kill the network 10 s → reconnecting → live.
1. **Preview:** text, Markdown, image, CSV (table) and the generated HTML
    report (scripts run; a chart renders). Upload the hostile fixture
    (`apps/console-next/test-fixtures/hostile.html`, never shipped in the
    image) to `uploads/` and preview it: `self.origin=null`, parent read and
    `document.cookie` blocked, `/api/auth/me` blocked, top navigation blocked,
    and no `/api` request arrives from the frame (server-side log). A CDN
    report shows the "external content blocked" notice.
    - **Privacy review (invariant 9):**
      `oc logs deploy/agents-jukebox-console-next` shows only `/next/...`
      request paths with ids — no conversation text, file name, query string
      or `/api` line; `localStorage` holds only `aj-next.settings` with the
      four enum values; every visited URL carries ids only.
1. **Terminal:** on the same `ocbox` agent, open Terminal: Harness TUI
    rendering (Claude Code / Oh My Pi), box drawing, colours, input latency,
    resize, scrollback, Ctrl+Shift+C copy; switching the app theme changes the
    palette only through the terminal setting (a dark terminal in Daylight is
    the default); record `tmux info | grep -E "RGB|Tc"` and
    `tmux show-options -s terminal-features` (the `xterm*:RGB` feature).
    Open a terminal-only agent: a complete workspace with no empty chat.
1. **Wake-on-action:** with the agent stopped, opening Files/Preview/Terminal
    starts nothing; Start and Send each start it, and so does an explicit file
    gesture: dropping or attaching a file starts the agent, waits for the
    session channel, then uploads (chat and Files, same rule). Rendering or
    re-opening a pane never starts anything.
1. **Classic regression:** `/` → sign in, agents, chat, terminal, Files —
    unchanged. **Rollback:** `consoleNext.enabled=false` upgrade removes the
    three objects; `/next/*` now reaches the console Route (its 404); `/` is
    unchanged.

## Comparison table (fill from rows 11-18, same agents)

| Dimension | Classic console | console-next | Verdict |
|---|---|---|---|
| Sessions reachable | Agents → agent → Chat → drawer | sidebar tree (By agent / Recent) | |
| Workspace | tabs incl. admin | header + Chat/Terminal/File/Preview | |
| Chat stream/reconnect | reference | the same shared hook, restyled | |
| Terminal | xterm + Fit, PF tokens | xterm + addons, own palette, true colour | |
| Files | drawer inside Chat | dock beside chat and terminal | |
| Preview | absent | sandboxed HTML + text/MD/image/CSV | |
| Themes | PF light/dark | two data themes + third mount | |
| New agent | from a file | gallery + file | |
| Login | straight redirect | popup + poll (accepted interim) | |

## Status of this build

The implementation (workspace, image files, chart block, workflow and
`infra/dev-install/lib/chart-console-next.test.sh`) is reviewed on the
`feat/522-console-next` branch. The image has **not** been built or deployed
in the implementation run (no container runtime in the agent environment),
and no live row above has been run: they are owner-run and OWED until the
gate is executed. The chart legs that need no cluster (byte-identical off
render, enabled render, fail-loud guards, schema pattern, `helm lint`) run in
CI.

## OWED rows this runbook cannot close

- Firefox and Safari.
- A real CDN-backed report (the external-block notice is
  best-effort: it fires from a CSP violation event).
- A real image scan.
- Bumping the compiled default harness pins (`apps/backend/src/config.ts` is
  a backend change; the live row updates catalog rows through the admin
  route).
