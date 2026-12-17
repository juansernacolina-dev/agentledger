# AgentLedger

**Evaluation and governance for AI agents.** AgentLedger runs the same evaluation suite against two versions of an agent and shows the exact trace, assertion and tool decision behind every regression.

> **Status:** early development, following a 6-week roadmap (see below). The core demo runs on synthetic fixtures and needs no paid model API key.

## The problem

A faster agent isn't necessarily a better one. When a team ships a new agent version, they need to know:

- which test cases got worse, and why
- which step or tool call caused the failure
- whether a sensitive action was attempted without review
- whether a run stayed within its budget

AgentLedger answers these with recorded traces, repeatable assertions and side-by-side version comparisons.

## Demo workflow

1. Run two fictional support-agent versions on the same 20 cases
2. See that the faster version fails three policy assertions
3. Drill into the failing tool step in the trace
4. Find a sensitive mock action paused, waiting for human approval

## Planned features

- Versioned agents, runs, steps and evaluation results
- Trace waterfall with redacted inputs and outputs, step durations and failures
- Repeatable fixture-based assertions for schemas, expected values, citations and tool policy
- Version comparison and a regression view
- Honest labeling of fixture-based timing and estimated cost
- Human review inbox for sensitive mock tool requests, with an audit trail
- Run budgets, timeouts and bounded retries

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js, TypeScript |
| API | Fastify |
| Database | PostgreSQL, Prisma |
| Queue | Redis, BullMQ |
| Validation | Zod |
| Testing | Vitest, Playwright |
| Observability | OpenTelemetry (optional) |

## Architecture

```mermaid
flowchart LR
  Suite[Agent version + fixture suite] --> Worker[Run worker]
  Worker --> Trace[Redacted trace]
  Trace --> Assert[Deterministic assertions]
  Assert --> Report[Comparison report]
  Worker -. sensitive request .-> Review[Human review inbox]
```

**Core entities:** Workspace, AgentDefinition, AgentVersion, AgentRun, AgentStep, ToolInvocation, EvaluationSuite, EvaluationCase, AssertionResult, ApprovalRequest, AuditEntry.

## Design rules

- Agent versions are immutable, and every run links to exactly one version.
- Sensitive inputs and outputs are redacted before they are stored.
- Trace content is untrusted and can never authorize an action.
- Sensitive actions stay paused until an authorized person decides.
- Over-budget runs stop and report why.
- Workspaces are fully isolated from each other.

## Roadmap

| Week | Focus | Status |
|---|---|---|
| Week 1 | **W01-01 + CI** — Scaffold pnpm workspace with web, api and worker packages, add shared run contract with valid and invalid fixture tests, add Compose stack for PostgreSQL and Redis | ✅ Done |
| Week 2 | **Runs & traces** — Add Fastify API with Prisma schema for workspaces and roles, add immutable agent versions, store runs linked to versions, add trace events with redaction | ✅ Done |
| Week 3 | **Run views** — Add run detail and trace endpoints, add run list, add trace waterfall | ✅ Done |
| Week 4 | **Evaluations** — Add evaluation suites and assertions, add fixture runner, compare agent versions, add regression view | ✅ Done |
| Week 5 | **Safety & limits** — Pause sensitive mock actions for approval, add review inbox and audit trail, enforce budgets and bounded retries | ✅ Done |
| Week 6 | **Release** — Instrument API and worker with OpenTelemetry, add recovery guide and provider settings, add release images, add end-to-end tests and API docs | Planned |

## Getting started

Local PostgreSQL and Redis run with Docker Compose:

```bash
cp .env.example .env        # then set POSTGRES_PASSWORD
docker compose up -d
```

See [`infra/README.md`](infra/README.md) for details.

The whole app also runs from release images: `docker compose --profile app up -d --build` (or `pnpm app:up`) builds the `api`, `worker` and `web` targets of the root `Dockerfile`, applies the migrations and starts the API on port 4000 and the web app on port 3000. See [Release images and deployment](docs/operations/deployment.md) for the first start with demo data.

### API

```bash
pnpm install                              # also generates the Prisma client
pnpm --filter "./packages/*" build       # shared contracts and telemetry
pnpm --filter @agentledger/api db:deploy  # apply migrations to DATABASE_URL
pnpm --filter @agentledger/api db:seed    # synthetic workspaces; prints local API tokens
pnpm --filter @agentledger/api dev        # http://localhost:4000
```

Requests use `Authorization: Bearer <token>`. Workspace roles, from least to most privileged: `viewer`, `reviewer`, `editor`, `admin`. A workspace you are not a member of answers `404`, exactly like one that does not exist.

| Method | Path | Role |
|---|---|---|
| `GET` | `/health` | public |
| `GET` | `/v1/workspaces` | any signed-in user (lists own workspaces) |
| `POST` | `/v1/workspaces` | any signed-in user (becomes `admin`) |
| `GET` | `/v1/workspaces/:workspaceId` | `viewer` |
| `GET` | `/v1/workspaces/:workspaceId/members` | `admin` |
| `GET` | `/v1/workspaces/:workspaceId/agents` | `viewer` |
| `POST` | `/v1/workspaces/:workspaceId/agents` | `editor` |
| `GET` | `/v1/workspaces/:workspaceId/agents/:agentId` | `viewer` |
| `GET` | `/v1/workspaces/:workspaceId/agents/:agentId/versions` | `viewer` (newest first, without config) |
| `POST` | `/v1/workspaces/:workspaceId/agents/:agentId/versions` | `editor` |
| `GET` | `/v1/workspaces/:workspaceId/agents/:agentId/versions/:version` | `viewer` (full config) |
| `POST` | `/v1/workspaces/:workspaceId/runs` | `editor` |
| `GET` | `/v1/workspaces/:workspaceId/runs` | `viewer` (newest first; `agentId`, `status`, `limit` ≤ 100, `cursor`) |
| `GET` | `/v1/workspaces/:workspaceId/runs/:runId` | `viewer` (with input and steps from the trace) |
| `POST` | `/v1/workspaces/:workspaceId/runs/:runId/cancel` | `editor` |
| `POST` | `/v1/workspaces/:workspaceId/runs/:runId/trace-events` | `editor` (up to 100 events per request) |
| `GET` | `/v1/workspaces/:workspaceId/runs/:runId/trace-events` | `viewer` (redacted events by sequence; `after`, `limit` ≤ 500) |
| `GET` | `/v1/workspaces/:workspaceId/runs/:runId/trace` | `viewer` (run + trace waterfall) |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-suites` | `viewer` |
| `POST` | `/v1/workspaces/:workspaceId/evaluation-suites` | `editor` (`{ "definition" }`, ≤ 256 KB) |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-suites/:suiteId` | `viewer` (with versions, newest first) |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-suites/:suiteId/versions/:version` | `viewer` (full definition) |
| `POST` | `/v1/workspaces/:workspaceId/evaluation-runs` | `editor` |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-runs` | `viewer` (newest first, `limit` ≤ 50) |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId` | `viewer` (with case results) |
| `POST` | `/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId/resume` | `editor` (finishes an interrupted evaluation) |
| `GET` | `/v1/workspaces/:workspaceId/evaluation-comparisons?baseline=&candidate=` | `viewer` |
| `GET` | `/v1/workspaces/:workspaceId/approvals` | `viewer` (newest first; `status`, `runId`, `limit` ≤ 100) |
| `GET` | `/v1/workspaces/:workspaceId/approvals/:approvalId` | `viewer` |
| `POST` | `/v1/workspaces/:workspaceId/approvals/:approvalId/decision` | `reviewer`, not the person who started the run |

Errors share one shape: `{ "error": { "code": "...", "message": "...", "details"?: ... } }`.

**Agent versions are immutable.** Publishing a config (model, instructions, tools, budget — validated by `AgentVersionConfigSchema` in `@agentledger/contracts`) stores it as the next version number. A version can never be edited or deleted: the API answers `PUT`/`PATCH`/`DELETE` with `405 version_immutable`, and a database trigger rejects `UPDATE` and `DELETE` on `agent_versions`. Each version stores a SHA-256 `configHash` of its key-sorted JSON; publishing a config identical to the latest version returns `409 version_unchanged`. Send `expectedLatestVersion` (or `null` for the first version) to get `409 version_conflict` instead of silently publishing on top of someone else's change. The seed adds a demo `refund-assistant` agent with two versions in `acme-support`.

**Runs stay linked to one version.** `POST …/runs` with `{ "agentId", "version"?, "input" }` queues a run on that version (default: the latest) and copies its budget onto the run; `input` is a JSON object of at most 32 KB. Runs of `fixture` models are labelled `timingSource: "fixture"` so replayed timings are never shown as measurements. Responses carry the run in the shared contract shape (`run`, with `steps` filled in once traces are recorded), plus `lifecycle` (`createdById`, `startedAt`, `failureReason`). Status changes follow the contract's `RUN_STATUS_TRANSITIONS`; an invalid move, such as cancelling a finished run, answers `409 invalid_run_transition`. In PostgreSQL a composite foreign key keeps each run, its agent and its version in one workspace, CHECK constraints tie `startedAt`/`finishedAt`/`failureReason` to the status, and a trigger rejects deleting a run or changing anything but its status fields. Runs of other workspaces answer `404 run_not_found`.

**Traces are redacted before they are stored.** A worker reports each step attempt as a `step_started` event (index, kind, name, tool, input) and a `step_finished` event (status, output or error), numbered per run from `sequence` 0; event and step IDs come from the worker, so replaying a fixture gives the same IDs. The API redacts input, output and error text with the contract's rules (secret and personal field names, plus emails, API keys and bearer tokens, Luhn-valid card numbers and international phone numbers inside text) and stores only the redacted copy, with a `redactions` list of the paths that were removed. Re-sending stored events is a no-op (`200`, counted as `replayed`), so batches can be retried; a stored sequence with different content answers `409 trace_event_conflict` and a skipped sequence `409 trace_sequence_gap` (both with `details.nextSequence`). Events that break the step rules — index order, one start and one finish per attempt, retries only after a failed attempt — answer `422 invalid_trace` with the issues and change nothing, and only `running` runs take new events (`409 run_awaiting_approval` for a paused run, `409 run_not_accepting_trace` otherwise). In PostgreSQL, `trace_events` is keyed by run and sequence, tied to the run's workspace by a composite foreign key, and a trigger rejects `UPDATE`, `DELETE` and inserts into runs that are not running or paused.

**Over-budget runs stop and report why.** The run's budget (copied from its agent version) limits the number of steps, how far into the run an event may come (`maxDurationMs`, the run's timeout on its own timeline) and the retries per step. The first event that goes past any of them ends the run: the events before it in the batch are stored, it and everything after it are not, and the run moves to `failed` with a reason such as `Budget exceeded: step step_lookup started retry 2, but the run allows 1 retry per step.` in the same write (in PostgreSQL, the same transaction under the run's row lock). The append answers `409 budget_exceeded`; `details` holds the run's `budget`, the `breach` (`limit` = `max_steps` / `max_duration_ms` / `max_retries`, the event's `sequence` and `stepId`, `allowed`, `actual`, `message`), how many events were `appended` and `replayed`, `nextSequence` and `runStatus: "failed"`. The reason shows as the run's `lifecycle.failureReason` in the API and on the run pages, and later appends answer `409 run_not_accepting_trace`. The check is the contract's `findBudgetBreach`; fixture replays and evaluation runs still check the whole recorded trace against the budget before storing anything.

**Sensitive steps pause for a reviewer.** A step that finishes with `pending_approval` (an approval gate, or a mock tool call such as a refund) opens an approval request and pauses the run in the same write; the append response lists the new request under `approvals`. The request records the step, attempt and tool, the step's redacted output as the requested action, and `requestedAt` on the run's own timeline (start + event offset). The waiting step must be the last new event of its batch, and a paused run takes no new events (`409 run_awaiting_approval`) until someone decides; retried batches are still accepted. `POST …/approvals/:approvalId/decision` with `{ "decision": "approve" | "reject", "note"? }` is open to reviewers, editors and admins, but never to the person who started the run (`403 self_approval`). Approving resumes the run once none of its other requests is open; rejecting needs a note and fails the run with `A reviewer rejected step "<name>": <note>`. Notes are redacted like trace text. A decision is final (`409 approval_not_pending`), and a run that ends while a request is open (for example, cancelled) closes it as `cancelled`. In PostgreSQL the request and the run change in one transaction under the run's row lock (so concurrent decisions have one winner), composite foreign keys tie each request to its run and to the trace event that asked for it, CHECK constraints tie the reviewer, time and note to the status, and a trigger rejects deleting a request or changing it after its decision. The seed adds `run_acmerefundoverlimit`, a `refund-assistant` v1 run replayed from `refund-over-limit` that waits at its approval gate.

**An eight-step fixture replays with stable IDs.** `loadTraceFixture` (`apps/api/src/traces/fixture.ts`) replays a trace fixture from `@agentledger/contracts` into an existing run: it checks the trace against the run's budget first, starts a queued run, appends the redacted events through the trace store and moves the run to the status the trace ends in (succeeded, failed or paused). Loading it again is a no-op. The seed uses it to add `run_acmerefund8steps`, a finished `refund-assistant` v1 run replayed from `refund-eight-steps` (18 events, IDs `evt_refund8e00`…`evt_refund8e17`, labelled `timingSource: "fixture"`); the fixture's fictional contact details and credentials are stored only as `[REDACTED:…]` markers.

**A run can be inspected without a model key.** `GET …/runs/:runId/trace` reads only stored data and returns the run (contract `steps` filled in) plus a `waterfall`: one entry per step with its kind, tool, status, start offset and duration, every attempt of a retried step with its redacted input, output, error and `redactions`, the `sequence` numbers it was built from, and a summary (steps, attempts, failed attempts, retried and still-running steps, redaction count, last offset). Its `timingSource` says whether the offsets are a fixture replay or measured. A step still in progress appears in the waterfall as `running` but not in the contract `steps`, which stop at the first unfinished step. `GET …/runs/:runId/trace-events` pages through the raw redacted events: pass the last `sequence` read as `after`; `nextAfter` is `null` on the last page. The run list does not read traces, so its runs have empty `steps`.

**Evaluation suites are versioned like agents.** `POST …/evaluation-suites` takes a suite definition (the contract's `EvaluationSuiteSchema`; invalid ones answer `422 invalid_suite` with the issues). The first publish of a slug creates the suite; later publishes store the next immutable version, unless the key-sorted SHA-256 `definitionHash` equals the latest one, which answers `200` with `unchanged: true`. Publishes of one suite are serialised by a row lock, so concurrent publishes get consecutive numbers. A trigger rejects `UPDATE` and `DELETE` on `evaluation_suite_versions`. The seed publishes `refund-support` (one case) and `support-desk` (twenty cases over ten recorded traces) in `acme-support`. Running `support-desk` against `refund-assistant` v1 passes all twenty cases and gives the same stored results every time; v2's tighter budget (six steps, one retry) rejects the six cases whose traces need more steps or a second retry.

**Fixture evaluations replay each case and store every assertion result.** `POST …/evaluation-runs` with `{ "suiteId", "suiteVersion", "agentId", "agentVersion", "mode": "fixture" }` judges one exact agent version against one exact suite version. Each case names a trace fixture (`fixture` in the case); if any case has none or names one that cannot be read, the request answers `422 fixtures_unavailable` with the case keys and nothing is stored. Otherwise the fixture runner (`apps/api/src/evaluations/fixture-runner.ts`) creates one `fixture` run of the agent version per case with the case's input, replays the fixture into it, runs the case's assertions over the stored redacted trace and records the result: `passed`, `failed` (with every assertion's message and evidence) or `error` when the trace does not fit the version's budget (`trace_rejected` with the issues; the run is cancelled). The evaluation then completes with counts per outcome. If the API stops while an evaluation is being judged, `POST …/evaluation-runs/:evaluationRunId/resume` finishes it: cases that already have a result keep it, so no case is judged twice, and a case whose run was created just before the crash gets a fresh run. Resuming a completed evaluation changes nothing, and a second resume while this API process is still judging the evaluation answers `409 evaluation_in_progress` (see the [recovery guide](docs/operations/recovery.md)). In PostgreSQL, composite foreign keys keep the evaluation, suite version, agent version and judged runs in one workspace, CHECK constraints tie the counts and outcomes together, case results are append-only and only accepted while the evaluation is running, and an evaluation only changes once, from `running` to `completed`.

**Comparisons show what changed between two agent versions.** `GET …/evaluation-comparisons?baseline=<evaluationRunId>&candidate=<evaluationRunId>` compares two completed evaluations of the same suite version (otherwise `409 suite_version_mismatch` or `409 evaluation_not_completed`). Every case, in suite order, is `regressed` (passed, now failed or errored), `fixed`, `still_failing` or `still_passing`, with each side's outcome, judged run ID (to open its trace) and error. For each assertion that failed on either side the response gives both messages and both evidence records (step, event sequence, pointer, expected/actual), marked `regressed`, `fixed` or `still_failing`. The `verdict` is `regressed` as soon as one case regressed. The comparison is computed from stored results only (`apps/api/src/evaluations/compare.ts`), so it repeats exactly; on the seed data, `support-desk` v1 → v2 regresses the six cases whose traces exceed v2's budget.

### Operations

- [Provider settings](docs/operations/providers.md) — which model providers an agent version can name and what each does today (only `fixture` runs; no paid key is needed or read), and every environment variable the API, worker and web app read.
- [Release images and deployment](docs/operations/deployment.md) — the `api`, `worker` and `web` images, the API image's `migrate`/`seed` commands, start order and the Compose `app` profile.
- [Recovery guide](docs/operations/recovery.md) — retrying lost requests, error codes and what to do about them, resuming interrupted evaluations, revoking a leaked token, backup and restore, failed migrations.

### Observability

The API and the worker report traces and metrics with OpenTelemetry. It is off by default; `@agentledger/telemetry` starts the SDK from the environment, and an invalid setting stops the process at startup:

| Variable | Meaning |
|---|---|
| `AGENTLEDGER_OTEL` | `off` (default), `otlp` (OTLP over HTTP) or `console` (print to stdout, for local debugging) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL for `otlp` (default `http://localhost:4318`); the other standard `OTEL_EXPORTER_OTLP_*` variables (headers, timeout) apply too; payloads are OTLP/JSON |
| `OTEL_SERVICE_NAME` | Overrides the service name (`agentledger-api`, `agentledger-worker`) |
| `AGENTLEDGER_VERSION` | Optional `service.version` |
| `AGENTLEDGER_OTEL_METRIC_INTERVAL_MS` | Metric export interval, 1,000–3,600,000 ms (default 60,000) |

Every API request gets one server span named after its route template (`POST /v1/workspaces/:workspaceId/runs/:runId/trace-events`; unknown paths are `unmatched`) with method, status code and the error envelope's `code`, and one `http.server.request.duration` measurement with the same labels. An incoming W3C `traceparent` header joins the caller's trace. A fixture evaluation adds an `evaluation.run` span with one `evaluation.case` child per case (case key, judged run ID, outcome). Counters: `agentledger.trace_appends` (by result: stored, replayed, budget_exceeded, awaiting_approval, not_accepting, conflict, invalid), `agentledger.trace_events.stored` / `.replayed`, `agentledger.approvals.opened`, `agentledger.approvals.decided` (by decision), `agentledger.evaluation.cases` (by outcome) and `agentledger.evaluation.runs`.

Telemetry carries only labels the code controls: route templates (never the URL, its IDs or query string), status and error codes, outcome enums, record IDs and counts. Request bodies, headers, tokens, trace text, approval notes and exception messages are never recorded; a failed span keeps the error's class name only. `apps/api/test/telemetry.test.ts` plants a secret, an email address and step text in a run and checks that none of them (nor the tokens) appear in any exported span or metric. The SDK is flushed when the process shuts down (`SIGTERM`/`SIGINT`).

### Web

```bash
export AGENTLEDGER_API_URL=http://localhost:4000   # default
export AGENTLEDGER_API_TOKEN=<a token printed by db:seed>
pnpm --filter @agentledger/web dev                 # http://localhost:3000
```

The web app is rendered on the server and reads from the API (its one write is a reviewer's decision on an approval request, sent by a server action); the token stays on the server and is never sent to the browser. The home page lists the token's workspaces, and `/workspaces/:workspaceId/runs` lists that workspace's runs, newest first, 25 per page: agent and version, status (with the failure reason), creation time in UTC, duration and timing source. Status and agent filters and the page cursor live in the URL (`?status=failed&agent=agt_…&cursor=…`), so a filtered page can be shared or reloaded; unknown filter values are ignored. Fixture runs are labelled "Recorded (fixture)" and show no wall-clock duration, because replaying a fixture takes milliseconds and says nothing about the recorded run. A workspace the token cannot see answers 404, like an unknown one.

Each run ID links to `/workspaces/:workspaceId/runs/:runId`, the run's trace page: agent and version, status, timestamps and budget, then a waterfall with one row per step and one bar per attempt (failed attempts in red before their retry, an unfinished attempt drawn to the end of the trace), positioned by the offsets in the trace. Below it, every attempt shows its stored input, output and error with sorted keys, the event sequences it came from, and which paths redaction removed and why — the page only ever shows the redacted values the API stored. The timing note says whether the offsets were recorded in a fixture or reported by a worker.

`/workspaces/:workspaceId/evaluations` lists the workspace's recent evaluations (suite and agent version, passed/failed/errored counts) and suggests a comparison: the newest completed evaluation against an older one of the same suite version, preferably of another agent version. Any two completed evaluations can be picked in the form. The comparison page (`…/evaluations/compare?baseline=evr_…&candidate=evr_…`) starts with the verdict and the counts of regressed, still failing, fixed and still passing cases, then shows the cases that need attention — regressions first, in suite order. For each case it shows both sides' outcome and error, and for every assertion that failed on either side both messages and their evidence (step, trace event, pointer, expected and actual values), with links to the judged runs' traces at the evidence step. Cases that pass on both sides are folded away. Evaluations of different suite versions, unknown IDs and unfinished evaluations get an explanation instead of a comparison.

`/workspaces/:workspaceId/approvals` is the review inbox: requests waiting for a decision, newest first, with the step, its tool and a link to the run (`?status=approved|rejected|cancelled|all` shows the others). A request's page (`…/approvals/apr_…`) shows what the agent wants to do (the step's redacted output), the run's status and who started it, and — for reviewers, editors and admins while the request is pending — Approve and Reject buttons with a note (required to reject). The API stays the authority: a refused decision (the run's own creator, a request someone else already decided) comes back to the page with an explanation, and nothing changes. Each request page and each run's trace page end with the run's audit trail: every request in trace order, followed by who approved or rejected it, when, and their (redacted) note, or that it was closed when the run ended.

Checks (the same ones CI runs on every push to `main` and every pull request):

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```
