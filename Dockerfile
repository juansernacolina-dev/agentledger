# syntax=docker/dockerfile:1.7
#
# Release images for AgentLedger, built from one workspace build:
#
#   docker build --target api    -t agentledger-api .     # API; also runs migrations and the demo seed
#   docker build --target worker -t agentledger-worker .  # run worker
#   docker build --target web    -t agentledger-web .     # server-rendered web app
#
# See docs/operations/deployment.md for how they fit together.

ARG NODE_IMAGE=node:22.12-bookworm-slim

# ---------------------------------------------------------------- build ----
FROM ${NODE_IMAGE} AS build
# Prisma's query engine needs OpenSSL at build time (generate) and at runtime.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Installed with npm: Corepack in some Node 22 releases can't verify npm's rotated signing keys.
RUN npm install --global pnpm@9.12.0
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1

COPY . .
# No lockfile is committed yet, so dependencies resolve from package.json ranges (as in CI).
RUN pnpm install --no-frozen-lockfile
RUN pnpm --filter "./packages/*" build \
 && pnpm --filter @agentledger/api --filter @agentledger/worker build \
 && AGENTLEDGER_WEB_STANDALONE=1 pnpm --filter @agentledger/web build
# Self-contained production bundles: the package's `files` plus its production
# dependencies, with the workspace packages copied in.
RUN pnpm --filter @agentledger/api deploy --prod /out/api \
 && cd /out/api && node_modules/.bin/prisma generate --schema prisma/schema.prisma
RUN pnpm --filter @agentledger/worker deploy --prod /out/worker

# ------------------------------------------------------------------ api ----
FROM ${NODE_IMAGE} AS api
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    API_PORT=4000
WORKDIR /app
COPY --from=build --chown=node:node /out/api ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.API_PORT || 4000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["serve"]

# --------------------------------------------------------------- worker ----
FROM ${NODE_IMAGE} AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/worker ./
USER node
CMD ["node", "dist/index.js"]

# ------------------------------------------------------------------ web ----
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/web/server.js"]
