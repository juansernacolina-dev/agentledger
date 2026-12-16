import { evaluateCase, type EvaluationCase, type TraceFixture } from "@agentledger/contracts";
import {
  InvalidTraceError,
  type AgentVersionRecord,
  type CaseError,
  type EvaluationCaseResultRecord,
  type EvaluationRunRecord,
  type EvaluationStore,
  type EvaluationSuiteVersionRecord,
  type RunStore,
  type TraceStore,
} from "../store/types.js";
import { ATTR, inSpan, record } from "../obs/telemetry.js";
import { loadTraceFixture, readTraceFixture } from "../traces/fixture.js";

export interface FixtureRunnerStores {
  runs: RunStore;
  traces: TraceStore;
  evaluations: EvaluationStore;
}

export interface FixtureRunInput {
  evaluationRun: EvaluationRunRecord;
  suiteVersion: EvaluationSuiteVersionRecord;
  agentVersion: AgentVersionRecord;
  createdById: string;
  now: () => Date;
  newRunId: () => string;
  /** Reads a shipped trace fixture by name; injectable for tests. */
  readFixture?: (name: string) => TraceFixture;
}

export interface FixtureRunResult {
  evaluationRun: EvaluationRunRecord;
  results: EvaluationCaseResultRecord[];
}

/** A case problem found before anything is stored. */
export interface FixtureProblem {
  caseKey: string;
  code: "case_without_fixture" | "unknown_fixture";
  message: string;
}

/**
 * Checks that every case names a fixture that can be read, so a fixture
 * evaluation never starts when some of its cases could not run at all.
 */
export function checkCaseFixtures(
  cases: readonly EvaluationCase[],
  readFixture: (name: string) => TraceFixture = readTraceFixture,
): FixtureProblem[] {
  const problems: FixtureProblem[] = [];
  for (const evaluationCase of cases) {
    if (evaluationCase.fixture === undefined) {
      problems.push({
        caseKey: evaluationCase.key,
        code: "case_without_fixture",
        message: "The case does not name a trace fixture to replay.",
      });
      continue;
    }
    try {
      readFixture(evaluationCase.fixture);
    } catch {
      problems.push({
        caseKey: evaluationCase.key,
        code: "unknown_fixture",
        message: `No valid trace fixture is named "${evaluationCase.fixture}".`,
      });
    }
  }
  return problems;
}

/**
 * Runs every case of a suite version against an agent version by replaying
 * the case's trace fixture as a new run of that version, then judges the
 * stored (redacted) trace with the case's assertions and stores the result.
 *
 * The runner can be called again for the same evaluation: cases that already
 * have a result are skipped, so a crashed run resumes without judging a case
 * twice. A trace that does not fit the agent version's budget leaves its run
 * cancelled and the case recorded as an error.
 */
export async function runFixtureEvaluation(
  stores: FixtureRunnerStores,
  input: FixtureRunInput,
): Promise<FixtureRunResult> {
  const { evaluationRun, suiteVersion, agentVersion } = input;
  const readFixture = input.readFixture ?? readTraceFixture;
  const workspaceId = evaluationRun.workspaceId;
  if (evaluationRun.suiteVersionId !== suiteVersion.id || evaluationRun.agentVersionId !== agentVersion.id) {
    throw new Error("The suite or agent version does not belong to this evaluation run.");
  }

  const attributes = {
    [ATTR.workspaceId]: workspaceId,
    [ATTR.evaluationRunId]: evaluationRun.id,
    [ATTR.suiteVersionId]: suiteVersion.id,
    [ATTR.agentVersionId]: agentVersion.id,
    [ATTR.caseCount]: suiteVersion.definition.cases.length,
  };
  return inSpan("evaluation.run", attributes, async (span) => {
    const wasRunning = evaluationRun.status === "running";
    let casesRun = 0;
    if (wasRunning) {
      const done = new Set(
        (await stores.evaluations.listCaseResults(workspaceId, evaluationRun.id)).map((result) => result.caseKey),
      );
      const cases = suiteVersion.definition.cases;
      for (const [position, evaluationCase] of cases.entries()) {
        if (done.has(evaluationCase.key)) continue;
        await runCase(stores, input, readFixture, position, evaluationCase);
        casesRun += 1;
      }
    }

    const completed = await stores.evaluations.completeEvaluationRun(workspaceId, evaluationRun.id, input.now());
    const results = await stores.evaluations.listCaseResults(workspaceId, evaluationRun.id);
    const passed = completed.counts !== null && completed.counts.failed === 0 && completed.counts.errored === 0;
    span.setAttributes({ [ATTR.casesRun]: casesRun, [ATTR.outcome]: passed ? "passed" : "not_passed" });
    // A resumed call for an evaluation that had already completed is not counted again.
    if (wasRunning) record.evaluationRun(passed);
    return { evaluationRun: completed, results };
  });
}

function runCase(
  stores: FixtureRunnerStores,
  input: FixtureRunInput,
  readFixture: (name: string) => TraceFixture,
  position: number,
  evaluationCase: EvaluationCase,
): Promise<EvaluationCaseResultRecord> {
  const attributes = {
    [ATTR.evaluationRunId]: input.evaluationRun.id,
    [ATTR.caseKey]: evaluationCase.key,
    [ATTR.casePosition]: position,
  };
  return inSpan("evaluation.case", attributes, async (span) => {
    const result = await judgeCase(stores, input, readFixture, position, evaluationCase);
    span.setAttributes({ [ATTR.runId]: result.runId, [ATTR.outcome]: result.outcome });
    if (result.error !== null) span.setAttribute(ATTR.errorCode, result.error.code);
    record.evaluationCase(result.outcome);
    return result;
  });
}

async function judgeCase(
  stores: FixtureRunnerStores,
  input: FixtureRunInput,
  readFixture: (name: string) => TraceFixture,
  position: number,
  evaluationCase: EvaluationCase,
): Promise<EvaluationCaseResultRecord> {
  const { evaluationRun, agentVersion } = input;
  const workspaceId = evaluationRun.workspaceId;
  const createdAt = input.now();
  const run = await stores.runs.createRun({
    id: input.newRunId(),
    version: agentVersion,
    timingSource: "fixture",
    budget: agentVersion.config.budget,
    input: evaluationCase.input,
    createdById: input.createdById,
    createdAt,
  });
  const base = { workspaceId, evaluationRunId: evaluationRun.id, caseKey: evaluationCase.key, position, runId: run.id };

  const caseError = async (error: CaseError) => {
    await stores.runs.transitionRun({ workspaceId, runId: run.id, to: "cancelled", at: input.now() });
    return stores.evaluations.recordCaseResult({
      ...base,
      outcome: "error",
      assertions: [],
      summary: { passed: 0, failed: 0 },
      error,
    });
  };

  let fixture: TraceFixture;
  try {
    // The fixture name was checked before the evaluation started.
    fixture = readFixture(evaluationCase.fixture ?? "");
  } catch {
    return caseError({ code: "unknown_fixture", message: "The case's trace fixture could not be read." });
  }

  let finished;
  try {
    finished = await loadTraceFixture(stores, { workspaceId, runId: run.id, fixture, startedAt: createdAt });
  } catch (error) {
    if (error instanceof InvalidTraceError) {
      return caseError({
        code: "trace_rejected",
        message: "The fixture's trace does not fit this agent version's budget.",
        issues: error.issues,
      });
    }
    throw error;
  }

  const events = await stores.traces.listTraceEvents(workspaceId, run.id);
  const evaluation = evaluateCase(evaluationCase, { status: finished.run.status, events });
  return stores.evaluations.recordCaseResult({
    ...base,
    outcome: evaluation.passed ? "passed" : "failed",
    assertions: evaluation.assertions,
    summary: evaluation.summary,
    error: null,
  });
}
