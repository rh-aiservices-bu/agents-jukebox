# syntax=docker/dockerfile:1
# Single console image (ADR-013, issue #72): Fastify serves /api, the /term
# websocket and the built SPA. Build context = repo root. Build:
#   podman build --secret id=npm_token,env=NPM_TOKEN \
#     -t quay.io/rh-aiservices-bu/agents-jukebox:<version> .
# (docker buildx: same --secret flag). No secret, .kubeconfig or log lands in
# any layer or in the image history.
FROM docker.io/library/node:22-slim AS builder
# pnpm pinned to the root `packageManager` field (no Corepack in the image).
RUN npm install -g pnpm@9.15.9
ENV TURBO_TELEMETRY_DISABLED=1
WORKDIR /workspace
# Full workspace copy — .dockerignore prunes node_modules/dist/tsbuildinfo at
# every depth plus secret-bearing paths; --frozen-lockfile needs every
# member's package.json + pnpm-workspace.yaml.
COPY . .
# GitHub Packages auth for @nvidia/openshell-sdk arrives as a secret MOUNT
# (never an ARG: ARG values used by RUN are recorded in the image history).
# The auth line is appended to the repo .npmrc (routing only), consumed by
# install and deleted in this SAME layer.
RUN --mount=type=secret,id=npm_token set -eu \
    && token="$(cat /run/secrets/npm_token)" \
    && printf '//npm.pkg.github.com/:_authToken=%s\n' "${token}" >> .npmrc \
    && pnpm install --frozen-lockfile \
    && sed -i '/_authToken=/d' .npmrc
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

FROM docker.io/library/node:22-slim AS runtime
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
