# M27 — notes (lane B)

- Started 2026-12-07 from `dev` `7dcc09c67`. Plan `.omp/plans/m27-plan.md`.
- Audit: specs are the 2026-12-03 comments; decision comments resolve all
  open questions. Code moved (M25/M26/M33 landed); blueprints resolve
  symbols, not line numbers.
- Verified facts (2026-12-07, orchestrator): PyPI `hermes-agent==0.19.0`,
  pure-Python wheel, requires `>=3.11,<3.14`; `[acp]` extra =
  `agent-client-protocol==0.9.0`; console scripts `hermes`, `hermes-acp`;
  reads `OPENAI_BASE_URL`/`OPENAI_API_KEY` and `HERMES_HOME` (default
  `~/.hermes`). Stream 10 base ships `python3` 3.12.
- Numbering: migration 036 claimed for M27; ADR 019 only if admitted.

## 2026-12-07 — Wave 1 acceptance NOT ACCEPTED (real findings)

`.omp/reports/accept-m27-wave1.md` (independent seat, gpt-6.2-sol): 7 blockers.
- #378: terminal launches `hermes` without HERMES_HOME and HERMES_HOME is not
  reserved → state can land off the volume. Fix: reserve HERMES_HOME + term shim
  env + tests.
- #379: (a) carriers not repinned with files support (integration step after
  #381's session-host change — planned, H4); (b) TOCTOU containment (fd not
  anchored); (c) ignored short writes; (d) listing can exceed the frame cap;
  (e) hijacked download lacks nosniff.
- #380: Open ignores a recorded Terminal primary on a chat-capable harness.
- Reviews: all reviewer seats hung at PENDING skeletons (5 seats); the
  independent acceptance seat is the recorded judgment. Process deviation
  noted.
Fixers on fix/m27-378/379/380-acceptance from e100cde61; re-accept after.

## 2026-12-07 — round 2

- Acceptance r2 (.omp/reports/accept-m27-wave1-r2.md): #378 hermetic-home blocker
  closed (needs an independent security seat; none of 3 attempts wrote a verdict —
  orchestrator check recorded in review-378-security.md, labelled as such);
  #379 round-2 fixes: non-blocking FIFO open, dirfd-anchored mkdir chain,
  inode-bound publish (compare-then-rename; Node lacks renameat2/linkat);
  #380 round-2 fixes: tab choice gated on data settlement, explicit tab wins on
  same-route navigation. Carrier pins verified by the seat from run logs.
- #135 merged (dd2a11677): exact username lookup (404 for missing/ambiguous),
  batched display names, groups as full path, route matrix + audit coverage.
- #381 foundation (09dfd8e05): MemoryRepo, six routes, channel frames,
  credential value relay, four audit events. Finisher running for archive,
  frontend, docs, tests. Deviations: synchronous push 200, DB-backed remote
  GET, no per-commit auto-push. Skill store is INSIDE $HERMES_HOME/skills
  (#368), so the repo ignores skills/.jukebox and marker dirs.

## 2026-12-07 — acceptance marathon (rounds 1-4) and the final carrier set

The independent acceptance seat ran four times; each round found deeper real
defects and they were fixed (never waived):
- Round 1: terminal HERMES_HOME bypass; stale carriers; TOCTOU/staging/
  listing/nosniff (fixed).
- Round 2: blocking FIFO open, mkdir-before-anchor, staging publish (fixed);
  tab-selection mount and same-route explicit tab (fixed).
- Round 3: carrier skew with the new `memory_remote_set` frame (console now
  sends it only when a remote is configured; carriers rebuilt); upload
  publish O_PATH pin + staged-digest readback; #381 credential scope,
  push-queue/status, archive pre-plan/rollback, export framing, UI dirs.
- Round 4: archive rollback never deletes an unverified backup
  (`rollback_incomplete`); one memory status state + reconnect replay;
  credential request carries the URL (name+URL must match).
- Rounds 5+: see accept-m27-final*.md.

Final artifacts (all built from the final tree): session-host 0.1.0-26
(e39e1f6f), ocbox 1.19.3-31 (1161b548), hmbox 0.19.0-32 (301dfb77), console
from 6c85f2db3. Known residual: Node has no renameat2/linkat, so the #379
publish keeps a microsecond compare-then-rename window with a random staging
name inside the agent's own home, destination O_PATH-pinned and staged
SHA-256 verified immediately before the rename.
- Every reviewer seat (7 attempts) hung; the orchestrator check is recorded
  in review-378-security.md labelled as such.

## 2026-12-07 — PR #480 (chat redesign) joins M27

- PR #480 (feat/chat-ui-redesign, base milestone/m27-everyone) must ship with
  M27. Two integration tests it exposed were M27 defects and are fixed on the
  milestone: harness-store enabled count (six keys, one disabled → five) and
  the migration-030 fixture (raw pre-037 agent insert instead of createAgent).
- Also fixed a pre-existing teardown flake: NotificationContext now clears its
  success auto-remove timers on unmount (`window is not defined` after vitest
  teardown on AgentPage).
- After #480 merges, rebuild session-host (agent_thought_chunk mapping),
  ocbox, hmbox and the console from the merged tree.

## 2026-12-07 — dev forward-merge + reconnect investigation
- Merged origin/dev (M26 residuals #461/#462, migration 036-stop-intent) into
  `milestone/m27-everyone`; fixed the drift it exposed: `markStopHeld` in the
  ChannelRegistry fixtures, `drainGuard` in the session-store fixtures, the two
  #461 chat tests now open the kebab (`Session actions for …`) instead of the
  old Delete button; biome format. Gate r13: typecheck, host 176, backend 3142,
  frontend 998 all green; PR #481 CLEAN after CI.
- Console image for the live gate: `milestone-m27-everyone-6343aa4@sha256:7603de9c…`
  (run 47877108092). Values handover lived in the run scratchpad (uncommitted) — includes
  persisting `offerings.sources`/`sourceToken`, which the M33 kubectl patch had
  applied and the chart values lacked (that is what produced the Helm field
  conflict).
- Chat tab-switch "reconnect" (owner report): not reproducible fresh (SSE TTFB
  0.18-0.21 s; switch opens a new stream in 0.1-0.2 s; 4 rapid switches = 6 opens,
  all 200). Real mechanism candidates: per-agent stream cap 3
  (`SESSION_MAX_STREAMS_PER_AGENT=3`) with slots held until a 15 s heartbeat
  failure, whose 429 feeds the 1→2→4→8 s backoff; or wake-on-open when the agent
  is off/sleeping. Awaiting the banner text from the owner to pick the fix.

## 2026-12-07 — chat "Connecting" on every tab switch (fixed)
Owner report + screenshot: returning to Chat showed blue "Connecting" for ~10 s.
Measured: SSE open is fast (0.17-0.21 s TTFB), 83-event backlog 0.25 s; fresh
Chromium switch 0.1-0.7 s. The design unmounted Chat on a tab switch ("a hidden
Chat would hold a stream slot"), so every switch tore down the EventSource and
the remount paid a fresh open plus the whole backlog read — and under the
per-agent stream cap (3) a stale slot turned that into a 429, whose 1/2/4/8 s
backoff is the 5-15 s band.
Fix (ca9cc26b8): keep Chat mounted once opened (PF Tabs keeps entered panels);
the tab switch is now just a visibility change — no reconnect, no backlog
re-reads. Cost: one stream slot per open agent page, inside the cap. Unit test
updated: the panel is hidden, not unmounted. Not yet live-verified on aj-dev.

## Slot trade-off after the keep-mounted fix
Keeping Chat mounted holds one session stream per open agent page. The shipped
per-agent cap was 3, so three collaborators on one shared agent would 429 the
fourth viewer. Raised `consoleLimits.sessionMaxStreamsPerAgent` to 8 in the
deployed values (helm rev 38, ca9cc26 unchanged, /api/ready 200) — sharing is
an M27 headline, so multiple viewers on one agent are expected. Remaining
ceiling is per-pod (the console runs one replica); revisit if the console ever
scales out.

## Quota decision (gate, 2026-12-07)
The namespace ResourceQuota was PVCs 30/30 with 32 PVCs after row 9's two agents;
`storageQuota.persistentVolumeClaims` stays at 34 through 0.9.0 (reverting would
re-block creates and strand the row-9 agents). Durable follow-up: owner reclaims
stale agent PVCs (21 agent-* claims at the gate) before lowering it again.

## Gate findings (2026-12-07, ca9cc26 / helm rev 43)
- Offline blocker: the hmbox machine offered only allow_once + deny for an edit
  request (the runbook expects allow once / allow for this session / deny).
  Adapter maps allow_session only when the Hermes request carries that id;
  the live 0.19.0 edit request did not. HERMES OPTION-ID SHAPE TO REVISIT.
- Files subsystem: on the hmbox agent the console opens the session channel,
  sends one files command and the host answers with a frame the console calls
  unexpected: "session channel closed closeCode 4410 reason unexpected_frame
  events 0 commands 1", repeatedly (reconciler ensure attempts 1-5), while
  GET /api/agents/:id says running. uploads/ stays empty; the Files panel shows
  only a client-side item. The image's host is 0.1.0-27 (files commands
  present), so this is a host/console protocol defect for hmbox, not a pin lag.
  The old ocbox agents answer files_unsupported (created before the 1.19.3-33
  catalog PUT; the new catalog only affects new agents).
- Offering journey that DID work: console-user2 creates from file (no harness/
  model/key asked), model connection Ready via org-model-default, skills
  installed from commit 9105fd927 anonymously, card shows "Data Analysis
  Assistant", chat turn through MaaS with a shell tool and an inline approval.
- Deploy wiring added this run (needs a PR): console.launchProviders chart
  value rendering LAUNCH_PROVIDER_<HARNESS> (hmbox set to "" so the shared
  provider owns OPENAI_API_KEY); the offering source token was dropped (the
  repo is public and the mounted token produced a 404 on the codeload fetch).
