# ADR-006 — Shared configuration: backend-injected env and PVC-hosted central AGENTS.md, not ConfigMap mounts

Status: decided (2026-10-09)

## Context

The founding brainstorm asked for ConfigMap/Secret mounts for shared env
vars and a centrally hosted AGENTS.md applied to every sandbox — mirroring
the ccbox host-home pattern (`~/.omp/agent` mounted from the host).

## Options considered

1. **Caller-selected ConfigMap/Secret volumes** into sandboxes.
2. **Backend-injected env + PVC-hosted central config.**
3. Baking shared env into harness images.

## Decision

Option 2, via three supported channels:

1. **Global env via `--env` at create time.** The console backend reads a
   ConfigMap of shared non-secret env vars (TZ, proxy, tool defaults) via
   its own ServiceAccount and injects them into every sandbox it launches.
   Nothing secret: the agent can read plain env values.
2. **Secrets via OpenShell providers only.** Secret env (API keys, tokens)
   never goes through `--env` or file mounts; it attaches per create via
   providers (inference, git), injected only for approved endpoints, never
   visible to the agent or the backend.
3. **Central per-harness instruction files on the repos PVC** at
   `/sandbox/repos/.config/` (AGENTS.md/CLAUDE.md/...), maintained once,
   wired into each repo — mechanism settled by spike S7. Mirrors the ccbox
   host-home pattern: config lives outside the projects, applied to all
   projects without redefinition.

## Why

- Verified against the gateway configuration reference (v0.1.3): **the
  typed Kubernetes driver config does not support caller-selected Secret
  or ConfigMap volumes or environment references** — automatic
  service-account tokens and projected token volumes are prohibited.
  Enabling it would require disabling resource admission — a global
  weakening, rejected.
- Option 3 rebuilds images per change and contradicts the
  one-template-per-harness upgrade model (ADR-002).
- Secrets via `--env` would expose them to the agent; providers are the
  supported mechanism.

## Consequences

- Shared env changes take effect on *new* sandboxes (create-time env);
  running sandboxes keep their env — same lifecycle as ccbox.
- The console config screen manages both: the env-var list (ConfigMap
  owned by the console) and the central instruction files (PVC).
- Central instruction files must not clobber per-repo ones (spike S7).
