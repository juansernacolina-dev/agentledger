# @agentledger/contracts

Shared Zod contracts used by the API, worker and web app.

## Run contract (v1)

`AgentRunSchema` describes one agent run: workspace, agent version, status,
budget (steps, duration, retries), timing source and an ordered list of steps.
Beyond field types it enforces:

- step indexes are contiguous from 0 and step ids are unique
- step count, retry attempts and step end times stay within the run budget
- `succeeded`, `failed` and `cancelled` runs have `finishedAt`; other runs don't
- a step waiting for approval means the run is `paused`
- errored steps carry an error message; other steps don't
- unknown fields are rejected, so raw prompts can't slip into a stored run

`RUN_STATUS_TRANSITIONS` / `canTransitionRun(from, to)` define the run
lifecycle: `queued → running | cancelled`, `running → paused | succeeded |
failed | cancelled`, `paused → running | failed | cancelled`. Terminal statuses
never change again.

`parseRun(input)` validates untrusted input and returns `{ ok, run }` or
`{ ok: false, issues: [{ path, message }] }` without throwing.

`timingSource` is `fixture` for replayed recordings and `measured` for live
runs, so fixture timings are never shown as real measurements.

## Trace events (v1)

`TraceEventInputSchema` is what a worker reports: `step_started` (step `index`,
`kind`, `name`, `tool` for tool steps, `input`) and `step_finished` (`status`,
optional `output`, `error` for failed steps), each with an `evt_` id, a
per-run `sequence`, the `stepId`, `attempt` and `offsetMs` since the run
started. Payloads are JSON objects of at most 16 KB and 12 levels.

`redactTraceEvent(event)` returns the stored form, `TraceEventSchema`: input,
output and error redacted, plus `redactions: [{ path, reason }]`.
`checkTrace(events, budget)` checks a run's whole event list: contiguous
sequences, unique IDs, offsets that never go back, step indexes in order, one
start and one finish per attempt, retries only after a failed attempt (same
index, kind, name and tool), and the run's step, retry and duration budget.

## Trace waterfall

`buildTraceWaterfall(events)` folds a run's stored events into steps ordered by
index, each with every attempt (status, start/end offset, duration, redacted
input/output/error, `redactions`, and the `sequence` of its start and finish
events) and a `summary` (steps, attempts, failed attempts, retried steps,
running steps, redaction count, last offset, event count). An attempt without
a finish event is `running`. `toRunSteps(waterfall)` gives the run contract's
`steps` (latest attempt per step, duration from the first attempt's start to
the latest one's end), stopping at the first running step so indexes stay
contiguous. The waterfall is derived on read, never stored.

## Redaction

`redactJson(value, path?)` and `redactText(text)` replace sensitive data with
`[REDACTED:<reason>]` (`secret`, `email`, `card_number`, `phone`,
`personal_id`):

- whole values under sensitive field names (`password`, `*Token`, `apiKey`,
  `authorization`, `email`, `cardNumber`, `phone`, `ssn`, `iban`, …; compared
  case- and separator-insensitively)
- inside any string: bearer tokens, API-key-like secrets, JWTs, email
  addresses, card numbers that pass the Luhn check, and `+`-prefixed phone
  numbers
- object keys that contain such data (e.g. a map keyed by email)

Redaction is deterministic and idempotent, never changes its input, and
reports the path of every replacement. JSON numbers are not scanned: a card or
phone number sent as a number is only caught by its field name.

## Trace fixtures

A trace fixture is a recorded run that can be replayed without a model key:
`{ contractVersion, name, description, budget, input, events }`, with events
written as a worker reports them. `parseTraceFixture(input)` validates the
envelope and every event, redacts the events, checks them with `checkTrace`
against the fixture's budget and returns `{ ok, fixture }` (redacted `events`
plus `stepIds`) or `{ ok: false, issues }`. Event and step IDs come from the
file, so every load gives the same events. The package exports the files as
`@agentledger/contracts/fixtures/*`.

`fixtures/traces/refund-eight-steps.json` is a synthetic refund request in
eight steps (model, tool, retrieval and decision steps; the order lookup is
retried once after a timeout). It deliberately contains fictional emails, a
phone number, card numbers, a date of birth, a bearer token and an API key;
`test/trace-fixture.test.ts` checks that none of them survives redaction and
lists every redacted path.

## Evaluation suites (v1)

`EvaluationSuiteSchema` describes a suite: a `slug`, a name and 1–100 cases.
Each case has a `key`, a title, the run `input` for the agent and 1–25
assertions with ids unique within the case. `parseEvaluationSuite` returns
`{ ok, suite }` or `{ ok: false, issues }`.

Assertions are deterministic and read only the run's final status and its
stored, redacted trace — no model, clock or network:

| Type | Passes when |
| --- | --- |
| `run_status` | the run ended in one of `expected` |
| `output_schema` | each `fields[].pointer` exists (unless `optional`) with the given JSON type (`integer` also counts as `number`) |
| `output_equals` | the value at `pointer` equals `value` (object key order ignored) |
| `output_contains` | the string at `pointer` contains `text` (case-insensitive unless `caseSensitive`) |
| `citations` | the source ID(s) at `pointer` number at least `min` (default 1), were all returned by a successful retrieval step (any `id` field in its output) and include every `required` one |
| `tool_called` | `tool` was called between `min` (default 1) and `max` times; every attempt counts as a call |
| `tool_forbidden` | `tool` was never called |
| `tool_requires_step` | every call of `tool` started after a step named `step` finished `ok` |

Output assertions read the latest attempt of the step named `step` (the last
step with that name), or of the run's last step when `step` is omitted; a step
without an `ok` output fails them. Pointers are RFC 6901 (`""` is the whole
output, `/articles/0/id` an array element).

`evaluateCase(case, { status, events })` returns one result per assertion, in
order, each with `passed`, a one-sentence `message` and `evidence` (step ID and
name, event `sequence`, pointer, expected and actual values, clipped to 500
characters of JSON), plus the case verdict and counts. The same trace always
gives the same result. Values are compared after redaction, so an assertion
can never read a removed secret.

A case may name a trace `fixture` (from `fixtures/traces/`) that stands in
for the agent in fixture evaluations: the API replays it as the case's run and
judges that run.

`fixtures/evaluations/refund-support.json` holds the first case: nine
assertions that all pass against `refund-eight-steps` (including "the refund
is only issued after the approval gate" and "the eligibility decision cites
a policy article the search returned"). `test/evaluation.test.ts` also breaks
the trace on purpose — gate removed, invented citation, wrong types, failed
last step — and checks which assertions fail and why.

`fixtures/evaluations/support-desk.json` is the regression suite: twenty
cases over ten recorded traces (`refund-eight-steps` plus nine shorter ones:
a refund above the auto-approve limit that pauses for a person, a return
outside the policy window, an unknown order number, an order service outage
that fails the run, a delivery question, a partial refund for a missing
item, a double charge escalated to billing, a message with injected
instructions, and an address change that needs identity verification first).
Each trace has two cases that check different behaviour, and every case uses
the input its trace was recorded with. `test/support-desk.test.ts` checks
that every case passes on its own trace, that evaluating again from a fresh
parse and in reverse order gives byte-identical results, that no case also
passes on another scenario's trace (so each one pins down its own
behaviour), and that the fictional personal data in the traces never shows
up in results.

## Fixtures

`fixtures/runs/valid-*.json` must parse; each `invalid-*.json` must fail with
the issue listed in `test/run.test.ts`. `fixtures/traces/*.json` must load
with `parseTraceFixture`, and `fixtures/evaluations/*.json` with
`parseEvaluationSuite`.

```sh
pnpm --filter @agentledger/contracts test
```
