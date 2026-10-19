# Multi-stage backend image (M2, issue #25). Build context = repo root.
# No secrets, no .kubeconfig, no logs land in the final image (invariant 6).
FROM docker.io/library/node:22-slim AS builder
# pnpm pinned to the root `packageManager` field. Corepack is a host-shell
# concern only; inside the image a plain global install is simplest.
RUN npm install -g pnpm@9.15.9
WORKDIR /workspace
# Full workspace copy — the root .dockerignore prunes node_modules/dist/logs
# and secret-bearing paths. A filtered --frozen-lockfile install needs the
# complete workspace layout (every member's package.json + pnpm-workspace.yaml)
# to verify the lockfile, so the whole context is copied, not a hand-picked set.
COPY . .
# Registry auth for @nvidia/openshell-sdk (GitHub Packages) is a build-time
# secret (--build-arg NPM_TOKEN): the auth line is appended to the repo
# .npmrc (registry routing only), consumed by install, and deleted in this
# SAME RUN layer so it never persists in an image layer (invariant 6).
ARG NPM_TOKEN
RUN set -eu \
    && printf '//npm.pkg.github.com/:_authToken=%s\n' "${NPM_TOKEN}" >> .npmrc \
    && pnpm --filter @agents-jukebox/backend... --frozen-lockfile install \
    && pnpm --filter @agents-jukebox/backend... build \
    && sed -i '/_authToken=/d' .npmrc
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
# Pruned prod node_modules (self-contained — @agents-jukebox/shared materialized
# inside it) + the backend package.json (carries "type": "module" so the .js
# entrypoint is ESM) + built output, all owned by the non-root `node` user.
COPY --from=builder --chown=node:node /deploy/node_modules ./node_modules
COPY --from=builder --chown=node:node /workspace/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder --chown=node:node /workspace/apps/backend/dist ./apps/backend/dist
USER node
EXPOSE 3000
CMD ["node", "apps/backend/dist/index.js"]
