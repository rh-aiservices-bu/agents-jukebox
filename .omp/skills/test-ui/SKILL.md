---
name: test-ui
description: Run interactive e2e test scenarios using the Eval browser facade (Chromium tabs) against the running agents-jukebox console. Validates login, repo list, sandbox launch, terminal streaming and the lifecycle panel. Use when a change needs browser verification; it runs in a subagent and returns a sanitized pass/fail report, so the orchestrating session never drives the browser itself. Dispatch as a `task` spawn (not by the orchestrator) with the scenario argument in the task text.
---

# Test UI — Interactive E2E Scenarios

Execute browser test scenarios against the running agents-jukebox console.
Scenarios are structured markdown files in `dev-tools/e2e-scenarios/` that
you follow step-by-step (none exist before M0 creates the UI — if the
directory is missing or empty, abort and report that).

> **You run as a spawned subagent, by design.** Your report is the only
> thing that returns to the orchestrating session, so **report sanitized
> results only**: per-scenario pass/fail, screenshot paths, log evidence —
> never verbatim page content, terminal output or log dumps. You have no
> conversation history; the task text naming the scenario is your whole
> brief.

## Arguments

The task text names one of:

- A scenario ID or partial match (e.g., `01`, `login`, `launch`, `terminal`)
- `all` — run every scenario in numeric order
- Empty — same as `all`

Match by: exact ID, partial ID match, name substring, or tag match (from
YAML frontmatter).

## Environment Setup (run before any scenario)

### 1. Check dev server

```bash
curl -s -o /dev/null -w "%{http_code}" --connect-timeout 3 http://localhost:5173
```

Must return `200`. If not, abort with: "Dev server not reachable at
localhost:5173. Is `pnpm dev` running?"

### 2. Clear existing session

Navigate to `http://localhost:5173` and observe the page. If a previous
session is still active, log out first using the LOGOUT procedure before
proceeding. Each scenario starts from a clean unauthenticated state.

### 3. Load scenarios

```bash
ls /workspace/dev-tools/e2e-scenarios/*.md
```

Read each file's YAML frontmatter to match against the requested scenario.
If `all`, load all `*.md` files except `README.md`, sorted by filename.

## Browser driving

Open one tab with the Eval `browser` facade and drive it with direct tab
helpers:

- `browser.open({ name: "e2e", url: "http://localhost:5173" })` — open/reuse the tab
- `tab.observe()` / `tab.ariaSnapshot()` — inspect the page; act on returned element ids with `tab.id(n).click()` / `.fill()` / `.type()`
- `tab.waitForText(text)` / `tab.waitForUrl(pattern)` — wait for expected state
- `tab.screenshot()` — capture; it returns a saved path; report the path, never the image
- `tab.close()` — release the tab between scenarios

All browser calls happen inside Eval cells. Re-observe after navigation:
element ids are invalidated by re-rendering.

## Execution Loop

For each matched scenario:

1. Read the full scenario file
2. Add a row for the scenario to your running results table (id, name, status `in_progress`)
3. Generate runtime variables (replace `<timestamp>` with current epoch milliseconds)
4. Execute each step sequentially using the procedures below
5. After each step: observe the page and verify the **Expected** conditions
6. If a step has a **Log Check**: run the bash command and verify output
7. If a step fails: take a screenshot (save under `/workspace/logs/e2e-<scenario-id>-step<N>.png`), log the failure, and continue to the next step (don't abort the scenario)
8. After all steps: set the row's status to `passed` or `failed (steps N, M)`
9. Close the browser page (`tab.close()`) before starting the next scenario

## Reusable Procedures

### LOGIN()

The console authenticates via OIDC (source decided by spike S1 — OpenShift
OAuth or Keycloak). The scenario file names the exact selectors; the shape
is:

```text
1. browser.open / tab.goto http://localhost:5173
2. tab.observe() — find the login control
3. tab.click the login control
4. Complete the IdP form if redirected (fields per scenario file)
5. tab.waitForUrl returning to the console with an authenticated layout
6. tab.observe() — verify the authenticated layout (repo list visible)
```

### LOGOUT()

```text
1. tab.observe() — find the user/session menu
2. tab.click the session menu
3. tab.click the sign-out item
4. tab.waitForText the landing page or the IdP login form
```

### POLL(description, max_seconds, interval_seconds)

Used after triggering async operations (sandbox launch, terminal attach):

```text
1. Set attempts = max_seconds / interval_seconds
2. Loop up to attempts times:
   a. tab.observe() the current page
   b. Look for terminal status text named in the scenario (Running, Failed, Stopped)
   c. If terminal status found: break, return the status
   d. If still in progress: sleep interval_seconds, re-observe
3. If loop exhausted: return "TIMED_OUT"
```

### LAUNCH_SANDBOX(repo, harness)

Reusable sub-flow for scenarios that launch a sandbox:

```text
1. Navigate to the launch form (repo × harness selection)
2. tab.observe() — find the form controls
3. Select the repository and harness per the scenario
4. tab.click the launch button
5. Wait for the sandbox to appear in the lifecycle panel (POLL)
6. tab.observe() — verify the sandbox entry shows Running
7. Return the sandbox id from the panel or URL
```

### ATTACH_TERMINAL(sandboxId)

```text
1. Click the sandbox's terminal link in the lifecycle panel
2. tab.waitForText the terminal prompt or first output
3. tab.observe() — verify the xterm canvas is interactive
4. Return ok
```

### LOG_CHECK(service, description)

```text
1. Run: tail -30 /workspace/logs/<service>.log
2. Check output for expected patterns relevant to the operation and
   unexpected ERROR lines in the test timeframe
3. PASS if expected patterns found and no related errors; WARN if expected
   patterns not found; FAIL if related ERROR lines found
```

## Result Reporting

After all scenarios complete, write the summary to the report path the
brief names:

```markdown
## E2E Test Results — <date>

| # | Scenario | Status | Duration | Notes |
|---|----------|--------|----------|-------|
| 01 | Login | PASS | 25s | |
| 02 | Sandbox launch | PASS | 40s | |
| ... | ... | ... | ... | ... |

### Failures (if any)
- **<scenario> Step N:** <what failed>
  Screenshot: /workspace/logs/e2e-<id>-step<N>.png

### Log Anomalies (if any)
- <service>.log: <error description>
```

## Important Interaction Notes

- **Terminal canvas** (xterm.js): output renders to a canvas; verify via
  `tab.ariaSnapshot()` labels and the surrounding panel state, not by
  reading terminal text in observations.
- **Lifecycle panel**: status badges update asynchronously — POLL for
  terminal states rather than asserting immediately after launch.
- **OIDC redirect**: the login flow leaves localhost; wait for the return
  URL, never assert mid-redirect.
- **Between scenarios**: close the browser tab to ensure clean state.
- **Console errors**: flag unexpected console errors (`tab.errors`).
