---
name: test-ui
description: Run interactive e2e test scenarios using the Eval browser facade (Chromium tabs). Validates login, navigation, search, pipelines, summaries, and podcast generation against the running app. Use when a change needs browser verification; it runs in a subagent and returns a sanitized pass/fail report, so the orchestrating session never drives the browser itself. Dispatch as a `task` spawn (not by the orchestrator) with the scenario argument in the task text.
---

# Test UI — Interactive E2E Scenarios

Execute browser test scenarios against the running Emauria application. Each scenario is a structured markdown file in `dev-tools/e2e-scenarios/` that you follow step-by-step.

> **You run as a spawned subagent on the reasoning model, by design.** Browser snapshots capture PubMed abstracts and other medical page content that trips the biology safety classifier in the orchestrating session (2026-07-31, milestone 07-1d); a `task` spawn + reasoning model keeps that content out of the orchestrating session. Your report is the only thing that returns to it, so **report sanitized results only**: per-scenario pass/fail, screenshot paths, log evidence — never verbatim page content, article titles or abstracts. You have no conversation history; the task text naming the scenario is your whole brief.

## Arguments

The task text names one of:

- A scenario ID or partial match (e.g., `01`, `auth-login-user`, `search`, `pipeline`)
- `all` — run every scenario in numeric order
- Empty — same as `all`

Match by: exact ID, partial ID match, name substring, or tag match (from YAML frontmatter).

## Environment Setup (run before any scenario)

### 1. Check TCP proxy

```bash
ss -tlnp sport = :5173
```

If no `python3` process is listening on 5173:

```bash
python3 /workspace/dev-tools/tcp-proxy.py &
sleep 2
```

### 2. Check dev server

```bash
curl -s -o /dev/null -w "%{http_code}" --connect-timeout 3 http://localhost:5173
```

Must return `200`. If not, abort with: "Dev server not reachable at localhost:5173. Is `pnpm dev` running on the host?"

### 3. Clear existing session

Navigate to `http://localhost:5173` and observe the page. If it redirects to `/home` (meaning a previous session is still active), log out first using the LOGOUT procedure before proceeding. This ensures each scenario starts from a clean unauthenticated state.

### 4. Load scenarios

```bash
ls /workspace/dev-tools/e2e-scenarios/*.md
```

Read each file's YAML frontmatter to match against the requested scenario. If `all`, load all `*.md` files except `README.md`, sorted by filename.

## Browser driving

Open one tab with the Eval `browser` facade and drive it with direct tab helpers:

- `browser.open({ name: "e2e", url: "http://localhost:5173" })` — open/reuse the tab
- `tab.observe()` / `tab.ariaSnapshot()` — inspect the page; act on returned element ids with `tab.id(n).click()` / `.fill()` / `.type()`
- `tab.waitForText(text)` / `tab.waitForUrl(pattern)` — wait for expected state
- `tab.screenshot()` — capture; it returns a saved path; report the path, never the image
- `tab.close()` — release the tab between scenarios

All browser calls happen inside Eval cells. Re-observe after navigation: element ids are invalidated by re-rendering.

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

### LOGIN(user, password)

```text
1. browser.open / tab.goto http://localhost:5173
2. tab.observe() — find the "Sign in" button
3. tab.click the Sign in button
4. tab.waitForText "Sign in to your account" (Keycloak form)
5. tab.observe() to get the form field ids
6. Fill the Username field with <user>, the Password field with <password>
7. tab.click the "Sign In" submit button on the Keycloak form
8. tab.waitForUrl changing away from localhost:8080 (wait up to 10s)
9. tab.observe() — verify the page shows authenticated layout (sidebar with "Home" link)
10. CONSENT_CHECK — handle consent dialog if present
```

### LOGOUT()

```text
1. tab.observe() — find the "User menu" button (top-right, shows initials)
2. tab.click the User menu button
3. tab.observe() — find the "Sign out" menu item
4. tab.click "Sign out"
5. tab.waitForText "Sign in" on the landing page (or Keycloak login form)
```

### CONSENT_CHECK()

After login, immediately observe and check if a consent dialog is visible. If it contains an accept/agree button, click it. If no consent dialog, continue normally.

### POLL(description, max_seconds, interval_seconds)

Used after triggering async operations (pipeline runs, summary generation, output generation).

```text
1. Set attempts = max_seconds / interval_seconds
2. Loop up to attempts times:
   a. tab.observe() the current page
   b. Look for terminal status text: "Completed", "Failed", "Partially Completed"
   c. If terminal status found: break, return the status
   d. If still in progress: sleep interval_seconds, re-observe
3. If loop exhausted: return "TIMED_OUT"
```

### LOG_CHECK(service, description)

```text
1. Run: tail -30 /workspace/logs/<service>.log
2. Check output for:
   - Expected patterns relevant to the operation (200 status codes, completion messages)
   - Unexpected ERROR lines that correlate with the test timeframe
3. Report findings:
   - PASS if expected patterns found and no related errors
   - WARN if expected patterns not found (not a hard failure)
   - FAIL if ERROR lines found that relate to the test operation
```

### CREATE_DOSSIER(name)

Reusable sub-flow for scenarios that need a fresh dossier:

```text
1. tab.goto http://localhost:5173/dossiers
2. tab.observe() — find the create dossier button
3. tab.click the create button
4. Wait for the dialog to appear
5. tab.observe() to find form fields
6. tab.type the dossier name into the name field
7. tab.click the create/submit button in the dialog
8. tab.waitForUrl navigation to the new dossier detail page
9. tab.observe() — verify on dossier detail page
10. Return the dossierId from the URL
```

### RUN_SEARCH_AND_ADD(keyword)

Reusable sub-flow to search and add articles from the Search tab:

```text
1. Click the "Search" tab in the dossier detail
2. tab.observe() — verify search form is visible
3. Find the keyword input, click it
4. tab.type the keyword
5. tab.press "Enter" to commit the tag
6. tab.click "Execute Search" button
7. Wait for results to appear (poll observations until result count text is visible, up to 60s)
8. tab.observe() — verify results
9. Select articles individually by clicking checkboxes (2-5 articles).
   IMPORTANT: Do NOT use "Select all" — bulk adds of many articles will fail.
   Click the checkbox on the first 2-3 result cards individually.
10. tab.click "Add to Dossier" button
11. Wait for toast success message or selection cleared (indicating success)
12. LOG_CHECK("search-service", "search execution")
```

## Result Reporting

After all scenarios complete, write the summary to the report path the brief names:

```markdown
## E2E Test Results — <date>

| # | Scenario | Status | Duration | Notes |
|---|----------|--------|----------|-------|
| 01 | Auth Login User | PASS | 25s | |
| 02 | Auth Login Admin | PASS | 20s | |
| ... | ... | ... | ... | ... |

### Failures (if any)
- **<scenario> Step N:** <what failed>
  Screenshot: /workspace/logs/e2e-<id>-step<N>.png

### Log Anomalies (if any)
- <service>.log: <error description>
```

## Test Accounts

| User | Email | Password | Role |
|---|---|---|---|
| Test User | `testuser@emauria.dev` | E2eUser-Passw0rd | Regular user |
| Admin | `admin@emauria.dev` | E2eAdmin-Passw0rd | Admin (has Administration sidebar section) |

These accounts are provisioned by `pnpm seed:keycloak` (auto-run by the Playwright e2e setup);
override the passwords via `E2E_USER_PASSWORD` / `E2E_ADMIN_PASSWORD`.

## Important Interaction Notes

- **TagInput** (search keywords): click input area → `tab.type` keyword → `tab.press "Enter"` to commit as tag

- **Dossier tabs** are URL-synced: clicking tab changes `?tab=` param. Tabs: `articles`, `search`, `outputs`, `pipelines`

- **Generation dialog** defaults: detailLevel=standard (must change to Brief), includePodcast=false (must check), scriptOnly appears after checking podcast

- **Async status badges** use translated keys, so match against badge variant styles (secondary=in-progress, default=completed, destructive=failed) or look for English text in the observation

- **Console errors**: the missing `config.js` error in dev is expected — ignore it. Flag any other console errors (`tab.errors`).

- **Between scenarios**: close the browser tab to ensure clean state. Each scenario starts with a fresh tab.
