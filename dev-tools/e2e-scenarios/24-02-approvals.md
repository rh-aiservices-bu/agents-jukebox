---
id: 24-02
name: Inline approvals and turn cancellation
tags: [m24, approvals, chat]
---

# 24-02 — Inline approvals and turn cancellation

Rows covered: #363 gate rows 4 and 5, plus the network-rule approval surface
from #360.

Precondition: #360 integrated; an `ocbox` agent started (its catalog
inference config makes opencode ask for `edit`/`bash`); chat open on the
agent page.

Steps:

1. **Approve once.** Send a prompt that triggers a harness permission
   request (for example, a file edit or a command).
   **Expected:** the conversation shows the approval prompt with one button
   per offered option (`Allow once`, `Allow for this session`, `Deny` — the
   offered subset only, never a fourth option). Click **Allow once**.
   **Expected:** the buttons disable once; the outcome region
   (`aria-label="Approval outcome"`) shows the decided state; the turn
   resumes and completes.
   **Log Check (console):** one `session.permission` audit line for the
   accepted decision (ids + option only).
2. **Deny.** Trigger another permission request; click **Deny**.
   **Expected:** the request renders denied; the turn stops (or the harness
   reports the denial) without a stuck spinner.
   **Log Check (console):** one `session.permission` audit line with option
   `deny`.
3. **Late answer is refused.** If a second browser tab is available, open the
   same session there and let an approval expire or be answered in the first
   tab; the second tab's click must show the already-answered copy (409), not
   a second decision.
   **Expected:** one decision per request; the audit has one line.
4. **Cancel a turn.** Send a long prompt, then click the cancel control
   (`aria-label="Cancel the running turn"`).
   **Expected:** the composer returns to idle, the partial reply stays
   rendered, no spinner and no error alert (row 5).
   **Log Check (console):** no ERROR; the turn's terminal event stored.
5. **Network-rule approval (optional, needs #360's surface).** Trigger a
   request to a host outside the allow-list.
   **Expected:** the same list shows the pending network rule with the
   server-computed state; Approve is disabled for a blocked/unsupported host
   exactly as on the Configuration tab. Do not approve a policy-blocked host
   in the gate; record the presented state only.

Report: per-step PASS/FAIL, the audit lines (ids/option only), screenshot
paths, and any console ERROR in the window.
