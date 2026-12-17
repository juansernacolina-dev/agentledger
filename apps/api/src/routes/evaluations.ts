import {
  AgentDefinitionIdSchema,
  idPattern,
  parseEvaluationSuite,
} from "@agentledger/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { hashConfig } from "../agents/config-hash.js";
import { requireMembership } from "../auth/access.js";
import type { WorkspaceRole } from "../auth/roles.js";
import { agentNotFound, HttpError, versionNotFound } from "../errors.js";
import { compareEvaluations, ComparisonError } from "../evaluations/compare.js";
import { checkCaseFixtures, runFixtureEvaluation } from "../evaluations/fixture-runner.js";
import { newId } from "../ids.js";
import type {
  AgentStore,
  EvaluationCaseResultRecord,
  EvaluationRunRecord,
  EvaluationStore,
  EvaluationSuiteRecord,
  EvaluationSuiteVersionRecord,
  RunStore,
  TraceStore,
  WorkspaceStore,
} from "../store/types.js";
import { parseWorkspaceId } from "./workspaces.js";

export const EvaluationSuiteIdSchema = idPattern("evs");
export const EvaluationRunIdSchema = idPattern("evr");

/** Suites are small text documents; 100 cases of 25 assertions fit easily. */
export const MAX_SUITE_BYTES = 256 * 1024;

const PublishSuiteBody = z
  .object({
    definition: z
      .unknown()
      .refine(
        (definition) => Buffer.byteLength(JSON.stringify(definition) ?? "", "utf8") <= MAX_SUITE_BYTES,
        `definition must be at most ${MAX_SUITE_BYTES} bytes of JSON`,
      ),
  })
  .strict();

const CreateEvaluationRunBody = z
  .object({
    suiteId: EvaluationSuiteIdSchema,
    suiteVersion: z.number().int().min(1),
    agentId: AgentDefinitionIdSchema,
    agentVersion: z.number().int().min(1),
    /** Only fixture replays exist so far; live model runs come later. */
    mode: z.literal("fixture"),
  })
  .strict();

const ListEvaluationRunsQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(50).default(20) })
  .strict();

const CompareQuery = z
  .object({ baseline: z.string().max(64), candidate: z.string().max(64) })
  .strict();

const SuiteParams = z.object({ workspaceId: z.string(), suiteId: z.string() });
const SuiteVersionParams = SuiteParams.extend({ version: z.string() });
const EvaluationRunParams = z.object({ workspaceId: z.string(), evaluationRunId: z.string() });

const suiteNotFound = () => new HttpError(404, "suite_not_found", "Evaluation suite not found.");
const suiteVersionNotFound = () =>
  new HttpError(404, "suite_version_not_found", "Evaluation suite version not found.");
const evaluationRunNotFound = () =>
  new HttpError(404, "evaluation_run_not_found", "Evaluation run not found.");

function parseVersionNumber(raw: string): number | null {
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  return Number(raw);
}

function toSuiteView(suite: EvaluationSuiteRecord) {
  return {
    id: suite.id,
    slug: suite.slug,
    name: suite.name,
    latestVersion: suite.latestVersion,
    createdById: suite.createdById,
    createdAt: suite.createdAt.toISOString(),
  };
}

function toSuiteVersionSummary(version: EvaluationSuiteVersionRecord) {
  return {
    id: version.id,
    suiteId: version.suiteId,
    version: version.version,
    name: version.definition.name,
    caseCount: version.caseCount,
    definitionHash: version.definitionHash,
    createdById: version.createdById,
    createdAt: version.createdAt.toISOString(),
  };
}

function toEvaluationRunView(run: EvaluationRunRecord) {
  return {
    id: run.id,
    mode: run.mode,
    status: run.status,
    suite: { id: run.suiteId, versionId: run.suiteVersionId, version: run.suiteVersion },
    agent: { id: run.agentId, versionId: run.agentVersionId, version: run.agentVersion },
    casesTotal: run.casesTotal,
    counts: run.counts,
    passed: run.counts === null ? null : run.counts.passed === run.casesTotal,
    createdById: run.createdById,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
  };
}

const comparisonMessages: Record<ComparisonError["problem"]["code"], string> = {
  suite_version_mismatch: "Only evaluations of the same suite version can be compared.",
  evaluation_not_completed: "Both evaluations must be completed before they can be compared.",
  case_results_mismatch: "The evaluations do not hold results for the same cases.",
};

function toCaseResultView(result: EvaluationCaseResultRecord) {
  return {
    caseKey: result.caseKey,
    position: result.position,
    runId: result.runId,
    outcome: result.outcome,
    summary: result.summary,
    assertions: result.assertions,
    error: result.error,
  };
}

export interface EvaluationRouteStores {
  store: WorkspaceStore;
  agents: AgentStore;
  runs: RunStore;
  traces: TraceStore;
  evaluations: EvaluationStore;
}

export function registerEvaluationRoutes(app: FastifyInstance, stores: EvaluationRouteStores): void {
  const { store, agents, evaluations } = stores;
  /**
   * Evaluations this process is judging right now. The runner is resumable,
   * but two runners on one evaluation would each create judged runs for the
   * same open cases; refusing the second keeps a resume from overlapping the
   * request (or another resume) that is still working on it.
   */
  const inProgress = new Set<string>();

  async function judge<T>(evaluationRunId: string, work: () => Promise<T>): Promise<T> {
    if (inProgress.has(evaluationRunId)) {
      throw new HttpError(
        409,
        "evaluation_in_progress",
        "This evaluation is still being judged; try again once that request has finished.",
      );
    }
    inProgress.add(evaluationRunId);
    try {
      return await work();
    } finally {
      inProgress.delete(evaluationRunId);
    }
  }

  async function resolveSuite(request: FastifyRequest, required: WorkspaceRole) {
    const params = SuiteParams.parse(request.params);
    const { user, membership } = await requireMembership(request, store, parseWorkspaceId(request.params), required);
    const suiteId = EvaluationSuiteIdSchema.safeParse(params.suiteId);
    const suite = suiteId.success ? await evaluations.findSuite(membership.workspace.id, suiteId.data) : null;
    if (suite === null) throw suiteNotFound();
    return { user, suite };
  }

  app.get("/v1/workspaces/:workspaceId/evaluation-suites", async (request) => {
    const { membership } = await requireMembership(request, store, parseWorkspaceId(request.params), "viewer");
    const suites = await evaluations.listSuites(membership.workspace.id);
    return { suites: suites.map(toSuiteView) };
  });

  /**
   * Publishes a suite definition: creates the suite on its first publish
   * (by slug) and stores a new immutable version when the definition changed.
   * An identical definition answers 200 with the latest version.
   */
  app.post("/v1/workspaces/:workspaceId/evaluation-suites", async (request, reply) => {
    const { user, membership } = await requireMembership(
      request,
      store,
      parseWorkspaceId(request.params),
      "editor",
    );
    const body = PublishSuiteBody.parse(request.body);
    const parsed = parseEvaluationSuite(body.definition);
    if (!parsed.ok) {
      throw new HttpError(422, "invalid_suite", "The suite definition is not valid.", parsed.issues);
    }
    const result = await evaluations.publishSuite({
      workspaceId: membership.workspace.id,
      suiteId: newId("evs"),
      versionId: newId("esv"),
      definition: parsed.suite,
      definitionHash: hashConfig(parsed.suite),
      createdById: user.id,
    });
    reply.code(result.created ? 201 : 200);
    return {
      suite: toSuiteView(result.suite),
      version: toSuiteVersionSummary(result.version),
      unchanged: !result.created,
    };
  });

  app.get("/v1/workspaces/:workspaceId/evaluation-suites/:suiteId", async (request) => {
    const { suite } = await resolveSuite(request, "viewer");
    const versions = await evaluations.listSuiteVersions(suite.workspaceId, suite.id);
    return { suite: toSuiteView(suite), versions: versions.map(toSuiteVersionSummary) };
  });

  app.get("/v1/workspaces/:workspaceId/evaluation-suites/:suiteId/versions/:version", async (request) => {
    const { suite } = await resolveSuite(request, "viewer");
    const number = parseVersionNumber(SuiteVersionParams.parse(request.params).version);
    const version = number === null ? null : await evaluations.findSuiteVersion(suite.workspaceId, suite.id, number);
    if (version === null) throw suiteVersionNotFound();
    return { version: { ...toSuiteVersionSummary(version), definition: version.definition } };
  });

  /**
   * Evaluates an agent version against a suite version by replaying each
   * case's trace fixture as a new run and storing every assertion result.
   * Fixture replays are quick, so the evaluation finishes within the request.
   */
  app.post("/v1/workspaces/:workspaceId/evaluation-runs", async (request, reply) => {
    const { user, membership } = await requireMembership(
      request,
      store,
      parseWorkspaceId(request.params),
      "editor",
    );
    const workspaceId = membership.workspace.id;
    const body = CreateEvaluationRunBody.parse(request.body);

    const suite = await evaluations.findSuite(workspaceId, body.suiteId);
    if (suite === null) throw suiteNotFound();
    const suiteVersion = await evaluations.findSuiteVersion(workspaceId, suite.id, body.suiteVersion);
    if (suiteVersion === null) throw suiteVersionNotFound();
    const agent = await agents.findAgent(workspaceId, body.agentId);
    if (agent === null) throw agentNotFound();
    const agentVersion = await agents.findVersion(workspaceId, agent.id, body.agentVersion);
    if (agentVersion === null) throw versionNotFound();

    const problems = checkCaseFixtures(suiteVersion.definition.cases);
    if (problems.length > 0) {
      throw new HttpError(
        422,
        "fixtures_unavailable",
        "Every case needs a readable trace fixture for a fixture evaluation.",
        problems,
      );
    }

    const evaluationRun = await evaluations.createEvaluationRun({
      id: newId("evr"),
      suiteVersion,
      agentVersion,
      mode: body.mode,
      createdById: user.id,
      createdAt: new Date(),
    });
    const result = await judge(evaluationRun.id, () =>
      runFixtureEvaluation(stores, {
        evaluationRun,
        suiteVersion,
        agentVersion,
        createdById: user.id,
        now: () => new Date(),
        newRunId: () => newId("run"),
      }),
    );
    reply.code(201);
    return {
      evaluationRun: toEvaluationRunView(result.evaluationRun),
      results: result.results.map(toCaseResultView),
    };
  });

  /**
   * Finishes an evaluation that was interrupted (API restart, lost database
   * connection) while it was being judged: cases that already have a result
   * keep it, the others are replayed, and the evaluation completes. Repeating
   * the call on a completed evaluation changes nothing (`resumed: false`).
   */
  app.post("/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId/resume", async (request) => {
    const params = EvaluationRunParams.parse(request.params);
    const { user, membership } = await requireMembership(
      request,
      store,
      parseWorkspaceId(request.params),
      "editor",
    );
    const workspaceId = membership.workspace.id;
    const id = EvaluationRunIdSchema.safeParse(params.evaluationRunId);
    const evaluationRun = id.success ? await evaluations.findEvaluationRun(workspaceId, id.data) : null;
    if (evaluationRun === null) throw evaluationRunNotFound();

    return judge(evaluationRun.id, async () => {
      // Read again inside the guard: a request that just finished may have completed it.
      const current = (await evaluations.findEvaluationRun(workspaceId, evaluationRun.id)) ?? evaluationRun;
      if (current.status === "completed") {
        const results = await evaluations.listCaseResults(workspaceId, current.id);
        return {
          resumed: false,
          casesRun: 0,
          evaluationRun: toEvaluationRunView(current),
          results: results.map(toCaseResultView),
        };
      }

      const suite = await evaluations.findSuite(workspaceId, current.suiteId);
      const suiteVersion =
        suite === null ? null : await evaluations.findSuiteVersion(workspaceId, suite.id, current.suiteVersion);
      const agentVersion = await agents.findVersion(workspaceId, current.agentId, current.agentVersion);
      if (suiteVersion === null || agentVersion === null) {
        // Versions are immutable and never deleted, so this means corrupted data.
        throw new Error("The evaluation's suite or agent version is missing.");
      }
      const problems = checkCaseFixtures(suiteVersion.definition.cases);
      if (problems.length > 0) {
        throw new HttpError(
          422,
          "fixtures_unavailable",
          "Every case needs a readable trace fixture for a fixture evaluation.",
          problems,
        );
      }

      const before = (await evaluations.listCaseResults(workspaceId, current.id)).length;
      const result = await runFixtureEvaluation(stores, {
        evaluationRun: current,
        suiteVersion,
        agentVersion,
        createdById: user.id,
        now: () => new Date(),
        newRunId: () => newId("run"),
      });
      return {
        resumed: true,
        casesRun: result.results.length - before,
        evaluationRun: toEvaluationRunView(result.evaluationRun),
        results: result.results.map(toCaseResultView),
      };
    });
  });

  app.get("/v1/workspaces/:workspaceId/evaluation-runs", async (request) => {
    const { membership } = await requireMembership(request, store, parseWorkspaceId(request.params), "viewer");
    const query = ListEvaluationRunsQuery.parse(request.query);
    const list = await evaluations.listEvaluationRuns(membership.workspace.id, query.limit);
    return { evaluationRuns: list.map(toEvaluationRunView) };
  });

  app.get("/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId", async (request) => {
    const params = EvaluationRunParams.parse(request.params);
    const { membership } = await requireMembership(request, store, parseWorkspaceId(request.params), "viewer");
    const id = EvaluationRunIdSchema.safeParse(params.evaluationRunId);
    const run = id.success ? await evaluations.findEvaluationRun(membership.workspace.id, id.data) : null;
    if (run === null) throw evaluationRunNotFound();
    const results = await evaluations.listCaseResults(run.workspaceId, run.id);
    return { evaluationRun: toEvaluationRunView(run), results: results.map(toCaseResultView) };
  });

  /**
   * Compares two completed evaluations of one suite version, usually two
   * versions of an agent: which cases regressed or were fixed, and for each
   * assertion that failed on either side the message and evidence of both,
   * with the judged run IDs so the traces can be opened.
   */
  app.get("/v1/workspaces/:workspaceId/evaluation-comparisons", async (request) => {
    const { membership } = await requireMembership(request, store, parseWorkspaceId(request.params), "viewer");
    const workspaceId = membership.workspace.id;
    const query = CompareQuery.parse(request.query);

    const load = async (raw: string) => {
      const id = EvaluationRunIdSchema.safeParse(raw);
      const run = id.success ? await evaluations.findEvaluationRun(workspaceId, id.data) : null;
      if (run === null) throw evaluationRunNotFound();
      return { run, results: await evaluations.listCaseResults(workspaceId, run.id) };
    };
    const baseline = await load(query.baseline);
    const candidate = await load(query.candidate);

    let comparison;
    try {
      comparison = compareEvaluations(baseline, candidate);
    } catch (error) {
      if (error instanceof ComparisonError) {
        const { code, ...details } = error.problem;
        throw new HttpError(409, code, comparisonMessages[code], details);
      }
      throw error;
    }
    return {
      baseline: toEvaluationRunView(baseline.run),
      candidate: toEvaluationRunView(candidate.run),
      ...comparison,
    };
  });
}
