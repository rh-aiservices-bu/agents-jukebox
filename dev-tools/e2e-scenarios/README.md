# E2E browser scenarios

Markdown scenarios for the `test-ui` skill. Each file has YAML frontmatter
(`id`, `name`, `tags`) and numbered steps with an action, an **Expected**
observation and, where useful, a **Log Check**.

The runner supplies the environment (the skill's `localhost:5173` dev server
for local runs; for the M24 gate, the deployed console URL, a Keycloak user
and the console log files named in `.omp/plans/m24-gate-runbook.md`). Never
put a credential, token or message text in a scenario file or a report —
record ids, timestamps and screenshot paths only.

Scenario files added for M24:

- `24-01-chat-and-history.md` — default Chat tab, streamed answer, folded tool
  activity, presence follows a turn, reload mid-turn, close/reopen history,
  both themes.
- `24-02-approvals.md` — inline permission approval (allow once), denial,
  turn cancellation.
- `24-03-sessions-history.md` — session list/switcher, reload and second
  browser, attribution, owner delete + title redaction, retention setting
  (real expiry DEFERRED to CI).

Run them at the gate after the egress preflight; every network-claiming step
is invalid if the preflight fails.
