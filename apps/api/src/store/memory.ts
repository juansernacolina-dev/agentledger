import { nextVersionNumber } from "../agents/publish.js";
import type { TraceEvent } from "@agentledger/contracts";
import { applyTransition } from "../runs/lifecycle.js";
import { planTraceAppend } from "../traces/append.js";
import { cancelledApproval, planDecision, requestedAt, type ApprovalDraft } from "../approvals/rules.js";
import { newId } from "../ids.js";
import type { WorkspaceRole } from "../auth/roles.js";
import {
  AgentSlugTakenError,
  SlugTakenError,
  type AgentRecord,
  type AgentStore,
  type AgentVersionRecord,
  type CreateAgentInput,
  type CreateRunInput,
  type ListRunsQuery,
  type RunRecord,
  type RunStore,
  type TransitionRunInput,
  type AppendTraceInput,
  type AppendTraceResult,
  type TraceStore,
  RunNotFoundError,
  ApprovalNotFoundError,
  type ApprovalRecord,
  type ApprovalStore,
  type DecideApprovalInput,
  type DecideApprovalResult,
  type ListApprovalsQuery,
  type PublishVersionInput,
  type CreateWorkspaceInput,
  type MemberRecord,
  type MembershipRecord,
  type UserRecord,
  type WorkspaceRecord,
  type WorkspaceStore,
  EvaluationRunNotRunningError,
  type CreateEvaluationRunInput,
  type EvaluationCaseResultRecord,
  type EvaluationRunRecord,
  type EvaluationStore,
  type EvaluationSuiteRecord,
  type EvaluationSuiteVersionRecord,
  type PublishSuiteInput,
  type PublishSuiteResult,
  type RecordCaseResultInput,
} from "./types.js";
import { countCaseOutcomes } from "../evaluations/outcome.js";

/**
 * In-memory store with the same behaviour as the Prisma store. Used by route
 * tests so they run without PostgreSQL.
 */
export class InMemoryWorkspaceStore implements WorkspaceStore {
  private readonly users = new Map<string, UserRecord>();
  private readonly tokens = new Map<string, { userId: string; revoked: boolean }>();
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  private readonly memberships = new Map<string, { workspaceId: string; userId: string; role: WorkspaceRole }>();

  addUser(user: UserRecord): this {
    this.users.set(user.id, { ...user });
    return this;
  }

  addToken(tokenHash: string, userId: string, revoked = false): this {
    this.tokens.set(tokenHash, { userId, revoked });
    return this;
  }

  addWorkspace(workspace: WorkspaceRecord): this {
    this.workspaces.set(workspace.id, { ...workspace });
    return this;
  }

  addMembership(workspaceId: string, userId: string, role: WorkspaceRole): this {
    this.memberships.set(`${workspaceId}:${userId}`, { workspaceId, userId, role });
    return this;
  }

  async findUserByTokenHash(tokenHash: string): Promise<UserRecord | null> {
    const token = this.tokens.get(tokenHash);
    if (token === undefined || token.revoked) return null;
    return this.users.get(token.userId) ?? null;
  }

  async listMemberships(userId: string): Promise<MembershipRecord[]> {
    return [...this.memberships.values()]
      .filter((m) => m.userId === userId)
      .map((m) => ({ role: m.role, workspace: this.requireWorkspace(m.workspaceId) }))
      .sort((a, b) => a.workspace.slug.localeCompare(b.workspace.slug));
  }

  async findMembership(workspaceId: string, userId: string): Promise<MembershipRecord | null> {
    const m = this.memberships.get(`${workspaceId}:${userId}`);
    if (m === undefined) return null;
    return { role: m.role, workspace: this.requireWorkspace(workspaceId) };
  }

  async listMembers(workspaceId: string): Promise<MemberRecord[]> {
    return [...this.memberships.values()]
      .filter((m) => m.workspaceId === workspaceId)
      .map((m) => {
        const user = this.users.get(m.userId);
        if (user === undefined) throw new Error(`unknown user ${m.userId}`);
        return { role: m.role, user };
      })
      .sort((a, b) => a.user.email.localeCompare(b.user.email));
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    for (const ws of this.workspaces.values()) {
      if (ws.slug === input.slug) throw new SlugTakenError(input.slug);
    }
    const workspace: WorkspaceRecord = {
      id: input.id,
      slug: input.slug,
      name: input.name,
      createdAt: new Date(),
    };
    this.addWorkspace(workspace).addMembership(workspace.id, input.ownerId, "admin");
    return workspace;
  }

  private requireWorkspace(id: string): WorkspaceRecord {
    const ws = this.workspaces.get(id);
    if (ws === undefined) throw new Error(`unknown workspace ${id}`);
    return ws;
  }
}

/**
 * In-memory agent store with the same rules as the Prisma store. Records are
 * copied in and out, so callers can never change a stored version.
 */
export class InMemoryAgentStore implements AgentStore {
  private readonly agents = new Map<string, Omit<AgentRecord, "latestVersion">>();
  private readonly versions: AgentVersionRecord[] = [];

  async listAgents(workspaceId: string): Promise<AgentRecord[]> {
    return [...this.agents.values()]
      .filter((agent) => agent.workspaceId === workspaceId)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((agent) => this.withLatest(agent));
  }

  async findAgent(workspaceId: string, agentId: string): Promise<AgentRecord | null> {
    const agent = this.agents.get(agentId);
    if (agent === undefined || agent.workspaceId !== workspaceId) return null;
    return this.withLatest(agent);
  }

  async createAgent(input: CreateAgentInput): Promise<AgentRecord> {
    for (const agent of this.agents.values()) {
      if (agent.workspaceId === input.workspaceId && agent.slug === input.slug) {
        throw new AgentSlugTakenError(input.slug);
      }
    }
    const agent = {
      id: input.id,
      workspaceId: input.workspaceId,
      slug: input.slug,
      name: input.name,
      description: input.description,
      createdAt: new Date(),
    };
    this.agents.set(agent.id, agent);
    return this.withLatest(agent);
  }

  async listVersions(workspaceId: string, agentId: string): Promise<AgentVersionRecord[]> {
    return this.versionsOf(workspaceId, agentId)
      .sort((a, b) => b.version - a.version)
      .map((version) => structuredClone(version));
  }

  async findVersion(workspaceId: string, agentId: string, version: number): Promise<AgentVersionRecord | null> {
    const found = this.versionsOf(workspaceId, agentId).find((v) => v.version === version);
    return found === undefined ? null : structuredClone(found);
  }

  async publishVersion(input: PublishVersionInput): Promise<AgentVersionRecord> {
    const agent = this.agents.get(input.agentId);
    if (agent === undefined || agent.workspaceId !== input.workspaceId) {
      throw new Error(`unknown agent ${input.agentId} in workspace ${input.workspaceId}`);
    }
    const latest = this.latestOf(input.workspaceId, input.agentId);
    const record: AgentVersionRecord = {
      id: input.id,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      version: nextVersionNumber(latest, input),
      config: structuredClone(input.config),
      configHash: input.configHash,
      notes: input.notes,
      createdById: input.createdById,
      createdAt: new Date(),
    };
    this.versions.push(record);
    return structuredClone(record);
  }

  private versionsOf(workspaceId: string, agentId: string): AgentVersionRecord[] {
    return this.versions.filter((v) => v.workspaceId === workspaceId && v.agentId === agentId);
  }

  private latestOf(workspaceId: string, agentId: string): AgentVersionRecord | null {
    return this.versionsOf(workspaceId, agentId).reduce<AgentVersionRecord | null>(
      (latest, v) => (latest === null || v.version > latest.version ? v : latest),
      null,
    );
  }

  private withLatest(agent: Omit<AgentRecord, "latestVersion">): AgentRecord {
    return { ...agent, latestVersion: this.latestOf(agent.workspaceId, agent.id)?.version ?? null };
  }
}

/** Newest first, matching the Prisma store's ORDER BY created_at DESC, id DESC. */
function newestFirst(a: RunRecord, b: RunRecord): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** True when the run sorts after the cursor in newest-first order. */
function isBefore(run: RunRecord, cursor: { createdAt: Date; id: string }): boolean {
  const time = run.createdAt.getTime();
  const at = cursor.createdAt.getTime();
  return time < at || (time === at && run.id < cursor.id);
}

function approvalsNewestFirst(a: ApprovalRecord, b: ApprovalRecord): number {
  const byTime = b.requestedAt.getTime() - a.requestedAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * In-memory run store with the same rules as the Prisma store. It also keeps
 * the runs' approval requests, so a decision and the run's status change
 * happen together, as in one database transaction.
 */
export class InMemoryRunStore implements RunStore, ApprovalStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly approvals = new Map<string, ApprovalRecord>();

  async createRun(input: CreateRunInput): Promise<RunRecord> {
    if (this.runs.has(input.id)) throw new Error(`duplicate run id ${input.id}`);
    const run: RunRecord = {
      id: input.id,
      workspaceId: input.version.workspaceId,
      agentId: input.version.agentId,
      agentVersionId: input.version.id,
      agentVersion: input.version.version,
      status: "queued",
      timingSource: input.timingSource,
      budget: structuredClone(input.budget),
      input: structuredClone(input.input),
      failureReason: null,
      createdById: input.createdById,
      createdAt: input.createdAt,
      startedAt: null,
      finishedAt: null,
    };
    this.runs.set(run.id, run);
    return structuredClone(run);
  }

  async findRun(workspaceId: string, runId: string): Promise<RunRecord | null> {
    const run = this.peekRun(workspaceId, runId);
    return run === null ? null : structuredClone(run);
  }

  /** The live record, read synchronously; for stores that build on runs. */
  peekRun(workspaceId: string, runId: string): Readonly<RunRecord> | null {
    const run = this.runs.get(runId);
    return run === undefined || run.workspaceId !== workspaceId ? null : run;
  }

  async listRuns(workspaceId: string, query: ListRunsQuery): Promise<RunRecord[]> {
    const { after } = query;
    return [...this.runs.values()]
      .filter((run) => run.workspaceId === workspaceId)
      .filter((run) => query.agentId === undefined || run.agentId === query.agentId)
      .filter((run) => query.status === undefined || run.status === query.status)
      .filter((run) => after === undefined || isBefore(run, after))
      .sort(newestFirst)
      .slice(0, query.limit)
      .map((run) => structuredClone(run));
  }

  async transitionRun(input: TransitionRunInput): Promise<RunRecord> {
    const run = this.runs.get(input.runId);
    if (run === undefined || run.workspaceId !== input.workspaceId) throw new RunNotFoundError(input.runId);
    this.applyRunTransition(run, input);
    return structuredClone(run);
  }

  /**
   * Opens approval requests for a paused step and pauses the run. Called by
   * the trace store in the same synchronous append.
   */
  openApprovals(run: RunRecord, drafts: readonly ApprovalDraft[], at: Date): ApprovalRecord[] {
    if (drafts.length === 0) return [];
    const live = this.runs.get(run.id);
    if (live === undefined) throw new RunNotFoundError(run.id);
    const opened = drafts.map((draft): ApprovalRecord => {
      const { offsetMs, ...fields } = structuredClone(draft);
      const approval: ApprovalRecord = {
        ...fields,
        id: newId("apr"),
        workspaceId: live.workspaceId,
        runId: live.id,
        status: "pending",
        requestedAt: requestedAt(live, offsetMs, at),
        decidedById: null,
        decidedAt: null,
        note: null,
      };
      this.approvals.set(approval.id, approval);
      return structuredClone(approval);
    });
    this.applyRunTransition(live, { workspaceId: live.workspaceId, runId: live.id, to: "paused", at });
    return opened;
  }

  /** Fails a running run that went past its budget. Called by the trace store in the same append. */
  failOverBudget(run: RunRecord, reason: string, at: Date): void {
    const live = this.runs.get(run.id);
    if (live === undefined) throw new RunNotFoundError(run.id);
    this.applyRunTransition(live, { workspaceId: live.workspaceId, runId: live.id, to: "failed", at, failureReason: reason });
  }

  async listApprovals(workspaceId: string, query: ListApprovalsQuery): Promise<ApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter((approval) => approval.workspaceId === workspaceId)
      .filter((approval) => query.status === undefined || approval.status === query.status)
      .filter((approval) => query.runId === undefined || approval.runId === query.runId)
      .sort(approvalsNewestFirst)
      .slice(0, query.limit)
      .map((approval) => structuredClone(approval));
  }

  async findApproval(workspaceId: string, approvalId: string): Promise<ApprovalRecord | null> {
    const approval = this.approvals.get(approvalId);
    return approval === undefined || approval.workspaceId !== workspaceId ? null : structuredClone(approval);
  }

  async decideApproval(input: DecideApprovalInput): Promise<DecideApprovalResult> {
    const approval = this.approvals.get(input.approvalId);
    if (approval === undefined || approval.workspaceId !== input.workspaceId) {
      throw new ApprovalNotFoundError(input.approvalId);
    }
    const run = this.runs.get(approval.runId);
    if (run === undefined) throw new RunNotFoundError(approval.runId);
    const otherPending = [...this.approvals.values()].filter(
      (other) => other.runId === run.id && other.id !== approval.id && other.status === "pending",
    ).length;
    const plan = planDecision(approval, run, input, otherPending);
    // Check the run's move before changing anything.
    if (plan.transition !== null) applyTransition(run, plan.transition);
    Object.assign(approval, plan.approval);
    if (plan.transition !== null) {
      this.applyRunTransition(run, { ...plan.transition, workspaceId: run.workspaceId, runId: run.id });
    }
    return { approval: structuredClone(approval), run: structuredClone(run) };
  }

  private applyRunTransition(run: RunRecord, input: TransitionRunInput): void {
    Object.assign(run, applyTransition(run, input));
    if (run.finishedAt === null) return;
    for (const approval of this.approvals.values()) {
      if (approval.runId === run.id && approval.status === "pending") {
        Object.assign(approval, cancelledApproval(input.at));
      }
    }
  }
}

/**
 * In-memory trace store with the same rules as the Prisma store. Appends run
 * synchronously, so concurrent calls cannot interleave.
 */
export class InMemoryTraceStore implements TraceStore {
  private readonly events = new Map<string, TraceEvent[]>();

  constructor(private readonly runs: InMemoryRunStore) {}

  async listTraceEvents(workspaceId: string, runId: string): Promise<TraceEvent[]> {
    if (this.runs.peekRun(workspaceId, runId) === null) return [];
    return structuredClone(this.events.get(runId) ?? []);
  }

  async appendTraceEvents(input: AppendTraceInput): Promise<AppendTraceResult> {
    const run = this.runs.peekRun(input.workspaceId, input.runId);
    if (run === null) throw new RunNotFoundError(input.runId);
    const existing = this.events.get(run.id) ?? [];
    const plan = planTraceAppend(run, existing, input.events);
    const appended = structuredClone(plan.insert);
    const at = input.at ?? new Date();
    this.events.set(run.id, [...existing, ...appended]);
    const approvals = this.runs.openApprovals(run, plan.approvals, at);
    if (plan.budgetBreach !== null) this.runs.failOverBudget(run, plan.budgetBreach.message, at);
    return {
      appended: structuredClone(appended),
      replayed: plan.replayed,
      nextSequence: existing.length + appended.length,
      approvals,
      budgetBreach: plan.budgetBreach,
    };
  }
}

/** In-memory evaluation store with the same rules as the Prisma store. */
export class InMemoryEvaluationStore implements EvaluationStore {
  private readonly suites = new Map<string, Omit<EvaluationSuiteRecord, "latestVersion">>();
  private readonly versions: EvaluationSuiteVersionRecord[] = [];
  private readonly evaluationRuns = new Map<string, EvaluationRunRecord>();
  private readonly results = new Map<string, EvaluationCaseResultRecord[]>();

  async listSuites(workspaceId: string): Promise<EvaluationSuiteRecord[]> {
    return [...this.suites.values()]
      .filter((suite) => suite.workspaceId === workspaceId)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((suite) => this.withLatest(suite));
  }

  async findSuite(workspaceId: string, suiteId: string): Promise<EvaluationSuiteRecord | null> {
    const suite = this.suites.get(suiteId);
    return suite === undefined || suite.workspaceId !== workspaceId ? null : this.withLatest(suite);
  }

  async publishSuite(input: PublishSuiteInput): Promise<PublishSuiteResult> {
    let suite = [...this.suites.values()].find(
      (candidate) => candidate.workspaceId === input.workspaceId && candidate.slug === input.definition.slug,
    );
    if (suite === undefined) {
      suite = {
        id: input.suiteId,
        workspaceId: input.workspaceId,
        slug: input.definition.slug,
        name: input.definition.name,
        createdById: input.createdById,
        createdAt: new Date(),
      };
      this.suites.set(suite.id, suite);
    }
    const latest = this.latestOf(suite.id);
    if (latest !== null && latest.definitionHash === input.definitionHash) {
      return { suite: this.withLatest(suite), version: structuredClone(latest), created: false };
    }
    const version: EvaluationSuiteVersionRecord = {
      id: input.versionId,
      workspaceId: input.workspaceId,
      suiteId: suite.id,
      version: (latest?.version ?? 0) + 1,
      definition: structuredClone(input.definition),
      definitionHash: input.definitionHash,
      caseCount: input.definition.cases.length,
      createdById: input.createdById,
      createdAt: new Date(),
    };
    this.versions.push(version);
    return { suite: this.withLatest(suite), version: structuredClone(version), created: true };
  }

  async listSuiteVersions(workspaceId: string, suiteId: string): Promise<EvaluationSuiteVersionRecord[]> {
    return this.versions
      .filter((v) => v.workspaceId === workspaceId && v.suiteId === suiteId)
      .sort((a, b) => b.version - a.version)
      .map((v) => structuredClone(v));
  }

  async findSuiteVersion(
    workspaceId: string,
    suiteId: string,
    version: number,
  ): Promise<EvaluationSuiteVersionRecord | null> {
    const found = this.versions.find(
      (v) => v.workspaceId === workspaceId && v.suiteId === suiteId && v.version === version,
    );
    return found === undefined ? null : structuredClone(found);
  }

  async createEvaluationRun(input: CreateEvaluationRunInput): Promise<EvaluationRunRecord> {
    if (this.evaluationRuns.has(input.id)) throw new Error(`duplicate evaluation run id ${input.id}`);
    const { suiteVersion, agentVersion } = input;
    if (suiteVersion.workspaceId !== agentVersion.workspaceId) {
      throw new Error("suite version and agent version belong to different workspaces");
    }
    const record: EvaluationRunRecord = {
      id: input.id,
      workspaceId: suiteVersion.workspaceId,
      suiteId: suiteVersion.suiteId,
      suiteVersionId: suiteVersion.id,
      suiteVersion: suiteVersion.version,
      agentId: agentVersion.agentId,
      agentVersionId: agentVersion.id,
      agentVersion: agentVersion.version,
      mode: input.mode,
      status: "running",
      casesTotal: suiteVersion.caseCount,
      counts: null,
      createdById: input.createdById,
      createdAt: input.createdAt,
      finishedAt: null,
    };
    this.evaluationRuns.set(record.id, record);
    this.results.set(record.id, []);
    return structuredClone(record);
  }

  async findEvaluationRun(workspaceId: string, evaluationRunId: string): Promise<EvaluationRunRecord | null> {
    const found = this.evaluationRuns.get(evaluationRunId);
    return found === undefined || found.workspaceId !== workspaceId ? null : structuredClone(found);
  }

  async listEvaluationRuns(workspaceId: string, limit: number): Promise<EvaluationRunRecord[]> {
    return [...this.evaluationRuns.values()]
      .filter((run) => run.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  async listCaseResults(workspaceId: string, evaluationRunId: string): Promise<EvaluationCaseResultRecord[]> {
    if ((await this.findEvaluationRun(workspaceId, evaluationRunId)) === null) return [];
    return structuredClone(this.results.get(evaluationRunId) ?? []).sort((a, b) => a.position - b.position);
  }

  async recordCaseResult(input: RecordCaseResultInput): Promise<EvaluationCaseResultRecord> {
    const run = this.evaluationRuns.get(input.evaluationRunId);
    if (run === undefined || run.workspaceId !== input.workspaceId) {
      throw new Error(`unknown evaluation run ${input.evaluationRunId}`);
    }
    const stored = this.results.get(run.id) ?? [];
    const existing = stored.find((result) => result.caseKey === input.caseKey);
    if (existing !== undefined) return structuredClone(existing);
    if (run.status !== "running") throw new EvaluationRunNotRunningError(run.id);
    const record: EvaluationCaseResultRecord = {
      evaluationRunId: input.evaluationRunId,
      caseKey: input.caseKey,
      position: input.position,
      runId: input.runId,
      outcome: input.outcome,
      assertions: structuredClone(input.assertions),
      summary: { ...input.summary },
      error: structuredClone(input.error),
      createdAt: new Date(),
    };
    stored.push(record);
    this.results.set(run.id, stored);
    return structuredClone(record);
  }

  async completeEvaluationRun(workspaceId: string, evaluationRunId: string, at: Date): Promise<EvaluationRunRecord> {
    const run = this.evaluationRuns.get(evaluationRunId);
    if (run === undefined || run.workspaceId !== workspaceId) {
      throw new Error(`unknown evaluation run ${evaluationRunId}`);
    }
    if (run.status === "running") {
      const counts = countCaseOutcomes(this.results.get(run.id) ?? [], run.casesTotal);
      Object.assign(run, { status: "completed", counts, finishedAt: at });
    }
    return structuredClone(run);
  }

  private latestOf(suiteId: string): EvaluationSuiteVersionRecord | null {
    return this.versions
      .filter((v) => v.suiteId === suiteId)
      .reduce<EvaluationSuiteVersionRecord | null>(
        (latest, v) => (latest === null || v.version > latest.version ? v : latest),
        null,
      );
  }

  private withLatest(suite: Omit<EvaluationSuiteRecord, "latestVersion">): EvaluationSuiteRecord {
    return { ...suite, latestVersion: this.latestOf(suite.id)?.version ?? 0 };
  }
}
