#!/bin/sh
# Entry point of the API release image (Dockerfile target `api`).
#   serve    start the API (default)
#   migrate  apply pending Prisma migrations; with AGENTLEDGER_SEED_DEMO=true
#            also load the synthetic demo workspaces (prints local API tokens)
#   seed     load the synthetic demo workspaces only
# Anything else is run as a command, e.g. `node -e …`.
set -eu

case "${1:-serve}" in
  serve)
    exec node dist/main.js
    ;;
  migrate)
    node_modules/.bin/prisma migrate deploy --schema prisma/schema.prisma
    if [ "${AGENTLEDGER_SEED_DEMO:-false}" = "true" ]; then
      exec node dist/seed.js
    fi
    ;;
  seed)
    exec node dist/seed.js
    ;;
  *)
    exec "$@"
    ;;
esac
