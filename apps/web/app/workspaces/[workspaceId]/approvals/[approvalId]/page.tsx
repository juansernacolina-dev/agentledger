import { MAX_APPROVAL_NOTE_LENGTH } from "@agentledger/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, type ApprovalView, type RunView, type WorkspaceView } from "../../../../../lib/api";
import {
  APPROVAL_STATUS_LABELS,
  approvalsHref,
  approvalStatusClass,
  canDecide,
  decisionProblemMessage,
  isApprovalId,
  parseProblemCode,
  stepLabel,
} from "../../../../../lib/approvals";
import { formatTimestamp, runHref, runListHref, STATUS_LABELS } from "../../../../../lib/runs";
import { api } from "../../../../../lib/server";
import { formatPayload } from "../../../../../lib/trace";
import { ApiProblem } from "../../../../api-problem";
import { AuditTrail } from "../../../../audit-trail";
import { decideApproval } from "./actions";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string; approvalId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ApprovalPage({ params, searchParams }: PageProps) {
  const { workspaceId, approvalId } = await params;
  if (!isApprovalId(approvalId)) notFound();
  const query = await searchParams;
  const problem = parseProblemCode(query);
  const decided = query.decided === "1";
  const client = api();

  let workspace: WorkspaceView;
  let approval: ApprovalView;
  let run: RunView;
  let history: ApprovalView[];
  try {
    [workspace, approval] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.getApproval(workspaceId, approvalId),
    ]);
    [run, history] = await Promise.all([
      client.getRunTrace(workspaceId, approval.runId),
      client.listApprovals(workspaceId, { runId: approval.runId, limit: 100 }),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return (
      <main>
        <h1>Approval request</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  const pending = approval.status === "pending";
  const mayDecide = pending && canDecide(workspace.role);

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link> /{" "}
        <Link href={approvalsHref(workspace.id)}>Review inbox</Link> / <code>{approval.id}</code>
      </p>
      <h1>
        Approval request <code>{approval.id}</code>
      </h1>

      {problem !== null ? (
        <div role="alert" className="notice">
          <p>{decisionProblemMessage(problem)}</p>
        </div>
      ) : decided && !pending ? (
        <p role="status" className="notice">
          Decision stored: {APPROVAL_STATUS_LABELS[approval.status].toLowerCase()}.
        </p>
      ) : null}

      <dl className="facts">
        <div>
          <dt>Status</dt>
          <dd>
            <span className={approvalStatusClass(approval.status)}>{APPROVAL_STATUS_LABELS[approval.status]}</span>
          </dd>
        </div>
        <div>
          <dt>Step</dt>
          <dd>
            <Link href={`${runHref(workspace.id, approval.runId)}#step-${encodeURIComponent(approval.step.id)}`}>
              {stepLabel(approval)}
            </Link>
          </dd>
        </div>
        <div>
          <dt>Run</dt>
          <dd>
            <Link href={runHref(workspace.id, approval.runId)}>
              <code>{approval.runId}</code>
            </Link>{" "}
            <span className={`status status-${run.run.status}`}>{STATUS_LABELS[run.run.status]}</span>
            {run.lifecycle.failureReason !== null ? <div className="muted">{run.lifecycle.failureReason}</div> : null}
          </dd>
        </div>
        <div>
          <dt>Run started by</dt>
          <dd>
            <code>{run.lifecycle.createdById}</code>
          </dd>
        </div>
        <div>
          <dt>Requested</dt>
          <dd>{formatTimestamp(approval.requestedAt)}</dd>
        </div>
      </dl>

      <h2>What the agent wants to do</h2>
      <p className="muted">The step&apos;s output as stored, after redaction.</p>
      <pre className="request">{formatPayload(approval.request)}</pre>

      <h2>Decision</h2>
      {approval.decision !== null ? (
        <dl className="facts">
          <div>
            <dt>Outcome</dt>
            <dd>{APPROVAL_STATUS_LABELS[approval.status]}</dd>
          </div>
          <div>
            <dt>By</dt>
            <dd>
              {approval.decision.decidedById === null ? (
                "Nobody: the run ended first"
              ) : (
                <code>{approval.decision.decidedById}</code>
              )}
            </dd>
          </div>
          <div>
            <dt>When</dt>
            <dd>{formatTimestamp(approval.decision.decidedAt)}</dd>
          </div>
          {approval.decision.note !== null ? (
            <div>
              <dt>Note</dt>
              <dd>{approval.decision.note}</dd>
            </div>
          ) : null}
        </dl>
      ) : mayDecide ? (
        <form action={decideApproval} className="decision" aria-label="Decide on this request">
          <input type="hidden" name="workspaceId" value={workspace.id} />
          <input type="hidden" name="approvalId" value={approval.id} />
          <label>
            Note <span className="muted">(required to reject; the run&apos;s failure quotes it)</span>
            <textarea name="note" rows={3} maxLength={MAX_APPROVAL_NOTE_LENGTH} />
          </label>
          <p className="muted">
            The person who started the run cannot decide on it. A decision is final: approving lets the run go on,
            rejecting fails it.
          </p>
          <div className="filters">
            <button type="submit" name="decision" value="approve">
              Approve
            </button>
            <button type="submit" name="decision" value="reject">
              Reject
            </button>
          </div>
        </form>
      ) : (
        <p>Waiting for a reviewer. Your role ({workspace.role}) can read requests but not decide on them.</p>
      )}

      <h2>Audit trail of this run</h2>
      <AuditTrail workspaceId={workspace.id} approvals={history} current={approval.id} />

      <p>
        <Link href={approvalsHref(workspace.id)}>Back to the review inbox</Link>
      </p>
    </main>
  );
}
