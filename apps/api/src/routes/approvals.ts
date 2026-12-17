import {
  APPROVAL_CONTRACT_VERSION,
  ApprovalDecisionSchema,
  ApprovalIdSchema,
  ApprovalStatusSchema,
  redactText,
  RunIdSchema,
} from "@agentledger/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireMembership } from "../auth/access.js";
import type { WorkspaceRole } from "../auth/roles.js";
import { HttpError, runNotFound } from "../errors.js";
import { record } from "../obs/telemetry.js";
import {
  ApprovalNotFoundError,
  ApprovalNotPendingError,
  InvalidRunTransitionError,
  RunNotFoundError,
  SelfApprovalError,
  type ApprovalRecord,
  type ApprovalStore,
  type WorkspaceStore,
} from "../store/types.js";
import { toRunView } from "./runs.js";
import { parseWorkspaceId } from "./workspaces.js";

export const DEFAULT_APPROVAL_PAGE = 50;
export const MAX_APPROVAL_PAGE = 100;

const ListApprovalsQuery = z
  .object({
    status: ApprovalStatusSchema.optional(),
    runId: RunIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(MAX_APPROVAL_PAGE).default(DEFAULT_APPROVAL_PAGE),
  })
  .strict();

const ApprovalParams = z.object({ workspaceId: z.string(), approvalId: z.string() });

const approvalNotFound = () => new HttpError(404, "approval_not_found", "Approval request not found.");

export function toApprovalView(approval: ApprovalRecord) {
  return {
    contractVersion: APPROVAL_CONTRACT_VERSION,
    id: approval.id,
    runId: approval.runId,
    status: approval.status,
    step: {
      id: approval.stepId,
      attempt: approval.attempt,
      name: approval.stepName,
      kind: approval.stepKind,
      tool: approval.tool,
      eventSequence: approval.eventSequence,
    },
    request: approval.request,
    requestedAt: approval.requestedAt.toISOString(),
    decision:
      approval.decidedAt === null
        ? null
        : {
            decidedById: approval.decidedById,
            decidedAt: approval.decidedAt.toISOString(),
            note: approval.note,
          },
  };
}

/**
 * Review of paused steps. Anyone in the workspace can read requests;
 * reviewers and above decide, but never on a run they started themselves.
 * Unknown, malformed and other workspaces' request IDs all give 404.
 */
export function registerApprovalRoutes(app: FastifyInstance, store: WorkspaceStore, approvals: ApprovalStore): void {
  const loadApproval = async (request: FastifyRequest, required: WorkspaceRole) => {
    const params = ApprovalParams.parse(request.params);
    const access = await requireMembership(request, store, parseWorkspaceId(request.params), required);
    const approvalId = ApprovalIdSchema.safeParse(params.approvalId);
    const approval = approvalId.success
      ? await approvals.findApproval(access.membership.workspace.id, approvalId.data)
      : null;
    if (approval === null) throw approvalNotFound();
    return { ...access, approval };
  };

  /** Newest first; `?status=pending` is the review inbox. */
  app.get("/v1/workspaces/:workspaceId/approvals", async (request) => {
    const { membership } = await requireMembership(request, store, parseWorkspaceId(request.params), "viewer");
    const query = ListApprovalsQuery.parse(request.query);
    const page = await approvals.listApprovals(membership.workspace.id, query);
    return { approvals: page.map(toApprovalView) };
  });

  app.get("/v1/workspaces/:workspaceId/approvals/:approvalId", async (request) => {
    const { approval } = await loadApproval(request, "viewer");
    return { approval: toApprovalView(approval) };
  });

  /**
   * Approve or reject a paused step. The decision and the run's status change
   * are stored together: approving resumes the run (once no other request of
   * the run is open), rejecting fails it. The note is redacted like trace text.
   */
  app.post("/v1/workspaces/:workspaceId/approvals/:approvalId/decision", async (request) => {
    const { user, approval } = await loadApproval(request, "reviewer");
    const body = ApprovalDecisionSchema.parse(request.body);
    try {
      const result = await approvals.decideApproval({
        workspaceId: approval.workspaceId,
        approvalId: approval.id,
        decision: body.decision,
        note: body.note === undefined ? null : redactText(body.note).text,
        deciderId: user.id,
        at: new Date(),
      });
      record.approvalDecision(body.decision);
      return { approval: toApprovalView(result.approval), ...toRunView(result.run) };
    } catch (error) {
      if (error instanceof ApprovalNotPendingError) {
        throw new HttpError(409, "approval_not_pending", error.message, { status: error.status });
      }
      if (error instanceof SelfApprovalError) throw new HttpError(403, "self_approval", error.message);
      if (error instanceof InvalidRunTransitionError) {
        throw new HttpError(409, "invalid_run_transition", error.message);
      }
      if (error instanceof ApprovalNotFoundError) throw approvalNotFound();
      if (error instanceof RunNotFoundError) throw runNotFound();
      throw error;
    }
  });
}
