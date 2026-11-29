# ADR-009 — Launch-flow gateway contract: raw createSandbox, S6 overlay-only spec, deterministic requestId, stateless launch

> **Amended by #83 (2026-10-26).** The launch and clone flows, the `<harness>-<repo>` naming, the `/api/sandboxes*` route names and the `repos-clone` template are gone from the code (M8 item 8.7); §1-§3 and those route names below are historical. The requestId and replay rules below are carried on only by `agents/runtime.ts` and `gateway/client.ts`. Replay-state facts folded in from the superseded ADR-008 (live-verified 2026-10-12, relied on by the bump-once logic, `isReplayBumpTrigger` in `gateway/client.ts`):
>
> - `request_id` replay covers a **lost response** only.
> - A consumed id retried with a different payload fails `REQUEST_ID_PAYLOAD_MISMATCH` (`failed_precondition`).
> - A request re-issued past the gateway's replay record fails with "the original scope, protected payload, or result is no longer replayable; this request was not executed again".
> - Real gateway failures surface as connect-es `ConnectError` with a **numeric** code; without the `fromConnect` rethrow (`gateway/client.ts`) the string-code classification silently turns every rejection into a 500.
>
> **Amended by [ADR-010](ADR-010-agent-entity-and-storage.md) (2026-10-22).** Launch is no longer stateless: the sandbox is an agent's runtime (`agent-<id>`), created from the inline spec (not `createFromTemplate`), with the requestId derived from (workspace, agent id, generation). Unchanged and still binding: deterministic requestIds, the at-most-once replay states, the bump-once retry (#60–#62), stop/start/delete semantics (§4), refresh-before-POST freshness. The `<harness>-<repo>` naming and label contract in §1–§3 is retired.
>
> **Amended by #69 (2026-10-22).** The launch body no longer accepts a
> `command` field — the harness starts in the term bootstrap, not as the
> sandbox's main process (ADR-004). A body carrying a `command` key at
> all (including `null` or `[]`) gets 400 `invalid_command`. §1's
> `command` bullet and §2's hash formula below are superseded by this
> note; every launch requestId changed once at the #69 deploy.
>
> **Amended by #80 (2026-10-23): per-transition requestId discriminator.**
> §2's deterministic-id-per-(workspace, sandboxName) formula is not
> enough for agent start/stop: the gateway's replay layer
> (`crates/openshell-server/src/grpc/mutation_replay.rs`) replays a
> **recorded success** for 24 h without re-running the RPC
> (`SUCCESS_TTL_MS`, `:40`, `:265-317`); a requestId keyed only on
> (workspace, agent id, generation) would silently no-op the *second*
> stop (or start) of the same generation within that window, because it
> replays the first one's success instead of acting again. Agent
> runtime requestIds (`agentRequestId` in `agents/runtime.ts`) therefore
> add a **per-transition discriminator** taken from the sandbox state
> observed just before the call (its `resourceVersion`/phase for
> stop/start, since those always act on an existing sandbox) — a fresh
> discriminator each time the same generation is stopped or started
> again, so repeated transitions are each admitted instead of replayed
> stale. Also carried over from F2: a different workspace or target
> fails `REQUEST_REPLAY_UNAVAILABLE` (`:305-309`); an admitted-but-not-
> succeeded id fails `REQUEST_OUTCOME_UNCERTAIN` (`:566-571`) — this is
> the **stale-replay guard**: on create, if `getSandbox` right after a
> success returns `not_found` (the success was itself a stale replay of
> a since-deleted sandbox), the runtime retries exactly once with a
> fresh random requestId rather than trusting the replayed 202. Each
> caller is additionally capped at **1000 admissions per rolling 24 h**
> (`MAX_ADMISSIONS_PER_CALLER`, `:42`, `:326-345`) — every requestId-
> carrying create, start or stop spends one; tracked in
> `docs/project/lessons.md` as a scale risk, not fixed here. The legacy
> `deterministicStopRequestId`/`deterministicStartRequestId` (keyed by
> workspace and name only, §4 below) carry the same latent defect; left
> as-is because those routes are admin-only or retired by #80, not
> reused for agents.
>
> **Amended by #80 round-1 fix (2026-10-23): `REQUEST_OUTCOME_UNCERTAIN`
> joins the bump-once trigger.** The paragraph above left an admitted-
> but-not-succeeded id (`REQUEST_OUTCOME_UNCERTAIN`) mapped straight to
> 409 `agent_busy`, on the reasoning that it is a transient in-flight
> state. It is not: the gateway's replay layer never expires an
> unresolved admission (there is no "pending" TTL, only the 24 h
> `SUCCESS_TTL_MS` for a *resolved* one), so a requestId that lands in
> this state would 409 forever — the caller can never get past it by
> retrying the same call. `isReplayBumpTrigger` (`gateway/client.ts`)
> now treats `REQUEST_OUTCOME_UNCERTAIN` the same as the two
> replay-poisoned rpc messages: `createAgentSandbox`, `startSandbox`
> and `stopSandbox` each retry once with a fresh `randomUUID()`
> requestId before giving up. This is safe for the same reason the
> existing bumps are: create is guarded by `already_exists` plus the
> stale-replay/label checks above, and start/stop are idempotent by
> observed state, so a bumped retry can only converge, never diverge.
> The bump stays capped at one; a second uncertain outcome on the
> bumped attempt is rethrown as-is (classified normally, not masked).
>
> **Amended by #144 (2026-11-28): the facade no longer derives stop/start
> requestIds.** `GatewayClient.stopSandbox` / `startSandbox` require the
> caller's `requestId` (`gateway/client.ts`): every stop/start carries a
> per-transition identity from `agentRequestId` (§2's UUIDv5 recipe,
> `agents/runtime.ts`), so a same-generation re-stop/re-start gets a fresh
> id from the observed `resourceVersion`. The
> `deterministicStopRequestId` / `deterministicStartRequestId` helpers are
> deleted, and with them the "left as-is" clause of the #80 amendment
> above; §4's stop/start bullets and the References line naming
> `deterministicStartRequestId` are historical. The gateway contract is
> unchanged: both RPCs still require a `requestId`, and a successful id is
> replayed for the replay window (`mutation_replay_window_seconds`,
> upstream-documented default `86400`, not re-verified on the live 0.1.10
> gateway) without re-executing — exactly why a name-derived id
> could no-op a second stop/start.
>
> **Amended by #145 (2026-11-28): the admission ceiling is configurable.**
> The `MAX_ADMISSIONS_PER_CALLER` ceiling in the #80 amendment above is
> 0.1.5 source and is superseded: since OpenShell 0.1.9 the gateway takes
> it from `[openshell.gateway] mutation_admission_limit_per_caller`
> (upstream-documented default `1000`, range `1..=1_000_000`; an
> out-of-range value is clamped
> at startup rather than rejected). It counts durable mutation admission
> **rows per caller across every replica sharing the gateway database**,
> not per process, and replicas must use the same value. The console
> authenticates to the gateway as ONE service principal (mTLS), so that
> single bucket is shared by every user's create/start/stop;
> `infra/dev-install` sets `10_000` (#145), pinned by the offline
> `gateway-admission-limit.test.sh` and read back per `deployment.md`
> § Gateway admission limit. The never-expire property stands: only a
> resolved success ages out (after `mutation_replay_window_seconds`,
> upstream-documented default `86400`), so an unresolved admission keeps
> spending a slot
> until it is reconciled — the higher value buys headroom, it does not
> fix that.

Status: decided + live-verified (D7 stop leg, 2026-10-14 — direct-facade
launch → panel `provisioning` → `ready` → stop 202 → `stopped` < 5 s;
at-most-once replay 202, no error)

## Context

M2 #25 delivered the console's launch flow (`POST /api/sandboxes/launch`
and `GET /api/sandboxes/:name/status`): a launched worker is the product
path — the clone flow (ADR-008) is its one-shot sibling. The launch
composes through the same structural GatewayClient seam, but the M2
build and validation run surfaced contract facts distinct from the clone
contract: the raw-path spec shape, the requestId domain, the stateless
lifecycle, and the D7 stop behavior nothing in the spikes proved.

## Decision

1. **Raw `createSandbox` with the S6 overlay-only spec.** The launch
   path uses `workloadTemplate` exclusively (`launch.ts` — template +
   inline workload fields are mutually exclusive; the gateway
   hard-rejects `spec.environment` and other workload fields when a
   template is set, ADR-006). The per-create overlay is exactly
   `{providers, command, tty, restartPolicy, policy}`:
   - `tty: true` is fixed server-side (ADR-004) — the body exposes no
     tty toggle.
   - `restartPolicy` is the raw-path **numeric enum** (`NEVER`) — the
     raw `SandboxRestartPolicy` wire type, not the curated string.
   - `policy` is the per-sandbox filesystem policy (#26), composed by
     the route via `composePolicy` inside the create try — a
     composition throw is a non-SDK error mapping to the sanitized 500
     `internal` arm.
   - `providers` is the per-harness inference provider **by reference**
     (names only, composed from `config.providers`, #38) — invariant 3
     by construction; the body field is a full-replacement override.
   - `command` is always empty — superseded by the #69 amendment above:
     the body no longer accepts a `command` field, and the gateway
     login shell + TTY is the worker's main process; the harness CLI
     starts in the term bootstrap instead.
2. **Deterministic launch requestId**: sha256 over
   `<workspace>\n<sandboxName>\n<harness>\n<repo>`, UUIDv5-formatted —
   superseded by the #69 amendment above (the formula dropped
   `\n<JSON.stringify(command)>`; every launch requestId changed once
   at that deploy). Providers are deliberately NOT hashed: a per-deploy
   provider rotation (`LAUNCH_PROVIDER_<HARNESS>`) must not fork replay
   identities inside the 24 h window.
3. **Stateless launch.** No in-memory registry — the
   `agents-jukebox.io/launch` label (value = `<harness>-<repo>`) is the
   discovery surface for the lifecycle list (#28). At-most-once
   admission rides the requestId alone; a same-named live sandbox is
   the common collision and 409s `launch_exists` first.
4. **Launched workers are NOT one-shot.** No terminal-phase cleanup —
   a worker stays `ready` until the lifecycle panel stops/deletes it
   (#28; D7: `stopped` is terminal — AMENDED 2026-10-21, #64: `stopped`
   is RESUMABLE via the gateway's `startSandbox` RPC; the console
   surfaces a Start control on stopped rows, and delete remains the
   recovery/cleanup path).
   The D7 stop endpoint uses the raw `stopSandbox` RPC with its own
   deterministic `deterministicStopRequestId` (UUIDv5 over
   `<workspace>\n<name>` — a stop has no clone url; a sentinel would
   corrupt the payload domain), live-verified 2026-10-14. The #64 start
   endpoint uses the raw `startSandbox` RPC with its own deterministic
   `deterministicStartRequestId` (UUIDv5 over
   `<workspace>\nstart-<name>` — a separate payload domain from the
   stop id), live-verified 2026-10-21.
5. **Error mapping at the route** (extends ADR-008's table):
   `already_exists`→409 `launch_exists`, `invalid_config`→500
   `internal` (sanitized — our own composition is wrong), other
   SDK-error codes→502 with the code verbatim + a best-effort
   `deleteAndWait` cleanup (no id guard — create never returns a
   sandbox id; the facade's `allowMissing` covers a create that never
   admitted), non-SDK exceptions→500 `internal` with the full detail
   in the server log only (CWE-209: the text can embed gateway URLs).
   The status route normalizes a name no launch could have produced
   (`<harness>-<repo>` parse + `HARNESS_NAMES` + `NAME_PATTERN`) to 404.

## Why

- The curated `createFromTemplate` has no `requestId` (S6; SDK
  `SandboxFromTemplateSpec`) — at-most-once admission needs the raw
  path, same as the clone flow (ADR-008 decision 2).
- Real gateway failures surface as connect-es `ConnectError` with
  numeric codes; the `fromConnect` facade (ADR-008 decision 3) is what
  makes the string-code error table live.
- A registry would reintroduce the pull-driven-cleanup residual the
  clone flow carries (ADR-008 consequences; #31 bounds it there) for
  no benefit: the label query is the source of truth, and launch has
  no artifact phase to track.

## Consequences

- Re-launching the same `(harness, repo)` inside the gateway's 24 h
  replay window after the sandbox is deleted replays the stale 202 —
  M2-accepted documented edge (`already_exists` 409 fires first in the
  normal flow). Rotating the provider does not fork the identity. The
  #69 amendment removed the `command` field, so there is no longer a
  manual "change the command" fork — the bump-once retry (#60, below)
  is the only recovery for a poisoned identity.
- Launched workers hold cluster resources until stopped — the lifecycle
  panel is the operator surface; the orphan-sandbox sweeper (#31)
  covers clone-labeled sandboxes only, not launch-labeled ones.
- The launch contract rides the template set: the five harness
  templates must exist before the first real launch
  (`seedHarnessTemplates`, one-time cluster fixtures — no template
  Update RPC, delete + re-create per ADR-006). **Superseded by #80**:
  the templates and `seedHarnessTemplates` are removed (ADR-014
  amended); agent sandboxes are created from the inline spec only
  (ADR-010 #80 amendment, D7).

## Addendum (2026-10-21, live-validated): replay-conflict recovery

The M3 fresh-cluster session documented three replay-conflict states as
a candidate; all three were re-observed live in the wave-3 validation
and the recovery path is now proven. A re-launch of a stopped worker
pair 502s `[rpc] request is admitted but has no confirmed replayable
success; reconcile effects before starting a new request` — the
re-POST carries the SAME deterministic requestId (§2), and the
gateway's 24 h at-most-once window still holds the poisoned state. The
gateway resolves the conflict through a two-phase behavior:

1. **Inside the poisoning window** (minutes to hours; the exact TTL was
   not observable): every retry of the same payload keeps 502ing —
   first `admitted but has no confirmed replayable success`, later
   `the original scope, protected payload, or result is no longer
   replayable; this request was not executed again`.
2. **A new requestId launches immediately**: changing any hashed field
   produces a fresh identity that 202s and reaches `ready` in ~45–60 s.
   Pre-#69, the `command` was the practical fork; post-#69 (no
   `command` field) the bump-once retry (#60, below) is the fork
   mechanism instead.

The operator recovery path (all four legs verified 2026-10-21 on
ompbox/ocbox/cxbox/ccbox pairs): `stop` 202 (works on a
suspended-CR/`stopped` sandbox) → `DELETE` 204 (drains the CR; the
first delete can 504 while the drain holds — retry once after ~10 s) →
re-launch. A same-payload re-launch after the delete still rides the
poisoned requestId until the window expires; the bump-once retry (#60)
bypasses it. There is intentionally NO start/resume control (D7:
`stopped` is terminal, "no resume — delete to clear" — AMENDED
2026-10-21, #64: the console surfaces a Start control that resumes the
suspended CR via the gateway's `startSandbox` RPC, so resume no longer
requires a delete) — delete +
re-launch remains the fresh-sandbox path.

**Terminal state (observed 2026-10-21, later the same day)**: once the
conflict state ages past its resolution window on the gateway, the
requestId becomes PERMANENTLY consumed for its 24 h TTL — every retry
of any payload under that identity returns `no longer replayable; this
request was not executed again` (verified: fresh `sleep 3600` commands,
different harnesses, post-delete retries — all 502 under the poisoned
identities while fresh command strings launched immediately). The
escalated `reconcile effects` message from the same session's earlier
attempts did NOT clear it. Recovery is ONLY a new identity: change the
`command` (any string differs from the original) or wait out the 24 h
window. The empty-command identity (the UI's default) is the most
fragile — a single failed or stopped empty-command launch poisons the
common path for the whole 24 h TTL; launching with a nominal command
(`["sleep", "3600"]`) keeps the default identity clean.

**Implemented mitigation (#60, 2026-10-21)**: the launch route retries
ONCE with a fresh non-deterministic requestId when the gateway returns
the `no longer replayable` rpc error (`apps/backend/src/launch/launch.ts`
— the bumped identity forks only the admission identity, every other
payload field is identical, and the 202 body carries the bumped id the
gateway admitted). The deterministic requestId stays for the normal
replay window (a network-flap retry still replays the success); the
bump covers only the poisoned case, making it self-healing for the
user.

## References

- ADR-006 (template-path constraint), ADR-008 (the clone contract this
  extends), ADR-003 (the composed policy), ADR-004 (the fixed tty).
- `apps/backend/src/launch/launch.ts` — `composeLaunchCreateRequest`,
  `deterministicLaunchRequestId`, the route validation + error mapping.
- `docs/project/spikes/S6-create-composition.md` — the S6 overlay.
- `apps/backend/src/sandboxes/index.ts` + `apps/backend/src/gateway/client.ts`
  — the stop/start/delete surfaces (#64: `startSandbox` +
  `deterministicStartRequestId`, the Start control's route proxy).

## Addendum (2026-10-20, M4 wrap-up ratification): refresh-before-POST

The #43 second-worker warning keys on polled sandbox rows; a stale
snapshot can hide a worker started seconds earlier (another tab, another
harness on the same repo). Ratified contract: the frontend calls
`store.refresh()` immediately before the launch POST
(`apps/frontend/src/App.tsx`, decision 2026-10-19 #1) — one extra
`GET /api/sandboxes` list call per launch, no staleness window. The POST
proceeds regardless of what the refresh shows: the warning stays
advisory (ADR-003 warn-not-block), and the launch remains stateless
server-side — the refresh is a client-side freshness guarantee only, it
adds no backend read-before-write check and does not change the
deterministic requestId or the at-most-once admission (§2/§3). Future
launch-adjacent surfaces that present cluster state to the user before
an action SHOULD follow the same pattern: refresh before the mutating
call, never block on it.
