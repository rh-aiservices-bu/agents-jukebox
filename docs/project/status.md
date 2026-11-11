# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-11. **M12 presence fixes #215 + #214 MERGED to `dev`**
(`4f0bf726`, PR #217, CI green) and LIVE-VALIDATED on the dev cluster
(2026-11-11, image `fix-215-tap-name-5837b90@sha256:dd41b941…`, report
`.omp/reports/live-check-215-214.md`): the tap lands with the literal
pane id (`…-%0.tap`, 1792 bytes from bootstrap, no manual pipe), the
collector answered claude's `OSC 7501;?` startup probe in-loop, and
presence projected `working` → `idle` over a driven turn. **#216 filed**
from the same leg: claude 2.1.303 emits **no** 7501 state frames even
with the probe answered — ccbox presence rides the manifest tier only
and `done`/`error` can never fire from the tap (S16's V2 answered
negatively for ccbox); #124 (MaaS `/v1/messages` 400) reproduced live.

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014. M10 shipped (PR #211). **M12 build
issues #201–#205 are CLOSED** (merged via #213). Remaining M12
legs: blocked-dialog live leg (unit-pinned), browser both-theme
passes, #205 glyph screenshots (browser session). **Next: M10.5
hardening (10 open issues) and M11 — Release 0.4.0** (plus #216, the
claude/7501 emission gap).

## What works (live-verified on the dev cluster, 2026-11-09/11)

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

- **#216 (claude 7501 emission)** — claude 2.1.303 emits no OSC 7501
  state frames even with the startup probe answered (verified live
  2026-11-11: tap grew 12 KiB across turns, one 7501 = the probe), so
  ccbox `done`/`error` can never fire from the tap; the manifest tier
  carries idle/working/blocked. Also claude's title glyphs (✻/✶) don't
  match the ccbox pack's braille working rule.
- **Remaining M12 legs**: blocked-dialog live leg (unit-pinned only),
  browser both-theme passes, #205 glyph screenshots, #124 claude leg
  (MaaS `/v1/messages` 400 reproduced live 2026-11-11).
- **PG integration suites** now PROVEN in CI (postgres:16,
  `presence-store.integration.test.ts` 11/11 passed in PR #213's run
  42680225838; backend 1497/0).
- **Browser legs**: both-theme passes for the presence label/banner/toasts
  and #205's glyph screenshots were not run (component tests pin wiring;
  visual fidelity unverified) — live-check or scratchpad leg.
- **M10 residuals carried**: browser passes for #90/#93 UI + M9 UI
  (HTTP halves verified); #150's revocation close codes unit-pinned
  only.
- **User**: decide the path for **#216** (probe-timing investigation vs
  manifest-pack extension vs ccbox-as-manifest-only) and the next
  milestone — M10.5 hardening (10 open issues), then M11 — Release
  0.4.0. The M12 browser legs (both-theme passes + glyph screenshots)
  ride the next browser session.

## Next steps

- **Next milestone**: M10.5 hardening (10 open issues), then M11 —
  Release 0.4.0. **#216** (claude/7501 emission) needs a decision first
  (see What does not work). The M12 browser legs (both-theme passes +
  glyph screenshots) ride the next browser session.
- **#122** (M8 genuine-failure criterion) — its fix follows the #152
  work; still the open M8 follow-up with live impact.
- Debt below; #143 (orphaned PVCs) stays sized-out.

## Known limitations / debt

- **M12**: NOTICE/licensing file placement for the ported Apache-2.0
  rule data (in-pack attribution ships; a top-level NOTICE is the
  wrap-up open question); manifest sweep latency (serial global tick,
  ~0.5 s per pane RPC — a fully capped agent costs ~15 s inside one
  tick); `agent-routes.integration.test.ts` has no presence assertion
  (coverage lives in the route unit block + the PG suite); ccbox
  `done`/`error` depends on #216.
- **M9 follow-ups**: #169 (`markConfigApplied` TOCTOU).
- **M8 follow-ups**: #122 (above), #143, #153/#160 (harness probes).
- **M7 follow-ups**: #99, #100, #101, #103, #105, #106, #107.
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under `.omp/worktrees/`)
  is unmerged and stays until the user decides; the M9/M10 worktrees
  stay until the user says otherwise.
