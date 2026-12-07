# S22 — Short-lived credentials for a running sandbox

Status: partial (2026-12-07) — the 0.1.11 surface is established from the
verified CLI binary and the pinned SDK: the gateway refresh strategy
`github-app-installation` exists and the **console can configure it through
the SDK** (the desk research's "CLI only" worry is wrong). The live rows that
need an authenticated gateway session — configure a refresh, watch a sandbox
across renewals — are blocked on an interactive OIDC login that only the owner
can complete, and the last confirmation needs a GitHub App private key. No
sandbox or provider was created.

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

### 3. The live rows are blocked on authentication (verified)

The CLI has no non-interactive authentication path for this gateway:
`openshell gateway login` "opens a browser for the edge proxy's login flow", and
the binary defines no bearer-token environment (the only auth-related names are
`OPENSHELL_OIDC_CLIENT_SECRET` and the callback port/bind settings;
`--from-oidc-token` consumes a token the login already obtained). `aj-dev` was
installed with OIDC enabled (`infra/dev-install/README.md` step 3), so an AFK
run cannot mint a session. Nothing was configured and no sandbox was created.

The read-only row that would answer "does the worker watch something" is
`getProviderRefreshStatus` (or `provider refresh status`) after that login;
`docs/project/lessons.md:176` still records the install's
`watched_count=0` (static providers only).

## Cleanup

No cluster resource was created. The CLI tarball and binary live only under
`/tmp` in the session container (not durable, not in the repository).

## Verdict

**Partial — the surface exists; the live proof is owner-gated.** On 0.1.11 the
gateway offers `github-app-installation` refresh (CLI-confirmed) and the
console's pinned SDK can configure and monitor it (typing-confirmed), which is
the cheapest answer if the live rows confirm it. There is no verified evidence
yet that a running sandbox keeps working across a renewal, that `provider
update` reaches a process started earlier, or that `git`/`gh` both work through
the placeholder; those need an authenticated gateway session and a GitHub App
key. If the live rows fail, the owner's recorded fallback is temporary narrow
tokens rather than extending the spike.
