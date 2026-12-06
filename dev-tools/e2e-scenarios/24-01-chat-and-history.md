---
id: 24-01
name: Chat tab, streaming, tools, presence, reload and history
tags: [m24, chat, presence, history, themes]
---

# 24-01 — Chat tab, streaming, tools, presence, reload and history

Rows covered: #363 gate rows 2, 3, 6, 7, 11, 12 (and 12's default-tab half);
row 7 depends on #362.

Precondition: an `ocbox` agent exists (create one in the scenario if needed),
the agent is started, and its enabled catalog row declares chat. The console
and Keycloak URLs, the user and the console log path come from the gate
runbook.

Steps:

1. **Open the agent page.** Navigate to `/agents/<id>`.
   **Expected:** the tab bar appears with **Chat** first and selected
   (`aria-selected="true"`), **Terminal** present and not selected. The
   header shows the presence chip beside the pod status.
   **Log Check (console):** the boot log contains a session-tiers-cleared
   line and no ERROR in the window.
2. **Send a prompt.** Click the composer (`aria-label="Message the agent"`),
   type a short prompt, click **Send**.
   **Expected:** the user message renders; the assistant reply appears
   incrementally — observe twice ~1 s apart and confirm the text grew before
   the final message, not a single full-message jump (row 2, #438 coalesce).
   **Log Check (console):** no ERROR; a `session channel open` line for the
   agent id.
3. **Tool activity.** Ask for a prompt that uses a tool (for example, read a
   file or run a command the harness can run).
   **Expected:** the tool call renders folded (activity summary visible, body
   hidden); toggling it expands the body (row 3). No command output in the
   report — record the fold/expand state only.
4. **Presence follows the turn.** During the turn observe the header chip;
   when the turn ends observe again.
   **Expected:** `Working` while the turn runs, `Idle` (or `Done` where the
   harness reports it) within ~1 s of the final event. Record the two epoch
   timestamps (event observed in the stream vs the chip text change) — this
   is row 12's ≤1 s evidence.
5. **Reload mid-turn.** Send another prompt; ~2 s in, reload the page
   (`tab.reload()`), reopen the same agent.
   **Expected:** the turn completes in the view, exactly one copy of each
   message, no gap or duplicate (row 6). Record the last event `seq` before
   and after.
6. **Close and reopen later.** Send a prompt, close the tab mid-turn, wait
   for the turn to finish (log: final event seq advanced), reopen the agent.
   **Expected:** the completed turn is in the session history (#362) — the
   session's messages are all present once, in order (row 7).
   If #362's history surface is not deployed, mark this step **DEFERRED**,
   never PASS.
7. **Theme pass.** With the Chat tab and the header chip in view, toggle
   **Dark theme** then **Light theme** in the masthead (`aria-label="Theme
   toggle"`, `aria-label="Dark theme"`, `aria-label="Light theme"`).
   **Expected:** both themes render the tab bar, message bubbles, folded tool
   activity and the presence chip legibly (row 11). Save one screenshot path
   per theme.
8. **Terminal still there.** Select **Terminal**.
   **Expected:** the live terminal attaches and behaves as before; the Chat
   tab remains present. Switch back: the Chat view remounts and its stream
   reconnects (no hidden stream left open).

Report: per-step PASS/FAIL/DEFERRED, screenshot paths, the two presence
timestamps, the before/after event `seq`, and console log anomalies (ids and
codes only).
