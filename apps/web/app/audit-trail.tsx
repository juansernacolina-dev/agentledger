import Link from "next/link";
import type { ApprovalView } from "../lib/api";
import { approvalHref, auditTrail } from "../lib/approvals";
import { formatTimestamp } from "../lib/runs";

/**
 * A run's approval history: each request followed by its decision, with the
 * decider's user ID and note. Notes were redacted by the API before storing.
 */
export function AuditTrail({
  workspaceId,
  approvals,
  current,
}: {
  workspaceId: string;
  approvals: readonly ApprovalView[];
  /** The request shown on the page, which is not linked to itself. */
  current?: string;
}) {
  const entries = auditTrail(approvals);
  if (entries.length === 0) return <p>No step of this run has asked for approval.</p>;
  return (
    <table className="runs audit">
      <caption className="visually-hidden">Approval history, in trace order</caption>
      <thead>
        <tr>
          <th scope="col">What happened</th>
          <th scope="col">Request</th>
          <th scope="col">By</th>
          <th scope="col">When</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry) => (
          <tr key={`${entry.approvalId}-${entry.kind}`} className={`audit-${entry.kind}`}>
            <td>
              {entry.summary}
              {entry.note !== null ? <div className="muted">Note: {entry.note}</div> : null}
            </td>
            <td>
              {entry.approvalId === current ? (
                <code>{entry.approvalId}</code>
              ) : (
                <Link href={approvalHref(workspaceId, entry.approvalId)}>
                  <code>{entry.approvalId}</code>
                </Link>
              )}
            </td>
            <td>
              {entry.actorId !== null ? (
                <code>{entry.actorId}</code>
              ) : entry.kind === "requested" ? (
                "Agent"
              ) : (
                "—"
              )}
            </td>
            <td>{formatTimestamp(entry.at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
