import type { AgentVersionConfig, TraceEventInput } from "@agentledger/contracts";
import { installTestTelemetry, type TestTelemetry } from "@agentledger/telemetry/testing";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashConfig } from "../src/agents/config-hash.js";
import { hashToken } from "../src/auth/tokens.js";
import { readEvaluationSuiteFixture } from "../src/evaluations/suite-fixture.js";
import { ATTR, METRIC, UNMATCHED_ROUTE } from "../src/obs/telemetry.js";
import { buildServer } from "../src/server.js";
import {
  InMemoryAgentStore,
  InMemoryEvaluationStore,
  InMemoryRunStore,
  InMemoryTraceStore,
  InMemoryWorkspaceStore,
} from "../src/store/memory.js";

const ACME = "ws_acmesupport";
const EDITOR_TOKEN = "alk_editor00000000000000000000000000000000000000000";
const REVIEWER_TOKEN = "alk_reviewer000000000000000000000000000000000000000";
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const config: AgentVersionConfig = {
  model: { provider: "fixture", name: "support-replay", temperature: 0, maxOutputTokens: 1024 },
  instructions: "Look up the order before answering.",
  tools: [
    { name: "lookup_order", description: "Read an order.", sensitive: false },
    { name: "issue_refund", description: "Refund an order.", sensitive: true },
  ],
  budget: { maxSteps: 12, maxDurationMs: 60_000, maxRetries: 2 },
};

/** Planted values that must never show up in spans or metrics. */
const SECRET = "planted-telemetry-secret-7f3a9c";
const EMAIL = "lena.ortiz@example.test";
const STEP_TEXT = "Refund order A-2051 for the customer";

const pausedTrace: TraceEventInput[] = [
  {
    id: "evt_000000",
    sequence: 0,
    type: "step_started",
    stepId: "step_planreply",
    attempt: 1,
    offsetMs: 0,
    index: 0,
    kind: "model",
    name: "Plan reply",
    input: { question: STEP_TEXT, apiKey: SECRET },
  },
  { id: "evt_000001", sequence: 1, type: "step_finished", stepId: "step_planreply", attempt: 1, offsetMs: 150, status: "ok", output: { plan: "refund" } },
  {
    id: "evt_000002",
    sequence: 2,
    type: "step_started",
    stepId: "step_issuerefund",
    attempt: 1,
    offsetMs: 150,
    index: 1,
    kind: "tool",
    name: "Issue refund",
    tool: "issue_refund",
    input: { orderNumber: "A-2051", amountMinor: 12000 },
  },
  {
    id: "evt_000003",
    sequence: 3,
    type: "step_finished",
    stepId: "step_issuerefund",
    attempt: 1,
    offsetMs: 400,
    status: "pending_approval",
    output: { amountMinor: 12000, notify: EMAIL },
  },
];

describe("OpenTelemetry instrumentation", () => {
  let telemetry: TestTelemetry;
  let app: ReturnType<typeof buildServer>;
  let runs: InMemoryRunStore;

  beforeEach(async () => {
    telemetry = installTestTelemetry();
    const workspaces = new InMemoryWorkspaceStore()
      .addWorkspace({ id: ACME, slug: "acme-support", name: "Acme Support Agents", createdAt: new Date("2026-01-05T09:00:00.000Z") })
      .addUser({ id: "usr_eli", email: "eli@example.test", displayName: "Eli" })
      .addUser({ id: "usr_rina", email: "rina@example.test", displayName: "Rina" })
      .addMembership(ACME, "usr_eli", "editor")
      .addMembership(ACME, "usr_rina", "reviewer")
      .addToken(hashToken(EDITOR_TOKEN), "usr_eli")
      .addToken(hashToken(REVIEWER_TOKEN), "usr_rina");
    const agents = new InMemoryAgentStore();
    runs = new InMemoryRunStore();
    const traces = new InMemoryTraceStore(runs);
    app = buildServer({
      store: workspaces,
      agents,
      runs,
      traces,
      approvals: runs,
      evaluations: new InMemoryEvaluationStore(),
      logger: false,
    });
    app.get("/boom", async () => {
      throw new Error(`database said: ${SECRET}`);
    });

    await agents.createAgent({
      id: "agt_refunds01",
      workspaceId: ACME,
      slug: "refund-assistant",
      name: "Refund assistant",
      description: null,
      createdById: "usr_eli",
    });
    await agents.publishVersion({
      id: "agv_refunds01",
      workspaceId: ACME,
      agentId: "agt_refunds01",
      config,
      configHash: hashConfig(config),
      notes: null,
      createdById: "usr_eli",
    });
  });

  afterEach(async () => {
    await app.close();
    await telemetry.uninstall();
  });

  /** Everything exported, as one string, for "never contains" checks. */
  async function exported(): Promise<string> {
    const spans = telemetry.spans().map((span) => ({ name: span.name, attributes: span.attributes, events: span.events }));
    const metrics = (await telemetry.collectMetrics()).map((metric) => ({
      name: metric.descriptor.name,
      points: metric.dataPoints.map((point) => point.attributes),
    }));
    return JSON.stringify({ spans, metrics });
  }

  it("records one server span and duration per request, labelled by route template", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    const runList = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/runs?status=failed`, headers: auth(EDITOR_TOKEN) });
    expect(runList.statusCode).toBe(200);

    const [healthSpan, listSpan] = telemetry.spans();
    expect(healthSpan).toMatchObject({
      name: "GET /health",
      kind: SpanKind.SERVER,
      attributes: { [ATTR.httpMethod]: "GET", [ATTR.httpRoute]: "/health", [ATTR.httpStatus]: 200 },
    });
    expect(listSpan?.name).toBe("GET /v1/workspaces/:workspaceId/runs");
    expect(listSpan?.status.code).toBe(SpanStatusCode.UNSET);

    const points = await telemetry.points(METRIC.requestDuration);
    expect(points.map((point) => point.attributes)).toEqual(
      expect.arrayContaining([
        { [ATTR.httpMethod]: "GET", [ATTR.httpRoute]: "/health", [ATTR.httpStatus]: 200 },
        { [ATTR.httpMethod]: "GET", [ATTR.httpRoute]: "/v1/workspaces/:workspaceId/runs", [ATTR.httpStatus]: 200 },
      ]),
    );
    // IDs and query strings stay out of labels.
    expect(await exported()).not.toContain(`/v1/workspaces/${ACME}`);
    expect(await exported()).not.toContain("status=failed");
  });

  it("labels unknown paths as unmatched and keeps the envelope's error code", async () => {
    await app.inject({ method: "GET", url: `/secret/${SECRET}` });
    const missing = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/runs/run_missing00000000`, headers: auth(EDITOR_TOKEN) });
    expect(missing.statusCode).toBe(404);

    const [unmatched, notFound] = telemetry.spans();
    expect(unmatched).toMatchObject({
      name: `GET ${UNMATCHED_ROUTE}`,
      attributes: { [ATTR.httpRoute]: UNMATCHED_ROUTE, [ATTR.httpStatus]: 404, [ATTR.errorCode]: "not_found" },
    });
    expect(notFound?.attributes[ATTR.errorCode]).toBe("run_not_found");
    expect(await exported()).not.toContain(SECRET);
  });

  it("marks 5xx responses as errors without the exception message", async () => {
    const response = await app.inject({ method: "GET", url: "/boom" });
    expect(response.statusCode).toBe(500);
    const [span] = telemetry.spans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes).toMatchObject({ [ATTR.errorType]: "500", [ATTR.errorCode]: "internal_error" });
    expect(span?.events).toEqual([]);
    expect(await exported()).not.toContain(SECRET);
  });

  it("continues the caller's trace from a traceparent header", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentId = "00f067aa0ba902b7";
    await app.inject({ method: "GET", url: "/health", headers: { traceparent: `00-${traceId}-${parentId}-01` } });
    const [span] = telemetry.spans();
    expect(span?.spanContext().traceId).toBe(traceId);
    expect(span?.parentSpanContext?.spanId).toBe(parentId);
  });

  it("counts trace appends, approvals and decisions without any trace text", async () => {
    const created = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/runs`,
      headers: auth(EDITOR_TOKEN),
      payload: { agentId: "agt_refunds01", input: { orderNumber: "A-2051", contact: EMAIL } },
    });
    const runId = created.json().run.id as string;
    await runs.transitionRun({ workspaceId: ACME, runId, to: "running", at: new Date("2026-02-01T10:00:00.000Z") });

    const append = () =>
      app.inject({
        method: "POST",
        url: `/v1/workspaces/${ACME}/runs/${runId}/trace-events`,
        headers: auth(EDITOR_TOKEN),
        payload: { events: pausedTrace },
      });
    expect((await append()).statusCode).toBe(201);
    expect((await append()).statusCode).toBe(200);
    const approvalId = (await runs.listApprovals(ACME, { limit: 1 }))[0]?.id;
    const decided = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/approvals/${approvalId}/decision`,
      headers: auth(REVIEWER_TOKEN),
      payload: { decision: "approve", note: `Checked with ${EMAIL}` },
    });
    expect(decided.statusCode).toBe(200);

    const sum = async (name: string, attributes?: Record<string, string>) =>
      (await telemetry.points(name))
        .filter((point) => attributes === undefined || JSON.stringify(point.attributes) === JSON.stringify(attributes))
        .reduce((total, point) => total + (point.value as number), 0);
    expect(await sum(METRIC.traceAppends, { [ATTR.outcome]: "stored" })).toBe(1);
    expect(await sum(METRIC.traceAppends, { [ATTR.outcome]: "replayed" })).toBe(1);
    expect(await sum(METRIC.traceEventsStored)).toBe(4);
    expect(await sum(METRIC.traceEventsReplayed)).toBe(4);
    expect(await sum(METRIC.approvalsOpened)).toBe(1);
    expect(await sum(METRIC.approvalDecisions, { [ATTR.decision]: "approve" })).toBe(1);

    const everything = await exported();
    for (const planted of [SECRET, EMAIL, STEP_TEXT, EDITOR_TOKEN, REVIEWER_TOKEN, "Bearer", "Issue refund"]) {
      expect(everything).not.toContain(planted);
    }
  });

  it("traces an evaluation run with one child span per case", async () => {
    const suite = readEvaluationSuiteFixture("refund-support");
    const published = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/evaluation-suites`,
      headers: auth(EDITOR_TOKEN),
      payload: { definition: suite },
    });
    const suiteId = published.json().suite.id as string;
    telemetry.clearSpans();

    const response = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/evaluation-runs`,
      headers: auth(EDITOR_TOKEN),
      payload: { suiteId, suiteVersion: 1, agentId: "agt_refunds01", agentVersion: 1, mode: "fixture" },
    });
    expect(response.statusCode).toBe(201);
    const evaluationRunId = response.json().evaluationRun.id as string;

    const spans = telemetry.spans();
    const http = spans.find((span) => span.kind === SpanKind.SERVER);
    const run = spans.find((span) => span.name === "evaluation.run");
    const cases = spans.filter((span) => span.name === "evaluation.case");
    expect(http?.name).toBe("POST /v1/workspaces/:workspaceId/evaluation-runs");
    expect(run?.parentSpanContext?.spanId).toBe(http?.spanContext().spanId);
    expect(run?.attributes).toMatchObject({
      [ATTR.evaluationRunId]: evaluationRunId,
      [ATTR.agentVersionId]: "agv_refunds01",
      [ATTR.caseCount]: suite.cases.length,
      [ATTR.casesRun]: suite.cases.length,
      [ATTR.outcome]: "passed",
    });
    expect(cases).toHaveLength(suite.cases.length);
    for (const [position, span] of cases.entries()) {
      expect(span.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);
      expect(span.attributes).toMatchObject({
        [ATTR.caseKey]: suite.cases[position]?.key,
        [ATTR.casePosition]: position,
        [ATTR.outcome]: "passed",
        [ATTR.runId]: response.json().results[position].runId,
      });
    }

    const casePoints = await telemetry.points(METRIC.evaluationCases);
    expect(casePoints.map((point) => [point.attributes, point.value])).toEqual([[{ [ATTR.outcome]: "passed" }, suite.cases.length]]);
    const runPoints = await telemetry.points(METRIC.evaluationRuns);
    expect(runPoints.map((point) => [point.attributes, point.value])).toEqual([[{ [ATTR.outcome]: "passed" }, 1]]);
  });
});
