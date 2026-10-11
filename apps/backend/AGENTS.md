# Backend — agents-jukebox

## Context

- Node 22 + TypeScript (ESM, `module: NodeNext`) + Fastify 5.
- `src/app.ts` exports `createApp(): FastifyInstance` (the injection point for all routes/features); `src/index.ts` is the only file that calls `.listen()`.
- **Gotcha:** NodeNext ESM requires the `.js` extension on relative imports (`import { createApp } from './app.js'`) — TypeScript resolves it to the `.ts` source.
- Port: `PORT` env, default 3000; listens on `0.0.0.0` (host-reachable at `host.containers.internal:3000`); logs teed to `logs/backend.log`.
- Repos root: `REPOS_ROOT` env (non-secret path config), default `/sandbox/repos` (the repos PVC mount); read in `createApp()` so tests drive it per case; `GET /api/repos` fails loud with 503 when the root is missing.
- Tests use `fastify.inject` (in-memory, no sockets) — never start a server in a test.
- No `@nvidia/openshell-sdk` until M2. No credentials or secrets here, ever (invariant 3).

## Commands

- `pnpm -C apps/backend dev` / `build` / `test` / `typecheck` (gate commands: `CONTRIBUTING.md` § Quality gate).
