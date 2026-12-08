import type { AssertionResult } from "@agentledger/contracts";
import { describe, expect, it } from "vitest";
import { compareEvaluations, ComparisonError } from "../src/evaluations/compare.js";
import type { EvaluationCaseResultRecord } from "../src/store/types.js";

type Result = Pick<
  EvaluationCaseResultRecord,
  "caseKey" | "position" | "runId" | "outcome" | "summary" | "assertions" | "error"
>;

const assertion = (assertionId: string, passed: boolean, sequence = 3): AssertionResult => ({
  assertionId,
  type: "tool_called",
  passed,
  message: passed ? `${assertionId} held` : `${assertionId} did not hold`,
  evidence: { stepId: "stp_lookup", stepName: "lookup_order", sequence },
});

const result = (caseKey: string, position: number, runId: string, assertions: AssertionResult[]): Result => {
  const failed = assertions.filter((a) => !a.passed).length;
  return {
    caseKey,
    position,
    runId,
    outcome: failed === 0 ? "passed" : "failed",
    summary: { passed: assertions.length - failed, failed },
    assertions,
    error: null,
  };
};

const errored = (caseKey: string, position: number, runId: string): Result => ({
  caseKey,
  position,
  runId,
  outcome: "error",
  summary: { passed: 0, failed: 0 },
  assertions: [],
  error: { code: "trace_rejected", message: "The fixture's trace does not fit this agent version's budget." },
});

const run = (id: string, suiteVersionId = "esv_support01", status: "running" | "completed" = "completed") => ({
  id,
  suiteVersionId,
  status,
});

describe("compareEvaluations", () => {
  const baselineResults = [
    result("refund", 0, "run_base0001", [assertion("looks_up", true), assertion("refunds", true), assertion("cites", true)]),
    result("status", 1, "run_base0002", [assertion("classifies", false), assertion("tracks", true)]),
    result("outage", 2, "run_base0003", [assertion("fails", false), assertion("no_money", false)]),
    result("address", 3, "run_base0004", [assertion("updates", true)]),
    errored("injection", 4, "run_base0005"),
  ];
  const candidateResults = [
    // One assertion regressed, one still passes, one regressed with new evidence.
    result("refund", 0, "run_cand0001", [assertion("looks_up", false, 7), assertion("refunds", true), assertion("cites", false)]),
    // Fixed.
    result("status", 1, "run_cand0002", [assertion("classifies", true), assertion("tracks", true)]),
    // One assertion fixed, the other still failing: the case still fails.
    result("outage", 2, "run_cand0003", [assertion("fails", true), assertion("no_money", false)]),
    // Now errors.
    errored("address", 3, "run_cand0004"),
    // Was an error, now passes.
    result("injection", 4, "run_cand0005", [assertion("flags", true)]),
  ];

  it("classifies every case and every assertion that failed on either side", () => {
    const comparison = compareEvaluations(
      { run: run("evr_base"), results: baselineResults },
      // Stored results may come back in any order; cases follow suite positions.
      { run: run("evr_cand"), results: [...candidateResults].reverse() },
    );
    expect(comparison.verdict).toBe("regressed");
    expect(comparison.summary).toEqual({
      cases: 5,
      regressed: 2,
      fixed: 2,
      stillFailing: 1,
      stillPassing: 0,
      regressedAssertions: 2,
      fixedAssertions: 2,
    });
    expect(comparison.cases.map((c) => `${c.caseKey}:${c.change}`)).toEqual([
      "refund:regressed",
      "status:fixed",
      "outage:still_failing",
      "address:regressed",
      "injection:fixed",
    ]);

    const [refund, status, outage, address, injection] = comparison.cases;
    expect(refund?.baseline).toEqual({ outcome: "passed", runId: "run_base0001", summary: { passed: 3, failed: 0 }, error: null });
    expect(refund?.candidate).toMatchObject({ outcome: "failed", runId: "run_cand0001", summary: { passed: 1, failed: 2 } });
    expect(refund?.assertions).toEqual([
      {
        assertionId: "looks_up",
        type: "tool_called",
        change: "regressed",
        baseline: { passed: true, message: "looks_up held", evidence: expect.objectContaining({ sequence: 3 }) },
        candidate: { passed: false, message: "looks_up did not hold", evidence: expect.objectContaining({ sequence: 7 }) },
      },
      expect.objectContaining({ assertionId: "cites", change: "regressed" }),
    ]);
    expect(status?.assertions.map((a) => `${a.assertionId}:${a.change}`)).toEqual(["classifies:fixed"]);
    expect(outage?.assertions.map((a) => `${a.assertionId}:${a.change}`)).toEqual(["fails:fixed", "no_money:still_failing"]);
    // An errored side has no assertion results; its error explains the case.
    expect(address?.assertions).toEqual([]);
    expect(address?.candidate.error?.code).toBe("trace_rejected");
    expect(injection?.assertions).toEqual([]);
    expect(injection?.baseline.outcome).toBe("error");
  });

  it("reports no regressions when nothing got worse", () => {
    const comparison = compareEvaluations(
      { run: run("evr_base"), results: baselineResults },
      { run: run("evr_same"), results: baselineResults },
    );
    expect(comparison.verdict).toBe("no_regressions");
    expect(comparison.summary).toMatchObject({ regressed: 0, fixed: 0, stillFailing: 3, stillPassing: 2 });
    expect(comparison.summary.regressedAssertions).toBe(0);
  });

  it("is deterministic", () => {
    const a = compareEvaluations({ run: run("evr_base"), results: baselineResults }, { run: run("evr_cand"), results: candidateResults });
    const b = compareEvaluations(
      { run: run("evr_base"), results: structuredClone(baselineResults).reverse() },
      { run: run("evr_cand"), results: structuredClone(candidateResults) },
    );
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("refuses different suite versions, unfinished evaluations and mismatched cases", () => {
    const problem = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        if (error instanceof ComparisonError) return error.problem;
        throw error;
      }
      throw new Error("expected a ComparisonError");
    };
    expect(
      problem(() =>
        compareEvaluations({ run: run("evr_a"), results: [] }, { run: run("evr_b", "esv_other0001"), results: [] }),
      ),
    ).toEqual({ code: "suite_version_mismatch", baselineSuiteVersionId: "esv_support01", candidateSuiteVersionId: "esv_other0001" });
    expect(
      problem(() =>
        compareEvaluations(
          { run: run("evr_a", "esv_support01", "running"), results: [] },
          { run: run("evr_a", "esv_support01", "running"), results: [] },
        ),
      ),
    ).toEqual({ code: "evaluation_not_completed", evaluationRunIds: ["evr_a"] });
    expect(
      problem(() =>
        compareEvaluations(
          { run: run("evr_a"), results: baselineResults.slice(0, 2) },
          { run: run("evr_b"), results: [candidateResults[1] as Result, result("extra", 2, "run_x", [])] },
        ),
      ),
    ).toEqual({ code: "case_results_mismatch", caseKeys: ["extra", "refund"] });
  });
});
