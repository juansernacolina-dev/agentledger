import {
  AgentDefinitionIdSchema,
  isTerminalRunStatus,
  RunStatusSchema,
  type RunStatus,
} from "@agentledger/contracts";
import type { AgentView, RunView } from "./api";

/** Page size of the run list; the API allows up to 100. */
export const RUN_PAGE_SIZE = 25;

export const RUN_STATUSES: readonly RunStatus[] = RunStatusSchema.options;

export interface RunListParams {
  status?: RunStatus;
  agentId?: string;
  cursor?: string;
}

type SearchParams = Record<string, string | string[] | undefined>;

const single = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * Filters from the page URL. Unknown or malformed values are dropped, so a
 * hand-edited URL shows the unfiltered list instead of an API error.
 */
export function parseRunListParams(searchParams: SearchParams): RunListParams {
  const params: RunListParams = {};
  const status = RunStatusSchema.safeParse(single(searchParams.status));
  if (status.success) params.status = status.data;
  const agentId = AgentDefinitionIdSchema.safeParse(single(searchParams.agent));
  if (agentId.success) params.agentId = agentId.data;
  const cursor = single(searchParams.cursor);
  if (cursor !== undefined && /^[A-Za-z0-9_-]{1,200}$/.test(cursor)) params.cursor = cursor;
  return params;
}

/** URL of the run list with the given filters; the cursor is optional. */
export function runListHref(workspaceId: string, params: RunListParams): string {
  const search = new URLSearchParams();
  if (params.status !== undefined) search.set("status", params.status);
  if (params.agentId !== undefined) search.set("agent", params.agentId);
  if (params.cursor !== undefined) search.set("cursor", params.cursor);
  const query = search.toString();
  return `/workspaces/${encodeURIComponent(workspaceId)}/runs${query === "" ? "" : `?${query}`}`;
}

/** URL of a run's trace page. */
export function runHref(workspaceId: string, runId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}`;
}

/** `refund-assistant v2`, or the bare IDs when the agent is not in the list. */
export function agentLabel(run: RunView["run"], agents: ReadonlyMap<string, AgentView>): string {
  const agent = agents.get(run.agent.definitionId);
  return `${agent?.slug ?? run.agent.definitionId} v${run.agent.version}`;
}

/** `2026-11-25 14:03:07 UTC` — fixed format and zone so the server render is stable. */
export function formatTimestamp(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes} min ${String(seconds).padStart(2, "0")} s`;
}

/**
 * Wall-clock duration of a finished run, from start to finish. Running and
 * queued runs have none yet; a run cancelled before it started never ran.
 * Fixture runs are replayed in milliseconds, so their wall clock says nothing
 * about the recorded run — their timings live on the trace.
 */
export function runDuration(view: RunView): string {
  const { run, lifecycle } = view;
  if (!isTerminalRunStatus(run.status)) return run.status === "queued" ? "—" : "in progress";
  if (run.timingSource === "fixture") return "see trace";
  if (lifecycle.startedAt === null || run.finishedAt === undefined) return "—";
  const ms = Date.parse(run.finishedAt) - Date.parse(lifecycle.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms) : "—";
}

export const STATUS_LABELS: Readonly<Record<RunStatus, string>> = {
  queued: "Queued",
  running: "Running",
  paused: "Paused for review",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** Fixture runs replay recorded timings; say so instead of implying a live measurement. */
export function timingLabel(run: RunView["run"]): string {
  return run.timingSource === "fixture" ? "Recorded (fixture)" : "Measured";
}
