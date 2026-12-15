import type {
  AgentVersionConfig,
  ApprovalDecision,
  ApprovalStatus,
  AssertionResult,
  BudgetBreach,
  ContractIssue,
  EvaluationSuite,
  RunBudget,
  RunStatus,
  TimingSource,
  JsonObject,
  RunStep,
  TraceEvent,
} from "@agentledger/contracts";
import type { WorkspaceRole } from "../auth/roles.js";

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
}

export interface WorkspaceRecord {
  id: string;
  slug: string;
  name: string;
  createdAt: Date;
}

export interface MembershipRecord {
  workspace: WorkspaceRecord;
  role: WorkspaceRole;
}

export interface MemberRecord {
  user: UserRecord;
  role: WorkspaceRole;
}

export interface CreateWorkspaceInput {
  id: string;
  slug: string;
  name: string;
  ownerId: string;
}

export class SlugTakenError extends Error {
  constructor(readonly slug: string) {
    super(`Workspace slug "${slug}" is already taken.`);
    this.name = "SlugTakenError";
  }
}

/** Persistence for workspaces, users and memberships. */
export interface WorkspaceStore {
  /** The user owning an active (not revoked) token with this hash. */
  findUserByTokenHash(tokenHash: string): Promise<UserRecord | null>;
  listMemberships(userId: string): Promise<MembershipRecord[]>;
  findMembership(workspaceId: string, userId: string): Promise<MembershipRecord | null>;
  listMembers(workspaceId: string): Promise<MemberRecord[]>;
  /** Creates the workspace and makes the owner its admin, atomically. */
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord>;
}

export interface AgentRecord {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string | null;
  createdAt: Date;
  /** Highest published version number, or null before the first version. */
  latestVersion: number | null;
}

export interface AgentVersionRecord {
  id: string;
  workspaceId: string;
  agentId: string;
  version: number;
  config: AgentVersionConfig;
  configHash: string;
  notes: string | null;
  createdById: string;
  createdAt: Date;
}

export interface CreateAgentInput {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string | null;
  createdById: string;
}

export interface PublishVersionInput {
  id: string;
  workspaceId: string;
  agentId: string;
  config: AgentVersionConfig;
  configHash: string;
  notes: string | null;
  createdById: string;
  /**
   * When set, publishing fails with {@link VersionConflictError} unless this is
   * still the latest version (null = the agent has no versions yet).
   */
  expectedLatestVersion?: number | null;
}

export class AgentSlugTakenError extends Error {
  constructor(readonly slug: string) {
    super(`An agent with slug "${slug}" already exists in this workspace.`);
    this.name = "AgentSlugTakenError";
  }
}

/** The config is identical to the latest version, so there is nothing to publish. */
export class VersionUnchangedError extends Error {
  constructor(readonly latestVersion: number) {
    super(`The config is identical to version ${latestVersion}.`);
    this.name = "VersionUnchangedError";
  }
}

export class VersionConflictError extends Error {
  constructor(
    readonly expected: number | null,
    readonly actual: number | null,
  ) {
    super(`Expected latest version ${expected ?? "none"}, but it is ${actual ?? "none"}.`);
    this.name = "VersionConflictError";
  }
}

/**
 * Persistence for agent definitions and their immutable versions. Every lookup
 * is scoped by workspace, so an ID from another workspace is never found.
 */
export interface AgentStore {
  listAgents(workspaceId: string): Promise<AgentRecord[]>;
  findAgent(workspaceId: string, agentId: string): Promise<AgentRecord | null>;
  createAgent(input: CreateAgentInput): Promise<AgentRecord>;
  /** Newest first. */
  listVersions(workspaceId: string, agentId: string): Promise<AgentVersionRecord[]>;
  findVersion(workspaceId: string, agentId: string, version: number): Promise<AgentVersionRecord | null>;
  /**
   * Stores the config as the next version number (latest + 1). Versions are
   * append-only: there is no update or delete.
   */
  publishVersion(input: PublishVersionInput): Promise<AgentVersionRecord>;
}

export interface RunRecord {
  id: string;
  workspaceId: string;
  agentId: string;
  agentVersionId: string;
  /** The version number of `agentVersionId`. */
  agentVersion: number;
  status: RunStatus;
  timingSource: TimingSource;
  budget: RunBudget;
  input: Record<string, unknown>;
  failureReason: string | null;
  createdById: string;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface CreateRunInput {
  id: string;
  /** The exact version to run; its workspace and agent are copied onto the run. */
  version: Pick<AgentVersionRecord, "id" | "workspaceId" | "agentId" | "version">;
  timingSource: TimingSource;
  budget: RunBudget;
  input: Record<string, unknown>;
  createdById: string;
  createdAt: Date;
}

export interface TransitionRunInput {
  workspaceId: string;
  runId: string;
  to: RunStatus;
  at: Date;
  /** Required when moving to `failed`, rejected otherwise. */
  failureReason?: string;
}

/** Keyset position: runs strictly older than this (createdAt, id) pair. */
export interface RunCursor {
  createdAt: Date;
  id: string;
}

export interface ListRunsQuery {
  agentId?: string;
  status?: RunStatus;
  limit: number;
  after?: RunCursor;
}

export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} not found.`);
    this.name = "RunNotFoundError";
  }
}

export class InvalidRunTransitionError extends Error {
  constructor(
    readonly from: RunStatus,
    readonly to: RunStatus,
  ) {
    super(`A ${from} run cannot become ${to}.`);
    this.name = "InvalidRunTransitionError";
  }
}

/**
 * Persistence for agent runs. Runs are scoped by workspace like agents, always
 * point at one immutable version, and only change status along
 * `RUN_STATUS_TRANSITIONS`.
 */
export interface RunStore {
  createRun(input: CreateRunInput): Promise<RunRecord>;
  findRun(workspaceId: string, runId: string): Promise<RunRecord | null>;
  /** Newest first: createdAt descending, then id descending. */
  listRuns(workspaceId: string, query: ListRunsQuery): Promise<RunRecord[]>;
  /**
   * Moves a run to a new status, stamping `startedAt` on its first start and
   * `finishedAt` when it ends. Ending a run closes its open approval requests
   * as `cancelled`. Concurrent callers are serialised, so only
   * transitions valid from the current status succeed.
   */
  transitionRun(input: TransitionRunInput): Promise<RunRecord>;
}

/** A request for a person to decide on a paused step; see the approval contract. */
export interface ApprovalRecord {
  id: string;
  workspaceId: string;
  runId: string;
  stepId: string;
  attempt: number;
  /** The `step_finished` event that asked for approval. */
  eventSequence: number;
  stepName: string;
  stepKind: RunStep["kind"];
  /** The tool the step was about to call, for tool steps. */
  tool: string | null;
  /** The step's redacted output: what the agent wants to do. */
  request: JsonObject;
  status: ApprovalStatus;
  /** The run's start plus the event's offset: the run's own timeline, so fixture replays stay stable. */
  requestedAt: Date;
  decidedById: string | null;
  decidedAt: Date | null;
  /** The reviewer's note, redacted like trace text. */
  note: string | null;
}

export interface ListApprovalsQuery {
  status?: ApprovalStatus;
  runId?: string;
  limit: number;
}

export interface DecideApprovalInput {
  workspaceId: string;
  approvalId: string;
  decision: ApprovalDecision["decision"];
  /** Already redacted. */
  note: string | null;
  deciderId: string;
  at: Date;
}

export interface DecideApprovalResult {
  approval: ApprovalRecord;
  run: RunRecord;
}

export class ApprovalNotFoundError extends Error {
  constructor(readonly approvalId: string) {
    super(`Approval request ${approvalId} not found.`);
    this.name = "ApprovalNotFoundError";
  }
}

export class ApprovalNotPendingError extends Error {
  constructor(readonly status: ApprovalStatus) {
    super(`This request is already ${status}.`);
    this.name = "ApprovalNotPendingError";
  }
}

export class SelfApprovalError extends Error {
  constructor() {
    super("Someone other than the person who started the run must decide.");
    this.name = "SelfApprovalError";
  }
}

/**
 * Persistence for approval requests. Requests are opened by trace appends
 * (see `TraceStore.appendTraceEvents`), never directly; a decision and the
 * run's status change are written together, and decisions on one run are
 * serialised with its appends and transitions.
 */
export interface ApprovalStore {
  /** Newest first: requestedAt descending, then id descending. */
  listApprovals(workspaceId: string, query: ListApprovalsQuery): Promise<ApprovalRecord[]>;
  findApproval(workspaceId: string, approvalId: string): Promise<ApprovalRecord | null>;
  decideApproval(input: DecideApprovalInput): Promise<DecideApprovalResult>;
}

export interface AppendTraceInput {
  workspaceId: string;
  runId: string;
  /** Already redacted, ordered by sequence. */
  events: TraceEvent[];
  /** When the append happens; defaults to now. */
  at?: Date;
}

export interface AppendTraceResult {
  /** The events stored by this call. */
  appended: TraceEvent[];
  /** Events that were already stored with identical content (a retried batch). */
  replayed: number;
  /** The sequence the next new event must use. */
  nextSequence: number;
  /** Approval requests opened by this call; the run is now paused if any were. */
  approvals: ApprovalRecord[];
  /**
   * Set when the batch went past the run budget: only the events before the
   * breaching one were stored and the run is now `failed` with the breach's
   * message as its failure reason.
   */
  budgetBreach: BudgetBreach | null;
}

/** New trace events can only be added while the run is running. */
export class RunNotAcceptingTraceError extends Error {
  constructor(readonly status: RunStatus) {
    super(`A ${status} run does not take new trace events.`);
    this.name = "RunNotAcceptingTraceError";
  }
}

/** The run is paused until a reviewer decides on its open approval request. */
export class RunAwaitingApprovalError extends Error {
  constructor(message = "The run is paused until a reviewer decides on its approval request.") {
    super(message);
    this.name = "RunAwaitingApprovalError";
  }
}

/** The batch does not line up with what is already stored for the run. */
export class TraceConflictError extends Error {
  constructor(
    readonly code: "trace_event_conflict" | "trace_sequence_gap",
    message: string,
    readonly nextSequence: number,
  ) {
    super(message);
    this.name = "TraceConflictError";
  }
}

/** The events break the trace rules in the shared contract (`checkTrace`). */
export class InvalidTraceError extends Error {
  constructor(readonly issues: ContractIssue[]) {
    super("The trace events are not consistent with the run.");
    this.name = "InvalidTraceError";
  }
}

/**
 * Persistence for redacted trace events. Events are append-only and scoped by
 * workspace through their run; appends to one run are serialised.
 */
export interface TraceStore {
  /** Ordered by sequence. Empty for an unknown run or another workspace's run. */
  listTraceEvents(workspaceId: string, runId: string): Promise<TraceEvent[]>;
  /**
   * Stores the events after the ones already there. Events that repeat stored
   * ones exactly are skipped, so a worker can safely retry a batch. A new
   * `pending_approval` step opens an approval request and pauses the run in
   * the same write; an event past the run budget fails the run in the same
   * write instead (see `planTraceAppend`).
   */
  appendTraceEvents(input: AppendTraceInput): Promise<AppendTraceResult>;
}

export interface EvaluationSuiteRecord {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  createdById: string;
  createdAt: Date;
  /** Highest published version number (a suite always has at least one). */
  latestVersion: number;
}

export interface EvaluationSuiteVersionRecord {
  id: string;
  workspaceId: string;
  suiteId: string;
  version: number;
  definition: EvaluationSuite;
  definitionHash: string;
  caseCount: number;
  createdById: string;
  createdAt: Date;
}

export interface PublishSuiteInput {
  workspaceId: string;
  /** Used only when the slug is new in the workspace. */
  suiteId: string;
  versionId: string;
  definition: EvaluationSuite;
  definitionHash: string;
  createdById: string;
}

export interface PublishSuiteResult {
  suite: EvaluationSuiteRecord;
  version: EvaluationSuiteVersionRecord;
  /** False when the definition matched the latest version, which is returned instead. */
  created: boolean;
}

export type EvaluationRunStatus = "running" | "completed";
export type EvaluationMode = "fixture";
export type EvaluationCaseOutcome = "passed" | "failed" | "error";

export interface EvaluationRunRecord {
  id: string;
  workspaceId: string;
  suiteId: string;
  suiteVersionId: string;
  suiteVersion: number;
  agentId: string;
  agentVersionId: string;
  agentVersion: number;
  mode: EvaluationMode;
  status: EvaluationRunStatus;
  casesTotal: number;
  /** Null while running. */
  counts: { passed: number; failed: number; errored: number } | null;
  createdById: string;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface CreateEvaluationRunInput {
  id: string;
  suiteVersion: Pick<EvaluationSuiteVersionRecord, "id" | "workspaceId" | "suiteId" | "version" | "caseCount">;
  agentVersion: Pick<AgentVersionRecord, "id" | "workspaceId" | "agentId" | "version">;
  mode: EvaluationMode;
  createdById: string;
  createdAt: Date;
}

/** Why a case could not be judged (the run never produced a usable trace). */
export interface CaseError {
  code: string;
  message: string;
  issues?: ContractIssue[];
}

export interface EvaluationCaseResultRecord {
  evaluationRunId: string;
  caseKey: string;
  /** The case's index in the suite version. */
  position: number;
  /** The agent run the case judged. */
  runId: string;
  outcome: EvaluationCaseOutcome;
  assertions: AssertionResult[];
  summary: { passed: number; failed: number };
  error: CaseError | null;
  createdAt: Date;
}

export type RecordCaseResultInput = Omit<EvaluationCaseResultRecord, "createdAt"> & { workspaceId: string };

export class EvaluationRunNotRunningError extends Error {
  constructor(readonly evaluationRunId: string) {
    super(`Evaluation run ${evaluationRunId} is not running.`);
    this.name = "EvaluationRunNotRunningError";
  }
}

/**
 * Persistence for evaluation suites, their immutable versions, evaluation
 * runs and per-case results. Everything is scoped by workspace.
 */
export interface EvaluationStore {
  listSuites(workspaceId: string): Promise<EvaluationSuiteRecord[]>;
  findSuite(workspaceId: string, suiteId: string): Promise<EvaluationSuiteRecord | null>;
  /**
   * Creates the suite on its first publish and stores the definition as the
   * next version, unless it is identical to the latest one. Publishes of one
   * suite are serialised, so version numbers have no gaps.
   */
  publishSuite(input: PublishSuiteInput): Promise<PublishSuiteResult>;
  /** Newest first. */
  listSuiteVersions(workspaceId: string, suiteId: string): Promise<EvaluationSuiteVersionRecord[]>;
  findSuiteVersion(workspaceId: string, suiteId: string, version: number): Promise<EvaluationSuiteVersionRecord | null>;

  createEvaluationRun(input: CreateEvaluationRunInput): Promise<EvaluationRunRecord>;
  findEvaluationRun(workspaceId: string, evaluationRunId: string): Promise<EvaluationRunRecord | null>;
  /** Newest first, at most `limit`. */
  listEvaluationRuns(workspaceId: string, limit: number): Promise<EvaluationRunRecord[]>;
  /** By position. */
  listCaseResults(workspaceId: string, evaluationRunId: string): Promise<EvaluationCaseResultRecord[]>;
  /**
   * Stores one case result while the evaluation is running. A result for the
   * same case that is already stored is returned unchanged (a resumed runner).
   */
  recordCaseResult(input: RecordCaseResultInput): Promise<EvaluationCaseResultRecord>;
  /** Counts the stored results and completes the evaluation; a no-op once completed. */
  completeEvaluationRun(workspaceId: string, evaluationRunId: string, at: Date): Promise<EvaluationRunRecord>;
}
