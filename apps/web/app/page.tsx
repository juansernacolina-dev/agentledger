import Link from "next/link";
import type { WorkspaceView } from "../lib/api";
import { approvalsHref } from "../lib/approvals";
import { evaluationsHref } from "../lib/evaluations";
import { runListHref } from "../lib/runs";
import { api } from "../lib/server";
import { ApiProblem } from "./api-problem";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  let workspaces: WorkspaceView[];
  try {
    workspaces = await api().listWorkspaces();
  } catch (error) {
    return (
      <main>
        <h1>AgentLedger</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  return (
    <main>
      <h1>AgentLedger</h1>
      <h2>Workspaces</h2>
      {workspaces.length === 0 ? (
        <p>This token is not a member of any workspace.</p>
      ) : (
        <ul className="workspaces">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link>{" "}
              <span className="muted">
                {workspace.slug} · {workspace.role} ·{" "}
              </span>
              <Link href={evaluationsHref(workspace.id)}>evaluations</Link> ·{" "}
              <Link href={approvalsHref(workspace.id)}>review inbox</Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
