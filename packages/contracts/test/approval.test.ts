import { describe, expect, it } from "vitest";
import {
  ApprovalDecisionSchema,
  ApprovalIdSchema,
  approvalStatusFor,
  pendingApprovalEvents,
  type TraceEvent,
} from "../src/index.js";

describe("approval contract", () => {
  it("accepts approvals with or without a note and rejections only with one", () => {
    expect(ApprovalDecisionSchema.parse({ decision: "approve" })).toEqual({ decision: "approve" });
    expect(ApprovalDecisionSchema.parse({ decision: "reject", note: "  Over the limit.  " })).toEqual({
      decision: "reject",
      note: "Over the limit.",
    });
    for (const body of [
      { decision: "reject" },
      { decision: "reject", note: "   " },
      { decision: "approve", note: "x".repeat(501) },
      { decision: "defer" },
      { decision: "approve", by: "usr_someone" },
    ]) {
      expect(ApprovalDecisionSchema.safeParse(body).success).toBe(false);
    }
  });

  it("maps decisions to statuses and checks request IDs", () => {
    expect(approvalStatusFor("approve")).toBe("approved");
    expect(approvalStatusFor("reject")).toBe("rejected");
    expect(ApprovalIdSchema.safeParse("apr_0123456789abcdef").success).toBe(true);
    expect(ApprovalIdSchema.safeParse("run_0123456789abcdef").success).toBe(false);
  });

  it("finds the steps that wait for approval", () => {
    const events: TraceEvent[] = [
      { id: "evt_000000", sequence: 0, type: "step_started", stepId: "step_gate00", attempt: 1, offsetMs: 0, index: 0, kind: "decision", name: "Gate", input: {}, redactions: [] },
      { id: "evt_000001", sequence: 1, type: "step_finished", stepId: "step_gate00", attempt: 1, offsetMs: 5, status: "pending_approval", output: { limit: 5000 }, redactions: [] },
      { id: "evt_000002", sequence: 2, type: "step_started", stepId: "step_reply0", attempt: 1, offsetMs: 9, index: 1, kind: "model", name: "Reply", input: {}, redactions: [] },
      { id: "evt_000003", sequence: 3, type: "step_finished", stepId: "step_reply0", attempt: 1, offsetMs: 12, status: "ok", redactions: [] },
    ];
    expect(pendingApprovalEvents(events).map((event) => event.sequence)).toEqual([1]);
    expect(pendingApprovalEvents(events.slice(2))).toEqual([]);
  });
});
