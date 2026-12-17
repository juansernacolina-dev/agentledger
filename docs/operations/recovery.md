# Recovery guide

What to do when something goes wrong while running AgentLedger: a lost request, an API restart, an interrupted evaluation, a leaked token or a damaged database. Settings are listed in [providers.md](providers.md).

## What survives a restart

Everything the API knows is in PostgreSQL: workspaces, tokens, agent versions, runs, trace events, approval requests and evaluations. The API keeps no state of its own between requests, except the list of evaluations it is judging at that moment (see below). Redis holds nothing yet: there are no queue consumers. Restarting the API or the worker therefore loses no data; at most it interrupts the requests that were in flight.

Records that describe what happened cannot be changed afterwards. Database triggers refuse `UPDATE` and `DELETE` on agent versions, suite versions, trace events, decided approval requests, case results and completed evaluations. Recovery never means editing those rows: it means retrying, deciding, starting a new run or publishing a new version.

## Error codes and what to do

`apps/api/test/operations-docs.test.ts` checks that every code in this table is one the API can answer.

<!-- codes:start -->
| Code | Where | What it means | What to do |
|---|---|---|---|
| `trace_event_conflict` | trace append | A stored sequence number holds different content. Also happens when an event stored under older redaction rules is resent, because the stored copy is redacted differently. | Read the stored events with `GET …/trace-events?after=` and continue from `details.nextSequence`; never resend different content under a used number. |
| `trace_sequence_gap` | trace append | The batch skips a sequence number. | Resend from `details.nextSequence`. |
| `budget_exceeded` | trace append | The batch went past the run's step, duration or retry budget. The events before the breach are stored and the run is `failed`. | Nothing to repair: the run is final and `details.breach` says why. Publish a version with a larger budget if the limit was wrong, and start a new run. |
| `run_not_accepting_trace` | trace append | The run is not running (finished, failed or cancelled). | Start a new run. |
| `run_awaiting_approval` | trace append | The run is paused at an approval gate. | Decide the request in the review inbox (`/workspaces/:workspaceId/approvals`), then continue. |
| `approval_not_pending` | approval decision | Someone already decided, or the run ended. | Reload the request; the first decision stands. |
| `evaluation_in_progress` | evaluation resume | This API process is still judging the evaluation. | Wait for that request to finish; resume only after it is gone. |
| `fixtures_unavailable` | evaluation start or resume | A case names no trace fixture, or one that cannot be read. | Ship the fixture (or publish a suite version that names a readable one) and try again. |
| `evaluation_not_completed` | comparison | One side is still `running`. | Resume it (below), then compare. |
<!-- codes:end -->

### A request was lost

Every write that a client is expected to retry is safe to repeat:

- **Trace batches.** Resending events that are already stored is a no-op (`200`, counted as `replayed`), so after a timeout resend the same batch. If the run hit its budget in the lost request, the retry answers `run_not_accepting_trace` and the run's `lifecycle.failureReason` says what happened.
- **Approval decisions.** A decision is taken once under the run's row lock; a retry answers `approval_not_pending` and the first decision stands.
- **Publishing.** An identical agent config answers `409 version_unchanged` and an identical suite definition `200` with `unchanged: true`, so a retry never creates a second version.

Creating a run (`POST …/runs`) is not idempotent: a retry queues a second run. Cancel the extra one with `POST …/runs/:runId/cancel`.

### An evaluation is stuck in `running`

A fixture evaluation is judged inside the `POST …/evaluation-runs` request. If the API restarts or loses its database connection meanwhile, the evaluation stays `running` with some case results stored. Finish it with:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:4000/v1/workspaces/<workspaceId>/evaluation-runs/<evaluationRunId>/resume
```

(`editor` role or higher). Cases that already have a result keep it, the others are replayed, and the evaluation completes; the response reports `resumed: true` and how many cases it ran (`casesRun`). Calling it on a completed evaluation changes nothing and answers `resumed: false`. While one request (the original or another resume) is judging the evaluation in the same API process, a second one answers `409 evaluation_in_progress`. That guard lives in the process: with more than one API instance, resume only evaluations whose original request has certainly ended (for example after the restart that interrupted it).

A case whose run was created just before the crash, but whose result was never stored, gets a fresh run on resume. The earlier run stays `queued` and is referenced by nothing; cancel it if it clutters the run list.

### A token leaked

Tokens are stored as SHA-256 hashes, so a leaked token cannot be read back from the database, only revoked. There is no API route for that yet; set `revoked_at` on its row:

```sql
UPDATE api_tokens SET revoked_at = now()
WHERE user_id = '<userId>' AND revoked_at IS NULL;
```

Revoked tokens answer `401` from the next request on. `db:seed` issues new tokens on every run without revoking the old ones; revoke them the same way when a seeded database is shared.

### Telemetry

An invalid telemetry setting stops the API or worker at startup with an error naming the variable; fix it or set `AGENTLEDGER_OTEL=off`. Once running, telemetry never affects requests: if the collector is down, spans and metrics that cannot be exported are dropped. To follow one run, filter spans by the route template, for example `POST /v1/workspaces/:workspaceId/runs/:runId/trace-events`; a client that sends a W3C `traceparent` header gets its requests in its own trace.

## Database

### Backup and restore

```bash
pg_dump --format=custom --file=agentledger.dump "$DATABASE_URL"
createdb agentledger_restored
pg_restore --no-owner --dbname=agentledger_restored agentledger.dump
DATABASE_URL=postgresql://…/agentledger_restored pnpm --filter @agentledger/api db:deploy
```

Restore into an empty database. `db:deploy` afterwards applies only migrations newer than the backup, so a backup from an older release can be brought up to date. The append-only triggers are part of the schema and come back with it.

### A migration failed

`pnpm --filter @agentledger/api exec prisma migrate status` shows which migration failed. Not every migration file wraps itself in a transaction, so check what the failed one already created (tables, constraints, triggers) and undo that by hand. Then fix the cause (usually data that breaks a new constraint, or a missing privilege), mark the migration rolled back with `pnpm --filter @agentledger/api exec prisma migrate resolve --rolled-back <migration name>`, and run `db:deploy` again.

### Start over locally

```bash
docker compose down -v      # deletes the PostgreSQL and Redis volumes
docker compose up -d
pnpm --filter @agentledger/api db:deploy
pnpm --filter @agentledger/api db:seed
```

This deletes every run and evaluation. The seed is safe to re-run on its own: it upserts the demo records, skips fixture runs it already loaded and only adds new tokens.
