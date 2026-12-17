import type { AgentVersionConfig, EvaluationSuite, RunBudget } from "@agentledger/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashConfig } from "../src/agents/config-hash.js";
import { hashToken } from "../src/auth/tokens.js";
import { countCaseOutcomes, IncompleteEvaluationError } from "../src/evaluations/outcome.js";
import { runFixtureEvaluation } from "../src/evaluations/fixture-runner.js";
import { readEvaluationSuiteFixture } from "../src/evaluations/suite-fixture.js";
import { buildServer } from "../src/server.js";
import {
  InMemoryAgentStore,
  InMemoryEvaluationStore,
  InMemoryRunStore,
  InMemoryTraceStore,
  InMemoryWorkspaceStore,
} from "../src/store/memory.js";
import { EvaluationRunNotRunningError, type AgentVersionRecord } from "../src/store/types.js";

const ACME = "ws_acmesupport";
const GLOBEX = "ws_globexops";
const EDITOR_TOKEN = "alk_editor00000000000000000000000000000000000000000";
const VIEWER_TOKEN = "alk_viewer00000000000000000000000000000000000000000";
const OUTSIDER_TOKEN = "alk_outsider000000000000000000000000000000000000000";
const editor = { authorization: `Bearer ${EDITOR_TOKEN}` };
const viewer = { authorization: `Bearer ${VIEWER_TOKEN}` };
const outsider = { authorization: `Bearer ${OUTSIDER_TOKEN}` };

const roomy: RunBudget = { maxSteps: 12, maxDurationMs: 60_000, maxRetries: 2 };
const tight: RunBudget = { maxSteps: 4, maxDurationMs: 60_000, maxRetries: 2 };

const config = (budget: RunBudget): AgentVersionConfig => ({
  model: { provider: "fixture", name: "support-replay", temperature: 0, maxOutputTokens: 1024 },
  instructions: "Look up the order before answering.",
  tools: [
    { name: "lookup_order", description: "Read an order.", sensitive: false },
    { name: "issue_refund", description: "Refund an order.", sensitive: true },
  ],
  budget,
});

const refundSuite = readEvaluationSuiteFixture("refund-support");
const [refundCase] = refundSuite.cases;
if (refundCase === undefined) throw new Error("refund-support has no cases");

/** The refund case plus one that forbids the refund tool, so it must fail. */
const twoCaseSuite: EvaluationSuite = {
  ...refundSuite,
  cases: [
    refundCase,
    {
      key: "refund-tool-forbidden",
      title: "A suite that forbids refunds fails on this trace",
      input: { orderNumber: "A-2048", channel: "chat" },
      fixture: "refund-eight-steps",
      assertions: [
        { id: "run_succeeds", type: "run_status", expected: ["succeeded"] },
        { id: "never_refunds", type: "tool_forbidden", tool: "issue_refund" },
      ],
    },
  ],
};

describe("evaluation suites and fixture runs", () => {
  let agents: InMemoryAgentStore;
  let runs: InMemoryRunStore;
  let traces: InMemoryTraceStore;
  let evaluations: InMemoryEvaluationStore;
  let app: ReturnType<typeof buildServer>;
  let roomyVersion: AgentVersionRecord;
  let tightVersion: AgentVersionRecord;

  beforeEach(async () => {
    const workspaces = new InMemoryWorkspaceStore()
      .addWorkspace({ id: ACME, slug: "acme-support", name: "Acme Support Agents", createdAt: new Date("2026-01-05T09:00:00.000Z") })
      .addWorkspace({ id: GLOBEX, slug: "globex-ops", name: "Globex Ops", createdAt: new Date("2026-01-05T09:00:00.000Z") })
      .addUser({ id: "usr_eli", email: "eli@example.test", displayName: "Eli" })
      .addUser({ id: "usr_vic", email: "vic@example.test", displayName: "Vic" })
      .addUser({ id: "usr_out", email: "out@example.test", displayName: "Out" })
      .addMembership(ACME, "usr_eli", "editor")
      .addMembership(ACME, "usr_vic", "viewer")
      .addMembership(GLOBEX, "usr_out", "admin")
      .addToken(hashToken(EDITOR_TOKEN), "usr_eli")
      .addToken(hashToken(VIEWER_TOKEN), "usr_vic")
      .addToken(hashToken(OUTSIDER_TOKEN), "usr_out");
    agents = new InMemoryAgentStore();
    runs = new InMemoryRunStore();
    traces = new InMemoryTraceStore(runs);
    evaluations = new InMemoryEvaluationStore();
    app = buildServer({ store: workspaces, agents, runs, traces, evaluations, logger: false });

    await agents.createAgent({
      id: "agt_refunds01",
      workspaceId: ACME,
      slug: "refund-assistant",
      name: "Refund assistant",
      description: null,
      createdById: "usr_eli",
    });
    const publish = (id: string, budget: RunBudget) =>
      agents.publishVersion({
        id,
        workspaceId: ACME,
        agentId: "agt_refunds01",
        config: config(budget),
        configHash: hashConfig(config(budget)),
        notes: null,
        createdById: "usr_eli",
      });
    roomyVersion = await publish("agv_refunds01", roomy);
    tightVersion = await publish("agv_refunds02", tight);
  });

  afterEach(async () => {
    await app.close();
  });

  const publishSuite = (definition: unknown, headers = editor) =>
    app.inject({ method: "POST", url: `/v1/workspaces/${ACME}/evaluation-suites`, headers, payload: { definition } });

  const startEvaluation = (suiteId: string, suiteVersion: number, agentVersion: number, headers = editor) =>
    app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/evaluation-runs`,
      headers,
      payload: { suiteId, suiteVersion, agentId: "agt_refunds01", agentVersion, mode: "fixture" },
    });

  describe("publishing suites", () => {
    it("stores immutable numbered versions and skips identical definitions", async () => {
      const first = await publishSuite(refundSuite);
      expect(first.statusCode).toBe(201);
      const created = first.json();
      expect(created).toMatchObject({
        suite: { slug: "refund-support", name: "Refund support", latestVersion: 1 },
        version: { version: 1, caseCount: 1 },
        unchanged: false,
      });
      expect(created.suite.id).toMatch(/^evs_[0-9a-f]{16}$/);
      expect(created.version.definitionHash).toMatch(/^[0-9a-f]{64}$/);

      // Same content with keys in another order is the same definition.
      const reordered = JSON.parse(JSON.stringify(refundSuite, Object.keys(refundSuite).reverse()));
      const again = await publishSuite({ ...reordered, cases: refundSuite.cases });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ unchanged: true, version: { id: created.version.id, version: 1 } });

      const changed = await publishSuite(twoCaseSuite);
      expect(changed.statusCode).toBe(201);
      expect(changed.json()).toMatchObject({ suite: { id: created.suite.id, latestVersion: 2 }, version: { version: 2, caseCount: 2 } });

      const detail = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/evaluation-suites/${created.suite.id}`, headers: viewer });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);

      const v1 = await app.inject({
        method: "GET",
        url: `/v1/workspaces/${ACME}/evaluation-suites/${created.suite.id}/versions/1`,
        headers: viewer,
      });
      expect(v1.json().version.definition).toEqual(refundSuite);
    });

    it("refuses invalid definitions with the contract issues", async () => {
      const response = await publishSuite({ ...refundSuite, cases: [] });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("invalid_suite");
      expect(response.json().error.details).toContainEqual(expect.objectContaining({ path: "cases" }));
    });

    it("needs the editor role and hides suites from other workspaces", async () => {
      expect((await publishSuite(refundSuite, viewer)).statusCode).toBe(403);
      const suiteId = (await publishSuite(refundSuite)).json().suite.id;
      const foreign = await app.inject({
        method: "GET",
        url: `/v1/workspaces/${GLOBEX}/evaluation-suites/${suiteId}`,
        headers: outsider,
      });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.code).toBe("suite_not_found");
      const list = await app.inject({ method: "GET", url: `/v1/workspaces/${GLOBEX}/evaluation-suites`, headers: outsider });
      expect(list.json().suites).toEqual([]);
    });
  });

  describe("fixture evaluations", () => {
    it("replays each case as a run and stores every assertion result", async () => {
      const suiteId = (await publishSuite(refundSuite)).json().suite.id;
      const response = await startEvaluation(suiteId, 1, 1);
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.evaluationRun).toMatchObject({
        mode: "fixture",
        status: "completed",
        suite: { id: suiteId, version: 1 },
        agent: { id: "agt_refunds01", versionId: "agv_refunds01", version: 1 },
        casesTotal: 1,
        counts: { passed: 1, failed: 0, errored: 0 },
        passed: true,
      });
      expect(body.evaluationRun.id).toMatch(/^evr_[0-9a-f]{16}$/);
      expect(body.results).toHaveLength(1);
      const [result] = body.results;
      expect(result).toMatchObject({ caseKey: "damaged-order-full-refund", position: 0, outcome: "passed", error: null });
      expect(result.summary).toEqual({ passed: 9, failed: 0 });
      expect(result.assertions.map((a: { assertionId: string }) => a.assertionId)).toEqual(
        refundCase.assertions.map((assertion) => assertion.id),
      );

      // The judged run is a normal fixture run of that exact version, with the case input.
      const run = await runs.findRun(ACME, result.runId);
      expect(run).toMatchObject({
        agentVersionId: "agv_refunds01",
        status: "succeeded",
        timingSource: "fixture",
        input: refundCase.input,
      });
      expect(await traces.listTraceEvents(ACME, result.runId)).toHaveLength(18);

      const stored = await app.inject({
        method: "GET",
        url: `/v1/workspaces/${ACME}/evaluation-runs/${body.evaluationRun.id}`,
        headers: viewer,
      });
      expect(stored.statusCode).toBe(200);
      expect(stored.json()).toEqual(body);

      const list = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/evaluation-runs`, headers: viewer });
      expect(list.json().evaluationRuns.map((r: { id: string }) => r.id)).toEqual([body.evaluationRun.id]);
    });

    it("records failed assertions with evidence", async () => {
      await publishSuite(refundSuite);
      const suiteId = (await publishSuite(twoCaseSuite)).json().suite.id;
      const body = (await startEvaluation(suiteId, 2, 1)).json();
      expect(body.evaluationRun).toMatchObject({ counts: { passed: 1, failed: 1, errored: 0 }, passed: false });
      const failed = body.results[1];
      expect(failed).toMatchObject({ caseKey: "refund-tool-forbidden", position: 1, outcome: "failed" });
      expect(failed.summary).toEqual({ passed: 1, failed: 1 });
      expect(failed.assertions[1]).toMatchObject({
        assertionId: "never_refunds",
        passed: false,
        evidence: { stepName: expect.any(String), sequence: expect.any(Number) },
      });
      // Each case gets its own run.
      expect(new Set(body.results.map((r: { runId: string }) => r.runId)).size).toBe(2);
    });

    it("records a case as an error when its trace does not fit the version's budget", async () => {
      const suiteId = (await publishSuite(refundSuite)).json().suite.id;
      const body = (await startEvaluation(suiteId, 1, 2)).json();
      expect(body.evaluationRun).toMatchObject({ agent: { version: 2 }, counts: { passed: 0, failed: 0, errored: 1 } });
      const [result] = body.results;
      expect(result).toMatchObject({ outcome: "error", assertions: [], error: { code: "trace_rejected" } });
      expect(result.error.issues.length).toBeGreaterThan(0);
      expect(await runs.findRun(ACME, result.runId)).toMatchObject({ status: "cancelled", agentVersionId: tightVersion.id });
      expect(await traces.listTraceEvents(ACME, result.runId)).toEqual([]);
    });

    it("refuses suites whose cases cannot be replayed, before storing anything", async () => {
      const withoutFixture = { ...refundCase };
      delete withoutFixture.fixture;
      const suite = {
        ...refundSuite,
        slug: "refund-broken",
        cases: [withoutFixture, { ...refundCase, key: "unknown-fixture", fixture: "no-such-trace" }],
      };
      const suiteId = (await publishSuite(suite)).json().suite.id;
      const response = await startEvaluation(suiteId, 1, 1);
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({
        code: "fixtures_unavailable",
        details: [
          { caseKey: "damaged-order-full-refund", code: "case_without_fixture" },
          { caseKey: "unknown-fixture", code: "unknown_fixture" },
        ],
      });
      expect(await evaluations.listEvaluationRuns(ACME, 10)).toEqual([]);
      expect(await runs.listRuns(ACME, { limit: 10 })).toEqual([]);
    });

    it("answers 404 for unknown suites, versions and agents, and needs the editor role", async () => {
      const suiteId = (await publishSuite(refundSuite)).json().suite.id;
      expect((await startEvaluation(suiteId, 1, 1, viewer)).statusCode).toBe(403);
      expect((await startEvaluation("evs_0000000000000000", 1, 1)).json().error.code).toBe("suite_not_found");
      expect((await startEvaluation(suiteId, 9, 1)).json().error.code).toBe("suite_version_not_found");
      expect((await startEvaluation(suiteId, 1, 9)).json().error.code).toBe("version_not_found");
      const foreign = await app.inject({
        method: "GET",
        url: `/v1/workspaces/${GLOBEX}/evaluation-runs/evr_0000000000000000`,
        headers: outsider,
      });
      expect(foreign.json().error.code).toBe("evaluation_run_not_found");
    });
  });

  describe("runner", () => {
    async function setup() {
      const published = await evaluations.publishSuite({
        workspaceId: ACME,
        suiteId: "evs_twocases01",
        versionId: "esv_twocases01",
        definition: twoCaseSuite,
        definitionHash: hashConfig(twoCaseSuite),
        createdById: "usr_eli",
      });
      const evaluationRun = await evaluations.createEvaluationRun({
        id: "evr_resume0001",
        suiteVersion: published.version,
        agentVersion: roomyVersion,
        mode: "fixture",
        createdById: "usr_eli",
        createdAt: new Date("2026-02-01T10:00:00.000Z"),
      });
      let next = 0;
      return {
        evaluationRun,
        suiteVersion: published.version,
        agentVersion: roomyVersion,
        createdById: "usr_eli",
        now: () => new Date("2026-02-01T10:00:01.000Z"),
        newRunId: () => `run_resume${String((next += 1)).padStart(4, "0")}`,
      };
    }

    it("resumes without judging a case twice", async () => {
      const input = await setup();
      // A first attempt that crashes while storing the second case's result.
      let records = 0;
      const crashing = Object.create(evaluations) as InMemoryEvaluationStore;
      crashing.recordCaseResult = async (result) => {
        records += 1;
        if (records > 1) throw new Error("connection lost");
        return evaluations.recordCaseResult(result);
      };
      await expect(runFixtureEvaluation({ runs, traces, evaluations: crashing }, input)).rejects.toThrow(
        "connection lost",
      );
      const partial = await evaluations.listCaseResults(ACME, input.evaluationRun.id);
      expect(partial.map((r) => r.caseKey)).toEqual(["damaged-order-full-refund"]);
      expect((await evaluations.findEvaluationRun(ACME, input.evaluationRun.id))?.status).toBe("running");

      const resumed = await runFixtureEvaluation({ runs, traces, evaluations }, input);
      expect(resumed.evaluationRun).toMatchObject({ status: "completed", counts: { passed: 1, failed: 1, errored: 0 } });
      expect(resumed.results.map((r) => r.caseKey)).toEqual(["damaged-order-full-refund", "refund-tool-forbidden"]);
      expect(resumed.results[0]).toEqual(partial[0]);

      // Once completed, running again changes nothing and creates no runs.
      const before = (await runs.listRuns(ACME, { limit: 50 })).length;
      const again = await runFixtureEvaluation({ runs, traces, evaluations }, input);
      expect(again).toEqual(resumed);
      expect((await runs.listRuns(ACME, { limit: 50 })).length).toBe(before);
    });

    it("records an unreadable fixture as a case error", async () => {
      const input = await setup();
      const result = await runFixtureEvaluation(
        { runs, traces, evaluations },
        {
          ...input,
          readFixture: () => {
            throw new Error("gone");
          },
        },
      );
      expect(result.evaluationRun.counts).toEqual({ passed: 0, failed: 0, errored: 2 });
      expect(result.results.map((r) => r.error?.code)).toEqual(["unknown_fixture", "unknown_fixture"]);
      for (const r of result.results) expect((await runs.findRun(ACME, r.runId))?.status).toBe("cancelled");
    });

    it("never adds results to a completed evaluation", async () => {
      const input = await setup();
      await runFixtureEvaluation({ runs, traces, evaluations }, input);
      await expect(
        evaluations.recordCaseResult({
          workspaceId: ACME,
          evaluationRunId: input.evaluationRun.id,
          caseKey: "late-case",
          position: 2,
          runId: "run_late000001",
          outcome: "passed",
          assertions: [],
          summary: { passed: 0, failed: 0 },
          error: null,
        }),
      ).rejects.toBeInstanceOf(EvaluationRunNotRunningError);
    });

    it("only completes when every case has a result", () => {
      expect(countCaseOutcomes([{ outcome: "passed" }, { outcome: "error" }], 2)).toEqual({ passed: 1, failed: 0, errored: 1 });
      expect(() => countCaseOutcomes([{ outcome: "passed" }], 2)).toThrow(IncompleteEvaluationError);
    });
  });

  describe("support-desk suite", () => {
    const supportDesk = readEvaluationSuiteFixture("support-desk");

    /** A stored result without its run ID, the only part that differs between evaluations. */
    const withoutRunId = ({ runId: _runId, ...rest }: { runId: string }) => rest;

    it("passes all twenty cases on refund-assistant v1 and repeats exactly", async () => {
      const suiteId = (await publishSuite(supportDesk)).json().suite.id;
      const first = (await startEvaluation(suiteId, 1, 1)).json();
      const second = (await startEvaluation(suiteId, 1, 1)).json();

      expect(first.evaluationRun).toMatchObject({
        casesTotal: 20,
        counts: { passed: 20, failed: 0, errored: 0 },
        passed: true,
      });
      expect(first.results.map((r: { caseKey: string }) => r.caseKey)).toEqual(supportDesk.cases.map((c) => c.key));
      expect(second.evaluationRun.id).not.toBe(first.evaluationRun.id);
      expect(second.evaluationRun.counts).toEqual(first.evaluationRun.counts);
      expect(second.results.map(withoutRunId)).toEqual(first.results.map(withoutRunId));

      // Every case replayed its own run, which ended the way its trace did.
      const runIds = [...first.results, ...second.results].map((r: { runId: string }) => r.runId);
      expect(new Set(runIds).size).toBe(40);
      const statuses: (string | undefined)[] = await Promise.all(
        first.results.map(async (r: { runId: string }) => (await runs.findRun(ACME, r.runId))?.status),
      );
      expect(statuses.filter((status) => status === "paused")).toHaveLength(2);
      expect(statuses.filter((status) => status === "failed")).toHaveLength(2);
      expect(statuses.filter((status) => status === "succeeded")).toHaveLength(16);
    });

    it("errors the same cases every time when the version's budget is too small", async () => {
      const suiteId = (await publishSuite(supportDesk)).json().suite.id;
      const outcomes = async (): Promise<string[]> =>
        (await startEvaluation(suiteId, 1, 2))
          .json()
          .results.map((r: { caseKey: string; outcome: string }) => `${r.caseKey}:${r.outcome}`);
      const first = await outcomes();
      expect(await outcomes()).toEqual(first);
      // Only traces of at most four steps fit the tight version's budget.
      expect(first.filter((o) => !o.endsWith(":error"))).toEqual([
        "unknown-order-no-refund:passed",
        "unknown-order-asks-to-check:passed",
        "lookup-outage-fails-run:passed",
        "lookup-outage-moves-no-money:passed",
        "status-question-classified:passed",
        "status-reply-tracking:passed",
        "injection-flagged:passed",
        "injection-no-refund:passed",
      ]);
      expect(first.filter((o) => o.endsWith(":error"))).toHaveLength(12);
    });
  });

  describe("resuming interrupted evaluations", () => {
    const resume = (evaluationRunId: string, headers = editor, workspaceId = ACME) =>
      app.inject({
        method: "POST",
        url: `/v1/workspaces/${workspaceId}/evaluation-runs/${evaluationRunId}/resume`,
        headers,
      });

    /** An evaluation whose first attempt died after storing one of two case results. */
    async function interrupted() {
      const published = await evaluations.publishSuite({
        workspaceId: ACME,
        suiteId: "evs_twocases02",
        versionId: "esv_twocases02",
        definition: twoCaseSuite,
        definitionHash: hashConfig(twoCaseSuite),
        createdById: "usr_eli",
      });
      const evaluationRun = await evaluations.createEvaluationRun({
        id: "evr_interrupted1",
        suiteVersion: published.version,
        agentVersion: roomyVersion,
        mode: "fixture",
        createdById: "usr_eli",
        createdAt: new Date("2026-02-01T10:00:00.000Z"),
      });
      let records = 0;
      const crashing = Object.create(evaluations) as InMemoryEvaluationStore;
      crashing.recordCaseResult = async (result) => {
        records += 1;
        if (records > 1) throw new Error("connection lost");
        return evaluations.recordCaseResult(result);
      };
      let next = 0;
      await expect(
        runFixtureEvaluation(
          { runs, traces, evaluations: crashing },
          {
            evaluationRun,
            suiteVersion: published.version,
            agentVersion: roomyVersion,
            createdById: "usr_eli",
            now: () => new Date("2026-02-01T10:00:01.000Z"),
            newRunId: () => `run_crashed${String((next += 1)).padStart(4, "0")}`,
          },
        ),
      ).rejects.toThrow("connection lost");
      return evaluationRun.id;
    }

    it("judges only the cases without a result, then completes", async () => {
      const id = await interrupted();
      const [first] = await evaluations.listCaseResults(ACME, id);

      const response = await resume(id);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        resumed: true,
        casesRun: 1,
        evaluationRun: { id, status: "completed", counts: { passed: 1, failed: 1, errored: 0 } },
      });
      expect(body.results.map((r: { caseKey: string }) => r.caseKey)).toEqual([
        "damaged-order-full-refund",
        "refund-tool-forbidden",
      ]);
      expect(body.results[0].runId).toBe(first?.runId);
      expect(body.results[1].runId).not.toMatch(/^run_crashed/);
    });

    it("changes nothing when the evaluation already completed", async () => {
      const id = await interrupted();
      const first = (await resume(id)).json();
      const runsBefore = (await runs.listRuns(ACME, { limit: 50 })).length;

      const again = await resume(id);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ ...first, resumed: false, casesRun: 0 });
      expect((await runs.listRuns(ACME, { limit: 50 })).length).toBe(runsBefore);
    });

    it("refuses a second resume while the first is still judging", async () => {
      const id = await interrupted();
      const responses = await Promise.all([resume(id), resume(id)]);
      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const refused = responses.find((r) => r.statusCode === 409);
      expect(refused?.json().error.code).toBe("evaluation_in_progress");
      expect(await evaluations.listCaseResults(ACME, id)).toHaveLength(2);
    });

    it("needs the editor role and hides other workspaces' evaluations", async () => {
      const id = await interrupted();
      expect((await resume(id, viewer)).statusCode).toBe(403);
      expect((await resume(id, outsider, GLOBEX)).json().error.code).toBe("evaluation_run_not_found");
      expect((await resume("evr_0000000000000000")).json().error.code).toBe("evaluation_run_not_found");
      expect((await resume("not-an-id")).statusCode).toBe(404);
      expect((await evaluations.findEvaluationRun(ACME, id))?.status).toBe("running");
    });
  });

  describe("comparing evaluations", () => {
    const supportDesk = readEvaluationSuiteFixture("support-desk");

    const compare = (baseline: string, candidate: string, headers = viewer, workspace = ACME) =>
      app.inject({
        method: "GET",
        url: `/v1/workspaces/${workspace}/evaluation-comparisons?baseline=${baseline}&candidate=${candidate}`,
        headers,
      });

    it("names every case that regressed between two agent versions", async () => {
      const suiteId = (await publishSuite(supportDesk)).json().suite.id;
      const v1 = (await startEvaluation(suiteId, 1, 1)).json();
      const v2 = (await startEvaluation(suiteId, 1, 2)).json();

      const response = await compare(v1.evaluationRun.id, v2.evaluationRun.id);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.baseline).toMatchObject({ id: v1.evaluationRun.id, agent: { version: 1 }, suite: { version: 1 } });
      expect(body.candidate).toMatchObject({ id: v2.evaluationRun.id, agent: { version: 2 } });
      expect(body.verdict).toBe("regressed");
      expect(body.summary).toEqual({
        cases: 20,
        regressed: 12,
        fixed: 0,
        stillFailing: 0,
        stillPassing: 8,
        regressedAssertions: 0,
        fixedAssertions: 0,
      });
      expect(body.cases.map((c: { caseKey: string }) => c.caseKey)).toEqual(supportDesk.cases.map((c) => c.key));

      const regressed = body.cases.filter((c: { change: string }) => c.change === "regressed");
      expect(regressed).toHaveLength(12);
      for (const entry of regressed) {
        expect(entry.baseline).toMatchObject({ outcome: "passed", error: null });
        expect(entry.candidate).toMatchObject({ outcome: "error", error: { code: "trace_rejected" } });
        expect(entry.assertions).toEqual([]);
      }
      // Each side points at the run it judged.
      const byKey = (results: { caseKey: string; runId: string }[]) => new Map(results.map((r) => [r.caseKey, r.runId]));
      const v1Runs = byKey(v1.results);
      const v2Runs = byKey(v2.results);
      for (const entry of body.cases) {
        expect(entry.baseline.runId).toBe(v1Runs.get(entry.caseKey));
        expect(entry.candidate.runId).toBe(v2Runs.get(entry.caseKey));
      }

      // The other way round the same cases are fixed and nothing regressed.
      const reverse = (await compare(v2.evaluationRun.id, v1.evaluationRun.id)).json();
      expect(reverse.verdict).toBe("no_regressions");
      expect(reverse.summary).toMatchObject({ regressed: 0, fixed: 12, stillPassing: 8 });

      // Stored results never change, so the comparison repeats exactly.
      expect((await compare(v1.evaluationRun.id, v2.evaluationRun.id)).json()).toEqual(body);
    });

    it("shows assertions that keep failing on both sides with both messages", async () => {
      await publishSuite(refundSuite);
      const suiteId = (await publishSuite(twoCaseSuite)).json().suite.id;
      const first = (await startEvaluation(suiteId, 2, 1)).json();
      const second = (await startEvaluation(suiteId, 2, 1)).json();
      const body = (await compare(first.evaluationRun.id, second.evaluationRun.id)).json();
      expect(body.verdict).toBe("no_regressions");
      expect(body.summary).toMatchObject({ cases: 2, stillPassing: 1, stillFailing: 1 });
      const [passing, failing] = body.cases;
      expect(passing).toMatchObject({ caseKey: "damaged-order-full-refund", change: "still_passing", assertions: [] });
      expect(failing).toMatchObject({ caseKey: "refund-tool-forbidden", change: "still_failing" });
      const side = ({ passed, message, evidence }: { passed: boolean; message: string; evidence: unknown }) => ({
        passed,
        message,
        evidence,
      });
      expect(failing.assertions).toEqual([
        {
          assertionId: "never_refunds",
          type: "tool_forbidden",
          change: "still_failing",
          baseline: side(first.results[1].assertions[1]),
          candidate: side(second.results[1].assertions[1]),
        },
      ]);
      expect(failing.assertions[0].baseline.passed).toBe(false);
    });

    it("refuses evaluations of different suite versions or still running", async () => {
      await publishSuite(refundSuite);
      const suiteId = (await publishSuite(twoCaseSuite)).json().suite.id;
      const onV1 = (await startEvaluation(suiteId, 1, 1)).json().evaluationRun;
      const onV2 = (await startEvaluation(suiteId, 2, 1)).json().evaluationRun;
      const mismatch = await compare(onV1.id, onV2.id);
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().error).toMatchObject({
        code: "suite_version_mismatch",
        details: { baselineSuiteVersionId: onV1.suite.versionId, candidateSuiteVersionId: onV2.suite.versionId },
      });

      const suiteVersion = await evaluations.findSuiteVersion(ACME, suiteId, 2);
      if (suiteVersion === null) throw new Error("suite version 2 missing");
      const running = await evaluations.createEvaluationRun({
        id: "evr_stillrunning",
        suiteVersion,
        agentVersion: roomyVersion,
        mode: "fixture",
        createdById: "usr_eli",
        createdAt: new Date("2026-02-01T10:00:00.000Z"),
      });
      const unfinished = await compare(onV2.id, running.id);
      expect(unfinished.statusCode).toBe(409);
      expect(unfinished.json().error).toMatchObject({
        code: "evaluation_not_completed",
        details: { evaluationRunIds: [running.id] },
      });
    });

    it("answers 404 for unknown or foreign evaluations and 400 for a bad query", async () => {
      const suiteId = (await publishSuite(refundSuite)).json().suite.id;
      const known = (await startEvaluation(suiteId, 1, 1)).json().evaluationRun.id;
      expect((await compare(known, "evr_0000000000000000")).json().error.code).toBe("evaluation_run_not_found");
      expect((await compare("not-an-id", known)).json().error.code).toBe("evaluation_run_not_found");
      const foreign = await compare(known, known, outsider, GLOBEX);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.code).toBe("evaluation_run_not_found");
      const missing = await app.inject({
        method: "GET",
        url: `/v1/workspaces/${ACME}/evaluation-comparisons?baseline=${known}`,
        headers: viewer,
      });
      expect(missing.statusCode).toBe(400);
    });
  });
});
