import { z } from "zod";
import { idPattern } from "./run.js";
import type { TraceEvent } from "./trace.js";

/**
 * Approval requests (v1): a step that finishes with `pending_approval` asks a
 * person before the run may go on. The API opens one request per paused step
 * attempt and pauses the run in the same write; nothing else is appended to
 * the run until a reviewer decides.
 *
 * - approve: the run resumes (once no other request of the run is open)
 * - reject: the run fails, naming the rejected step
 * - a run that ends while a request is open (cancelled, failed) closes the
 *   request as `cancelled`, with no decider
 *
 * A decision is final, and nobody may decide on a run they started.
 */
export const APPROVAL_CONTRACT_VERSION = 1;

export const ApprovalIdSchema = idPattern("apr");

export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "cancelled"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const MAX_APPROVAL_NOTE_LENGTH = 500;

export const ApprovalDecisionSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    /** Required when rejecting, so the run's failure explains itself. */
    note: z.string().trim().min(1).max(MAX_APPROVAL_NOTE_LENGTH).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.decision === "reject" && body.note === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "a rejection must say why",
      });
    }
  });
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

/** The status a decision leaves the request in. */
export function approvalStatusFor(decision: ApprovalDecision["decision"]): Extract<ApprovalStatus, "approved" | "rejected"> {
  return decision === "approve" ? "approved" : "rejected";
}

/** The `step_finished` events that ask for approval, in sequence order. */
export function pendingApprovalEvents(
  events: readonly TraceEvent[],
): Extract<TraceEvent, { type: "step_finished" }>[] {
  return events.filter(
    (event): event is Extract<TraceEvent, { type: "step_finished" }> =>
      event.type === "step_finished" && event.status === "pending_approval",
  );
}
