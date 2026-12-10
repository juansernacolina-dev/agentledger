import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, type AgentView, type RunPage, type WorkspaceView } from "../../../../lib/api";
import {
  agentLabel,
  formatTimestamp,
  parseRunListParams,
  RUN_PAGE_SIZE,
  RUN_STATUSES,
  runDuration,
  runHref,
  runListHref,
  STATUS_LABELS,
  timingLabel,
} from "../../../../lib/runs";
import { approvalsHref } from "../../../../lib/approvals";
import { evaluationsHref } from "../../../../lib/evaluations";
import { api } from "../../../../lib/server";
import { ApiProblem } from "../../../api-problem";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function RunListPage({ params, searchParams }: PageProps) {
  const { workspaceId } = await params;
  const filters = parseRunListParams(await searchParams);
  const client = api();

  let workspace: WorkspaceView;
  let agents: AgentView[];
  let page: RunPage;
  try {
    [workspace, agents, page] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.listAgents(workspaceId),
      client.listRuns(workspaceId, { ...filters, limit: RUN_PAGE_SIZE }),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    if (error instanceof ApiError && error.code === "invalid_cursor") {
      return (
        <main>
          <h1>Runs</h1>
          <p role="alert" className="notice">
            This page link is no longer valid.{" "}
            <Link href={runListHref(workspaceId, { ...filters, cursor: undefined })}>Back to the first page</Link>
          </p>
        </main>
      );
    }
    return (
      <main>
        <h1>Runs</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const filtered = filters.status !== undefined || filters.agentId !== undefined;
  const firstPage = runListHref(workspace.id, { ...filters, cursor: undefined });

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / {workspace.name}
      </p>
      <h1>Runs</h1>
      <p>
        <Link href={evaluationsHref(workspace.id)}>Evaluations and regressions</Link> ·{" "}
        <Link href={approvalsHref(workspace.id)}>Review inbox</Link>
      </p>

      <form method="get" className="filters" aria-label="Filter runs">
        <label>
          Status{" "}
          <select name="status" defaultValue={filters.status ?? ""}>
            <option value="">Any</option>
            {RUN_STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agent{" "}
          <select name="agent" defaultValue={filters.agentId ?? ""}>
            <option value="">Any</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.slug}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Apply</button>
        {filtered ? <Link href={runListHref(workspace.id, {})}>Clear filters</Link> : null}
      </form>

      {page.runs.length === 0 ? (
        <p>{filtered ? "No runs match these filters." : "No runs in this workspace yet."}</p>
      ) : (
        <table className="runs">
          <caption className="visually-hidden">Runs, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Agent</th>
              <th scope="col">Status</th>
              <th scope="col">Created</th>
              <th scope="col">Duration</th>
              <th scope="col">Timing</th>
            </tr>
          </thead>
          <tbody>
            {page.runs.map((view) => (
              <tr key={view.run.id}>
                <td>
                  <Link href={runHref(workspace.id, view.run.id)}>
                    <code>{view.run.id}</code>
                  </Link>
                </td>
                <td>{agentLabel(view.run, agentsById)}</td>
                <td>
                  <span className={`status status-${view.run.status}`}>{STATUS_LABELS[view.run.status]}</span>
                  {view.lifecycle.failureReason !== null ? (
                    <div className="muted">{view.lifecycle.failureReason}</div>
                  ) : null}
                </td>
                <td>{formatTimestamp(view.run.createdAt)}</td>
                <td>{runDuration(view)}</td>
                <td>{timingLabel(view.run)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <nav className="pager" aria-label="Run pages">
        {filters.cursor !== undefined ? <Link href={firstPage}>First page</Link> : null}
        {page.nextCursor !== null ? (
          <Link href={runListHref(workspace.id, { ...filters, cursor: page.nextCursor })}>Older runs</Link>
        ) : null}
      </nav>
    </main>
  );
}
