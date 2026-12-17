# Provider settings

AgentLedger needs no paid model API key. The seed data, the demo, every test and the CI pipeline run on recorded trace fixtures. This page lists the model providers an agent version can name, what each one does today, and every setting the processes read.

## Model providers

An agent version's `config.model.provider` is one of the values below (`AgentModelSchema` in `@agentledger/contracts`). `apps/api/test/operations-docs.test.ts` keeps this table equal to the contract.

<!-- providers:start -->
| Provider | Needs a key | What happens today |
|---|---|---|
| `fixture` | no | Runs replay recorded trace fixtures and are labelled `timingSource: "fixture"`, so their timings are never shown as measurements. This is what the seed, the demo and the fixture evaluations use. |
| `anthropic` | yes, once an adapter exists | The version can be published and runs can be queued; they are labelled `timingSource: "measured"`. Nothing calls the provider yet: no process reads a key, and the worker has no queue consumers, so a run only moves when something reports its trace through `POST …/runs/:runId/trace-events`. |
| `openai` | yes, once an adapter exists | Same as `anthropic`. |
<!-- providers:end -->

Evaluation runs accept `"mode": "fixture"` only. A fixture evaluation replays each case's recorded trace as a new run of the chosen agent version, whatever its provider, and judges it against that version's budget; the version's model settings (name, temperature, output tokens) do not change the result. That is why two versions can be compared without a key: the difference that shows up is the budget and tool policy each version enforces on the same recorded behaviour.

### Rules for a future live adapter

These follow from what the API already enforces, and a live adapter has to keep them:

- **Keys come from the environment of the process that calls the model, never from the agent version.** The version config schema is strict, so a version that carries an extra field such as `apiKey` is refused with `400 validation_failed`; versions are hashed and immutable, so a key stored there could never be removed.
- **Everything the model returns goes through `POST …/trace-events`.** The API redacts it before storing it and enforces the run's budget and approval gates there, so a live run gets the same redaction, budget stop and review pause as a replayed one.
- **Live timings are labelled `measured`** and fixture timings `fixture`; the web app already shows the two differently.

## Settings

Every environment variable a process reads. `apps/api/test/operations-docs.test.ts` checks that each variable read in `apps/*/src`, `apps/web/lib`, `packages/*/src` or the Prisma schema is listed here, and that each one listed for the API, worker or web app is really read.

<!-- settings:start -->
| Variable | Read by | Default | Meaning |
|---|---|---|---|
| `DATABASE_URL` | api | none (required) | PostgreSQL connection string for Prisma; also used by `db:deploy` and `db:seed` |
| `API_PORT` | api | `4000` | Port the API listens on (all interfaces); with the `app` profile, the host port the API container is published on |
| `AGENTLEDGER_OTEL` | api, worker | `off` | Telemetry: `off`, `otlp` or `console` |
| `OTEL_SERVICE_NAME` | api, worker | `agentledger-api` / `agentledger-worker` | Service name on spans and metrics |
| `AGENTLEDGER_VERSION` | api, worker | unset | Optional `service.version` |
| `AGENTLEDGER_OTEL_METRIC_INTERVAL_MS` | api, worker | `60000` | Metric export interval, 1,000–3,600,000 ms |
| `OTEL_EXPORTER_OTLP_*` | api, worker (OTel exporters) | endpoint `http://localhost:4318` | Collector endpoint, headers and timeout for `otlp` |
| `AGENTLEDGER_API_URL` | web | `http://localhost:4000` | API base URL, used on the server only |
| `AGENTLEDGER_API_TOKEN` | web | unset | API token the web server sends; never reaches the browser |
| `AGENTLEDGER_SEED_DEMO` | `docker-entrypoint.sh` (`migrate`) | `false` | `true` loads the synthetic demo workspaces after the migrations and prints their tokens; local use only |
| `AGENTLEDGER_WEB_STANDALONE` | `next build` (Dockerfile) | unset | `1` builds Next.js's standalone server for the release image |
| `WEB_PORT` | compose | `3000` | Host port of the web container (`app` profile) |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` / `POSTGRES_PORT` | compose | `agentledger` / required / `agentledger` / `5432` | Local PostgreSQL container |
| `REDIS_PORT` | compose | `6379` | Local Redis container |
| `TEST_DATABASE_URL` | unused | — | Reserved in `.env.example` for database-backed tests; no test reads it yet |
| `REDIS_URL` | unused | — | Reserved in `.env.example` for the run queue; no queue consumer exists yet |
<!-- settings:end -->

An invalid telemetry setting stops the API or worker at startup with an error naming the variable. There is no model key variable: none is needed, and none is read.
