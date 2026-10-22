#!/bin/sh
# Container entrypoint: optional migration step, then the server (exec so SIGTERM reaches node).
set -eu

cd /app

# Build identity for /api/v1/health: "<package version>+<git commit>" unless the environment already sets GPTDBA_VERSION.
if [ -z "${GPTDBA_VERSION:-}" ]; then
  pkg="$(node -p "require('./apps/server/package.json').version")"
  commit="$(cat /app/BUILD_COMMIT 2>/dev/null || echo unknown)"
  GPTDBA_VERSION="${pkg}+${commit}"
  export GPTDBA_VERSION
fi

if [ "${GPTDBA_MIGRATE_ON_START:-false}" = "true" ]; then
  echo "gptdba: running migrations (GPTDBA_MIGRATE_ON_START=true)"
  # Fails fast: with `set -e` a refused or failed migration stops the container before the server starts.
  node apps/server/dist/store/postgres/migrateCli.js
fi

exec node apps/server/dist/main.js
