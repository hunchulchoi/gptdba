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

# TLS to the app store: the database's CA certificate (public) arrives in GPTDBA_DATABASE_SSL_CA, as PEM or as the
# one-line base64 of the PEM (safer in env editors), and is written to the file DATABASE_URL names:
# ...?sslmode=verify-full&sslrootcert=/tmp/gptdba-db-ca.crt (docs/runbooks/deploy.md).
if [ -n "${GPTDBA_DATABASE_SSL_CA:-}" ]; then
  case "$GPTDBA_DATABASE_SSL_CA" in
    *"-----BEGIN"*) printf '%s\n' "$GPTDBA_DATABASE_SSL_CA" > /tmp/gptdba-db-ca.crt ;;
    *) printf '%s' "$GPTDBA_DATABASE_SSL_CA" | base64 -d > /tmp/gptdba-db-ca.crt ;;
  esac
  chmod 0644 /tmp/gptdba-db-ca.crt
fi

if [ "${GPTDBA_MIGRATE_ON_START:-false}" = "true" ]; then
  echo "gptdba: running migrations (GPTDBA_MIGRATE_ON_START=true)"
  # Fails fast: with `set -e` a refused or failed migration stops the container before the server starts.
  node apps/server/dist/store/postgres/migrateCli.js
fi

exec node apps/server/dist/main.js
