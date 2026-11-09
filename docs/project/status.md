# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-09. **M12 — Agent presence: INTEGRATED, local-only.** All
five build issues (#201–#205) are implemented, reviewed, verified and
accepted on `milestone/m12-agent-presence` @ `18855407` (squashes:
`60ce6489` #201, `d325882f` docs fix, `228d9a9e` #205, `3e2004db` #203,
`a821e347` #202, `18855407` #204). **Nothing pushed; no PR; the deployed
console image `dev-f440a27` predates M12.** The branch is cut from `dev`
@ `50be1212` (M10's tip, PR #211).

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014. M10 shipped (PR #211 merged to `dev`, all #92 live
probes PASS, S12 closed verdict A, #110 closed). M12 (Agent presence —
planned outside the M6–M11 sequence, issues #200–#205) is the current
milestone: **build complete on the milestone branch, awaiting the user's
push/PR grant.** Issue #200 (spike S16) closed; #201–#205 stay OPEN until
the milestone PR merges.

## What works (per issue, on the milestone branch)

- **#201 12.2 — presence foundation**: the harness wrapper installs a
  per-pane tmux `pipe-pane` tap (`/tmp/jukebox-presence-<sb>-<pane>.tap`)
  BEFORE the CLI execs; the collector polls each tap by file offset (5 s
  default, `PRESENCE_POLL_MS`/`presence.pollMs`, 0 = off; one-shot exec
  per pane, 10 s deadline, 32-pane cap, ≤256 KiB read, backlog skip) and
  parses OSC 7501 frames (`root` records only; probe answered in-loop
  via `send-keys -l`). Migration `013` `agent_status` carries both tier
  column-pairs + `last_activity_at` + `seen_at`; the volatile window is
  3×poll read-time, `done`/`error` never age; presence rides the
  existing list/detail routes (no new route), three-state wire contract
  (absent / `null` / object). Lifetimes: a `clear` keeps the stamp and
  nulls the report time.
- **#202 12.3 — screen-manifest fallback**: when the OSC tier is stale
  AND no non-volatile `done`/`error` is projected (precedence-aware
  gate, #204 r3), one bounded exec captures every live pane's title +
  bottom 25 lines (1 KiB line cap) and classifies them against
  Herdr-derived per-harness rule packs (`agents/presence/manifests/`,
  Apache-2.0 attribution in-pack; five packs — ccbox 12 / cxbox 4 /
  qcbox 9 / ocbox 3 / ompbox 2 rules). Writes only
  `idle|working|blocked` (unknown logs the idle-fallback annotation and
  writes nothing); severity-max across panes; the tmux pod-name title
  fallback is presented to the packs as "no title" so a titleless shell
  pane never out-votes a harness pane; the tier ages at the volatile
  window and clears at session end; logs carry rule ids/counts, never
  screen text.
- **#203 12.4 — presence UI**: `AgentPresenceLabel` beside the pod-phase
  label (Working / Needs you / Done / Error / Idle; absent/null =
  neutral "—", stale = grey; "Done, unseen" marker from
  `lib/presenceSeen.ts`'s per-principal last-viewed map — client-side
  localStorage per Decision, throw-safe); a Terminal-tab presence banner
  on the agent page (blocked → warning with kind + harness msg as text
  children, error → danger); blocked/done toasts rate-limited 60 s per
  agent+state; the store runs `detectPresenceTransitions` on the same
  5 s poll.
- **#204 12.5 — activity stamps**: `lib/stateAge.ts` renders the state's
  age (`just now`/`Nm`/`Nh`) from `lastActivityAt` — the
  state-word-change stamp written CASE-guarded by BOTH tier writers on
  their own word (exact for the most recent change, a lower bound across
  a tier hand-off, never overstated); a `working` turn ≥ 5 min pulses
  via PF's token-driven `m-thinking` modifier (reduced-motion-safe);
  null on missing/invalid stamps, future stamps clamp. Fix r1 also
  imported `patternfly-addons.css` (the previously inert `pf-v6-u-*`
  utilities) and restored the harness chip.
- **#205 12.6 — terminal presentation**: the Herdr font stack in xterm
  (`'JetBrains Mono', 'Geist Mono', 'Symbols Nerd Font', monospace`;
  JetBrains primary — DECIDED 2026-11-06), self-hosted woff2 + OFL
  licences; xterm 6.0.0 measures at `open()` only, so the client awaits
  both metric faces via `document.fonts.load` then toggles `fontFamily`
  (a value-changing write re-measures) + re-fit; the pane's OSC 0/2
  title renders in the Terminal tab header while running (control chars
  stripped, sanitized, PF `Truncate maxCharsDisplayed` + `tabIndex={-1}`
  inside the aria-hidden span), resets on leave-running/id change. No
  ligatures (`@xterm/addon-ligatures` cannot read bundled woff2).

## What does not work / is not verified

- **Every live leg** — the deployed image predates M12:
  qwen's manifest tier on a real sandbox (its only presence source),
  claude title glyphs (#124-gated), the ompbox probe path, backend
  restart offset resume (a same-sandbox tmux-server restart replays ≤
  256 KiB of a surviving tap — accepted, bounded), and `#{window_created}`
  behavior on the image's tmux 3.7c (degrades to the same bounded
  replay). All gate the milestone live check.
- **PG integration suites** (`presence-store.integration.test.ts`, 11
  tests) skip in-container — CI's `postgres:16` job at PR time is the
  evidence.
- **Browser legs**: both-theme passes for the presence label/banner/toasts
  and #205's glyph screenshots were not run (component tests pin wiring;
  visual fidelity unverified) — live-check or scratchpad leg.
- **M10 residuals carried**: browser passes for #90/#93 UI + M9 UI
  (HTTP halves verified); #150's revocation close codes unit-pinned
  only.

## Next steps

- **User**: grant the push + PR for `milestone/m12-agent-presence` into
  `dev` (one draft PR per the profile; PG suites go green there), then
  the milestone live check on a deployed M12 image (launch ompbox →
  blocked → approve → done on the card; qwen manifest probe; restart
  resume; both-theme UI pass). Merge needs the user's OK per issue/PR
  rules.
- **#122** (M8 genuine-failure criterion) — its fix follows the #152
  work; still the open M8 follow-up with live impact.
- Debt below; #143 (orphaned PVCs) stays sized-out.

## Known limitations / debt

- **M12**: NOTICE/licensing file placement for the ported Apache-2.0
  rule data (in-pack attribution ships; a top-level NOTICE is the
  wrap-up open question); manifest sweep latency (serial global tick,
  ~0.5 s per pane RPC — a fully capped agent costs ~15 s inside one
  tick); `agent-routes.integration.test.ts` has no presence assertion
  (coverage lives in the route unit block + the PG suite).
- **M9 follow-ups**: #169 (`markConfigApplied` TOCTOU).
- **M8 follow-ups**: #122 (above), #143, #153/#160 (harness probes).
- **M7 follow-ups**: #99, #100, #101, #103, #105, #106, #107.
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under `.omp/worktrees/`)
  is unmerged and stays until the user decides; the M9/M10 worktrees
  stay until the user says otherwise.
