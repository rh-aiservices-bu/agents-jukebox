# Multi-stage frontend image (M3, issue #41). Build context = repo root.
# No secrets in the image (invariant 6): the install needs no NPM_TOKEN —
# .npmrc routes only @nvidia to GitHub Packages and no frontend dep
# resolves under @nvidia (public registry only).
FROM docker.io/library/node:22-slim AS builder
# pnpm pinned to the root `packageManager` field, matching the backend
# image (backend Dockerfile:4-6).
RUN npm install -g pnpm@9.15.9
WORKDIR /workspace
# Full workspace copy — the root .dockerignore prunes node_modules/dist/logs
# and secret-bearing paths. The filtered --frozen-lockfile install needs the
# complete workspace layout (every member's package.json + pnpm-workspace.yaml)
# to verify the lockfile, so the whole context is copied, not a hand-picked set.
COPY . .
# The recursive filter is REQUIRED on install: the frontend's workspace
# devDep @agents-jukebox/tsconfig (package.json:22, extended by
# tsconfig.json:2) must be linked. The `...` suffix is fine on install —
# only pnpm 9 `deploy` rejects multi-project matches. NO token layer:
# no frontend dep resolves under @nvidia (.npmrc:5), so no auth is demanded.
# If this unexpectedly fails on GitHub Packages auth, fall back to the
# backend's token-scrub layer verbatim (apps/backend/Dockerfile:17-22) and
# record why in the commit message.
RUN pnpm --filter @agents-jukebox/frontend... --frozen-lockfile install \
    && pnpm --filter @agents-jukebox/frontend... build
# NO pnpm deploy stage: the nginx runtime carries no node_modules, so a
# /deploy tree would be dead weight. (The exact-name deploy rule stays
# recorded for node-runtime images at apps/backend/Dockerfile:28-32.)

# nginxinc/nginx-unprivileged pinned at M3 build time (the pnpm-pin
# precedent, backend Dockerfile:4-6): current stable 1.30.6 as of
# 2026-10-15 (verify before pushing: podman pull and record the digest).
# Docker Hub is the upstream registry — quay.io/nginxinc/nginx-unprivileged
# is a RED-HAT-AUTH-ONLY mirror (verified 2026-10-19: every tag 401s
# anonymously, the registry API lists 0 active tags); docker.io publishes
# 1.30.6 publicly (hub.docker.com API). Non-root by design (uid 101),
# listens on 8080 — matches frontend.port and the restricted PSA.
# Runtime default user — no USER line.
FROM docker.io/nginxinc/nginx-unprivileged:1.30.6
# Vite output (default base '/' — index.html at the root) + the envsubst
# server-conf template baked at the image's template path.
COPY --from=builder /workspace/apps/frontend/dist/ /usr/share/nginx/html/
# The image's envsubst entrypoint only substitutes bare ${NAME} tokens
# (one per defined env) — the shell-default form ${VAR:-default} is
# never substituted and nginx cannot parse it; this ENV is the bare-run
# localhost default, overridden in-cluster by the Deployment env.
ENV BACKEND_SERVICE_URL=http://localhost:3000
COPY apps/frontend/nginx.conf.template /etc/nginx/templates/default.conf.template
EXPOSE 8080
