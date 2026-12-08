import type {
  AgentRun,
  AssertionEvidence,
  AssertionType,
  RunStatus,
  TimingSource,
  TraceWaterfall,
} from "@agentledger/contracts";

/**
 * Server-side client for the AgentLedger API. The token never reaches the
 * browser: pages are rendered on the server and only read data.
 */

export interface ApiConfig {
  baseUrl: string;
  token: string | null;
}

export function apiConfigFromEnv(env: Record<string, string | undefined> = process.env): ApiConfig {
  const baseUrl = (env.AGENTLEDGER_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
  const token = env.AGENTLEDGER_API_TOKEN?.trim();
  return { baseUrl, token: token === undefined || token === "" ? null : token };
}

export type WorkspaceRole = "viewer" | "reviewer" | "editor" | "admin";

export interface WorkspaceView {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  role: WorkspaceRole;
}

export interface AgentView {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  createdAt: string;
  latestVersion: number | null;
}

export interface RunView {
  run: AgentRun;
  lifecycle: {
    createdById: string;
    startedAt: string | null;
    failureReason: string | null;
  };
}

export interface RunPage {
  runs: RunView[];
  nextCursor: string | null;
}

/** A run with its contract steps and the waterfall of its stored trace. */
export interface RunTraceView extends RunView {
  waterfall: TraceWaterfall & { timingSource: TimingSource };
}

export interface RunListQuery {
  agentId?: string;
  status?: RunStatus;
  cursor?: string;
  limit?: number;
}

export interface EvaluationSuiteView {
  id: string;
  slug: string;
  name: string;
  latestVersion: number;
  createdAt: string;
}

export type EvaluationCaseOutcome = "passed" | "failed" | "error";

export interface EvaluationRunView {
  id: string;
  mode: "fixture";
  status: "running" | "completed";
  suite: { id: string; versionId: string; version: number };
  agent: { id: string; versionId: string; version: number };
  casesTotal: number;
  /** Null while the evaluation is running. */
  counts: { passed: number; failed: number; errored: number } | null;
  passed: boolean | null;
  createdAt: string;
  finishedAt: string | null;
}

export type CaseChange = "regressed" | "fixed" | "still_failing" | "still_passing";
export type AssertionChange = "regressed" | "fixed" | "still_failing";

export interface CaseErrorView {
  code: string;
  message: string;
}

export interface AssertionSideView {
  passed: boolean;
  message: string;
  evidence: AssertionEvidence;
}

export interface CaseSideView {
  outcome: EvaluationCaseOutcome;
  runId: string;
  summary: { passed: number; failed: number };
  error: CaseErrorView | null;
}

export interface CaseComparisonView {
  caseKey: string;
  position: number;
  change: CaseChange;
  baseline: CaseSideView;
  candidate: CaseSideView;
  assertions: {
    assertionId: string;
    type: AssertionType;
    change: AssertionChange;
    baseline: AssertionSideView;
    candidate: AssertionSideView;
  }[];
}

/** `GET …/evaluation-comparisons`: how the candidate differs from the baseline. */
export interface EvaluationComparisonView {
  baseline: EvaluationRunView;
  candidate: EvaluationRunView;
  verdict: "regressed" | "no_regressions";
  summary: {
    cases: number;
    regressed: number;
    fixed: number;
    stillFailing: number;
    stillPassing: number;
    regressedAssertions: number;
    fixedAssertions: number;
  };
  cases: CaseComparisonView[];
}

/** A non-2xx answer from the API, with the code from its error envelope. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The API could not be reached or the client is not configured. */
export class ApiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiUnavailableError";
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createApiClient(config: ApiConfig, fetchImpl: Fetch = fetch) {
  async function get<T>(path: string): Promise<T> {
    if (config.token === null) {
      throw new ApiUnavailableError("AGENTLEDGER_API_TOKEN is not set.");
    }
    let response: Response;
    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, {
        headers: { authorization: `Bearer ${config.token}`, accept: "application/json" },
        cache: "no-store",
      });
    } catch {
      throw new ApiUnavailableError(`The API at ${config.baseUrl} did not answer.`);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: unknown; message?: unknown };
      } | null;
      const code = typeof body?.error?.code === "string" ? body.error.code : "http_error";
      const message =
        typeof body?.error?.message === "string" ? body.error.message : `The API answered ${response.status}.`;
      throw new ApiError(response.status, code, message);
    }
    return (await response.json()) as T;
  }

  const ws = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}`;

  return {
    async listWorkspaces(): Promise<WorkspaceView[]> {
      return (await get<{ workspaces: WorkspaceView[] }>("/v1/workspaces")).workspaces;
    },
    async getWorkspace(workspaceId: string): Promise<WorkspaceView> {
      return (await get<{ workspace: WorkspaceView }>(ws(workspaceId))).workspace;
    },
    async listAgents(workspaceId: string): Promise<AgentView[]> {
      return (await get<{ agents: AgentView[] }>(`${ws(workspaceId)}/agents`)).agents;
    },
    async listRuns(workspaceId: string, query: RunListQuery = {}): Promise<RunPage> {
      const params = new URLSearchParams();
      if (query.agentId !== undefined) params.set("agentId", query.agentId);
      if (query.status !== undefined) params.set("status", query.status);
      if (query.cursor !== undefined) params.set("cursor", query.cursor);
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      const search = params.size > 0 ? `?${params.toString()}` : "";
      return get<RunPage>(`${ws(workspaceId)}/runs${search}`);
    },
    async getRunTrace(workspaceId: string, runId: string): Promise<RunTraceView> {
      return get<RunTraceView>(`${ws(workspaceId)}/runs/${encodeURIComponent(runId)}/trace`);
    },
    async listEvaluationSuites(workspaceId: string): Promise<EvaluationSuiteView[]> {
      return (await get<{ suites: EvaluationSuiteView[] }>(`${ws(workspaceId)}/evaluation-suites`)).suites;
    },
    /** Newest first; the API keeps the list short (at most 50). */
    async listEvaluationRuns(workspaceId: string, limit = 50): Promise<EvaluationRunView[]> {
      const path = `${ws(workspaceId)}/evaluation-runs?limit=${limit}`;
      return (await get<{ evaluationRuns: EvaluationRunView[] }>(path)).evaluationRuns;
    },
    async compareEvaluations(
      workspaceId: string,
      baseline: string,
      candidate: string,
    ): Promise<EvaluationComparisonView> {
      const params = new URLSearchParams({ baseline, candidate });
      return get<EvaluationComparisonView>(`${ws(workspaceId)}/evaluation-comparisons?${params.toString()}`);
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
