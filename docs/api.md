# API reference

The AgentLedger API is a JSON-over-HTTP service (Fastify, `apps/api`). It stores agent versions, runs and their redacted traces, approval requests for paused steps, and evaluations of agent versions against versioned suites. Request and response shapes come from the shared Zod contracts in `@agentledger/contracts`; this page lists what each route does, who may call it and every error code it can answer.

`apps/api/test/api-docs.test.ts` keeps this page equal to the code: the endpoint table must list exactly the registered routes, each route's access rule is probed with one member per role, and the error table must hold every error code the API sends, with its status.

## Conventions

- **Base URL.** `http://localhost:4000` in development (`API_PORT`). Every route except `/health` lives under `/v1`.
- **Authentication.** `Authorization: Bearer <token>`. Tokens start with `alk_`; only their SHA-256 is stored. `pnpm --filter @agentledger/api db:seed` prints a fresh token for each demo user. A missing, malformed or revoked token answers `401 unauthorized` before anything else is looked up.
- **Roles.** Workspace roles, from least to most privileged: `viewer` (read agents, runs, traces, approvals and evaluations), `reviewer` (also decide on paused steps), `editor` (also publish agent versions and suites, start and cancel runs, report trace events, start evaluations), `admin` (also see the members). Each role includes the ones before it. Too low a role answers `403 forbidden`.
- **Tenant isolation.** A workspace you are not a member of answers `404 workspace_not_found`, byte for byte like a workspace that does not exist. IDs from another workspace resolve to nothing in yours (`404 *_not_found`).
- **IDs.** `<prefix>_<6–32 lowercase letters or digits>`: `ws_`, `agt_`, `agv_`, `run_`, `step_`, `evt_`, `apr_`, `evs_`, `esv_`, `evr_`. A malformed ID answers the same 404 as an unknown one.
- **Bodies and queries are strict.** Unknown fields and query parameters answer `400 validation_failed` with `details: [{ path, message }]`. JSON bodies only.
- **Errors** share one shape: `{ "error": { "code": "…", "message": "…", "details"?: … } }`. `code` is stable; `message` is for people.
- **Times** are ISO 8601 UTC strings. Runs replayed from fixtures carry `timingSource: "fixture"`: their offsets are the fixture's timeline, not measurements.
- **Untrusted text.** Trace input, output, errors and approval notes are redacted (secrets, emails, card numbers, phone numbers and sensitive field names) before they are stored, and are only ever returned as JSON data.

## Endpoints

Access: `public` needs no token, `signed in` needs any valid token, a role is the lowest workspace role that may call the route.

<!-- endpoints:start -->
| Method | Path | Access | What it does |
|---|---|---|---|
| GET | `/health` | public | Liveness: `{ "status": "ok" }`. Does not touch the database. |
| GET | `/v1/workspaces` | signed in | The caller's workspaces with their role in each. |
| POST | `/v1/workspaces` | signed in | Creates a workspace `{ slug, name }`; the caller becomes its `admin`. |
| GET | `/v1/workspaces/:workspaceId` | viewer | One workspace and the caller's role. |
| GET | `/v1/workspaces/:workspaceId/members` | admin | Members with their roles. |
| GET | `/v1/workspaces/:workspaceId/agents` | viewer | Agents of the workspace. |
| POST | `/v1/workspaces/:workspaceId/agents` | editor | Creates an agent `{ slug, name, description? }`. |
| GET | `/v1/workspaces/:workspaceId/agents/:agentId` | viewer | One agent with its latest version number. |
| GET | `/v1/workspaces/:workspaceId/agents/:agentId/versions` | viewer | Versions, newest first, without their config. |
| POST | `/v1/workspaces/:workspaceId/agents/:agentId/versions` | editor | Publishes `{ config, notes?, expectedLatestVersion? }` as the next immutable version, with a key-sorted SHA-256 `configHash`. |
| GET | `/v1/workspaces/:workspaceId/agents/:agentId/versions/:version` | viewer | One version with its full config. |
| PUT | `/v1/workspaces/:workspaceId/agents/:agentId/versions/:version` | viewer | Always `405 version_immutable`: publish a new version instead. |
| PATCH | `/v1/workspaces/:workspaceId/agents/:agentId/versions/:version` | viewer | Always `405 version_immutable`. |
| DELETE | `/v1/workspaces/:workspaceId/agents/:agentId/versions/:version` | viewer | Always `405 version_immutable`. |
| POST | `/v1/workspaces/:workspaceId/runs` | editor | Queues a run `{ agentId, version?, input }` on one version (default: latest), copying its budget. `input` ≤ 32 KB of JSON. |
| GET | `/v1/workspaces/:workspaceId/runs` | viewer | Runs, newest first; `agentId`, `status`, `limit` ≤ 100 (default 25), `cursor` from `nextCursor`. |
| GET | `/v1/workspaces/:workspaceId/runs/:runId` | viewer | One run with its input and the steps built from its trace. |
| POST | `/v1/workspaces/:workspaceId/runs/:runId/cancel` | editor | Cancels a queued, running or paused run; open approval requests are cancelled with it. |
| GET | `/v1/workspaces/:workspaceId/runs/:runId/trace-events` | viewer | Stored (redacted) events in sequence order; `after` = last sequence read, `limit` ≤ 500 (default 100), `nextAfter` is null on the last page. |
| GET | `/v1/workspaces/:workspaceId/runs/:runId/trace` | viewer | The run plus its waterfall: steps, every attempt with redacted input/output/error, sequences and a summary. |
| POST | `/v1/workspaces/:workspaceId/runs/:runId/trace-events` | editor | Appends `{ events }` (≤ 100) to a running run. Resent events are replayed (`200`), new ones stored (`201`). A `pending_approval` step pauses the run and opens an approval request; an event past the budget fails the run. |
| GET | `/v1/workspaces/:workspaceId/approvals` | viewer | Approval requests, newest first; `status`, `runId`, `limit` ≤ 100 (default 50). |
| GET | `/v1/workspaces/:workspaceId/approvals/:approvalId` | viewer | One approval request: step, tool, redacted requested action, decision. |
| POST | `/v1/workspaces/:workspaceId/approvals/:approvalId/decision` | reviewer | `{ decision: "approve" \| "reject", note? }` (reject needs a note). Approving resumes the run once nothing else is open, rejecting fails it. Never by the person who started the run. |
| GET | `/v1/workspaces/:workspaceId/evaluation-suites` | viewer | Suites with their latest version. |
| POST | `/v1/workspaces/:workspaceId/evaluation-suites` | editor | Publishes `{ definition }` (≤ 256 KB): new suite by slug, new version when the definition changed, `200` with `unchanged: true` when it did not. |
| GET | `/v1/workspaces/:workspaceId/evaluation-suites/:suiteId` | viewer | One suite with its versions, newest first. |
| GET | `/v1/workspaces/:workspaceId/evaluation-suites/:suiteId/versions/:version` | viewer | One suite version with its full definition. |
| POST | `/v1/workspaces/:workspaceId/evaluation-runs` | editor | Judges `{ suiteId, suiteVersion, agentId, agentVersion, mode: "fixture" }`: one fixture run per case, every assertion result stored; answers the completed evaluation. |
| POST | `/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId/resume` | editor | Finishes an evaluation left `running`; a completed one answers `resumed: false`. |
| GET | `/v1/workspaces/:workspaceId/evaluation-runs` | viewer | Evaluations, newest first; `limit` ≤ 50 (default 20). |
| GET | `/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId` | viewer | One evaluation with its case results. |
| GET | `/v1/workspaces/:workspaceId/evaluation-comparisons` | viewer | `?baseline=&candidate=` (evaluation run IDs of the same suite version): cases `regressed`, `fixed`, `still_failing`, `still_passing`, assertions failing on either side with both messages and evidence, and a `verdict`. |
<!-- endpoints:end -->

## Error codes

What to do about the codes a client is expected to handle (retries, conflicts, interrupted evaluations) is in the [recovery guide](operations/recovery.md).

<!-- errors:start -->
| Status | Code | Meaning |
|---|---|---|
| 400 | `validation_failed` | The body, query or a path value does not match the contract; `details` lists each issue. |
| 4xx | `bad_request` | Fastify refused the request before the route ran: malformed JSON or poisoned keys such as `__proto__` (400), a body that is not JSON (415), a body that is too large (413). |
| 400 | `invalid_cursor` | The run list `cursor` was not issued by the API. |
| 401 | `unauthorized` | No valid API token. |
| 403 | `forbidden` | The caller's role is too low for this route. |
| 403 | `self_approval` | Reviewers cannot decide on a run they started. |
| 404 | `not_found` | No such route. |
| 404 | `workspace_not_found` | Unknown workspace, or one the caller is not a member of. |
| 404 | `agent_not_found` | No such agent in this workspace. |
| 404 | `version_not_found` | No such agent version. |
| 404 | `run_not_found` | No such run in this workspace. |
| 404 | `approval_not_found` | No such approval request in this workspace. |
| 404 | `suite_not_found` | No such evaluation suite in this workspace. |
| 404 | `suite_version_not_found` | No such suite version. |
| 404 | `evaluation_run_not_found` | No such evaluation in this workspace. |
| 405 | `version_immutable` | Agent versions cannot be changed or deleted. |
| 409 | `slug_taken` | Another workspace already uses this slug. |
| 409 | `agent_slug_taken` | Another agent of the workspace already uses this slug. |
| 409 | `version_unchanged` | The config equals the latest version's; nothing was published. |
| 409 | `version_conflict` | `expectedLatestVersion` is not the latest version any more. |
| 409 | `agent_has_no_versions` | Publish a version before starting a run. |
| 409 | `invalid_run_transition` | The run cannot move to that status (for example cancelling a finished run). |
| 409 | `run_not_accepting_trace` | The run is not running. |
| 409 | `run_awaiting_approval` | The run is paused until its approval request is decided. |
| 409 | `trace_event_conflict` | A stored sequence number holds different content; `details.nextSequence`. |
| 409 | `trace_sequence_gap` | The batch skips a sequence number; `details.nextSequence`. |
| 409 | `budget_exceeded` | The batch went past the run's budget; the events before the breach are stored and the run failed (`details.breach`). |
| 409 | `approval_not_pending` | The request was already decided or its run ended. |
| 409 | `evaluation_in_progress` | This API process is still judging the evaluation. |
| 409 | `suite_version_mismatch` | The compared evaluations judged different suite versions. |
| 409 | `evaluation_not_completed` | One of the compared evaluations is still running. |
| 409 | `case_results_mismatch` | The compared evaluations do not hold the same cases. |
| 422 | `invalid_trace` | The events break the trace rules (step order, attempts, retries); `details` lists the issues and nothing is stored. |
| 422 | `invalid_suite` | The suite definition is not valid; `details` lists the issues. |
| 422 | `fixtures_unavailable` | A case names no trace fixture, or one that cannot be read; nothing is stored. |
| 500 | `internal_error` | Unexpected failure; logged with the request ID, never with request bodies. |
<!-- errors:end -->

## Example: compare two agent versions

With the demo seed loaded (`db:seed` prints the tokens), an editor judges both versions of the demo refund agent against the `support-desk` suite and a viewer compares them:

```bash
API=http://localhost:4000
WS=ws_acmesupport
EDITOR=alk_…   # elias.editor@example.test
SUITE=$(curl -s -H "Authorization: Bearer $EDITOR" $API/v1/workspaces/$WS/evaluation-suites \
  | jq -r '.suites[] | select(.slug == "support-desk") | .id')
for v in 1 2; do
  curl -s -H "Authorization: Bearer $EDITOR" -H 'content-type: application/json' \
    -d "{\"suiteId\":\"$SUITE\",\"suiteVersion\":1,\"agentId\":\"agt_acmerefunds\",\"agentVersion\":$v,\"mode\":\"fixture\"}" \
    $API/v1/workspaces/$WS/evaluation-runs | jq '.evaluationRun | {id, counts}'
done
curl -s -H "Authorization: Bearer $EDITOR" \
  "$API/v1/workspaces/$WS/evaluation-comparisons?baseline=<v1 evaluation>&candidate=<v2 evaluation>" | jq '.verdict, .summary'
```

Fixture evaluations are deterministic: judging the same versions again gives the same case outcomes. The end-to-end suite (`pnpm e2e`, see [e2e/README.md](../e2e/README.md)) runs this flow, and more, against the built API, the web app and PostgreSQL.
