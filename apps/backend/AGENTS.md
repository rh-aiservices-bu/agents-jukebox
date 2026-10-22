# Backend — agents-jukebox

## Context

- Node 22 + TypeScript (ESM, `module: NodeNext`) + Fastify 5.
- `src/app.ts` exports `createApp()` (the injection point for all routes);
  `src/index.ts` is the only file that calls `.listen()`.
- **Gotcha:** NodeNext ESM requires the `.js` extension on relative
  imports (`import { createApp } from './app.js'`).
- Port: `PORT` env, default 3000; listens on `0.0.0.0`; logs teed to
  `logs/backend.log`.
- Production serves the built SPA: `registerStatic` (`src/static.ts`) mounts `@fastify/static` on
  `STATIC_DIR` (default `apps/frontend/dist`, resolved from the module) with an SPA fallback for GET/HEAD
  outside `/api`, `/term`, `/assets`; hashed `assets/*` are `immutable`, everything else `no-cache`; an
  absent dir disables it. Unknown routes return `{ error: { code: 'route_not_found', … } }`. Health is
  `GET /api/health`.
- `@nvidia/openshell-sdk` runtime imports live ONLY in `src/gateway/`
  (single integration point; other modules import SDK types only).
- Tests use `fastify.inject` (in-memory, no sockets) — never start a
  server in a test. Store tests run against a real PostgreSQL when
  `TEST_DATABASE_URL` is set and skip otherwise (Phase 3, M7).
- Target module layout (Phase 3, `docs/architecture/overview.md`
  § Backend modules): `gateway/`, `db/` (pool, `migrations/*.sql`,
  stores), `auth/`, `agents/`, `policy/`, `credentials/`, `term/`,
  `admin/`. Phase 0–2 modules (`repos.ts`, `repos/`, `launch/templates.ts`,
  `shared-env.ts` template baking) are retired in M8.
- Patterns to lift from `rh-aiservices-bu/sardeenz`
  (`apps/backend/src/`): `db/migrate.ts` (advisory lock, numbered SQL),
  `plugins/auth.ts` (`authenticate` / `requireRole` decorators, public
  route prefixes), `routes/auth.ts` (OAuth state in the DB). Adapt role
  resolution to the Keycloak groups claim, not Kubernetes RBAC.
- Credentials: a relay route holds a secret value for one request only;
  its body is never logged (invariant 3, ADR-012). Add a log-scrubber
  test whenever a route receives a secret.
- Error bodies: one structured shape, `{ error: { code, message } }`.

## Commands

- `pnpm -C apps/backend dev` / `build` / `test` / `typecheck` (gate
  commands: `CONTRIBUTING.md` § Quality gate).
