# ADR-008 — Clone-flow gateway contract: one-shot sandboxes, deterministic requestId, fromConnect error facade

> **Superseded by [ADR-010](ADR-010-agent-entity-and-storage.md) (2026-10-22).** The clone flow is retired: an agent clones inside its own volume with its own credentials (ADR-012). The requestId / at-most-once / replay-state findings and the exec-stream truncation (#36) are kept in `docs/project/lessons.md` and in ADR-009's amendment.

Status: decided + live-verified (M1 validation run, 2026-10-12 — real
clone through the console: 202 → provisioning → completed → sandbox
deleted; at-most-once enforced live)

## Context

M1 (#21–#24) delivered the console's first product code: the repos PVC
wiring, the repo list, the clone flow, and the AGENTS.md bootstrap.
The clone flow is the structural backend⇄OpenShell gateway client —
every later harness-facing surface (M2 launch, terminal) composes
through the same seam. The spike verdicts (S4 caller PVC mounts, S6
template composition, S7 wiring) settled the shape, but the M1 build,
review, and validation run surfaced contract facts nothing in the
spikes proved, and the raw-RPC error behavior the curated SDK methods
hide.

## Decision

1. **One-shot clone lifecycle**: create → status polls → delete on the
   terminal phase (`completed`/`error`/`stopped`), success or failure.
   The sandbox is disposable; the tree on the repos PVC is the
   artifact (ADR-003).
2. **Deterministic requestId for at-most-once admission**: sha256 over
   `<workspace>\n<name>\n<url>`, UUIDv5-formatted. The same logical
   clone always produces the same id *and* the same payload; a changed
   payload implies a different id.
3. **Structural GatewayClient facade**: the only module opening an
   OpenShell SDK *runtime connection* is `apps/backend/src/gateway/`.
   The SDK's error class is not part of that connection: `SdkError` may
   be imported wherever a facade error is classified
   (`admin/shared-registry-routes.ts` maps `not_found` to 400), because
   importing the class opens no client.
   The raw `createSandbox` RPC (the curated `createFromTemplate` has
   no `requestId` — S6) is wrapped and rethrown through the SDK's own
   `fromConnect`, so every rejection is an `SdkError` with a string
   code. Other modules import the SDK's `SdkError` class where a facade
   error is classified (a value import that opens no connection) and
   types otherwise; tests inject a fake without the SDK.
4. **Error mapping at the route**: `already_exists`→409,
   `invalid_config`→500 internal, all other `SdkError` codes→502 with
   the SDK code verbatim; `not_found` on the status route → 200
   `{phase: 'deleted'}` (normalized in the route, not the facade);
   local validation→400/409; non-SDK exceptions→500 with a fixed
   generic message (never the raw error text — it can embed gateway
   URLs).

## Why

- At-most-once admission needs `requestId` at create time; the curated
  `createFromTemplate` does not set it and has no request-level escape
  hatch (S6; SDK `SandboxFromTemplateSpec`).
- Real gateway failures surface as connect-es `ConnectError` with a
  **numeric** code. Without the `fromConnect` rethrow, the route's
  string-code classification silently misclassifies every rejection as
  500-internal: the `already_exists`→409 and 502 rows are dead, and the
  best-effort delete never fires (found by the M1 four-seat review,
  verified live — `ECONNREFUSED`→ConnectError code 14→SdkError `rpc`).
- `request_id` replay covers a **lost response** only. Live-verified
  (2026-10-12): a consumed id retried with a different payload →
  `REQUEST_ID_PAYLOAD_MISMATCH` (`failed_precondition`); the same clone
  re-issued past the gateway's replay record → *"the original scope,
  protected payload, or result is no longer replayable; this request
  was not executed again"*. The deterministic derivation makes the
  product path immune to both: same logical clone → same id and same
  payload.

## Consequences

- **Pull-driven cleanup**: the delete fires when a status poll observes
  the terminal phase. A backend crash before any poll leaves an orphan
  sandbox — discoverable via the `agents-jukebox.io/clone` label
  (`kubectl get sandboxes -n openshell -l agents-jukebox.io/clone`),
  cleanup is a manual `sandbox delete`. Confirmed live during M1
  validation (the bad-URL clone orphaned until manually deleted);
  the sweeper is issue #31.
- **All runtime SDK imports live in `src/gateway/`**; no credential
  material in code/config/env/tests (ADR-006, invariant 3) — the git
  provider is referenced by NAME via `GIT_PROVIDER_NAME`.
- **Live-verified gateway facts (2026-10-12, recorded for future
  operators):**
  - The gateway svc exposes gRPC on **8080** (appProtocol `grpc`,
    h2+TLS with the `openshell-client-tls` client pair, server cert
    `CN=openshell-server`), NOT 443; metrics on 9090 (plain HTTP); no
    TLS-terminating route exists in the namespace.
  - `createProvider` **requires `workspace_scope`** even when the
    provider profile was imported platform-scoped (the
    `ImportProviderProfiles` doc says "omit for platform profiles" —
    the two RPCs disagree).
  - Provider `credentials` map keys are validated against the
    profile's declared **`env_vars`** (`GIT_TOKEN`), not the
    credential's `name` (`token`).
  - The gateway ships **zero built-in provider profiles** — the git
    profile (`github-https`: category SOURCE_CONTROL, `GIT_TOKEN` env,
    basic auth, `github.com:443` read-write enforce +
    `allow_uninspected_credentials` — required for credentialed
    endpoints, binaries git+curl only) must be imported via
    `ImportProviderProfiles` before a provider can be created.
  - The curated `sandbox.list()` returns a lazy **Pager**, not an
    array (`listAll()` collects); `SandboxRef` fields are top-level
    (`phase`, `exitCode`), not nested under `.status`.
  - `tsx -e` compiles eval strings as CJS — top-level `await` fails
    even in a `"type": "module"` package; use a `.mts` script file.

## REPOS_ROOT unification (2026-10-12)

The repos-tree local path is env-configured once as **`REPOS_ROOT`**
(default `/sandbox/repos`). The clone flow's originally-spec'd
`REPOS_TREE_DIR` was folded into it at integration (commit 49ac6286):
one env var for one path — the same root #22's list route scans and
the clone flow's target-exists check reads. The shared constant
`REPOS_MOUNT_PATH` (`@agents-jukebox/shared`) is the single definition
source — since M2 (commit c2a97363) `repos/clone.ts` imports it directly;
`driver-config.ts` no longer re-exports it.

## References

- Spikes S4 (caller PVC mounts), S6 (template composition — the
  no-`requestId` finding), S7 (AGENTS.md wiring); ADR-002 (PVC),
  ADR-003 (repo isolation + one-shot clone sandbox), ADR-006
  (credential channels).
- M1 trail: #21–#24, validation comments on #21/#23/#24 (2026-10-12),
  procedure `.omp/reports/m1-finish-procedure.md` (gitignored).
