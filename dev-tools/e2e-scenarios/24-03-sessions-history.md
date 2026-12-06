---
id: 24-03
name: Session list, history, attribution, owner delete and retention
tags: [m24, sessions, history, retention]
---

# 24-03 — Session list, history, attribution, owner delete and retention

Rows covered: #363 gate rows 7, 9 and 14 (#362). Selectors for the delete
control follow the final `fix/m24-362-acceptance` labels — adjust the names
in the steps if they differ; never change the expected behaviour.

Precondition: #362 integrated; an `ocbox` agent with at least one completed
turn; a second Keycloak user with whom the agent is shared.

Steps:

1. **Session list.** Open the agent page's Chat tab.
   **Expected:** the session list shows the session with its title (the first
   user message, truncated) and last activity; a **New session** control
   exists. The current session is selected.
2. **New session.** Click **New session**, send a short prompt.
   **Expected:** a new session is created and selected; its title comes from
   the first user message; the previous session remains in the list.
3. **Switch.** Select the previous session.
   **Expected:** its history renders; the stream follows the selected session
   only (no messages from the other session appear).
4. **Reload.** Reload the page, reopen the agent.
   **Expected:** the selected session's history is present; nothing missing
   or duplicated (row 7).
5. **Shared user, same history.** In a second browser (or a private window)
   log in as the shared user, open the agent and the same session.
   **Expected:** the same history; messages authored by the other user show
   that username; the viewer's own messages do not show their own name
   (row 9). A stranger account gets the uniform 404 on the session routes
   (record the status only).
6. **Owner delete + title redaction.** As the owner, delete one session with
   the list's delete action and confirm.
   **Expected:** the session disappears from the list; its title is cleared
   or redacted (the owner's decision); no message content is returned for it
   by the session routes (metadata only). Record the response code, never a
   body.
   **Log Check (console):** the delete is audited once; no message text in
   the log line.
7. **Retention (present, not expired live).** Confirm the deployed setting
   `SESSION_RETENTION_DAYS` (default 90) renders in the chart/release and the
   console log shows the retention sweep started (counts only).
   **Expected:** the sweep is running with the configured limit.
   **DEFERRED:** an actual expiry run (needs a short limit or a backdated
   session) is covered by `session-retention.integration.test.ts` in CI — do
   not force it on the stable deployment and do not mark it PASS.

Report: per-step PASS/FAIL/DEFERRED, screenshot paths, response codes and
audit ids only. Never include message text or usernames beyond the
attribution check result.
