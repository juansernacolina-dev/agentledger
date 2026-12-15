import {
  ApprovalIdSchema,
  ApprovalStatusSchema,
  MAX_APPROVAL_NOTE_LENGTH,
  type ApprovalStatus,
} from "@agentledger/contracts";
import type { ApprovalView, DecisionBody, WorkspaceRole } from "./api";

/** Size of the inbox page; the API allows up to 100. */
export const APPROVAL_PAGE_SIZE = 50;

export const APPROVAL_STATUSES: readonly ApprovalStatus[] = ApprovalStatusSchema.options;

export const APPROVAL_STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: "Waiting for a decision",
  approved: "Approved",
  rejected: "Rejected",
  cancelled: "Closed without a decision",
};

/** The inbox shows open requests unless the URL asks for another status or `all`. */
export type InboxFilter = ApprovalStatus | "all";

type SearchParams = Record<string, string | string[] | undefined>;

const single = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/** Unknown values fall back to the pending inbox instead of an API error. */
export function parseInboxFilter(searchParams: SearchParams): InboxFilter {
  const raw = single(searchParams.status);
  if (raw === "all") return "all";
  const status = ApprovalStatusSchema.safeParse(raw);
  return status.success ? status.data : "pending";
}

export function approvalsHref(workspaceId: string, filter: InboxFilter = "pending"): string {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/approvals`;
  return filter === "pending" ? base : `${base}?status=${filter}`;
}

export function approvalHref(workspaceId: string, approvalId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/approvals/${encodeURIComponent(approvalId)}`;
}

export function isApprovalId(value: string): boolean {
  return ApprovalIdSchema.safeParse(value).success;
}

/** Reviewers and above may decide; the API still refuses the run's own creator. */
export function canDecide(role: WorkspaceRole): boolean {
  return role !== "viewer";
}

/** `refund order (tool issue_refund), attempt 2` */
export function stepLabel(approval: ApprovalView): string {
  const tool = approval.step.tool === null ? "" : ` (tool ${approval.step.tool})`;
  const attempt = approval.step.attempt > 1 ? `, attempt ${approval.step.attempt}` : "";
  return `${approval.step.name}${tool}${attempt}`;
}

export type DecisionForm = { ok: true; body: DecisionBody } | { ok: false; problem: DecisionProblem };

export type DecisionProblem = "invalid_decision" | "note_required" | "note_too_long";

/**
 * Reads the decision form like the API does: a rejection needs a note, a
 * note is trimmed and at most 500 characters, and an empty note on an
 * approval is simply left out.
 */
export function parseDecisionForm(fields: { decision: unknown; note: unknown }): DecisionForm {
  const decision = fields.decision;
  if (decision !== "approve" && decision !== "reject") return { ok: false, problem: "invalid_decision" };
  const note = typeof fields.note === "string" ? fields.note.trim() : "";
  if (note.length > MAX_APPROVAL_NOTE_LENGTH) return { ok: false, problem: "note_too_long" };
  if (note === "") {
    return decision === "reject" ? { ok: false, problem: "note_required" } : { ok: true, body: { decision } };
  }
  return { ok: true, body: { decision, note } };
}

const DECISION_MESSAGES: Record<string, string> = {
  invalid_decision: "Choose Approve or Reject.",
  note_required: "A rejection needs a note saying why; the run's failure will quote it.",
  note_too_long: `Keep the note to ${MAX_APPROVAL_NOTE_LENGTH} characters.`,
  approval_not_pending: "Someone already decided on this request, or its run ended. The page shows the current state.",
  self_approval: "You started this run, so someone else has to decide on it.",
  forbidden: "Your role in this workspace cannot decide on approval requests.",
  invalid_run_transition: "The run can no longer move as this decision requires. Reload the run to see why.",
  validation_failed: "The API refused the decision as malformed.",
  api_unavailable: "The API did not answer, so nothing was decided. Try again.",
};

/** Text for the `?problem=` code a decision redirect carries; unknown codes get a generic line. */
export function decisionProblemMessage(code: string): string {
  return DECISION_MESSAGES[code] ?? `The decision was not stored (${code}).`;
}

/** Codes a redirect may carry: short, so a hand-edited URL cannot inject text. */
export function parseProblemCode(searchParams: SearchParams): string | null {
  const raw = single(searchParams.problem);
  return raw !== undefined && /^[a-z_]{1,40}$/.test(raw) ? raw : null;
}

export interface AuditEntry {
  approvalId: string;
  kind: "requested" | "approved" | "rejected" | "cancelled";
  at: string;
  /** Who decided; null for requests and for requests closed by the run ending. */
  actorId: string | null;
  note: string | null;
  summary: string;
}

/**
 * A run's approval history, request by request in trace order, each request
 * followed by what became of it. Timestamps are shown but not used to sort:
 * a fixture replay puts requests on the run's replayed timeline, which can
 * lie after the wall-clock time of the decision.
 */
export function auditTrail(approvals: readonly ApprovalView[]): AuditEntry[] {
  const ordered = [...approvals].sort(
    (a, b) => a.step.eventSequence - b.step.eventSequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const entries: AuditEntry[] = [];
  for (const approval of ordered) {
    entries.push({
      approvalId: approval.id,
      kind: "requested",
      at: approval.requestedAt,
      actorId: null,
      note: null,
      summary: `Step ${stepLabel(approval)} asked for approval`,
    });
    if (approval.status === "pending" || approval.decision === null) continue;
    const { decidedById, decidedAt, note } = approval.decision;
    entries.push({
      approvalId: approval.id,
      kind: approval.status,
      at: decidedAt,
      actorId: decidedById,
      note,
      summary:
        approval.status === "approved"
          ? "Approved; the run may go on"
          : approval.status === "rejected"
            ? "Rejected; the run failed"
            : "Closed without a decision when the run ended",
    });
  }
  return entries;
}

const STATUS_CLASSES: Record<ApprovalStatus, string> = {
  pending: "status-paused",
  approved: "status-succeeded",
  rejected: "status-failed",
  cancelled: "status-cancelled",
};

/** CSS class shared with the run statuses, so colours mean the same thing. */
export function approvalStatusClass(status: ApprovalStatus): string {
  return `status ${STATUS_CLASSES[status]}`;
}
