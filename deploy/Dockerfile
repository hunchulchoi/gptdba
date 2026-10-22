# syntax=docker/dockerfile:1
# GPTDBA Web: one image with the Fastify server and the built web app (served by the server from apps/web/dist).
# Build context is the repository root:  docker build -f deploy/Dockerfile -t gptdba:local .

ARG NODE_VERSION=22

# ---- meta: which commit is being built. The context is bind-mounted (never copied), so nothing leaves this stage.
# Portainer's git checkout has no .git directory: then the commit is "unknown" and the build still succeeds.
FROM alpine:3.20 AS meta
RUN apk add --no-cache git
RUN --mount=type=bind,target=/src \
    (git -c safe.directory=/src -C /src rev-parse --short=8 HEAD 2>/dev/null || echo unknown) > /BUILD_COMMIT

# ---- build: install everything, compile all workspaces, then drop dev dependencies ----
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
ENV CI=true

# Manifests first so `npm ci` stays cached until a dependency changes.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/adapters/package.json packages/adapters/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# oracledb runs in thin mode (pure JS): no Oracle Instant Client and no install script are needed.
RUN npm ci --no-audit --no-fund --ignore-scripts

COPY packages packages
COPY apps apps
RUN npm run build:workspaces
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787
WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages/core/package.json packages/core/package.json
COPY --from=build --chown=node:node /app/packages/core/dist packages/core/dist
COPY --from=build --chown=node:node /app/packages/adapters/package.json packages/adapters/package.json
COPY --from=build --chown=node:node /app/packages/adapters/dist packages/adapters/dist
COPY --from=build --chown=node:node /app/apps/server/package.json apps/server/package.json
COPY --from=build --chown=node:node /app/apps/server/dist apps/server/dist
COPY --from=build --chown=node:node /app/apps/web/dist apps/web/dist
# The entrypoint reports "<package version>+<commit>" as GPTDBA_VERSION unless the environment sets one.
COPY --from=meta /BUILD_COMMIT /app/BUILD_COMMIT
COPY --chown=node:node deploy/entrypoint.sh /usr/local/bin/gptdba-entrypoint

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["sh", "/usr/local/bin/gptdba-entrypoint"]
