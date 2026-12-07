# S22 — Short-lived credentials for a running sandbox

Status: partial (2026-12-07) — the 0.1.11 surface is established from the
verified CLI binary and the pinned SDK: the gateway refresh strategy
`github-app-installation` exists and the **console can configure and monitor
it through the SDK** (the desk research's "CLI only" worry is wrong). The
read-only rows are live on `aj-dev`: the console's service credential
authenticates and every provider reports no refresh metadata (all static). The
write rows — configure a refresh, watch a sandbox across renewals — need a
throwaway GitHub App key and a provider write, which the owner has not
authorised; no sandbox or provider was created.

## Question

Can an agent that runs around the clock use a credential that expires within
the hour (a GitHub App installation token) without restart and without the
secret entering the sandbox? Which of these work on OpenShell 0.1.11: the
gateway's own refresh, an in-place provider update, delete and re-create, or a
relay? What does a running sandbox see when the value changes?

## Assumption it gates

Item 28.4 (#389, the token service for GitHub App installation tokens) and
item 29.7 (the orchestra's agents working for 24 hours). If the gateway can
refresh, 28.4 is configuration through the console, not a token service built
beside it; if only a relay works, 28.4 needs that service. Item 29.4 also
needs to know where the Apps' private keys live.

## Method

Stop at the first approach that works, and still record what was learned about
the others.

1. Confirm the 0.1.11 CLI's refresh surface and install it from the pinned
   release (`docs/architecture/deployment.md` § Install order; x86_64 musl
   tarball verified against `openshell-checksums-sha256.txt`).
2. Read the pinned `@ai-openshell/sdk@0.1.11` provider-refresh typings: can the
   console configure refresh, and what status can it read?
3. Read the gateway's refresh worker state on `aj-dev` (a live, read-only
   status call) and then configure a throwaway provider for one strategy.
4. In one throwaway sandbox, hold a long-running request loop against an
   endpoint that echoes the injected header; observe it across two renewals.
5. Only last, with the owner's GitHub App and under his supervision, confirm
   `git` over HTTPS and `gh` through the placeholder.

Every row that claims network works starts with the egress preflight
(`docs/architecture/deployment.md` § Sandbox egress). Tokens are throwaways;
where a secret's arrival matters, compare SHA-256 digests, never the value.

## Success criteria

A verdict per approach with the exact provider profile and calls that worked;
for the working one, what a running process sees across a renewal (no
interruption, a failed request, or a restart); the renewal period for a
one-hour token and what happens when a renewal is missed; and the facts in
`docs/project/lessons.md`.

## Findings

### 1. The 0.1.11 CLI (verified)

The x86_64 musl tarball from the `v0.1.11` GitHub release verifies against
`openshell-checksums-sha256.txt`
(`2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00`), and
`openshell --version` prints `openshell 0.1.11`.

`openshell provider refresh configure --help` lists the strategies:

```text
--strategy <STRATEGY>
    Refresh strategy

    [possible values: oauth2-refresh-token, oauth2-client-credentials,
    google-service-account-jwt, aws-sts-assume-role, github-app-installation]
```

It also takes `--credential-key`, repeatable `--material KEY=VALUE`,
`--secret-material-env KEY[=ENVVAR]`, `--material-secret KEY=SECRET` (a
workspace secret), and `--credential-expires-at` (epoch ms, RFC 3339 or ISO
8601). The flag set is exactly the five documented strategies; the GitHub one
is present in the binary that talks to the 0.1.11 gateway.

`openshell provider update --help` exists on the same binary:

```text
--from-oidc-token        Store the active gateway OIDC access token as the named
                         provider credential
--credential <KEY[=VALUE]>   Provider credential pair (KEY=VALUE) or env lookup key
--credential-expires-at <KEY=TIMESTAMP>
--wait                   Wait until the sandbox applies the credentials, policy,
                         and environment for new processes
```

So the in-place update path is a first-class CLI operation in 0.1.11, with a
per-credential expiry and a wait that reports when **new processes** see it.
Whether a process started before the update continues to work was not observed
(blocked, below).

### 2. The pinned SDK exposes refresh (verified in the typings)

`@ai-openshell/sdk@0.1.11/dist/client.d.ts` declares the provider RPCs
`configureProviderRefresh`, `getProviderRefreshStatus`,
`inlineProviderRefreshSecrets` and `deleteProviderRefresh` beside
`updateProvider`. `gen/openshell_pb.d.ts` defines
`ProviderCredentialRefreshStrategy.GITHUB_APP_INSTALLATION = 7` (documented in
the unit as "Gateway signs an app JWT and mints a scoped installation access
token"), the five strategies the CLI lists, and:

- `ConfigureProviderRefreshRequest`: `workspace_scope`, `provider`,
  `credential_key`, `strategy`, `material`, `secret_material_keys`,
  `material_secrets` (workspace-secret names), `expiration_time`,
  `request_id` (durable at-most-once admission, 24-hour replay).
- `GetProviderRefreshStatusResponse` → `ProviderCredentialRefreshStatus`:
  `strategy`, `status`, `expiration_time`, `next_refresh_time`,
  `last_refresh_time`, `last_error`, `recovery_action`, `failure_code`,
  `provider_error_subtype`, `material_secrets`.
- `UpdateProviderRequest`: the provider plus per-credential
  `credential_expiration_times` and `clear_credential_expiration_keys`.

This corrects the 2026-12-04 note that `github-app-installation` "appears in no
SDK typing": the *string* does not, but the enum value and the RPCs do. The
console can configure and monitor refresh without the CLI, and invariant 3 is
respected (the private key is relayed once into the gateway's material or a
workspace secret; it is never returned).

### 3. The read-only rows, live on `aj-dev` (verified 2026-12-07)

The console's own service credential works non-interactively from outside
the pod: mTLS from the `openshell-client-tls` Secret plus the
`agents-jukebox-gateway` client's client-credentials token from the
`agents-jukebox-oidc` Secret (`OIDC_CLIENT_SECRET_PATH`, trimmed like the
backend). Against a port-forward of `svc/openshell`:

- `listProviders` returned nine providers: the five MaaS profile instances,
  `github` (`github-https`), and three `aj-channel-*` per-agent channel
  providers. Credential keys only were read; no value was printed or logged.
- `getProviderRefreshStatus` on every provider/credential answered
  **"no refresh metadata"** — every provider is static, which is the
  read-side form of the install's `watched_count=0` line
  (`docs/project/lessons.md`). No credential is watched or refreshed today.

So the console can read refresh state with the credential it already holds;
the browser-level `openshell gateway login` is **not** required for the SDK
path. The `configureProviderRefresh` write is the same client and is
**unverified** (a read-only probe was authorised, not a provider write), and
no GitHub App key exists to configure `github-app-installation` with.

The CLI remains the simplest owner-run check (`provider refresh configure`,
`status`, `rotate`, `delete`, `inline-secrets` are all present on 0.1.11),
but it needs a device-code login and a throwaway App to do more than the
read rows above.

## Cleanup

No cluster resource was created. The protocol-forward was stopped, the
temporary Secret copies under `/tmp` were deleted, and the probe script was
removed from the worktree. The CLI tarball and binary live only under `/tmp`
in the session container (not durable, not in the repository).

## Verdict

**Partial — the surface and the read path are proven; the write rows need a
GitHub App key.** On 0.1.11 the gateway offers `github-app-installation`
refresh (CLI-confirmed), the SDK exposes the configure/status RPCs, and the
console's own credential reads refresh status live (nine providers, all
static, no watched credential). Not verified: that `configureProviderRefresh`
accepts the strategy and the App material on this install, that a running
sandbox keeps working across a renewal, that `provider update` reaches a
process started earlier, and that `git`/`gh` both work through the placeholder.
Those need one throwaway GitHub App and a provider write; if they fail, the
owner's recorded fallback is temporary narrow tokens rather than extending
the spike.
