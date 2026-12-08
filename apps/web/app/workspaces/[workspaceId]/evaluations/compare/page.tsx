import Link from "next/link";
import { notFound } from "next/navigation";
import {
  ApiError,
  type AgentView,
  type CaseComparisonView,
  type CaseSideView,
  type EvaluationComparisonView,
  type EvaluationRunView,
  type EvaluationSuiteView,
  type WorkspaceView,
} from "../../../../../lib/api";
import {
  ASSERTION_CHANGE_LABELS,
  casesForReview,
  CHANGE_LABELS,
  countsLabel,
  evaluationAgentLabel,
  evaluationsHref,
  evidenceHref,
  evidenceRows,
  OUTCOME_LABELS,
  parseComparisonParams,
  suiteLabel,
} from "../../../../../lib/evaluations";
import { formatTimestamp, runHref, runListHref } from "../../../../../lib/runs";
import { api } from "../../../../../lib/server";
import { ApiProblem } from "../../../../api-problem";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const CHANGE_CLASS: Readonly<Record<CaseComparisonView["change"], string>> = {
  regressed: "status-failed",
  still_failing: "status-paused",
  fixed: "status-succeeded",
  still_passing: "status-cancelled",
};

export default async function ComparisonPage({ params, searchParams }: PageProps) {
  const { workspaceId } = await params;
  const { baseline, candidate } = parseComparisonParams(await searchParams);
  const back = evaluationsHref(workspaceId);

  if (baseline === undefined || candidate === undefined) {
    return (
      <main>
        <h1>Compare evaluations</h1>
        <p role="alert" className="notice">
          Pick a baseline and a candidate evaluation. <Link href={back}>Back to evaluations</Link>
        </p>
      </main>
    );
  }

  const client = api();
  let workspace: WorkspaceView;
  let agents: AgentView[];
  let suites: EvaluationSuiteView[];
  let comparison: EvaluationComparisonView;
  try {
    [workspace, agents, suites, comparison] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.listAgents(workspaceId),
      client.listEvaluationSuites(workspaceId),
      client.compareEvaluations(workspaceId, baseline, candidate),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.code !== "evaluation_run_not_found") notFound();
    if (error instanceof ApiError && (error.status === 409 || error.code === "evaluation_run_not_found")) {
      return (
        <main>
          <h1>Compare evaluations</h1>
          <p role="alert" className="notice">
            {error.message} <Link href={back}>Back to evaluations</Link>
          </p>
        </main>
      );
    }
    return (
      <main>
        <h1>Compare evaluations</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const suitesById = new Map(suites.map((suite) => [suite.id, suite]));
  const { summary } = comparison;
  const ordered = casesForReview(comparison.cases);
  const needsReview = ordered.filter((entry) => entry.change !== "still_passing");
  const unchanged = ordered.filter((entry) => entry.change === "still_passing");

  const sideFacts = (label: string, run: EvaluationRunView) => (
    <div>
      <dt>{label}</dt>
      <dd>
        {evaluationAgentLabel(run, agentsById)} · <code>{run.id}</code>
        <div className="muted">
          {countsLabel(run)} · {formatTimestamp(run.finishedAt)}
        </div>
      </dd>
    </div>
  );

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link> /{" "}
        <Link href={evaluationsHref(workspace.id)}>Evaluations</Link> / Comparison
      </p>
      <h1>Compare evaluations</h1>

      <p role="status" className={`verdict verdict-${comparison.verdict}`}>
        {comparison.verdict === "regressed"
          ? `${summary.regressed} of ${summary.cases} cases regressed on the candidate.`
          : `No case regressed on the candidate (${summary.cases} cases).`}
      </p>

      <dl className="facts">
        <div>
          <dt>Suite</dt>
          <dd>{suiteLabel(comparison.candidate, suitesById)}</dd>
        </div>
        {sideFacts("Baseline", comparison.baseline)}
        {sideFacts("Candidate", comparison.candidate)}
      </dl>

      <ul className="summary" aria-label="Cases by change">
        <li>{summary.regressed} regressed</li>
        <li>{summary.stillFailing} still failing</li>
        <li>{summary.fixed} fixed</li>
        <li>{summary.stillPassing} still passing</li>
        <li className="muted">
          assertions: {summary.regressedAssertions} regressed, {summary.fixedAssertions} fixed
        </li>
      </ul>

      <h2>Cases that changed or still fail</h2>
      {needsReview.length === 0 ? (
        <p>Every case passes on both sides.</p>
      ) : (
        needsReview.map((entry) => (
          <CaseSection key={entry.caseKey} workspaceId={workspace.id} entry={entry} />
        ))
      )}

      {unchanged.length > 0 ? (
        <details className="unchanged">
          <summary>{unchanged.length} cases pass on both sides</summary>
          <ul>
            {unchanged.map((entry) => (
              <li key={entry.caseKey}>
                <code>{entry.caseKey}</code> —{" "}
                <Link href={runHref(workspace.id, entry.baseline.runId)}>baseline run</Link> ·{" "}
                <Link href={runHref(workspace.id, entry.candidate.runId)}>candidate run</Link>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </main>
  );
}

function SideSummary({ label, side, workspaceId }: { label: string; side: CaseSideView; workspaceId: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {OUTCOME_LABELS[side.outcome]}
        {side.outcome === "error" ? null : (
          <span className="muted">
            {" "}
            ({side.summary.passed} passed, {side.summary.failed} failed)
          </span>
        )}{" "}
        · <Link href={runHref(workspaceId, side.runId)}>trace</Link>
        {side.error !== null ? (
          <div className="step-error">
            <code>{side.error.code}</code>: {side.error.message}
          </div>
        ) : null}
      </dd>
    </div>
  );
}

function CaseSection({ entry, workspaceId }: { entry: CaseComparisonView; workspaceId: string }) {
  return (
    <section className="case" id={`case-${entry.caseKey}`} aria-labelledby={`case-${entry.caseKey}-title`}>
      <h3 id={`case-${entry.caseKey}-title`}>
        <span className={`status ${CHANGE_CLASS[entry.change]}`}>{CHANGE_LABELS[entry.change]}</span>{" "}
        <code>{entry.caseKey}</code>
      </h3>
      <dl className="facts">
        <SideSummary label="Baseline" side={entry.baseline} workspaceId={workspaceId} />
        <SideSummary label="Candidate" side={entry.candidate} workspaceId={workspaceId} />
      </dl>
      {entry.assertions.length === 0 ? (
        entry.baseline.outcome === "error" || entry.candidate.outcome === "error" ? (
          <p className="muted">An errored case has no assertion results; the error above says why.</p>
        ) : null
      ) : (
        <table className="runs assertions">
          <caption className="visually-hidden">Assertions of {entry.caseKey} that failed on either side</caption>
          <thead>
            <tr>
              <th scope="col">Assertion</th>
              <th scope="col">Baseline</th>
              <th scope="col">Candidate</th>
            </tr>
          </thead>
          <tbody>
            {entry.assertions.map((assertion) => (
              <tr key={assertion.assertionId}>
                <th scope="row">
                  <code>{assertion.assertionId}</code>
                  <div className="muted">{assertion.type}</div>
                  <div className={`status ${assertion.change === "fixed" ? "status-succeeded" : assertion.change === "regressed" ? "status-failed" : "status-paused"}`}>
                    {ASSERTION_CHANGE_LABELS[assertion.change]}
                  </div>
                </th>
                {(["baseline", "candidate"] as const).map((key) => {
                  const side = assertion[key];
                  const rows = evidenceRows(side.evidence);
                  return (
                    <td key={key}>
                      <div>
                        <strong>{side.passed ? "Passed" : "Failed"}</strong>: {side.message}
                      </div>
                      {rows.length > 0 ? (
                        <dl className="evidence">
                          {rows.map((row) => (
                            <div key={row.label}>
                              <dt>{row.label}</dt>
                              <dd>
                                <code>{row.value}</code>
                              </dd>
                            </div>
                          ))}
                        </dl>
                      ) : null}
                      <Link href={evidenceHref(workspaceId, entry[key].runId, side.evidence.stepId)}>
                        Open in trace
                      </Link>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
