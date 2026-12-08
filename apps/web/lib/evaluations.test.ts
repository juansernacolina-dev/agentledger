import { describe, expect, it } from "vitest";
import type { CaseComparisonView, EvaluationRunView } from "./api";
import {
  casesForReview,
  comparisonHref,
  countsLabel,
  evidenceHref,
  evidenceRows,
  parseComparisonParams,
  suggestedComparison,
} from "./evaluations";

const evaluation = (
  id: string,
  options: { suiteVersion?: string; agentVersion?: string; status?: "running" | "completed" } = {},
): EvaluationRunView => ({
  id,
  mode: "fixture",
  status: options.status ?? "completed",
  suite: { id: "evs_desk000001", versionId: options.suiteVersion ?? "esv_desk00001v1", version: 1 },
  agent: { id: "agt_refund0001", versionId: options.agentVersion ?? "agv_refund01v1", version: 1 },
  casesTotal: 20,
  counts: options.status === "running" ? null : { passed: 18, failed: 1, errored: 1 },
  passed: options.status === "running" ? null : false,
  createdAt: "2026-12-08T10:00:00.000Z",
  finishedAt: null,
});

describe("parseComparisonParams", () => {
  it("keeps well-formed evaluation run IDs and drops the rest", () => {
    expect(parseComparisonParams({ baseline: "evr_abc123", candidate: ["evr_def456", "evr_zzz999"] })).toEqual({
      baseline: "evr_abc123",
      candidate: "evr_def456",
    });
    expect(parseComparisonParams({ baseline: "run_abc123", candidate: "evr_<script>" })).toEqual({});
  });
});

describe("comparisonHref", () => {
  it("puts both IDs in the query string", () => {
    expect(comparisonHref("ws_acme000001", "evr_aaa111", "evr_bbb222")).toBe(
      "/workspaces/ws_acme000001/evaluations/compare?baseline=evr_aaa111&candidate=evr_bbb222",
    );
  });
});

describe("suggestedComparison", () => {
  it("compares the newest evaluation with an older one of another agent version on the same suite version", () => {
    const runs = [
      evaluation("evr_new0001", { agentVersion: "agv_v2" }),
      evaluation("evr_other01", { suiteVersion: "esv_other" }),
      evaluation("evr_same002", { agentVersion: "agv_v2" }),
      evaluation("evr_old0001", { agentVersion: "agv_v1" }),
    ];
    const suggestion = suggestedComparison(runs);
    expect(suggestion?.candidate.id).toBe("evr_new0001");
    expect(suggestion?.baseline.id).toBe("evr_old0001");
  });

  it("falls back to the same agent version and skips running evaluations", () => {
    const runs = [
      evaluation("evr_running", { status: "running" }),
      evaluation("evr_new0001"),
      evaluation("evr_old0001"),
    ];
    expect(suggestedComparison(runs)).toMatchObject({
      candidate: { id: "evr_new0001" },
      baseline: { id: "evr_old0001" },
    });
  });

  it("is null when no suite version has two completed evaluations", () => {
    expect(suggestedComparison([evaluation("evr_a00001"), evaluation("evr_b00001", { suiteVersion: "esv_x" })])).toBeNull();
    expect(suggestedComparison([])).toBeNull();
  });
});

describe("casesForReview", () => {
  const entry = (caseKey: string, position: number, change: CaseComparisonView["change"]) =>
    ({ caseKey, position, change }) as CaseComparisonView;

  it("puts regressions first, then still failing, fixed and unchanged, each in suite order", () => {
    const ordered = casesForReview([
      entry("a", 0, "still_passing"),
      entry("b", 1, "fixed"),
      entry("c", 2, "regressed"),
      entry("d", 3, "still_failing"),
      entry("e", 4, "regressed"),
    ]);
    expect(ordered.map((item) => item.caseKey)).toEqual(["c", "e", "d", "b", "a"]);
  });
});

describe("countsLabel", () => {
  it("shows counts once completed", () => {
    expect(countsLabel(evaluation("evr_a00001"))).toBe("18 passed · 1 failed · 1 errored of 20");
    expect(countsLabel(evaluation("evr_a00001", { status: "running" }))).toBe("running");
  });
});

describe("evidenceRows", () => {
  it("lists evidence in a fixed order with JSON values kept distinguishable", () => {
    expect(
      evidenceRows({ actual: "12", expected: 12, pointer: "/amount", sequence: 7, stepName: "issue_refund" }),
    ).toEqual([
      { label: "Step", value: "issue_refund" },
      { label: "Trace event", value: "#7" },
      { label: "Pointer", value: "/amount" },
      { label: "Expected", value: "12" },
      { label: "Actual", value: '"12"' },
    ]);
    expect(evidenceRows({})).toEqual([]);
  });
});

describe("evidenceHref", () => {
  it("links to the step on the run's trace page when the evidence names one", () => {
    expect(evidenceHref("ws_acme000001", "run_abc123", "step_lookup")).toBe(
      "/workspaces/ws_acme000001/runs/run_abc123#step-step_lookup",
    );
    expect(evidenceHref("ws_acme000001", "run_abc123", undefined)).toBe("/workspaces/ws_acme000001/runs/run_abc123");
  });
});
