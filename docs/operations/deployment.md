# Release images and deployment

AgentLedger ships as three images built from one `Dockerfile` at the repository root. All three come from the same workspace build, so the API, worker and web app of one image set always share the same `@agentledger/contracts` code. Every setting they read is listed in [providers.md](providers.md); what to do when something breaks is in [recovery.md](recovery.md).

| Target | Contents | Runs as | Port | Health check |
|---|---|---|---|---|
| `api` | `pnpm deploy --prod` bundle of `apps/api`: compiled API, Prisma schema + migrations + generated client, the contracts package with its trace and suite fixtures, `docker-entrypoint.sh` | `node` | 4000 (`API_PORT`) | `GET /health` |
| `worker` | `pnpm deploy --prod` bundle of `apps/worker` | `node` | none | none (exits) |
| `web` | Next.js standalone server (built with `AGENTLEDGER_WEB_STANDALONE=1`) and its static files | `node` | 3000 (`PORT`) | `GET /health` |

```bash
docker build --target api    -t agentledger-api .
docker build --target worker -t agentledger-worker .
docker build --target web    -t agentledger-web .
```

The images are based on `node:22.12-bookworm-slim` (override with `--build-arg NODE_IMAGE=…`); the `api` image adds OpenSSL for Prisma's query engine. Development tooling, tests and sources are not in the runtime images. There is no committed lockfile yet, so a build resolves dependencies from the `package.json` ranges like CI does; two builds on different days can pick up different patch versions.

## The `api` image commands

| Command | What it does |
|---|---|
| `serve` (default) | Starts the API on `API_PORT`. |
| `migrate` | Runs `prisma migrate deploy` against `DATABASE_URL`, then exits. With `AGENTLEDGER_SEED_DEMO=true` it then loads the synthetic demo workspaces and prints a fresh API token per demo user. |
| `seed` | Loads the demo workspaces only (safe to repeat; every run prints new tokens, earlier ones stay valid). |
| anything else | Run as a command, e.g. `node -e "…"`. |

The demo seed is for local and throwaway environments: it creates fictional users with `admin`, `editor`, `reviewer` and `viewer` roles and prints their tokens to the container log. Never set `AGENTLEDGER_SEED_DEMO` where the log is shared or the data is real.

## Start order

1. PostgreSQL is reachable (`pg_isready`).
2. `api migrate` finishes with exit code 0. Migrations are forward-only; a failed one is handled as described in [recovery.md](recovery.md#a-migration-failed). Run one `migrate` at a time.
3. `api serve` (one or more instances; the API keeps no state between requests except the evaluations a process is judging, see [recovery.md](recovery.md)).
4. `web`, with `AGENTLEDGER_API_URL` pointing at the API and `AGENTLEDGER_API_TOKEN` set to a token of the account the web server reads as. The token stays on the web server.
5. `worker` is optional: it has no queue consumers yet, so it starts, reports its telemetry mode and exits with code 0. Run it once to check the image; do not restart it in a loop.

Stopping sends `SIGTERM`: the API closes its server and database connection and flushes telemetry; the web server stops accepting requests.

## Local stack with Compose

The `app` profile of `compose.yaml` builds the three images and starts them in that order next to PostgreSQL and Redis. Ports are bound to `127.0.0.1`.

```bash
cp .env.example .env              # set POSTGRES_PASSWORD (letters and digits: it is placed in a URL)
# first start: load the demo data and read a token from the migrate log
AGENTLEDGER_SEED_DEMO=true docker compose --profile app up -d --build
docker compose logs migrate       # "Local API tokens:" …
# put one token in .env as AGENTLEDGER_API_TOKEN, then recreate the web container
docker compose --profile app up -d --no-deps web
```

`pnpm app:up` and `pnpm app:down` are shortcuts for `docker compose --profile app up -d --build` and `… down`. The API answers on `http://localhost:${API_PORT:-4000}` and the web app on `http://localhost:${WEB_PORT:-3000}`. Use `--no-deps` when recreating `web` alone; otherwise Compose runs `migrate` (and, with the variable still set, the seed) again.

## Checks

The CI job `containers` builds all three targets, runs `migrate` with the demo seed against a PostgreSQL container, starts the API, the worker and the web app, waits for both health checks and loads a run list page through the web container.
