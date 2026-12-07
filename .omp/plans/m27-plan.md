# M27 — Everyone: execution plan (v2, after adversarial review)

Milestone 31 (issues #378, #379, #380, #381, #382, #383, #135).
Base: `dev` = `7dcc09c67` (2026-12-07). Branch: `milestone/m27-everyone`.
Stable step: **0.9.0** (D9). Goal: a non-developer creates the
data-analysis agent from its offering file, gives it a file, and gets a
report back, never seeing a terminal.

Specs are the `Spec (2026-12-03)` comments plus dated decision comments
(authoritative). Plan review: `.omp/reports/plan-m27-review.md`
(2026-12-07, 5 high / 6 medium — all folded in below).

## Audit of the 2026-12-03 specs against `dev` 2026-12-07

- M25/M26/M33 landed: `Agent.offering`, `POST /api/agents/from-offering`,
  idle stop, first tasks (migrations 033–035).
- `OFFERING_HARNESS_NAMES` already lists `hmbox` as unsupported — #378
  flips that.
- Migrations end at **035**; ADRs at **018**. Numbering is allocated per
  issue below and re-diffed before the milestone→dev PR.
- `apps/session-host/src/adapters/` has `adapter.ts` + `opencode.ts`;
  #378 adds `hermes.ts`.
- S18 verdict **dial-out** unblocks #379/#381.
- Spec line numbers are from `f7cbfc7`; blueprints resolve symbols.

## Pipelines and add-ons

| Issue | Item | Pipeline | Add-ons | Why |
|---|---|---|---|---|
| #378 | 27.1 Hermes harness | full | spike, security, boundary | New image + workflow + contract table, shared `Harness` union, catalog seed, credential profile, presence manifest, term shim, session-host adapter. |
| #379 | 27.2 Files | full | security, boundary | External input, FS writes, channel frames, authz matrix; changes `apps/session-host`. |
| #380 | 27.3 My agents home | full (was light) | security (config surface) | Extends the shared `AuthInfoResponse`, needs the recorded offering name/role (migration), touches `/api/auth/**` — hard triggers. |
| #381 | 27.4 Save points | full | security, boundary | Archives/git URL (external input), credentials, channel reuse, hmbox image. |
| #135 | 27.7 Username display | full | security, boundary | Auth/scoping, `users` lookup, enumeration resistance. |
| #382 | 27.5 Data-analysis offering | full | — | Offering document + validator test + final hmbox digest + live run. |
| #383 | 27.6 Docs, gate, 0.9.0 | full | — | Docs sweep, image rebuilds, live gate, release. |

## Waves (no two issues in a wave touch the same file)

**Wave 1 — #378 and #379 in parallel.**
- #378 Hermes harness (spike first). Owns: `Harness` union and every
  `Record<Harness, …>`; `deriveInferenceEnv` case (switch — not
  type-checked); presence `manifests/hmbox.json` (boot fails without it);
  term shim table (keyed by CLI); `images/hmbox/`; **`harness-images.yml`
  `fixed`/`all`/input choice/case/error**; **`contract-check.sh` harness
  table + requirement 15 (two images carry the session host)**;
  `images/README.md`; `AGENTS.md` invariant 5 wording; config catalog pin
  with a **real digest built from the issue branch before merge**
  (`config.test.ts` requires a digest for every key).
- #379 Files. Owns: session-channel file framing, session host
  `files.ts`, backend file routes + audit, chat Files panel, config/limits.
  Rebuilds the session-host image and pins it before merge (see chain).

**Wave 2 — #380 and #381 in parallel.**
- #380 My agents home. Owns `pages/Agents.tsx`, `AgentCard.tsx`, the
  Record Store address in `AuthInfoResponse` + `/api/auth/info` + chart +
  `deployment.md`, and the recorded offering **name/role** (extend
  `AgentOfferingRelease`/store; migration **037**). Create-from-offering
  action stays; the decision entry point is offered on the page.
- #381 Save points. Owns memory-dir field + git-init in `images/hmbox/`
  (with #378 landing the field/git-init contract, #381 the machinery:
  per-turn commit, list/revert/remote/export/import), session-host
  commands, backend routes, AgentPage section. Migrations **038**
  (catalog memory dir) and **039** (per-agent remote) if DB-backed.

**Wave 3 — #135.** Username lookup + display names; touches the Agents
list/header and AgentPage sharing (after #380/#381).

**Wave 4 — #382.** Data-analysis offering document + skills + validator
test, pinned to the **final** hmbox digest (after #378/#379/#381 image
rebuilds). Live end-to-end row.

**Wave 5 — #383.** Docs sweep, final console image, gate rows, release
PR/tag/back-merge.

## Shared groundwork

- `Harness` union + all per-harness tables — #378.
- Session-channel file framing + limits — #379; #381 reuses.
- `AuthInfoResponse` + config plumbing — #380.
- Offering validator / `from-offering` — already landed; #382 adds none.

## Numbering (claimed on the bus)

- Migration **036** — #378 (memory-dir catalog field / any harness
  schema; if code-only, unused).
- **037** — #380 (offering name/role provenance).
- **038**, **039** — #381 (memory catalog field, per-agent remote) as
  needed.
- ADR **019** only if admitted (#381's no-snapshot memory model).
- S24 for the #378 Hermes spike (S21 obsolete; S22/S23 lane A).

## Image chain (corrected)

`session-host.yml` → `images/ocbox/session-host.pin` (full
`quay.io/...` ref) → harness-images **ocbox and hmbox** (both carry the
session host; hmbox is a harness key like ocbox) → `DEFAULT_HARNESS_CATALOG`
pins in `apps/backend/src/config.ts` → console image. #379's session-host
change and #381's change each trigger this chain. `harness-images.yml`
must accept hmbox in its choice list, `fixed`/`all` plan and explicit
case before any build (part of #378). Digests come from run logs
("Digest:" / "Pinned ref"), never `curl -I`.

## Risks and external prerequisites

- **Owner/registry preflight**: the Quay repository
  `quay.io/rh-aiservices-bu/agents-jukebox-images/hmbox` and the robot
  account's Write on it do not exist yet — asked in the cockpit.
- **Owner-run Helm deploys** gate every live row. The ask is posted early;
  rows are OWED, never passed. The 0.9.0 tag and the `dev`→`main` merge
  are held until the gate scenario can run on a deployed image (D9).
- **Model binding**: `org-model-default` must exist as a shared-provider
  registry row for #382 (admin route, not a catalog PUT). Verify on
  `aj-dev` before Wave 4.
- **Hermes onboarding facts**: the spike (S24) confirms install, model
  wiring (config.yaml named custom provider with `key_env` vs plain
  `OPENAI_BASE_URL`), `HERMES_HOME` layout, ACP methods/approval options,
  and that the gateway/cron do not start. #378 gets a dated decision
  comment recording the answer before its blueprint.
- **#135 ambiguous username** (open question): assumption — an exact-match
  lookup with zero or >1 rows both answer 404 `user_not_found`, the UI
  says a unique account is needed and keeps accepting the identifier.
  Recorded in the notes; owner may override.
- **Live cluster** is on the M26 branch image, chart 0.7.0, namespace
  `aj-dev`, helm rev 32. One sandbox at a time, `b-` prefix, cluster lock,
  no unattended deletes.

## Open questions

None block code. One owner-ratification item (#135 ambiguous-name
behavior) has a recorded assumption.
