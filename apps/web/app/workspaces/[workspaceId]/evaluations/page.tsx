import Link from "next/link";
import { notFound } from "next/navigation";
import {
  ApiError,
  type AgentView,
  type EvaluationRunView,
  type EvaluationSuiteView,
  type WorkspaceView,
} from "../../../../lib/api";
import {
  comparisonHref,
  countsLabel,
  evaluationAgentLabel,
  evaluationOptionLabel,
  suggestedComparison,
  suiteLabel,
} from "../../../../lib/evaluations";
import { formatTimestamp, runListHref } from "../../../../lib/runs";
import { api } from "../../../../lib/server";
import { ApiProblem } from "../../../api-problem";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string }>;
}

export default async function EvaluationsPage({ params }: PageProps) {
  const { workspaceId } = await params;
  const client = api();

  let workspace: WorkspaceView;
  let agents: AgentView[];
  let suites: EvaluationSuiteView[];
  let runs: EvaluationRunView[];
  try {
    [workspace, agents, suites, runs] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.listAgents(workspaceId),
      client.listEvaluationSuites(workspaceId),
      client.listEvaluationRuns(workspaceId),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return (
      <main>
        <h1>Evaluations</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const suitesById = new Map(suites.map((suite) => [suite.id, suite]));
  const completed = runs.filter((run) => run.status === "completed");
  const suggestion = suggestedComparison(runs);

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link> /
        Evaluations
      </p>
      <h1>Evaluations</h1>

      <h2>Compare two evaluations</h2>
      {completed.length < 2 ? (
        <p>Two completed evaluations of the same suite version are needed for a comparison.</p>
      ) : (
        <>
          {suggestion !== null ? (
            <p>
              Latest:{" "}
              <Link href={comparisonHref(workspace.id, suggestion.baseline.id, suggestion.candidate.id)}>
                {evaluationAgentLabel(suggestion.baseline, agentsById)} →{" "}
                {evaluationAgentLabel(suggestion.candidate, agentsById)} on{" "}
                {suiteLabel(suggestion.candidate, suitesById)}
              </Link>
            </p>
          ) : null}
          <form method="get" action={`/workspaces/${encodeURIComponent(workspace.id)}/evaluations/compare`} className="filters" aria-label="Compare evaluations">
            <label>
              Baseline{" "}
              <select name="baseline" defaultValue={suggestion?.baseline.id} required>
                {completed.map((run) => (
                  <option key={run.id} value={run.id}>
                    {evaluationOptionLabel(run, suitesById, agentsById)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Candidate{" "}
              <select name="candidate" defaultValue={suggestion?.candidate.id} required>
                {completed.map((run) => (
                  <option key={run.id} value={run.id}>
                    {evaluationOptionLabel(run, suitesById, agentsById)}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit">Compare</button>
          </form>
        </>
      )}

      <h2>Recent evaluations</h2>
      {runs.length === 0 ? (
        <p>No evaluations in this workspace yet.</p>
      ) : (
        <table className="runs">
          <caption className="visually-hidden">Evaluations, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Evaluation</th>
              <th scope="col">Suite</th>
              <th scope="col">Agent</th>
              <th scope="col">Result</th>
              <th scope="col">Created</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td>
                  <code>{run.id}</code>
                  <div className="muted">{run.mode === "fixture" ? "Fixture replay" : run.mode}</div>
                </td>
                <td>{suiteLabel(run, suitesById)}</td>
                <td>{evaluationAgentLabel(run, agentsById)}</td>
                <td>
                  {run.passed === null ? (
                    <span className="status status-running">Running</span>
                  ) : (
                    <span className={`status ${run.passed ? "status-succeeded" : "status-failed"}`}>
                      {run.passed ? "All passed" : "Not all passed"}
                    </span>
                  )}
                  <div className="muted">{countsLabel(run)}</div>
                </td>
                <td>{formatTimestamp(run.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
