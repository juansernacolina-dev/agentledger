import { idPattern, type AssertionEvidence } from "@agentledger/contracts";
import type {
  AgentView,
  AssertionChange,
  CaseChange,
  CaseComparisonView,
  EvaluationCaseOutcome,
  EvaluationRunView,
  EvaluationSuiteView,
} from "./api";

const EvaluationRunIdSchema = idPattern("evr");

type SearchParams = Record<string, string | string[] | undefined>;

const single = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

export interface ComparisonParams {
  baseline?: string;
  candidate?: string;
}

/** Evaluation run IDs from the comparison URL; malformed values are dropped. */
export function parseComparisonParams(searchParams: SearchParams): ComparisonParams {
  const params: ComparisonParams = {};
  const baseline = EvaluationRunIdSchema.safeParse(single(searchParams.baseline));
  if (baseline.success) params.baseline = baseline.data;
  const candidate = EvaluationRunIdSchema.safeParse(single(searchParams.candidate));
  if (candidate.success) params.candidate = candidate.data;
  return params;
}

export function evaluationsHref(workspaceId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/evaluations`;
}

export function comparisonHref(workspaceId: string, baseline: string, candidate: string): string {
  const search = new URLSearchParams({ baseline, candidate });
  return `${evaluationsHref(workspaceId)}/compare?${search.toString()}`;
}

/**
 * The comparison most worth opening: the newest completed evaluation against
 * the newest older completed evaluation of the same suite version, preferring
 * one of another agent version (that is the question a regression view
 * answers). Null when no suite version has two completed evaluations.
 * `runs` is newest first, as the API lists them.
 */
export function suggestedComparison(
  runs: readonly EvaluationRunView[],
): { baseline: EvaluationRunView; candidate: EvaluationRunView } | null {
  const completed = runs.filter((run) => run.status === "completed");
  for (const [index, candidate] of completed.entries()) {
    const older = completed.slice(index + 1).filter((run) => run.suite.versionId === candidate.suite.versionId);
    const baseline = older.find((run) => run.agent.versionId !== candidate.agent.versionId) ?? older[0];
    if (baseline !== undefined) return { baseline, candidate };
  }
  return null;
}

/** Order in which the page shows cases: what needs attention first, then suite order. */
const CHANGE_ORDER: Readonly<Record<CaseChange, number>> = {
  regressed: 0,
  still_failing: 1,
  fixed: 2,
  still_passing: 3,
};

export function casesForReview(cases: readonly CaseComparisonView[]): CaseComparisonView[] {
  return [...cases].sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || a.position - b.position);
}

export const CHANGE_LABELS: Readonly<Record<CaseChange, string>> = {
  regressed: "Regressed",
  still_failing: "Still failing",
  fixed: "Fixed",
  still_passing: "Still passing",
};

export const ASSERTION_CHANGE_LABELS: Readonly<Record<AssertionChange, string>> = {
  regressed: "Regressed",
  still_failing: "Still failing",
  fixed: "Fixed",
};

export const OUTCOME_LABELS: Readonly<Record<EvaluationCaseOutcome, string>> = {
  passed: "Passed",
  failed: "Failed",
  error: "Error",
};

/** `support-desk v2`, or the bare ID when the suite is not in the list. */
export function suiteLabel(run: EvaluationRunView, suites: ReadonlyMap<string, EvaluationSuiteView>): string {
  return `${suites.get(run.suite.id)?.slug ?? run.suite.id} v${run.suite.version}`;
}

/** `refund-assistant v2`, or the bare ID when the agent is not in the list. */
export function evaluationAgentLabel(run: EvaluationRunView, agents: ReadonlyMap<string, AgentView>): string {
  return `${agents.get(run.agent.id)?.slug ?? run.agent.id} v${run.agent.version}`;
}

/** `18 passed · 2 failed · 0 errored of 20`, or `running` until the evaluation finishes. */
export function countsLabel(run: EvaluationRunView): string {
  if (run.counts === null) return "running";
  const { passed, failed, errored } = run.counts;
  return `${passed} passed · ${failed} failed · ${errored} errored of ${run.casesTotal}`;
}

/** Option text for the comparison form. */
export function evaluationOptionLabel(
  run: EvaluationRunView,
  suites: ReadonlyMap<string, EvaluationSuiteView>,
  agents: ReadonlyMap<string, AgentView>,
): string {
  return `${suiteLabel(run, suites)} · ${evaluationAgentLabel(run, agents)} · ${countsLabel(run)} · ${run.id}`;
}

const EVIDENCE_FIELDS: readonly { key: keyof AssertionEvidence; label: string }[] = [
  { key: "stepName", label: "Step" },
  { key: "stepId", label: "Step ID" },
  { key: "sequence", label: "Trace event" },
  { key: "pointer", label: "Pointer" },
  { key: "expected", label: "Expected" },
  { key: "actual", label: "Actual" },
];

/**
 * Evidence as label/value rows in a fixed order. Values are already redacted
 * and clipped by the API; JSON values are shown as compact JSON so strings
 * stay distinguishable from numbers.
 */
export function evidenceRows(evidence: AssertionEvidence): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  for (const { key, label } of EVIDENCE_FIELDS) {
    const value = evidence[key];
    if (value === undefined) continue;
    if (key === "stepName" || key === "stepId" || key === "pointer") rows.push({ label, value: String(value) });
    else if (key === "sequence") rows.push({ label, value: `#${String(value)}` });
    else rows.push({ label, value: JSON.stringify(value) });
  }
  return rows;
}

/** The judged run's trace page, at the evidence step when there is one. */
export function evidenceHref(workspaceId: string, runId: string, stepId: string | undefined): string {
  const run = `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}`;
  return stepId === undefined ? run : `${run}#step-${encodeURIComponent(stepId)}`;
}
