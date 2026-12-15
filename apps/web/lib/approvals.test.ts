import { describe, expect, it } from "vitest";
import type { ApprovalView } from "./api";
import {
  approvalHref,
  approvalsHref,
  approvalStatusClass,
  auditTrail,
  canDecide,
  decisionProblemMessage,
  parseDecisionForm,
  parseInboxFilter,
  parseProblemCode,
  stepLabel,
} from "./approvals";

function approval(overrides: Partial<ApprovalView> = {}, step: Partial<ApprovalView["step"]> = {}): ApprovalView {
  return {
    contractVersion: 1,
    id: "apr_demo000001",
    runId: "run_demo000001",
    status: "pending",
    step: { id: "refund", attempt: 1, name: "issue refund", kind: "tool", tool: "issue_refund", eventSequence: 9, ...step },
    request: { amount: 250 },
    requestedAt: "2026-12-10T10:00:00.000Z",
    decision: null,
    ...overrides,
  };
}

describe("inbox URL", () => {
  it("defaults to pending and drops unknown statuses", () => {
    expect(parseInboxFilter({})).toBe("pending");
    expect(parseInboxFilter({ status: "rejected" })).toBe("rejected");
    expect(parseInboxFilter({ status: ["all", "pending"] })).toBe("all");
    expect(parseInboxFilter({ status: "paused" })).toBe("pending");
  });

  it("builds inbox and request links", () => {
    expect(approvalsHref("ws_acme000001")).toBe("/workspaces/ws_acme000001/approvals");
    expect(approvalsHref("ws_acme000001", "all")).toBe("/workspaces/ws_acme000001/approvals?status=all");
    expect(approvalHref("ws_acme000001", "apr_demo000001")).toBe("/workspaces/ws_acme000001/approvals/apr_demo000001");
  });

  it("accepts only short lowercase problem codes", () => {
    expect(parseProblemCode({ problem: "self_approval" })).toBe("self_approval");
    expect(parseProblemCode({ problem: "<script>" })).toBeNull();
    expect(parseProblemCode({ problem: "x".repeat(41) })).toBeNull();
    expect(parseProblemCode({})).toBeNull();
  });
});

describe("parseDecisionForm", () => {
  it("leaves out an empty note on approval and trims notes", () => {
    expect(parseDecisionForm({ decision: "approve", note: "   " })).toEqual({ ok: true, body: { decision: "approve" } });
    expect(parseDecisionForm({ decision: "reject", note: "  over the limit " })).toEqual({
      ok: true,
      body: { decision: "reject", note: "over the limit" },
    });
  });

  it("refuses a rejection without a note, long notes and unknown decisions", () => {
    expect(parseDecisionForm({ decision: "reject", note: "" })).toEqual({ ok: false, problem: "note_required" });
    expect(parseDecisionForm({ decision: "reject", note: null })).toEqual({ ok: false, problem: "note_required" });
    expect(parseDecisionForm({ decision: "approve", note: "a".repeat(501) })).toEqual({
      ok: false,
      problem: "note_too_long",
    });
    expect(parseDecisionForm({ decision: "maybe", note: "" })).toEqual({ ok: false, problem: "invalid_decision" });
  });
});

describe("labels", () => {
  it("names the step, its tool and retries", () => {
    expect(stepLabel(approval())).toBe("issue refund (tool issue_refund)");
    expect(stepLabel(approval({}, { tool: null, kind: "model", attempt: 2 }))).toBe("issue refund, attempt 2");
  });

  it("lets reviewers and above decide", () => {
    expect(canDecide("viewer")).toBe(false);
    expect(canDecide("reviewer")).toBe(true);
    expect(canDecide("admin")).toBe(true);
  });

  it("explains API refusals and falls back for unknown codes", () => {
    expect(decisionProblemMessage("self_approval")).toMatch(/someone else/);
    expect(decisionProblemMessage("teapot")).toBe("The decision was not stored (teapot).");
    expect(approvalStatusClass("pending")).toBe("status status-paused");
    expect(approvalStatusClass("rejected")).toBe("status status-failed");
  });
});

describe("auditTrail", () => {
  it("lists each request in trace order followed by its outcome, whatever the timestamps", () => {
    const entries = auditTrail([
      approval({
        id: "apr_second00001",
        status: "rejected",
        requestedAt: "2026-12-10T12:00:00.000Z",
        decision: { decidedById: "usr_rev0000001", decidedAt: "2026-12-10T09:00:00.000Z", note: "over the limit" },
      }, { eventSequence: 15 }),
      approval({
        id: "apr_first000001",
        status: "approved",
        decision: { decidedById: "usr_rev0000001", decidedAt: "2026-12-10T11:00:00.000Z", note: null },
      }, { eventSequence: 5 }),
    ]);
    expect(entries.map((entry) => [entry.approvalId, entry.kind])).toEqual([
      ["apr_first000001", "requested"],
      ["apr_first000001", "approved"],
      ["apr_second00001", "requested"],
      ["apr_second00001", "rejected"],
    ]);
    expect(entries[3]).toMatchObject({ actorId: "usr_rev0000001", note: "over the limit", summary: "Rejected; the run failed" });
    expect(entries[0]).toMatchObject({ actorId: null, summary: "Step issue refund (tool issue_refund) asked for approval" });
  });

  it("shows open requests as requested only and closed ones without a decider", () => {
    const entries = auditTrail([
      approval(),
      approval(
        {
          id: "apr_closed00001",
          status: "cancelled",
          decision: { decidedById: null, decidedAt: "2026-12-10T10:05:00.000Z", note: null },
        },
        { eventSequence: 20 },
      ),
    ]);
    expect(entries.map((entry) => entry.kind)).toEqual(["requested", "requested", "cancelled"]);
    expect(entries[2]).toMatchObject({ actorId: null, summary: "Closed without a decision when the run ended" });
    expect(auditTrail([])).toEqual([]);
  });
});
