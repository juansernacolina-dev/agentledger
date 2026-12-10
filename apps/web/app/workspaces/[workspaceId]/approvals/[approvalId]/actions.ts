"use server";

import { redirect } from "next/navigation";
import { ApiError, ApiUnavailableError } from "../../../../../lib/api";
import { approvalHref, isApprovalId, parseDecisionForm } from "../../../../../lib/approvals";
import { api } from "../../../../../lib/server";

/**
 * Sends a reviewer's decision with the server's token and comes back to the
 * request page, which then shows the stored decision or why it was refused.
 * The API is the authority: it checks the role, self-approval and that the
 * request is still pending.
 */
export async function decideApproval(formData: FormData): Promise<void> {
  const workspaceId = formData.get("workspaceId");
  const approvalId = formData.get("approvalId");
  if (typeof workspaceId !== "string" || typeof approvalId !== "string" || !isApprovalId(approvalId)) {
    throw new Error("The decision form is missing its request.");
  }
  const back = approvalHref(workspaceId, approvalId);

  const form = parseDecisionForm({ decision: formData.get("decision"), note: formData.get("note") });
  if (!form.ok) redirect(`${back}?problem=${form.problem}`);

  let problem: string | null = null;
  try {
    await api().decideApproval(workspaceId, approvalId, form.body);
  } catch (error) {
    if (error instanceof ApiError) problem = error.code;
    else if (error instanceof ApiUnavailableError) problem = "api_unavailable";
    else throw error;
  }
  redirect(problem === null ? `${back}?decided=1` : `${back}?problem=${encodeURIComponent(problem)}`);
}
