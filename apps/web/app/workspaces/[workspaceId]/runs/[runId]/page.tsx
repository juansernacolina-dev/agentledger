import { RunIdSchema } from "@agentledger/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiError, type AgentView, type ApprovalView, type RunTraceView, type WorkspaceView } from "../../../../../lib/api";
import { approvalsHref } from "../../../../../lib/approvals";
import { agentLabel, formatDuration, formatTimestamp, runDuration, runListHref, STATUS_LABELS } from "../../../../../lib/runs";
import { api } from "../../../../../lib/server";
import {
  ATTEMPT_STATUS_LABELS,
  attemptBar,
  axisTicks,
  formatOffset,
  formatPayload,
  REDACTION_LABELS,
  redactionSummary,
  timingNote,
  traceSpanMs,
} from "../../../../../lib/trace";
import { ApiProblem } from "../../../../api-problem";
import { AuditTrail } from "../../../../audit-trail";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ workspaceId: string; runId: string }>;
}

export default async function RunTracePage({ params }: PageProps) {
  const { workspaceId, runId } = await params;
  if (!RunIdSchema.safeParse(runId).success) notFound();
  const client = api();

  let workspace: WorkspaceView;
  let agents: AgentView[];
  let view: RunTraceView;
  let approvals: ApprovalView[];
  try {
    [workspace, agents, view, approvals] = await Promise.all([
      client.getWorkspace(workspaceId),
      client.listAgents(workspaceId),
      client.getRunTrace(workspaceId, runId),
      client.listApprovals(workspaceId, { runId, limit: 100 }),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return (
      <main>
        <h1>Run</h1>
        <ApiProblem error={error} />
      </main>
    );
  }

  const { run, lifecycle, waterfall } = view;
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const spanMs = traceSpanMs(waterfall.summary);
  const { summary } = waterfall;

  return (
    <main>
      <p className="breadcrumbs">
        <Link href="/">Workspaces</Link> / <Link href={runListHref(workspace.id, {})}>{workspace.name}</Link> /{" "}
        <code>{run.id}</code>
      </p>
      <h1>
        Run <code>{run.id}</code>
      </h1>

      <dl className="facts">
        <div>
          <dt>Agent</dt>
          <dd>{agentLabel(run, agentsById)}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <span className={`status status-${run.status}`}>{STATUS_LABELS[run.status]}</span>
            {lifecycle.failureReason !== null ? <div className="muted">{lifecycle.failureReason}</div> : null}
          </dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{formatTimestamp(run.createdAt)}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{formatTimestamp(lifecycle.startedAt)}</dd>
        </div>
        <div>
          <dt>Finished</dt>
          <dd>{formatTimestamp(run.finishedAt)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>{runDuration(view)}</dd>
        </div>
        <div>
          <dt>Budget</dt>
          <dd>
            {run.budget.maxSteps} steps, {formatDuration(run.budget.maxDurationMs)}, {run.budget.maxRetries}{" "}
            {run.budget.maxRetries === 1 ? "retry" : "retries"}
          </dd>
        </div>
      </dl>

      <h2>Trace</h2>
      <p className="muted">{timingNote(waterfall.timingSource)}</p>

      {summary.steps === 0 ? (
        <p>No trace events have been recorded for this run yet.</p>
      ) : (
        <>
          <ul className="summary" aria-label="Trace summary">
            <li>
              {summary.steps} {summary.steps === 1 ? "step" : "steps"}
            </li>
            <li>
              {summary.attempts} {summary.attempts === 1 ? "attempt" : "attempts"}
            </li>
            <li>{summary.failedAttempts} failed</li>
            <li>{summary.retriedSteps} retried</li>
            {summary.runningSteps > 0 ? <li>{summary.runningSteps} still running</li> : null}
            <li>
              {summary.redactions} {summary.redactions === 1 ? "redaction" : "redactions"}
            </li>
            <li>
              {summary.events} events up to {formatOffset(summary.lastOffsetMs)}
            </li>
          </ul>

          <div className="waterfall" role="table" aria-label="Trace waterfall">
            <div className="wf-row wf-axis" role="row">
              <span role="columnheader">Step</span>
              <span role="columnheader" className="wf-track">
                {axisTicks(spanMs).map((tick) => (
                  <span key={tick.percent} className="wf-tick" style={{ left: `${tick.percent}%` }}>
                    {formatOffset(tick.offsetMs)}
                  </span>
                ))}
              </span>
              <span role="columnheader">Time</span>
            </div>
            {waterfall.steps.map((step) => (
              <div key={step.id} className="wf-row" role="row">
                <span role="cell">
                  <a href={`#step-${step.id}`}>
                    {step.index + 1}. {step.name}
                  </a>
                  <span className="muted">
                    {" "}
                    {step.kind}
                    {step.tool !== undefined ? ` · ${step.tool}` : ""}
                  </span>
                </span>
                <span role="cell" className="wf-track">
                  {step.attempts.map((attempt) => {
                    const bar = attemptBar(attempt, spanMs);
                    return (
                      <span
                        key={attempt.attempt}
                        className={`wf-bar wf-${attempt.status}${bar.open ? " wf-open" : ""}`}
                        style={{ left: `${bar.leftPercent}%`, width: `${bar.widthPercent}%` }}
                        title={`Attempt ${attempt.attempt}: ${ATTEMPT_STATUS_LABELS[attempt.status]}`}
                      />
                    );
                  })}
                </span>
                <span role="cell">
                  {formatOffset(step.startOffsetMs)}
                  {step.durationMs !== null ? `, ${formatDuration(step.durationMs)}` : ", running"}
                  <span className={`status status-step-${step.status}`}>{ATTEMPT_STATUS_LABELS[step.status]}</span>
                  {step.attempts.length > 1 ? <span className="muted"> {step.attempts.length} attempts</span> : null}
                </span>
              </div>
            ))}
          </div>

          <h2>Steps</h2>
          {waterfall.steps.map((step) => (
            <section key={step.id} id={`step-${step.id}`} className="step">
              <h3>
                {step.index + 1}. {step.name}{" "}
                <span className="muted">
                  {step.kind}
                  {step.tool !== undefined ? ` · tool ${step.tool}` : ""} · <code>{step.id}</code>
                </span>
              </h3>
              {step.attempts.map((attempt) => (
                <details key={attempt.attempt} open={attempt === step.attempts.at(-1)}>
                  <summary>
                    Attempt {attempt.attempt}: {ATTEMPT_STATUS_LABELS[attempt.status]} · {formatOffset(attempt.startOffsetMs)}
                    {attempt.durationMs !== null ? ` for ${formatDuration(attempt.durationMs)}` : ""} · events{" "}
                    {attempt.startedSequence}
                    {attempt.finishedSequence !== null ? `–${attempt.finishedSequence}` : ""} ·{" "}
                    {redactionSummary(attempt.redactions)}
                  </summary>
                  {attempt.error !== undefined ? (
                    <p className="step-error">
                      <strong>Error:</strong> {attempt.error}
                    </p>
                  ) : null}
                  <div className="payloads">
                    <div>
                      <h4>Input</h4>
                      <pre>{formatPayload(attempt.input)}</pre>
                    </div>
                    {attempt.output !== undefined ? (
                      <div>
                        <h4>Output</h4>
                        <pre>{formatPayload(attempt.output)}</pre>
                      </div>
                    ) : null}
                  </div>
                  {attempt.redactions.length > 0 ? (
                    <>
                      <h4>Redacted before storage</h4>
                      <ul className="redactions">
                        {attempt.redactions.map((redaction, index) => (
                          <li key={`${redaction.path}-${index}`}>
                            <code>{redaction.path}</code>: {REDACTION_LABELS[redaction.reason]}
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                </details>
              ))}
            </section>
          ))}
        </>
      )}

      <h2 id="approvals">Approvals</h2>
      <AuditTrail workspaceId={workspace.id} approvals={approvals} />

      <p>
        <Link href={runListHref(workspace.id, {})}>Back to runs</Link> ·{" "}
        <Link href={approvalsHref(workspace.id)}>Review inbox</Link>
      </p>
    </main>
  );
}
