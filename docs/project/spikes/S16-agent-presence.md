# S16 — Agent presence evidence (OSC 7501 + screen manifests under tmux)

Status: **unrun** — added 2026-11-06 with the M12 plan (rev 2/3,
`.omp/plans/m12-agent-presence-plan.md`); M12 item 12.1; gates items 12.2
(in-band tier: needs V0–V3, V5), 12.3 (manifest tier: needs V4), 12.5
(V5), 12.6 (V6). Requires a dev cluster with the current console image
(the same prerequisite as every live M9/M10 half) and one sandbox at a
time.

## Question

The console can present Herdr-style agent presence (idle / working /
blocked / done / error) only if the sandbox gives us per-agent state
evidence. Two evidence paths exist:

1. **In-band**: the harness reports its state via **OSC 7501** (the
   Program Status Protocol) on its pty. tmux (3.7c in the images —
   `lessons.md:176`; re-verify with `tmux -V` first) does not render it
   (upstream tmux #5713 closed without support) and harnesses that probe
   first (claude, codex) disable emission when the probe goes unanswered.
   Our answer is a **tap**: `tmux pipe-pane` sees the raw pre-render
   stream, and a collector extracts the reports out of band.
2. **Out-of-band (manifest)**: classify the harness's screen via the
   tmux surfaces the backend can already read — `#{pane_title}` (OSC
   0/2, where claude paints spinner glyphs) and `capture-pane -p`
   (rendered bottom-of-pane), with rules ported from Herdr's
   Apache-2.0 detection manifests.

Which of the two works on our images, with which harnesses, at what
gateway/pod cost, and what exactly do the harnesses emit?

Verdicts (each names the M12 item it gates):

1. **V0 — ordering (gates 12.2's tap design).** The tap must be
   installed *from inside the pane, before the CLI runs* (the plan's H2
   fix): a backend-installed `pipe-pane` after `new-session` starts too
   late — the harness's startup probe has already been dropped by tmux
   and gone unanswered. Procedure: edit the wrapper flow so
   `tmux pipe-pane -t "$TMUX_PANE" …` runs before the harness exec
   (`$TMUX_PANE` is set for pane children), then verify a probing
   harness (claude or codex) actually sends `OSC 7501 ; ?` and that the
   tap sees it. Record the exact wrapper snippet that worked.
2. **V1 — tap viability (gates 12.2).** On the image's tmux (record
   `tmux -V`; expected 3.7c), does `pipe-pane` deliver program-written
   OSC 7501 byte-for-byte to the tap command? Does `pipe-pane -o`
   survive full-screen redraws and a fast streaming prompt? Does the
   tap keep up (no lost frames) under load?
3. **V2 — probe answer + probe-free (gates 12.2).** With a collector
   answering `OSC 7501 ; ?` (the spec's detection reply:
   `OSC 7501 ; ? : states=idle,working,done,blocked,error :
   kinds=permission,question,auth ST`) via `tmux send-keys -l -t
   "$TMUX_PANE"` **within the harness's deadline**, does **claude**
   (≥2.1.295 in the image) turn on emission? Does **codex**? Does
   **omp** emit with its probe-free switch (`PI_PROGRAM_STATUS=1` or
   the documented equivalent — check `omp settings` /
   `terminal.programStatus`) without any probe answer?
4. **V3 — payload shape (gates 12.2's store).** Per emitting harness —
   root record only or child records (`id=`), which keys populate
   (`kind`, `msg`, `progress`, `app`), and what the blocked state's
   `msg` contains for a permission prompt vs a question. Also: does a
   long working turn **re-emit** `working` periodically or emit once?
   (Known expectation from tmux #5713: codex sends only
   `state=…:app=codex` + `clear`.)
5. **V4 — manifest evidence (gates 12.3).** For each of the five
   harnesses (ompbox/omp, cxbox/codex, ocbox/opencode, qcbox/qwen,
   ccbox/claude — claude gated by #124): the exact
   `display-message -p '#{pane_title}'` strings in idle / working /
   blocked, and a clean `capture-pane -p -S -25` bottom slice —
   fixtures for the ported rules. Plus: does the sandbox's `bash` emit
   **OSC 133 `A`** at the prompt (no shell integration is installed
   today — `bootstrap.ts:145` is a plain wrapper)? If not, the
   spec's "working/blocked die at prompt" lifetime has no signal and
   12.2 relies on process-exit/reset only.
6. **V5 — transport budget (gates 12.2/12.3 cadence; Q5).** Compare the
   three transports against plan § 12.2's design (tap → bounded
   `/tmp` file → backend byte-offset poll):
   (a) **file-offset poll** — one-shot `execStream` per poll running
   `tail -c +<offset>` on the per-pane tap file;
   (b) **persistent `execStream` tail** of the tap file;
   (c) **persistent `execInteractive`** held per running agent.
   Measure, per candidate: exec **RPC count and p95 latency** from the
   gateway/backend logs; **in-pod CPU** from `/proc/stat` deltas
   sampled inside the sandbox at 5 s (NOT `kubectl top pod` — too
   coarse to attribute a 5 s poll); **tap file growth** bytes/minute
   per state (idle vs working). Verdict: default transport + cadence
   for 12.2/12.3.
7. **V6 — terminal look (gates 12.6; Q4).** Geist Mono and JetBrains
   Mono + SymbolsNerdFont woff2 in xterm.js under our Vite build —
   box-drawing, powerline/nerd glyphs, both themes. **Ligatures: none —
   xterm.js renders none without the Node-only addon; the limitation is
   recorded, nothing to measure.** Screenshot evidence per state row.
   (User runs `pnpm install` in the frontend worktree — profile
   *Layout*; woff2 converted from herdr-app `assets/fonts/` TTFs:
   `GeistMono-Variable.ttf`, `JetBrainsMono-Variable.ttf`,
   `SymbolsNerdFont-Regular.ttf`, OFL texts committed alongside.)

Also record (**feeds 12.2's acceptance**):

- **Restart/resume**: kill and restart the console backend while the
  sandbox keeps running — the tmux server and tap file survive, the
  backend does not. What resumes correctly: stored byte offset vs DB
  row? Does the offset need reset-on-shrink handling?
- **Second window/pane**: open a second tmux window (C-b c —
  `harnessNewWindowCommand` flow) and a split; does a per-pane tap
  cover both? Does `capture-pane`/`display-message` read only the
  active pane?
- **Attach resize**: does a second `execInteractive` attach (a second
  console client) resize the pane (`window-size` default `latest`),
  shrinking the first user's terminal?

## Assumption it gates

M12 items 12.2 (in-band status) and 12.3 (manifest fallback) assume the
tap or the screen surfaces give usable evidence on the image's tmux.
If V1 fails, 12.2 shrinks to the skip-probe-env contingency (plan Q2)
and 12.3 carries the tier; if V4's evidence is unusable, the manifest
tier is cut and 12.2 stands alone (qwen then shows no presence until
upstream qwen-code#13994 ships). 12.5/12.6 are not gated beyond V5/V6
evidence quality.

## Method

- Fresh dev cluster (`infra/dev-install`), current console image; one
  sandbox at a time, harness order: **ompbox (omp) → cxbox (codex) →
  ocbox (opencode) → qcbox (qwen) → ccbox (claude, gated by #124)** —
  omp first because its probe-free switch is the most likely in-band
  success; claude last (the #124-blocked leg).
- First, on the image: `tmux -V` (expected 3.7c per `lessons.md:176`)
  and re-run plan § Repro P1/P2 inside a real sandbox.
- Per sandbox, via the console's own exec paths (service credential,
  `execStream`/`execInteractive`):
  1. **Install the tap from inside the pane before the CLI runs**
     (V0): stop the sandbox, adjust the launch so the wrapper runs
     `tmux pipe-pane -t "$TMUX_PANE" 'cat >> /tmp/s16-tap-<pane>.bin'`
     before exec'ing the harness (scratch edit of the wrapper command
     through the launch env is enough — no image change), then launch.
     If the launch path cannot be adjusted, fall back to a
     `default-command` wrapper via tmux's own config, and record what
     worked.
  2. Run a prompt that turns the harness working → blocked (permission
     prompt) → approve → done. Dump the tap:
     `od -c /tmp/s16-tap-*.bin | grep -A2 -B2 7501` plus a full byte
     copy into `.omp/reports/s16-evidence/`.
  3. Probe answer (V2): in a second run, watch the tap for
     `OSC 7501 ; ?`, answer via `tmux send-keys -l -t "$TMUX_PANE"`
     within the harness's deadline; record whether emission starts
     (claude/codex) and what arrives.
  4. Probe-free (V2): relaunch omp with `PI_PROGRAM_STATUS=1` (verify
     the exact env name from `omp` docs/settings first); record
     emission without any probe.
  5. V4: in idle/working/blocked states per harness, capture
     `display-message -p '#{pane_title}'` and
     `capture-pane -p -S -25` into
     `.omp/reports/s16-evidence/<harness>-<state>.txt`.
  6. V5: per transport candidate, the measurements in the verdict
     definition (RPC count/p95 from logs, `/proc/stat` deltas in-pod,
     tap growth bytes/min).
  7. Restart the backend mid-session; open a second window; attach a
     second client — record the three resume/coverage/resize
     observations.
- V6 runs in the frontend repo worktree, not on the cluster: add the
  font files locally, render the harness fixture screens in a scratch
  page, screenshot both themes. The user runs `pnpm install`; the
  container verifies rendering headless (`/usr/bin/chromium-browser`
  over CDP).

## Success criteria

Per-verbatim verdicts: V0 the working in-pane install snippet + probe
seen; V1 yes/no with byte evidence on the image's tmux; V2 per-harness
emission on/off with the exact switch used; V3 payload table per
harness (including re-emit behavior); V4 evidence fixtures per
harness×state + the OSC 133 `A` answer; V5 chosen transport + cadence
with RPC/CPU/tap-growth numbers; V6 font verdict + screenshots;
plus the restart/second-window/resize observations. Any "no" must name
its fallback (plan § Risks R1–R2, Q2, Q5).

## Findings

Not run yet.
