import type {
  AgentVersionConfig,
  AssertionResult,
  EvaluationSuite,
  JsonObject,
  Redaction,
  RunBudget,
  RunStep,
  TraceEvent,
} from "@agentledger/contracts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { nextVersionNumber } from "../agents/publish.js";
import { applyTransition } from "../runs/lifecycle.js";
import { planTraceAppend } from "../traces/append.js";
import { cancelledApproval, planDecision, requestedAt } from "../approvals/rules.js";
import { newId } from "../ids.js";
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
  type CaseError,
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

const userFields = { id: true, email: true, displayName: true } as const;
const workspaceFields = { id: true, slug: true, name: true, createdAt: true } as const;

export class PrismaWorkspaceStore implements WorkspaceStore {
  constructor(private readonly prisma: PrismaClient) {}

  async findUserByTokenHash(tokenHash: string): Promise<UserRecord | null> {
    const token = await this.prisma.apiToken.findUnique({
      where: { tokenHash },
      select: { revokedAt: true, user: { select: userFields } },
    });
    if (token === null || token.revokedAt !== null) return null;
    return token.user;
  }

  async listMemberships(userId: string): Promise<MembershipRecord[]> {
    return this.prisma.membership.findMany({
      where: { userId },
      select: { role: true, workspace: { select: workspaceFields } },
      orderBy: { workspace: { slug: "asc" } },
    });
  }

  async findMembership(workspaceId: string, userId: string): Promise<MembershipRecord | null> {
    return this.prisma.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true, workspace: { select: workspaceFields } },
    });
  }

  async listMembers(workspaceId: string): Promise<MemberRecord[]> {
    return this.prisma.membership.findMany({
      where: { workspaceId },
      select: { role: true, user: { select: userFields } },
      orderBy: { user: { email: "asc" } },
    });
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    try {
      return await this.prisma.workspace.create({
        data: {
          id: input.id,
          slug: input.slug,
          name: input.name,
          memberships: { create: { userId: input.ownerId, role: "admin" } },
        },
        select: workspaceFields,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new SlugTakenError(input.slug);
      }
      throw error;
    }
  }
}

const agentFields = {
  id: true,
  workspaceId: true,
  slug: true,
  name: true,
  description: true,
  createdAt: true,
  versions: { select: { version: true }, orderBy: { version: "desc" }, take: 1 },
} as const satisfies Prisma.AgentDefinitionSelect;

const versionFields = {
  id: true,
  workspaceId: true,
  agentId: true,
  version: true,
  config: true,
  configHash: true,
  notes: true,
  createdById: true,
  createdAt: true,
} as const satisfies Prisma.AgentVersionSelect;

type AgentRow = Prisma.AgentDefinitionGetPayload<{ select: typeof agentFields }>;
type VersionRow = Prisma.AgentVersionGetPayload<{ select: typeof versionFields }>;

function toAgentRecord({ versions, ...agent }: AgentRow): AgentRecord {
  return { ...agent, latestVersion: versions[0]?.version ?? null };
}

/** Configs were validated against the contract before they were stored. */
function toVersionRecord(row: VersionRow): AgentVersionRecord {
  return { ...row, config: row.config as unknown as AgentVersionConfig };
}

export class PrismaAgentStore implements AgentStore {
  constructor(private readonly prisma: PrismaClient) {}

  async listAgents(workspaceId: string): Promise<AgentRecord[]> {
    const rows = await this.prisma.agentDefinition.findMany({
      where: { workspaceId },
      select: agentFields,
      orderBy: { slug: "asc" },
    });
    return rows.map(toAgentRecord);
  }

  async findAgent(workspaceId: string, agentId: string): Promise<AgentRecord | null> {
    const row = await this.prisma.agentDefinition.findUnique({
      where: { id_workspaceId: { id: agentId, workspaceId } },
      select: agentFields,
    });
    return row === null ? null : toAgentRecord(row);
  }

  async createAgent(input: CreateAgentInput): Promise<AgentRecord> {
    try {
      const row = await this.prisma.agentDefinition.create({ data: input, select: agentFields });
      return toAgentRecord(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new AgentSlugTakenError(input.slug);
      }
      throw error;
    }
  }

  async listVersions(workspaceId: string, agentId: string): Promise<AgentVersionRecord[]> {
    const rows = await this.prisma.agentVersion.findMany({
      where: { workspaceId, agentId },
      select: versionFields,
      orderBy: { version: "desc" },
    });
    return rows.map(toVersionRecord);
  }

  async findVersion(workspaceId: string, agentId: string, version: number): Promise<AgentVersionRecord | null> {
    const row = await this.prisma.agentVersion.findFirst({
      where: { workspaceId, agentId, version },
      select: versionFields,
    });
    return row === null ? null : toVersionRecord(row);
  }

  async publishVersion(input: PublishVersionInput): Promise<AgentVersionRecord> {
    return this.prisma.$transaction(async (tx) => {
      // Lock the agent row so concurrent publishes get consecutive numbers
      // instead of colliding on (agent_id, version).
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM agent_definitions
        WHERE id = ${input.agentId} AND workspace_id = ${input.workspaceId}
        FOR UPDATE`;
      if (locked.length === 0) {
        throw new Error(`unknown agent ${input.agentId} in workspace ${input.workspaceId}`);
      }
      const latest = await tx.agentVersion.findFirst({
        where: { agentId: input.agentId, workspaceId: input.workspaceId },
        select: { version: true, configHash: true },
        orderBy: { version: "desc" },
      });
      const row = await tx.agentVersion.create({
        data: {
          id: input.id,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          version: nextVersionNumber(latest, input),
          config: input.config as unknown as Prisma.InputJsonObject,
          configHash: input.configHash,
          notes: input.notes,
          createdById: input.createdById,
        },
        select: versionFields,
      });
      return toVersionRecord(row);
    });
  }
}

const runFields = {
  id: true,
  workspaceId: true,
  agentId: true,
  agentVersionId: true,
  status: true,
  timingSource: true,
  budget: true,
  input: true,
  failureReason: true,
  createdById: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  agentVersion: { select: { version: true } },
} as const satisfies Prisma.AgentRunSelect;

type RunRow = Prisma.AgentRunGetPayload<{ select: typeof runFields }>;

/** Budgets come from validated version configs; inputs were validated as objects. */
function toRunRecord({ agentVersion, ...row }: RunRow): RunRecord {
  return {
    ...row,
    agentVersion: agentVersion.version,
    budget: row.budget as unknown as RunBudget,
    input: row.input as Record<string, unknown>,
  };
}

const approvalFields = {
  id: true,
  workspaceId: true,
  runId: true,
  stepId: true,
  attempt: true,
  eventSequence: true,
  stepName: true,
  stepKind: true,
  tool: true,
  request: true,
  status: true,
  requestedAt: true,
  decidedById: true,
  decidedAt: true,
  note: true,
} as const satisfies Prisma.ApprovalRequestSelect;

type ApprovalRow = Prisma.ApprovalRequestGetPayload<{ select: typeof approvalFields }>;

/** Rows are written from validated trace events (see `approvalDrafts`). */
function toApprovalRecord(row: ApprovalRow): ApprovalRecord {
  return { ...row, stepKind: row.stepKind as RunStep["kind"], request: row.request as JsonObject };
}

type Tx = Prisma.TransactionClient;

/** Locks the run row; appends, transitions and decisions on one run are serialised. */
async function lockRun(tx: Tx, workspaceId: string, runId: string): Promise<void> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM agent_runs
    WHERE id = ${runId} AND workspace_id = ${workspaceId}
    FOR UPDATE`;
  if (locked.length === 0) throw new RunNotFoundError(runId);
}

/** Moves a locked run and closes its open requests if it ended. */
async function moveRun(tx: Tx, input: TransitionRunInput): Promise<RunRecord> {
  const current = await tx.agentRun.findUniqueOrThrow({
    where: { id: input.runId },
    select: { status: true, startedAt: true, finishedAt: true, failureReason: true },
  });
  const row = await tx.agentRun.update({
    where: { id: input.runId },
    data: applyTransition(current, input),
    select: runFields,
  });
  if (row.finishedAt !== null) {
    await tx.approvalRequest.updateMany({
      where: { runId: input.runId, status: "pending" },
      data: cancelledApproval(input.at),
    });
  }
  return toRunRecord(row);
}

export class PrismaRunStore implements RunStore, ApprovalStore {
  constructor(private readonly prisma: PrismaClient) {}

  async createRun(input: CreateRunInput): Promise<RunRecord> {
    // The composite foreign key rejects a version that does not belong to
    // this agent and workspace.
    const row = await this.prisma.agentRun.create({
      data: {
        id: input.id,
        workspaceId: input.version.workspaceId,
        agentId: input.version.agentId,
        agentVersionId: input.version.id,
        timingSource: input.timingSource,
        budget: input.budget as unknown as Prisma.InputJsonObject,
        input: input.input as Prisma.InputJsonObject,
        createdById: input.createdById,
        createdAt: input.createdAt,
      },
      select: runFields,
    });
    return toRunRecord(row);
  }

  async findRun(workspaceId: string, runId: string): Promise<RunRecord | null> {
    const row = await this.prisma.agentRun.findFirst({ where: { id: runId, workspaceId }, select: runFields });
    return row === null ? null : toRunRecord(row);
  }

  async listRuns(workspaceId: string, query: ListRunsQuery): Promise<RunRecord[]> {
    const { after } = query;
    const rows = await this.prisma.agentRun.findMany({
      where: {
        workspaceId,
        agentId: query.agentId,
        status: query.status,
        ...(after === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: after.createdAt } },
                { createdAt: after.createdAt, id: { lt: after.id } },
              ],
            }),
      },
      select: runFields,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit,
    });
    return rows.map(toRunRecord);
  }

  async transitionRun(input: TransitionRunInput): Promise<RunRecord> {
    return this.prisma.$transaction(async (tx) => {
      // Lock the row so two workers cannot both move the same run.
      await lockRun(tx, input.workspaceId, input.runId);
      return moveRun(tx, input);
    });
  }

  async listApprovals(workspaceId: string, query: ListApprovalsQuery): Promise<ApprovalRecord[]> {
    const rows = await this.prisma.approvalRequest.findMany({
      where: { workspaceId, status: query.status, runId: query.runId },
      select: approvalFields,
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
      take: query.limit,
    });
    return rows.map(toApprovalRecord);
  }

  async findApproval(workspaceId: string, approvalId: string): Promise<ApprovalRecord | null> {
    const row = await this.prisma.approvalRequest.findFirst({
      where: { id: approvalId, workspaceId },
      select: approvalFields,
    });
    return row === null ? null : toApprovalRecord(row);
  }

  async decideApproval(input: DecideApprovalInput): Promise<DecideApprovalResult> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.approvalRequest.findFirst({
        where: { id: input.approvalId, workspaceId: input.workspaceId },
        select: { runId: true },
      });
      if (found === null) throw new ApprovalNotFoundError(input.approvalId);
      // The run lock serialises decisions with appends and transitions, so
      // the request and the run are read in their current state.
      await lockRun(tx, input.workspaceId, found.runId);
      const approval = await tx.approvalRequest.findUniqueOrThrow({
        where: { id: input.approvalId },
        select: approvalFields,
      });
      const run = await tx.agentRun.findUniqueOrThrow({
        where: { id: found.runId },
        select: { status: true, createdById: true },
      });
      const otherPending = await tx.approvalRequest.count({
        where: { runId: found.runId, status: "pending", id: { not: approval.id } },
      });
      const plan = planDecision(approval, run, input, otherPending);
      const decided = await tx.approvalRequest.update({
        where: { id: approval.id },
        data: plan.approval,
        select: approvalFields,
      });
      const moved =
        plan.transition === null
          ? toRunRecord(await tx.agentRun.findUniqueOrThrow({ where: { id: found.runId }, select: runFields }))
          : await moveRun(tx, { ...plan.transition, workspaceId: input.workspaceId, runId: found.runId });
      return { approval: toApprovalRecord(decided), run: moved };
    });
  }
}

const traceEventFields = {
  id: true,
  sequence: true,
  stepId: true,
  type: true,
  attempt: true,
  offsetMs: true,
  data: true,
  redactions: true,
} as const satisfies Prisma.TraceEventSelect;

type TraceEventRow = Prisma.TraceEventGetPayload<{ select: typeof traceEventFields }>;

/** Rows are written by `toTraceEventRow` from contract-valid, redacted events. */
function toTraceEvent(row: TraceEventRow): TraceEvent {
  return {
    id: row.id,
    sequence: row.sequence,
    type: row.type,
    stepId: row.stepId,
    attempt: row.attempt,
    offsetMs: row.offsetMs,
    ...(row.data as Prisma.JsonObject),
    redactions: row.redactions as unknown as Redaction[],
  } as TraceEvent;
}

function toTraceEventRow(workspaceId: string, runId: string, event: TraceEvent): Prisma.TraceEventCreateManyInput {
  const { id, sequence, type, stepId, attempt, offsetMs, redactions, ...data } = event;
  return {
    runId,
    workspaceId,
    id,
    sequence,
    type,
    stepId,
    attempt,
    offsetMs,
    data: data as Prisma.InputJsonObject,
    redactions: redactions as unknown as Prisma.InputJsonArray,
  };
}

export class PrismaTraceStore implements TraceStore {
  constructor(private readonly prisma: PrismaClient) {}

  async listTraceEvents(workspaceId: string, runId: string): Promise<TraceEvent[]> {
    const rows = await this.prisma.traceEvent.findMany({
      where: { runId, workspaceId },
      select: traceEventFields,
      orderBy: { sequence: "asc" },
    });
    return rows.map(toTraceEvent);
  }

  async appendTraceEvents(input: AppendTraceInput): Promise<AppendTraceResult> {
    return this.prisma.$transaction(async (tx) => {
      // Lock the run: appends to one run are serialised, and its status
      // cannot change while the batch is checked.
      await lockRun(tx, input.workspaceId, input.runId);
      const run = await tx.agentRun.findUniqueOrThrow({
        where: { id: input.runId },
        select: { status: true, budget: true, startedAt: true },
      });
      const existing = (
        await tx.traceEvent.findMany({
          where: { runId: input.runId },
          select: traceEventFields,
          orderBy: { sequence: "asc" },
        })
      ).map(toTraceEvent);

      const plan = planTraceAppend(
        { status: run.status, budget: run.budget as unknown as RunBudget },
        existing,
        input.events,
      );
      if (plan.insert.length > 0) {
        await tx.traceEvent.createMany({
          data: plan.insert.map((event) => toTraceEventRow(input.workspaceId, input.runId, event)),
        });
      }
      const at = input.at ?? new Date();
      const approvals: ApprovalRecord[] = [];
      for (const { offsetMs, ...draft } of plan.approvals) {
        const row = await tx.approvalRequest.create({
          data: {
            ...draft,
            request: draft.request as Prisma.InputJsonObject,
            id: newId("apr"),
            workspaceId: input.workspaceId,
            runId: input.runId,
            requestedAt: requestedAt(run, offsetMs, at),
          },
          select: approvalFields,
        });
        approvals.push(toApprovalRecord(row));
      }
      if (approvals.length > 0) {
        await moveRun(tx, { workspaceId: input.workspaceId, runId: input.runId, to: "paused", at });
      }
      if (plan.budgetBreach !== null) {
        // The events that fit stay; the run stops with the reason in the same transaction.
        await moveRun(tx, {
          workspaceId: input.workspaceId,
          runId: input.runId,
          to: "failed",
          at,
          failureReason: plan.budgetBreach.message,
        });
      }
      return {
        appended: plan.insert,
        replayed: plan.replayed,
        nextSequence: existing.length + plan.insert.length,
        approvals,
        budgetBreach: plan.budgetBreach,
      };
    });
  }
}

const suiteFields = {
  id: true,
  workspaceId: true,
  slug: true,
  name: true,
  createdById: true,
  createdAt: true,
  versions: { select: { version: true }, orderBy: { version: "desc" }, take: 1 },
} as const satisfies Prisma.EvaluationSuiteSelect;

const suiteVersionFields = {
  id: true,
  workspaceId: true,
  suiteId: true,
  version: true,
  definition: true,
  definitionHash: true,
  caseCount: true,
  createdById: true,
  createdAt: true,
} as const satisfies Prisma.EvaluationSuiteVersionSelect;

const evaluationRunFields = {
  id: true,
  workspaceId: true,
  suiteVersionId: true,
  agentId: true,
  agentVersionId: true,
  mode: true,
  status: true,
  casesTotal: true,
  casesPassed: true,
  casesFailed: true,
  casesErrored: true,
  createdById: true,
  createdAt: true,
  finishedAt: true,
  suiteVersion: { select: { suiteId: true, version: true } },
  agentVersion: { select: { version: true } },
} as const satisfies Prisma.EvaluationRunSelect;

const caseResultFields = {
  evaluationRunId: true,
  caseKey: true,
  position: true,
  runId: true,
  outcome: true,
  assertionsPassed: true,
  assertionsFailed: true,
  assertions: true,
  error: true,
  createdAt: true,
} as const satisfies Prisma.EvaluationCaseResultSelect;

type SuiteRow = Prisma.EvaluationSuiteGetPayload<{ select: typeof suiteFields }>;
type SuiteVersionRow = Prisma.EvaluationSuiteVersionGetPayload<{ select: typeof suiteVersionFields }>;
type EvaluationRunRow = Prisma.EvaluationRunGetPayload<{ select: typeof evaluationRunFields }>;
type CaseResultRow = Prisma.EvaluationCaseResultGetPayload<{ select: typeof caseResultFields }>;

function toSuiteRecord({ versions, ...suite }: SuiteRow): EvaluationSuiteRecord {
  return { ...suite, latestVersion: versions[0]?.version ?? 0 };
}

/** Definitions were validated against the evaluation contract before they were stored. */
function toSuiteVersionRecord(row: SuiteVersionRow): EvaluationSuiteVersionRecord {
  return { ...row, definition: row.definition as unknown as EvaluationSuite };
}

function toEvaluationRunRecord(row: EvaluationRunRow): EvaluationRunRecord {
  const { suiteVersion, agentVersion, casesPassed, casesFailed, casesErrored, ...rest } = row;
  return {
    ...rest,
    suiteId: suiteVersion.suiteId,
    suiteVersion: suiteVersion.version,
    agentVersion: agentVersion.version,
    counts:
      casesPassed === null || casesFailed === null || casesErrored === null
        ? null
        : { passed: casesPassed, failed: casesFailed, errored: casesErrored },
  };
}

function toCaseResultRecord(row: CaseResultRow): EvaluationCaseResultRecord {
  const { assertionsPassed, assertionsFailed, assertions, error, ...rest } = row;
  return {
    ...rest,
    assertions: assertions as unknown as AssertionResult[],
    summary: { passed: assertionsPassed, failed: assertionsFailed },
    error: error as unknown as CaseError | null,
  };
}

export class PrismaEvaluationStore implements EvaluationStore {
  constructor(private readonly prisma: PrismaClient) {}

  async listSuites(workspaceId: string): Promise<EvaluationSuiteRecord[]> {
    const rows = await this.prisma.evaluationSuite.findMany({
      where: { workspaceId },
      select: suiteFields,
      orderBy: { slug: "asc" },
    });
    return rows.map(toSuiteRecord);
  }

  async findSuite(workspaceId: string, suiteId: string): Promise<EvaluationSuiteRecord | null> {
    const row = await this.prisma.evaluationSuite.findUnique({
      where: { id_workspaceId: { id: suiteId, workspaceId } },
      select: suiteFields,
    });
    return row === null ? null : toSuiteRecord(row);
  }

  async publishSuite(input: PublishSuiteInput): Promise<PublishSuiteResult> {
    const { workspaceId, definition } = input;
    return this.prisma.$transaction(async (tx) => {
      // Create the suite if the slug is new; a concurrent first publish of the
      // same slug skips the insert and both continue on the one row.
      await tx.$executeRaw`
        INSERT INTO evaluation_suites (id, workspace_id, slug, name, created_by_id)
        VALUES (${input.suiteId}, ${workspaceId}, ${definition.slug}, ${definition.name}, ${input.createdById})
        ON CONFLICT (workspace_id, slug) DO NOTHING`;
      // Lock the suite so concurrent publishes get consecutive version numbers.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM evaluation_suites
        WHERE workspace_id = ${workspaceId} AND slug = ${definition.slug}
        FOR UPDATE`;
      const suiteId = locked[0]?.id;
      if (suiteId === undefined) throw new Error(`suite ${definition.slug} vanished`);

      const latest = await tx.evaluationSuiteVersion.findFirst({
        where: { suiteId, workspaceId },
        select: suiteVersionFields,
        orderBy: { version: "desc" },
      });
      let created = false;
      let version: SuiteVersionRow;
      if (latest !== null && latest.definitionHash === input.definitionHash) {
        version = latest;
      } else {
        version = await tx.evaluationSuiteVersion.create({
          data: {
            id: input.versionId,
            workspaceId,
            suiteId,
            version: (latest?.version ?? 0) + 1,
            definition: definition as unknown as Prisma.InputJsonObject,
            definitionHash: input.definitionHash,
            caseCount: definition.cases.length,
            createdById: input.createdById,
          },
          select: suiteVersionFields,
        });
        created = true;
      }
      const suite = await tx.evaluationSuite.findUniqueOrThrow({ where: { id: suiteId }, select: suiteFields });
      return { suite: toSuiteRecord(suite), version: toSuiteVersionRecord(version), created };
    });
  }

  async listSuiteVersions(workspaceId: string, suiteId: string): Promise<EvaluationSuiteVersionRecord[]> {
    const rows = await this.prisma.evaluationSuiteVersion.findMany({
      where: { workspaceId, suiteId },
      select: suiteVersionFields,
      orderBy: { version: "desc" },
    });
    return rows.map(toSuiteVersionRecord);
  }

  async findSuiteVersion(
    workspaceId: string,
    suiteId: string,
    version: number,
  ): Promise<EvaluationSuiteVersionRecord | null> {
    const row = await this.prisma.evaluationSuiteVersion.findFirst({
      where: { workspaceId, suiteId, version },
      select: suiteVersionFields,
    });
    return row === null ? null : toSuiteVersionRecord(row);
  }

  async createEvaluationRun(input: CreateEvaluationRunInput): Promise<EvaluationRunRecord> {
    // The composite foreign keys reject versions from another workspace.
    const row = await this.prisma.evaluationRun.create({
      data: {
        id: input.id,
        workspaceId: input.suiteVersion.workspaceId,
        suiteVersionId: input.suiteVersion.id,
        agentId: input.agentVersion.agentId,
        agentVersionId: input.agentVersion.id,
        mode: input.mode,
        casesTotal: input.suiteVersion.caseCount,
        createdById: input.createdById,
        createdAt: input.createdAt,
      },
      select: evaluationRunFields,
    });
    return toEvaluationRunRecord(row);
  }

  async findEvaluationRun(workspaceId: string, evaluationRunId: string): Promise<EvaluationRunRecord | null> {
    const row = await this.prisma.evaluationRun.findUnique({
      where: { id_workspaceId: { id: evaluationRunId, workspaceId } },
      select: evaluationRunFields,
    });
    return row === null ? null : toEvaluationRunRecord(row);
  }

  async listEvaluationRuns(workspaceId: string, limit: number): Promise<EvaluationRunRecord[]> {
    const rows = await this.prisma.evaluationRun.findMany({
      where: { workspaceId },
      select: evaluationRunFields,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });
    return rows.map(toEvaluationRunRecord);
  }

  async listCaseResults(workspaceId: string, evaluationRunId: string): Promise<EvaluationCaseResultRecord[]> {
    const rows = await this.prisma.evaluationCaseResult.findMany({
      where: { workspaceId, evaluationRunId },
      select: caseResultFields,
      orderBy: { position: "asc" },
    });
    return rows.map(toCaseResultRecord);
  }

  async recordCaseResult(input: RecordCaseResultInput): Promise<EvaluationCaseResultRecord> {
    return this.prisma.$transaction(async (tx) => {
      // Share-lock the evaluation so it cannot complete while a result is added.
      const locked = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM evaluation_runs
        WHERE id = ${input.evaluationRunId} AND workspace_id = ${input.workspaceId}
        FOR SHARE`;
      if (locked.length === 0) throw new Error(`unknown evaluation run ${input.evaluationRunId}`);
      const existing = await tx.evaluationCaseResult.findUnique({
        where: { evaluationRunId_caseKey: { evaluationRunId: input.evaluationRunId, caseKey: input.caseKey } },
        select: caseResultFields,
      });
      if (existing !== null) return toCaseResultRecord(existing);
      if (locked[0]?.status !== "running") throw new EvaluationRunNotRunningError(input.evaluationRunId);
      const row = await tx.evaluationCaseResult.create({
        data: {
          evaluationRunId: input.evaluationRunId,
          caseKey: input.caseKey,
          workspaceId: input.workspaceId,
          position: input.position,
          runId: input.runId,
          outcome: input.outcome,
          assertionsPassed: input.summary.passed,
          assertionsFailed: input.summary.failed,
          assertions: input.assertions as unknown as Prisma.InputJsonArray,
          error: input.error === null ? Prisma.DbNull : (input.error as unknown as Prisma.InputJsonObject),
        },
        select: caseResultFields,
      });
      return toCaseResultRecord(row);
    });
  }

  async completeEvaluationRun(workspaceId: string, evaluationRunId: string, at: Date): Promise<EvaluationRunRecord> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ status: string; cases_total: number }[]>`
        SELECT status::text AS status, cases_total FROM evaluation_runs
        WHERE id = ${evaluationRunId} AND workspace_id = ${workspaceId}
        FOR UPDATE`;
      const current = locked[0];
      if (current === undefined) throw new Error(`unknown evaluation run ${evaluationRunId}`);
      if (current.status === "running") {
        const outcomes = await tx.evaluationCaseResult.findMany({
          where: { evaluationRunId, workspaceId },
          select: { outcome: true },
        });
        const counts = countCaseOutcomes(outcomes, current.cases_total);
        await tx.evaluationRun.update({
          where: { id: evaluationRunId },
          data: {
            status: "completed",
            casesPassed: counts.passed,
            casesFailed: counts.failed,
            casesErrored: counts.errored,
            finishedAt: at,
          },
        });
      }
      const row = await tx.evaluationRun.findUniqueOrThrow({
        where: { id: evaluationRunId },
        select: evaluationRunFields,
      });
      return toEvaluationRunRecord(row);
    });
  }
}
