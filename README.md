# agents-jukebox

OpenShift-native console where users log in with Keycloak, create and share
AI agents, and work with them in the browser. Each agent is an NVIDIA
OpenShell sandbox running a Jukebox harness image built in this repository —
Claude Code, OpenCode, Qwen Code, Codex CLI, Oh My Pi and Hermes — with its
own persistent volume, a governed network policy and credentials substituted
outside the agent's reach. One console image serves the API, the `/term`
websocket and the SPA.

## What it is

- **Console** — a Fastify backend serving the React 19 + PatternFly 6 SPA;
  it owns every `/api/*` route and the `/term/:agentId` websocket, and it
  enforces the authorization the UI cannot be trusted to perform.
- **PostgreSQL** — the store for agents, shares and the harness catalog
  (with `harnesses.updated_by` provenance); migrations run at boot. The
  audit trail is structured log lines, not a table (ADR-015).
- **Helm chart** — `infra/helm/agents-jukebox` deploys the console
  Deployment, the PostgreSQL StatefulSet, the Services, the Route and the
  PostgreSQL NetworkPolicy.
- **OpenShell gateway** — sandboxes are created, started and stopped
  through `@ai-openshell/sdk`; the console never creates pods itself.
- **Keycloak** — the OIDC code flow; every authenticated API route and the
  `/term` websocket upgrade require the session (`/api/health`,
  `/api/ready` and `/api/auth/*` are the only exemptions), and the backend
  authorizes each agent operation against owner, shares and the admin
  group.

## Run it locally

Prerequisites: Node 26 (`.nvmrc`), pnpm 9.15.9 (the `packageManager` field
in `package.json`), Podman or Docker for the PostgreSQL container, and a
Keycloak realm with the console client configured.

1. `pnpm install` on the host — the dev container installs nothing.
2. Start the local PostgreSQL container with the `podman run` line in
   [`CONTRIBUTING.md`](CONTRIBUTING.md) § Quality gate.
3. Export the backend's environment in the shell that runs `pnpm dev`: the
   `DATABASE_*`, `AUTH_*` and `OPENSHELL_*` variables. The full local
   recipe — PostgreSQL URL, Keycloak realm values, session secret and
   OpenShell certificate paths — is in `CONTRIBUTING.md` § Quality gate.
   Turbo's strict mode passes only the names listed in `turbo.json`'s
   `passThroughEnv`, so they must be exported in that shell.
4. `pnpm dev` — the SPA is at `http://localhost:5173` and the API health
   check at `http://localhost:3000/api/health`.

## Deploy

The chart is `infra/helm/agents-jukebox`; `values.yaml` documents every
value, and `console.image.tag` is required because the chart ships no
default image. The console runs in a namespace that also holds the
OpenShell gateway release, and it needs a Keycloak realm: the install
runbook and topology are in
[`docs/architecture/deployment.md`](docs/architecture/deployment.md). The
reproducible cluster recipe — realm, gateway, console and the six platform
provider profiles — is
[`infra/dev-install/README.md`](infra/dev-install/README.md).

## Where the docs are

- [`docs/README.md`](docs/README.md) — the documentation index; start here.
- [`docs/architecture/overview.md`](docs/architecture/overview.md) — how the
  system works.
- [`docs/architecture/api.md`](docs/architecture/api.md) — the console API:
  routes, authorization and response shapes.
- [`docs/architecture/adrs/`](docs/architecture/adrs/) — the decision
  records.
- [`docs/project/overall-plan.md`](docs/project/overall-plan.md) — the
  roadmap, and [`docs/project/status.md`](docs/project/status.md) — where
  the project is right now.
- [`docs/development/console-next-demo.md`](docs/development/console-next-demo.md)
  — the optional console-next frontend: build, the `consoleNext.*` chart
  block and the owner-run live gate.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — how to work here (quality gate,
  branches, releases), and [`CHANGELOG.md`](CHANGELOG.md) — what changed.

## Repository layout

- `apps/frontend` — React 19 + PatternFly 6 + Vite SPA.
- `apps/console-next` — the optional second frontend (#522): React 19 +
  Vite, no PatternFly, served at `/next/` from its own static image.
- `packages/client-logic` — the PatternFly-free client logic both
  frontends import.
- `apps/backend` — Fastify 5 backend with `@ai-openshell/sdk` and `pg`.
- `packages/shared` — agent, harness and configuration types shared by both
  apps.
- `infra/helm` — the Helm chart.
- `infra/dev-install` — the reproducible dev-environment install recipe.
- `infra/openshell/profiles` — the platform provider profiles.
- `docs` — architecture, ADRs and project memory.

## Status

`0.10.1` is the released version (M39 — Consolidation: repository and
database protections, start-timing, signing-group restriction). `0.10.0`
shipped M28 (Scale out — chat on the coding harnesses, more than one
console replica, usage metering, short-lived GitHub App tokens and a
Telegram channel). [`docs/project/status.md`](docs/project/status.md)
records what is merged, deployed and owed.
