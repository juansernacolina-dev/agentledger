import { approvalStatusFor, pendingApprovalEvents, type TraceEvent } from "@agentledger/contracts";
import {
  ApprovalNotPendingError,
  SelfApprovalError,
  type ApprovalRecord,
  type DecideApprovalInput,
  type RunRecord,
  type TransitionRunInput,
} from "../store/types.js";

/** What an approval request is opened with; the store adds IDs and status. */
export type ApprovalDraft = Pick<
  ApprovalRecord,
  "stepId" | "attempt" | "eventSequence" | "stepName" | "stepKind" | "tool" | "request"
> & { offsetMs: number };

/**
 * The approval requests that newly stored events open: one per
 * `pending_approval` step attempt, described by the attempt's `step_started`
 * event. `planTraceAppend` has already checked that the events form a valid
 * trace, so the start is always there.
 */
export function approvalDrafts(existing: readonly TraceEvent[], inserted: readonly TraceEvent[]): ApprovalDraft[] {
  const all = [...existing, ...inserted];
  return pendingApprovalEvents(inserted).map((finished) => {
    const started = all.find(
      (event): event is Extract<TraceEvent, { type: "step_started" }> =>
        event.type === "step_started" && event.stepId === finished.stepId && event.attempt === finished.attempt,
    );
    if (started === undefined) throw new Error(`step ${finished.stepId} has no start for attempt ${finished.attempt}`);
    return {
      stepId: finished.stepId,
      attempt: finished.attempt,
      eventSequence: finished.sequence,
      stepName: started.name,
      stepKind: started.kind,
      tool: started.tool ?? null,
      request: finished.output ?? {},
      offsetMs: finished.offsetMs,
    };
  });
}

/** When a request was made: the run's start plus the event's offset. */
export function requestedAt(run: Pick<RunRecord, "startedAt">, offsetMs: number, fallback: Date): Date {
  return run.startedAt === null ? fallback : new Date(run.startedAt.getTime() + offsetMs);
}

export interface DecisionPlan {
  approval: Pick<ApprovalRecord, "status" | "decidedById" | "decidedAt" | "note">;
  /** The run's status change, if the decision moves it. */
  transition: Omit<TransitionRunInput, "workspaceId" | "runId"> | null;
}

/**
 * The decision shared by every store:
 *
 * - only a pending request can be decided, and only once
 * - the person who started the run cannot decide on it
 * - approving resumes a paused run once none of its other requests is open
 * - rejecting fails the run, naming the step and the reviewer's note
 */
export function planDecision(
  approval: Pick<ApprovalRecord, "status" | "stepName">,
  run: Pick<RunRecord, "status" | "createdById">,
  input: Pick<DecideApprovalInput, "decision" | "note" | "deciderId" | "at">,
  otherPending: number,
): DecisionPlan {
  if (approval.status !== "pending") throw new ApprovalNotPendingError(approval.status);
  if (run.createdById === input.deciderId) throw new SelfApprovalError();

  const decided = {
    status: approvalStatusFor(input.decision),
    decidedById: input.deciderId,
    decidedAt: input.at,
    note: input.note,
  };
  if (input.decision === "reject") {
    const why = input.note === null ? "" : `: ${input.note}`;
    return {
      approval: decided,
      transition: { to: "failed", at: input.at, failureReason: `A reviewer rejected step "${approval.stepName}"${why}` },
    };
  }
  const resume = run.status === "paused" && otherPending === 0;
  return { approval: decided, transition: resume ? { to: "running", at: input.at } : null };
}

/** Requests still open when a run ends are closed without a decider. */
export function cancelledApproval(at: Date): DecisionPlan["approval"] {
  return { status: "cancelled", decidedById: null, decidedAt: at, note: null };
}
