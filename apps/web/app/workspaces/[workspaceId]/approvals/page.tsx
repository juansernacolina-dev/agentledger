import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, type ApprovalView, type WorkspaceView } from "../../../../lib/api";
import {
  APPROVAL_PAGE_SIZE,
  APPROVAL_STATUS_LABELS,
  APPROVAL_STATUSES,
  approvalHref,
  approvalsHref,
  approvalStatusClass,
  canDecide,
  parseInboxFilter,
  stepLabel,
} from "../../../../lib/approvals";
import { formatTimestamp, runHref, runListHref } from "../../../../lib/runs";
import { api } from "../../../../lib/server";
import { ApiProblem } from "../../../api-problem";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ApprovalInboxPage({ params, searchParams }: PageProps) {
  const { workspaceId } = await params;
  const filter = parseInboxFilter(await searchParams);
  const client = api();

  let workspace: WorkspaceView;
  let approvals: ApprovalView[];
  try {
    [workspace, approvals] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.listApprovals(workspaceId, {
        ...(filter === "all" ? {} : { status: filter }),
        limit: APPROVAL_PAGE_SIZE,
      }),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return (
      <main>
        <h1>Review inbox</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link> /
        Review inbox
      </p>
      <h1>Review inbox</h1>
      <p className="muted">
        Steps that paused their run until a person decides.{" "}
        {canDecide(workspace.role)
          ? "As a " + workspace.role + " you can decide on requests from runs you did not start."
          : "Your role (viewer) can read requests but not decide on them."}
      </p>

      <nav className="filters" aria-label="Filter by status">
        {(["pending", ...APPROVAL_STATUSES.filter((s) => s !== "pending"), "all"] as const).map((option) =>
          option === filter ? (
            <strong key={option} aria-current="page">
              {option === "all" ? "All" : APPROVAL_STATUS_LABELS[option]}
            </strong>
          ) : (
            <Link key={option} href={approvalsHref(workspace.id, option)}>
              {option === "all" ? "All" : APPROVAL_STATUS_LABELS[option]}
            </Link>
          ),
        )}
      </nav>

      {approvals.length === 0 ? (
        <p>{filter === "pending" ? "Nothing is waiting for a decision." : "No requests match this filter."}</p>
      ) : (
        <>
          <table className="runs">
            <caption className="visually-hidden">Approval requests, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Step</th>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Requested</th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((approval) => (
                <tr key={approval.id}>
                  <td>
                    <Link href={approvalHref(workspace.id, approval.id)}>
                      <code>{approval.id}</code>
                    </Link>
                  </td>
                  <td>{stepLabel(approval)}</td>
                  <td>
                    <Link href={runHref(workspace.id, approval.runId)}>
                      <code>{approval.runId}</code>
                    </Link>
                  </td>
                  <td>
                    <span className={approvalStatusClass(approval.status)}>
                      {APPROVAL_STATUS_LABELS[approval.status]}
                    </span>
                  </td>
                  <td>{formatTimestamp(approval.requestedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {approvals.length === APPROVAL_PAGE_SIZE ? (
            <p className="muted">Showing the newest {APPROVAL_PAGE_SIZE} requests.</p>
          ) : null}
        </>
      )}
    </main>
  );
}
