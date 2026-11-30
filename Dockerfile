# syntax=docker/dockerfile:1
# Single console image (ADR-013, issue #72): Fastify serves /api, the /term
# websocket and the built SPA. Build context = repo root. Build:
#   podman build -t quay.io/rh-aiservices-bu/agents-jukebox:<version> .
# No secret, .kubeconfig or log lands in any layer or in the image
# history.
FROM docker.io/library/node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS builder
# pnpm pinned to the root `packageManager` field, installed by npm (Corepack
# is not used by this build). npm verifies the registry SRI of this exact
# version; a global install has no lockfile, so --ignore-scripts is the only
# additional integrity bound here.
RUN npm install -g --ignore-scripts pnpm@9.15.9
ENV TURBO_TELEMETRY_DISABLED=1
WORKDIR /workspace
# Full workspace copy — .dockerignore prunes node_modules/dist/tsbuildinfo at
# every depth plus secret-bearing paths and the non-build trees (docs, infra,
# .github); --frozen-lockfile needs every member's package.json +
# pnpm-workspace.yaml.
COPY . .
RUN pnpm install --frozen-lockfile
# turbo builds shared → backend and the frontend (tsc + vite build).
RUN pnpm build
# Prune third-party deps into a self-contained tree (the clean pruner, so dev
# tooling — tsx/typescript/vitest/turbo — never ships), then guarantee the
# workspace dep @agents-jukebox/shared resolves with its built output: pnpm
# deploy's file listing for a workspace package can omit the freshly built
# dist, so overwrite it with package.json + dist from the source tree.
# pnpm 9's deploy: the recursive filter `X...` includes workspace deps
# (backend + shared = 2 → ERR_PNPM_CANNOT_DEPLOY_MANY); filter-less deploy
# selects nothing (ERR_PNPM_NOTHING_TO_DEPLOY). The exact-name filter
# selects exactly the backend project; deploy still bundles its deps.
RUN pnpm --filter @agents-jukebox/backend deploy --prod /deploy \
    && rm -rf /deploy/node_modules/@agents-jukebox/shared \
    && mkdir -p /deploy/node_modules/@agents-jukebox/shared \
    && cp /workspace/packages/shared/package.json /deploy/node_modules/@agents-jukebox/shared/ \
    && cp -r /workspace/packages/shared/dist /deploy/node_modules/@agents-jukebox/shared/dist

FROM docker.io/library/node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS runtime
WORKDIR /app
ENV PORT=3000
# Read-only app tree: uid 1000 (`node`), group 0 — any arbitrary uid that
# restricted-v2 assigns can read it (files are world-readable; nothing is
# written under /app).
COPY --from=builder --chown=1000:0 /deploy/node_modules ./node_modules
COPY --from=builder --chown=1000:0 /workspace/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder --chown=1000:0 /workspace/apps/backend/dist ./apps/backend/dist
# The SPA lands where config.ts DEFAULT_STATIC_DIR resolves from
# apps/backend/dist/config.js (../../frontend/dist).
COPY --from=builder --chown=1000:0 /workspace/apps/frontend/dist ./apps/frontend/dist
USER 1000
EXPOSE 3000
CMD ["node", "apps/backend/dist/index.js"]
