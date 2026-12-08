import type { AssertionEvidence, AssertionResult, AssertionType } from "@agentledger/contracts";
import type {
  CaseError,
  EvaluationCaseOutcome,
  EvaluationCaseResultRecord,
  EvaluationRunRecord,
} from "../store/types.js";

/**
 * How a case moved between the baseline and the candidate evaluation:
 * - `regressed`: passed on the baseline, failed or errored on the candidate
 * - `fixed`: failed or errored on the baseline, passed on the candidate
 * - `still_failing`: did not pass on either side
 * - `still_passing`: passed on both sides
 */
export type CaseChange = "regressed" | "fixed" | "still_failing" | "still_passing";

/** How one assertion moved; assertions that pass on both sides are left out. */
export type AssertionChange = "regressed" | "fixed" | "still_failing";

export interface AssertionSide {
  passed: boolean;
  message: string;
  evidence: AssertionEvidence;
}

export interface AssertionComparison {
  assertionId: string;
  type: AssertionType;
  change: AssertionChange;
  baseline: AssertionSide;
  candidate: AssertionSide;
}

export interface CaseSide {
  outcome: EvaluationCaseOutcome;
  /** The judged run, whose trace holds the evidence. */
  runId: string;
  summary: { passed: number; failed: number };
  error: CaseError | null;
}

export interface CaseComparison {
  caseKey: string;
  position: number;
  change: CaseChange;
  baseline: CaseSide;
  candidate: CaseSide;
  /**
   * Assertions that failed on at least one side, in the case's assertion
   * order. Empty when either side errored: an errored case has no assertion
   * results, and its `error` says why.
   */
  assertions: AssertionComparison[];
}

export interface ComparisonSummary {
  cases: number;
  regressed: number;
  fixed: number;
  stillFailing: number;
  stillPassing: number;
  /** Assertions that passed on the baseline and fail on the candidate. */
  regressedAssertions: number;
  fixedAssertions: number;
}

export interface EvaluationComparison {
  /** `regressed` as soon as one case regressed, whatever else improved. */
  verdict: "regressed" | "no_regressions";
  summary: ComparisonSummary;
  cases: CaseComparison[];
}

export type ComparisonProblem =
  | { code: "suite_version_mismatch"; baselineSuiteVersionId: string; candidateSuiteVersionId: string }
  | { code: "evaluation_not_completed"; evaluationRunIds: string[] }
  | { code: "case_results_mismatch"; caseKeys: string[] };

export class ComparisonError extends Error {
  constructor(readonly problem: ComparisonProblem) {
    super(`Evaluations cannot be compared: ${problem.code}.`);
    this.name = "ComparisonError";
  }
}

type RunForComparison = Pick<EvaluationRunRecord, "id" | "suiteVersionId" | "status">;
type ResultForComparison = Pick<
  EvaluationCaseResultRecord,
  "caseKey" | "position" | "runId" | "outcome" | "summary" | "assertions" | "error"
>;

/**
 * Explains the difference between two completed evaluations of one suite
 * version, usually two versions of the same agent. Pure: the same stored
 * results always give the same comparison, cases in suite order.
 */
export function compareEvaluations(
  baseline: { run: RunForComparison; results: readonly ResultForComparison[] },
  candidate: { run: RunForComparison; results: readonly ResultForComparison[] },
): EvaluationComparison {
  if (baseline.run.suiteVersionId !== candidate.run.suiteVersionId) {
    throw new ComparisonError({
      code: "suite_version_mismatch",
      baselineSuiteVersionId: baseline.run.suiteVersionId,
      candidateSuiteVersionId: candidate.run.suiteVersionId,
    });
  }
  const unfinished = [baseline.run, candidate.run].filter((run) => run.status !== "completed").map((run) => run.id);
  if (unfinished.length > 0) {
    throw new ComparisonError({ code: "evaluation_not_completed", evaluationRunIds: [...new Set(unfinished)] });
  }

  // Completed evaluations of one suite version hold one result per case; check
  // anyway, so a comparison never silently drops a case.
  const candidateByKey = new Map(candidate.results.map((result) => [result.caseKey, result]));
  const baselineKeys = new Set(baseline.results.map((result) => result.caseKey));
  const unmatched = [
    ...baseline.results.filter((result) => !candidateByKey.has(result.caseKey)),
    ...candidate.results.filter((result) => !baselineKeys.has(result.caseKey)),
  ].map((result) => result.caseKey);
  if (unmatched.length > 0) {
    throw new ComparisonError({ code: "case_results_mismatch", caseKeys: [...new Set(unmatched)].sort() });
  }

  const cases = [...baseline.results]
    .sort((a, b) => a.position - b.position)
    .map((before) => compareCase(before, candidateByKey.get(before.caseKey) as ResultForComparison));

  const count = (change: CaseChange) => cases.filter((entry) => entry.change === change).length;
  const countAssertions = (change: AssertionChange) =>
    cases.reduce((total, entry) => total + entry.assertions.filter((a) => a.change === change).length, 0);
  const summary: ComparisonSummary = {
    cases: cases.length,
    regressed: count("regressed"),
    fixed: count("fixed"),
    stillFailing: count("still_failing"),
    stillPassing: count("still_passing"),
    regressedAssertions: countAssertions("regressed"),
    fixedAssertions: countAssertions("fixed"),
  };
  return { verdict: summary.regressed > 0 ? "regressed" : "no_regressions", summary, cases };
}

function compareCase(before: ResultForComparison, after: ResultForComparison): CaseComparison {
  const passedBefore = before.outcome === "passed";
  const passedAfter = after.outcome === "passed";
  const change: CaseChange = passedBefore
    ? passedAfter
      ? "still_passing"
      : "regressed"
    : passedAfter
      ? "fixed"
      : "still_failing";

  return {
    caseKey: before.caseKey,
    position: before.position,
    change,
    baseline: side(before),
    candidate: side(after),
    assertions: before.outcome === "error" || after.outcome === "error" ? [] : compareAssertions(before, after),
  };
}

function side(result: ResultForComparison): CaseSide {
  return { outcome: result.outcome, runId: result.runId, summary: result.summary, error: result.error };
}

function compareAssertions(before: ResultForComparison, after: ResultForComparison): AssertionComparison[] {
  const afterById = new Map(after.assertions.map((assertion) => [assertion.assertionId, assertion]));
  const compared: AssertionComparison[] = [];
  for (const previous of before.assertions) {
    const next = afterById.get(previous.assertionId);
    // Both sides judged the same suite version, so every assertion is on both.
    if (next === undefined || (previous.passed && next.passed)) continue;
    compared.push({
      assertionId: previous.assertionId,
      type: previous.type,
      change: previous.passed ? "regressed" : next.passed ? "fixed" : "still_failing",
      baseline: assertionSide(previous),
      candidate: assertionSide(next),
    });
  }
  return compared;
}

function assertionSide(result: AssertionResult): AssertionSide {
  return { passed: result.passed, message: result.message, evidence: result.evidence };
}
