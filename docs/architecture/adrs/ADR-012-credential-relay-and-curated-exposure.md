# ADR-012 — Credentials are relayed, never stored; OpenShell exposure is a curated subset intersected with the admin policy

Status: decided (2026-10-22, Phase 3 redirection) · amends ADR-006
(channels) · to be live-verified in M9 (plan items 9.3–9.5)

## Context

In Phases 0–2 an operator created providers with the CLI and the console
referenced them by name. Users of a portal must be able to give an agent
an API key or a tool credential themselves, and to say which websites
the agent may reach and which environment variables it gets, without
touching OpenShell. Invariant 3 said credentials "never live in the
console backend"; a relay necessarily holds the value for the duration
of one request.

## Options considered

1. Keep the CLI-only provider workflow; users ask an operator.
2. Store credentials encrypted in PostgreSQL and attach them at create.
3. **Relay: the backend receives the value once, creates the OpenShell
   provider (and the harness-adapted profile) in the same request,
   stores only the reference, and never logs or persists the value.**

Exposure:

- a. Raw OpenShell policy editor for everyone.
- b. **Curated fields (allowed websites, env vars, credentials) composed
  into the policy by the backend, intersected with an admin global
  allowlist; raw policy override for admins only.**

## Decision

Options 3 and b.

- **Credential relay.** `POST /api/agents/:id/credentials` carries name,
  env var, authorized hosts and the value. The backend generates a
  provider profile from the per-harness adaptation table (S8: binary
  paths per image) plus the hosts, creates the provider with the value,
  and records `{name, provider_name, hosts, env_var}`. The value is never
  a column, never in a log line (a scrubber test enforces it), never in
  the pod spec or sandbox env (the supervisor substitutes placeholders
  at authorized endpoints only). Rotation is delete + create.
- **Shared providers.** Admins may create providers (CLI or relay) and
  register them as shareable; users attach them by name without seeing
  the value.
- **Allowed websites.** Effective allowlist = harness baseline (ccbox
  firewall domains) ∪ agent list, ∩ admin global allowlist. Composed
  into the OpenShell network policy; applied live if `policy update`
  supports it (spike S11), otherwise at the next recreate.
- **Environment variables.** Admin shared env (ConfigMap, ADR-006
  channel 1) merged with agent env (non-secret, agent wins except
  reserved names), injected through the inline spec `environment`.
- **Advanced panel.** Admins see the composed policy and may set a raw
  override applied at the next recreate, with the prover result shown.

Invariant 3 is reworded: harness and LLM credentials are **never
persisted** by the console (database, env, logs, chart values); they are
relayed once to OpenShell providers and referenced by name afterwards.

## Why

- Option 1 is not a portal. Option 2 makes the console a secret store
  with all the duties that implies, duplicating what OpenShell already
  does safely.
- Option a exposes OpenShell's schema to users who should not need to
  know OpenShell exists, and lets a user grant themselves anything.
- The relay keeps the single security property that matters: a running
  agent, and anyone reading the console's state, cannot obtain the value.

## Consequences

- The relay request is the one moment the value is in the backend's
  memory; TLS to the console is mandatory (the Route is edge TLS), and
  request logging must exclude the body for that route.
- ADR-006 channels: channel 1 moves from template-baked env to inline
  spec env; channel 2 is unchanged in mechanism and gains the relay as
  its creation path; channel 3 (central `.config/AGENTS.md` by clone-time
  symlink) is retired with the shared repos PVC — a per-agent
  instruction file lives on the agent volume if needed.
- Profile generation per harness depends on the S8 adaptation table
  staying accurate per image tag; the harness catalog (M10) carries the
  profile template next to the image.
- A credential's authorized hosts and the allowed-websites list are
  distinct: the first is where a value may be substituted, the second is
  where the agent may connect at all. The UI explains both.
