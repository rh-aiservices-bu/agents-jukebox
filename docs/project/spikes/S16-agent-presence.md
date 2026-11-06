# S16 — Agent presence evidence (OSC 7501 + screen manifests under tmux)

Status: **unrun** — added 2026-11-06 with the M12 plan
(`.omp/plans/m12-agent-presence-plan.md`); M12 item 12.1; gates items
12.2 (in-band tier), 12.3 (manifest tier), 12.5 (activity), 12.6
(terminal fonts). Requires a dev cluster with the current console image
(the same prerequisite as every live M9/M10 half) and one sandbox at a
time.

## Question

The console can present Herdr-style agent presence (idle / working /
blocked / done / error) only if the sandbox gives us per-agent state
evidence. Two evidence paths exist:

1. **In-band**: the harness reports its state via **OSC 7501** (the
   Program Status Protocol) on its pty. tmux (3.5a in the images)
   declines to render it (upstream tmux #5713 closed without support)
   and harnesses that probe first (claude, codex) disable emission when
   the probe goes unanswered. Herdr's answer is a dedicated runtime; ours
   would be a **tap**: `tmux pipe-pane` sees the raw pre-render stream
   and a collector extracts the reports out of band.
2. **Out-of-band (manifest)**: classify the harness's screen via the
   tmux surfaces the backend can already read — `#{pane_title}` (OSC
   0/2, where claude paints spinner glyphs) and `capture-pane -p`
   (rendered bottom-of-pane), with rules ported from Herdr's
   Apache-2.0 detection manifests.

Which of the two works on our images, with which harnesses, at what
gateway/pod cost, and what exactly do the harnesses emit?

1. **V1 (tap viability)**: on the sandbox image's tmux 3.5a, does
   `pipe-pane` deliver program-written OSC 7501 byte-for-byte to the tap
   command? Locally verified on tmux 3.8 (plan § Repro P1); 3.5a is the
   image's reality. Also: does `pipe-pane -o` (once-only start) survive
   the harness's full-screen redraws, and does the tap keep up under
   load (a fast streaming prompt)?
2. **V2 (probe answer + opt-out)**: with a collector answering
   `OSC 7501 ; ?` (the spec's detection reply) via `tmux send-keys -l`
   into the pane's pty, does **claude** (≥2.1.295 in the image) turn on
   emission and do reports arrive on the tap? Does **codex**? Does
   **omp** emit with its probe-free switch (`PI_PROGRAM_STATUS=1` or
   the documented equivalent — check `omp settings` /
   `terminal.programStatus`) without any probe answer?
3. **V3 (payload shape)**: per harness that emits — root record only or
   child records (`id=`), which keys populate (`kind`, `msg`, `progress`,
   `app`), and what the blocked state's `msg` actually contains for a
   permission prompt vs a question. (Known expectation from tmux #5713:
   codex sends only `state=…:app=codex` + `clear`.)
4. **V4 (manifest evidence)**: for each of the five harnesses
   (ccbox/claude, ocbox/opencode, qcbox/qwen, cxbox/codex, ompbox/omp):
   what does `display-message -p '#{pane_title}'` return in idle /
   working / blocked states (record the exact strings — claude's spinner
   glyphs, codex's title style, etc.), and does `capture-pane -p -S -25`
   give clean bottom-of-pane text to match Herdr's regions against?
   Capture fixtures for the manifest port (12.3).
5. **V5 (evidence budget)**: cost of the transport — one-shot
   `execStream` per report vs a persistent `execInteractive` tap per
   running agent vs a 5 s poll. Measure gateway RPCs, pod CPU during a
   working turn and while idle. Decide the default transport and
   cadence for 12.2/12.3.
6. **V6 (terminal look)**: Geist Mono + JetBrains Mono + SymbolsNerdFont
   woff2 fonts in xterm.js under our Vite build — ligature rendering
   (`@xterm/addon-ligatures`), box-drawing, powerline/nerd glyphs, both
   themes — versus the current default font stack. Screenshot evidence
   per state row; this decides 12.6's font package (and Q4).

## Assumption it gates

M12 items 12.2 (in-band status) and 12.3 (manifest fallback) assume the
tap or the screen surfaces give usable evidence on the image's tmux
3.5a. If V1 fails, 12.2 shrinks to the skip-probe-env contingency (plan
Q2) and 12.3 carries the tier; if V4's evidence is unusable, the
manifest tier is cut and 12.2 stands alone (qwen then shows no presence
until upstream qwen-code#13994 ships). 12.5/12.6 are not gated beyond
V5/V6 evidence quality.

## Method

- Fresh dev cluster (`infra/dev-install`), current console image; one
  sandbox at a time, harness order: **ccbox (omp) → ccbox (claude, if
  #124 permits) → cxbox (codex) → ocbox → qcbox**.
- On each running sandbox, via the console's own exec paths (service
  credential, `execStream`/`execInteractive`):
  1. Attach a tap: `tmux -L jukebox-<sb> pipe-pane -t <session> 'cat >>
     /tmp/s16-tap.bin'`; run a prompt that turns the harness working →
     blocked (permission prompt) → approve → done. Dump the tap:
     `od -c /tmp/s16-tap.bin | grep -A2 -B2 7501` plus a full byte copy
     into the findings dir (`.omp/reports/s16-evidence/`).
  2. Probe answer: in a second run, watch the tap for
     `OSC 7501 ; ?`, answer with
     `tmux -L jukebox-<sb> send-keys -l -t <pane> "$(printf
     '\033]7501;? : states=idle,working,done,blocked,error\033\\')"`
     within the harness's deadline; record whether emission starts
     (claude/codex) and what arrives.
  3. Probe-free check for omp: relaunch with `PI_PROGRAM_STATUS=1`
     (verify the exact env name from `omp` docs/settings first — the
     binary strings show `terminal.programStatus` config +
     `setProgramStatusEnabled`); record emission without any probe.
  4. For V4: in idle/working/blocked states per harness, capture
     `tmux -L jukebox-<sb> display-message -p '#{pane_title}'` and
     `tmux -L jukebox-<sb> capture-pane -p -S -25` into
     `.omp/reports/s16-evidence/<harness>-<state>.txt`.
  5. For V5: time a one-shot `execStream` round-trip during idle and
     during a working turn; measure pod CPU (`kubectl top pod`) with a
     5 s poll for 5 minutes; note gateway log volume.
- V6 runs in the frontend repo worktree, not on the cluster: add the
  font packages + addons locally, render the harness fixture screens in
  a scratch page, screenshot both themes.
- Re-verify plan § Repro P1/P2 first on the image's tmux (`tmux -V`)
  — the local 3.8 pre-verification does not substitute for the image.

## Success criteria

Per-verbatim verdicts: V1 yes/no (with byte evidence), V2 per-harness
emission on/off (with the exact switch used), V3 payload table per
harness, V4 evidence fixtures per harness×state, V5 chosen transport +
cadence with measured costs, V6 font verdict + screenshots. Any "no"
must name its fallback (plan § Risks R1–R2, Q2, Q5).

## Findings

Not run yet.
