import type { AgentVersionConfig, TraceEventInput } from "@agentledger/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { MAX_TRACE_BATCH, MAX_TRACE_PAGE } from "../src/routes/traces.js";
import { buildServer } from "../src/server.js";
import { InMemoryAgentStore, InMemoryRunStore, InMemoryTraceStore, InMemoryWorkspaceStore } from "../src/store/memory.js";
import { RunNotFoundError } from "../src/store/types.js";

const ACME = "ws_acmesupport";
const GLOBEX = "ws_globexops";

const tokens = {
  editor: "alk_editor00000000000000000000000000000000000000000",
  viewer: "alk_viewer00000000000000000000000000000000000000000",
  globex: "alk_globex00000000000000000000000000000000000000000",
};

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function workspaces() {
  const createdAt = new Date("2026-01-05T09:00:00.000Z");
  return new InMemoryWorkspaceStore()
    .addWorkspace({ id: ACME, slug: "acme-support", name: "Acme Support Agents", createdAt })
    .addWorkspace({ id: GLOBEX, slug: "globex-ops", name: "Globex Operations", createdAt })
    .addUser({ id: "usr_eli", email: "eli@example.test", displayName: "Eli" })
    .addUser({ id: "usr_vic", email: "vic@example.test", displayName: "Vic" })
    .addUser({ id: "usr_gus", email: "gus@example.test", displayName: "Gus" })
    .addMembership(ACME, "usr_eli", "editor")
    .addMembership(ACME, "usr_vic", "viewer")
    .addMembership(GLOBEX, "usr_gus", "admin")
    .addToken(hashToken(tokens.editor), "usr_eli")
    .addToken(hashToken(tokens.viewer), "usr_vic")
    .addToken(hashToken(tokens.globex), "usr_gus");
}

const config: AgentVersionConfig = {
  model: { provider: "fixture", name: "support-replay", temperature: 0, maxOutputTokens: 1024 },
  instructions: "Look up the order before answering.",
  tools: [{ name: "lookup_order", description: "Read an order.", sensitive: false }],
  budget: { maxSteps: 3, maxDurationMs: 60_000, maxRetries: 1 },
};

const evt = (sequence: number) => `evt_${String(sequence).padStart(6, "0")}`;

/** A two-step trace: a model step, then a tool lookup that sees customer data. */
const trace: TraceEventInput[] = [
  {
    id: evt(0),
    sequence: 0,
    type: "step_started",
    stepId: "step_planreply",
    attempt: 1,
    offsetMs: 0,
    index: 0,
    kind: "model",
    name: "Plan reply",
    input: { question: "Refund for order A-1001? Reply to dana.hill@example.test" },
  },
  { id: evt(1), sequence: 1, type: "step_finished", stepId: "step_planreply", attempt: 1, offsetMs: 180, status: "ok", output: { plan: "look up order" } },
  {
    id: evt(2),
    sequence: 2,
    type: "step_started",
    stepId: "step_lookuporder",
    attempt: 1,
    offsetMs: 180,
    index: 1,
    kind: "tool",
    name: "Look up order",
    tool: "lookup_order",
    input: { orderNumber: "A-1001", apiKey: "sk-test-AAAABBBBCCCCDDDD1234" },
  },
  {
    id: evt(3),
    sequence: 3,
    type: "step_finished",
    stepId: "step_lookuporder",
    attempt: 1,
    offsetMs: 420,
    status: "ok",
    output: { customer: { email: "dana.hill@example.test", phone: "+1 555 010 4477" }, card: "4111 1111 1111 1111", total: 4999 },
  },
];

const RAW_VALUES = ["dana.hill@example.test", "sk-test-AAAABBBBCCCCDDDD1234", "+1 555 010 4477", "4111 1111 1111 1111"];

describe("trace routes", () => {
  let app: ReturnType<typeof buildServer>;
  let runs: InMemoryRunStore;
  let traces: InMemoryTraceStore;
  let agentCount = 0;

  beforeEach(() => {
    runs = new InMemoryRunStore();
    traces = new InMemoryTraceStore(runs);
    app = buildServer({ store: workspaces(), agents: new InMemoryAgentStore(), runs, traces, logger: false });
  });

  afterEach(async () => {
    await app.close();
  });

  async function startRun(workspaceId = ACME, token = tokens.editor, status: "queued" | "running" = "running") {
    const agent = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/agents`,
      headers: auth(token),
      payload: { slug: `refund-assistant-${++agentCount}`, name: "Refund assistant" },
    });
    const agentId = agent.json().agent.id as string;
    await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/agents/${agentId}/versions`,
      headers: auth(token),
      payload: { config },
    });
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      headers: auth(token),
      payload: { agentId, input: { orderNumber: "A-1001" } },
    });
    const runId = res.json().run.id as string;
    if (status === "running") await runs.transitionRun({ workspaceId, runId, to: "running", at: new Date() });
    return runId;
  }

  function append(runId: string, events: unknown[], token = tokens.editor, workspaceId = ACME) {
    return app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs/${runId}/trace-events`,
      headers: auth(token),
      payload: { events },
    });
  }

  it("stores redacted events and returns them", async () => {
    const runId = await startRun();
    const res = await append(runId, trace);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ appended: 4, replayed: 0, nextSequence: 4 });
    expect(body.events[0]).toMatchObject({
      input: { question: "Refund for order A-1001? Reply to [REDACTED:email]" },
      redactions: [{ path: "input.question", reason: "email" }],
    });
    expect(body.events[2].input).toEqual({ orderNumber: "A-1001", apiKey: "[REDACTED:secret]" });
    expect(body.events[3].redactions).toEqual([
      { path: "output.customer.email", reason: "email" },
      { path: "output.customer.phone", reason: "phone" },
      { path: "output.card", reason: "card_number" },
    ]);

    const stored = await traces.listTraceEvents(ACME, runId);
    expect(stored.map((e) => e.id)).toEqual([evt(0), evt(1), evt(2), evt(3)]);
    const text = JSON.stringify(stored) + res.body;
    for (const raw of RAW_VALUES) expect(text).not.toContain(raw);
  });

  it("appends in batches and skips events that were already stored", async () => {
    const runId = await startRun();
    expect((await append(runId, trace.slice(0, 2))).statusCode).toBe(201);

    // A retried batch overlapping the stored events.
    const res = await append(runId, trace.slice(1));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ appended: 2, replayed: 1, nextSequence: 4 });

    const replay = await append(runId, trace);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ appended: 0, replayed: 4, nextSequence: 4, events: [], approvals: [] });
    expect(await traces.listTraceEvents(ACME, runId)).toHaveLength(4);
  });

  it("accepts a batch in any order", async () => {
    const runId = await startRun();
    const res = await append(runId, [...trace].reverse());
    expect(res.statusCode).toBe(201);
    expect(res.json().events.map((e: { sequence: number }) => e.sequence)).toEqual([0, 1, 2, 3]);
  });

  it("rejects a stored sequence with different content and gaps in the sequence", async () => {
    const runId = await startRun();
    await append(runId, trace.slice(0, 2));

    const changed = await append(runId, [{ ...trace[1], offsetMs: 999 }]);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error).toMatchObject({ code: "trace_event_conflict", details: { nextSequence: 2 } });

    const gap = await append(runId, [trace[3]]);
    expect(gap.statusCode).toBe(409);
    expect(gap.json().error).toMatchObject({ code: "trace_sequence_gap", details: { nextSequence: 2 } });
  });

  it("rejects events that break the trace rules with the issues", async () => {
    const runId = await startRun();
    const res = await append(runId, [trace[0], { ...trace[2], sequence: 1, index: 3 }]);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: "invalid_trace",
      details: [{ path: "events.1.index", message: "expected step index 1, got 3" }],
    });
    expect(await traces.listTraceEvents(ACME, runId)).toEqual([]);
  });

  it("stores the events that fit and fails the run at the step that goes past the step budget", async () => {
    const runId = await startRun();
    const steps = [0, 1, 2, 3].flatMap((i) => [
      { ...trace[0], id: evt(i * 2), sequence: i * 2, stepId: `step_budget${i}`, index: i, offsetMs: i * 10 },
      { ...trace[1], id: evt(i * 2 + 1), sequence: i * 2 + 1, stepId: `step_budget${i}`, offsetMs: i * 10 + 5 },
    ]);
    const res = await append(runId, steps);
    expect(res.statusCode).toBe(409);
    const message = "Budget exceeded: step step_budget3 would be step 4, but the run allows 3 steps.";
    expect(res.json().error).toEqual({
      code: "budget_exceeded",
      message,
      details: {
        budget: config.budget,
        breach: { limit: "max_steps", sequence: 6, stepId: "step_budget3", allowed: 3, actual: 4, message },
        appended: 6,
        replayed: 0,
        nextSequence: 6,
        runStatus: "failed",
      },
    });
    expect((await traces.listTraceEvents(ACME, runId)).map((e) => e.sequence)).toEqual([0, 1, 2, 3, 4, 5]);
    const run = await runs.findRun(ACME, runId);
    expect(run).toMatchObject({ status: "failed", failureReason: message });
    expect(run?.finishedAt).toBeInstanceOf(Date);

    // The run reports why it stopped, and takes nothing more.
    const detail = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/runs/${runId}`, headers: auth(tokens.viewer) });
    expect(detail.json()).toMatchObject({ run: { status: "failed" }, lifecycle: { failureReason: message } });
    const again = await append(runId, steps);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("run_not_accepting_trace");
    expect(await traces.listTraceEvents(ACME, runId)).toHaveLength(6);
  });

  it("fails the run when an event comes after the duration budget", async () => {
    const runId = await startRun();
    expect((await append(runId, trace.slice(0, 2))).statusCode).toBe(201);
    const res = await append(runId, [trace[2], { ...trace[3], offsetMs: 60_001 }]);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({
      breach: { limit: "max_duration_ms", sequence: 3, allowed: 60_000, actual: 60_001 },
      appended: 1,
      nextSequence: 3,
    });
    expect(await runs.findRun(ACME, runId)).toMatchObject({
      status: "failed",
      failureReason: "Budget exceeded: event 3 (step step_lookuporder) came 60001 ms into the run, past the 60000 ms limit.",
    });
    // The lookup stays open in the trace: it never finished inside the budget.
    const view = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/runs/${runId}/trace`, headers: auth(tokens.viewer) });
    expect(view.json().waterfall.summary).toMatchObject({ steps: 2, runningSteps: 1, events: 3 });
  });

  it("allows the configured retries and fails the run on one more", async () => {
    const runId = await startRun();
    const attempt = (n: number, base: number) => [
      { ...trace[2], id: evt(base), sequence: base, attempt: n, offsetMs: 200 + n * 100 },
      {
        id: evt(base + 1),
        sequence: base + 1,
        type: "step_finished",
        stepId: "step_lookuporder",
        attempt: n,
        offsetMs: 250 + n * 100,
        status: "error",
        error: "upstream timeout",
      },
    ];
    expect((await append(runId, [...trace.slice(0, 2), ...attempt(1, 2), ...attempt(2, 4)])).statusCode).toBe(201);
    expect((await runs.findRun(ACME, runId))?.status).toBe("running");

    const res = await append(runId, attempt(3, 6));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({
      breach: { limit: "max_retries", sequence: 6, stepId: "step_lookuporder", allowed: 1, actual: 2 },
      appended: 0,
      nextSequence: 6,
    });
    expect(await runs.findRun(ACME, runId)).toMatchObject({
      status: "failed",
      failureReason: "Budget exceeded: step step_lookuporder started retry 2, but the run allows 1 retry per step.",
    });
  });

  it("still refuses a structurally broken batch without touching the run", async () => {
    const runId = await startRun();
    const res = await append(runId, [trace[0], { ...trace[0], id: evt(1), sequence: 1, offsetMs: 70_000 }]);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("invalid_trace");
    expect((await runs.findRun(ACME, runId))?.status).toBe("running");
    expect(await traces.listTraceEvents(ACME, runId)).toEqual([]);
  });

  it("only takes new events while the run is running or paused", async () => {
    const queued = await startRun(ACME, tokens.editor, "queued");
    const res = await append(queued, trace.slice(0, 1));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("run_not_accepting_trace");

    const runId = await startRun();
    await append(runId, trace.slice(0, 2));
    await runs.transitionRun({ workspaceId: ACME, runId, to: "succeeded", at: new Date() });
    expect((await append(runId, trace.slice(2))).json().error.code).toBe("run_not_accepting_trace");
    // Retrying an already stored batch still succeeds after the run ended.
    expect((await append(runId, trace.slice(0, 2))).statusCode).toBe(200);
  });

  it("validates the request body before storing anything", async () => {
    const runId = await startRun();
    const cases: unknown[][] = [
      [],
      [{ ...trace[0], prompt: "raw prompt" }],
      [{ ...trace[2], tool: undefined }],
      [{ ...trace[0], input: { blob: "x".repeat(17_000) } }],
      Array.from({ length: MAX_TRACE_BATCH + 1 }, (_, i) => ({ ...trace[0], sequence: i })),
    ];
    for (const events of cases) {
      const res = await append(runId, events);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("validation_failed");
    }
    expect(await traces.listTraceEvents(ACME, runId)).toEqual([]);
  });

  it("needs the editor role and hides other workspaces' runs", async () => {
    const runId = await startRun();
    expect((await append(runId, trace, tokens.viewer)).statusCode).toBe(403);
    expect((await append(runId, trace, tokens.globex, GLOBEX)).json().error.code).toBe("run_not_found");
    expect((await append(runId, trace, tokens.globex)).statusCode).toBe(404);
    expect((await append("run_missing00", trace)).json().error.code).toBe("run_not_found");
    expect((await append("not-a-run", trace)).statusCode).toBe(404);
    expect((await append(runId, trace, "alk_nope")).statusCode).toBe(401);
    expect(await traces.listTraceEvents(ACME, runId)).toEqual([]);
  });

  it("scopes the store by workspace", async () => {
    const runId = await startRun();
    await append(runId, trace);
    expect(await traces.listTraceEvents(GLOBEX, runId)).toEqual([]);
    await expect(traces.appendTraceEvents({ workspaceId: GLOBEX, runId, events: [] })).rejects.toBeInstanceOf(RunNotFoundError);
  });
  function read(runId: string, path: "trace" | "trace-events" | "", token = tokens.viewer, workspaceId = ACME, query = "") {
    return app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/runs/${runId}${path === "" ? "" : `/${path}`}${query}`,
      headers: auth(token),
    });
  }

  it("lists stored events in pages for viewers", async () => {
    const runId = await startRun();
    await append(runId, trace);

    const first = await read(runId, "trace-events", tokens.viewer, ACME, "?limit=3");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ total: 4, nextAfter: 2 });
    expect(first.json().events.map((e: { sequence: number }) => e.sequence)).toEqual([0, 1, 2]);

    const second = await read(runId, "trace-events", tokens.viewer, ACME, "?after=2&limit=3");
    expect(second.json()).toMatchObject({ total: 4, nextAfter: null });
    expect(second.json().events.map((e: { id: string }) => e.id)).toEqual([evt(3)]);

    const past = await read(runId, "trace-events", tokens.viewer, ACME, "?after=9");
    expect(past.json()).toEqual({ events: [], total: 4, nextAfter: null });

    const all = await read(runId, "trace-events");
    expect(all.json().events).toEqual(await traces.listTraceEvents(ACME, runId));
    for (const raw of RAW_VALUES) expect(all.body).not.toContain(raw);

    for (const query of ["?limit=0", `?limit=${MAX_TRACE_PAGE + 1}`, "?after=-1", "?after=x", "?cursor=abc"]) {
      const bad = await read(runId, "trace-events", tokens.viewer, ACME, query);
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe("validation_failed");
    }
  });

  it("returns a waterfall with attempts, redacted payloads and a summary", async () => {
    const runId = await startRun();
    await append(runId, trace);

    const res = await read(runId, "trace");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run).toMatchObject({ id: runId, status: "running", timingSource: "fixture" });
    expect(body.run.steps).toEqual([
      { id: "step_planreply", index: 0, kind: "model", name: "Plan reply", status: "ok", startOffsetMs: 0, durationMs: 180, attempt: 1 },
      { id: "step_lookuporder", index: 1, kind: "tool", name: "Look up order", status: "ok", startOffsetMs: 180, durationMs: 240, attempt: 1 },
    ]);
    expect(body.waterfall.timingSource).toBe("fixture");
    expect(body.waterfall.summary).toEqual({
      steps: 2,
      attempts: 2,
      failedAttempts: 0,
      retriedSteps: 0,
      runningSteps: 0,
      redactions: 5,
      lastOffsetMs: 420,
      events: 4,
    });
    const lookup = body.waterfall.steps[1];
    expect(lookup).toMatchObject({ tool: "lookup_order", endOffsetMs: 420 });
    expect(lookup.attempts[0]).toMatchObject({
      attempt: 1,
      status: "ok",
      startedSequence: 2,
      finishedSequence: 3,
      input: { orderNumber: "A-1001", apiKey: "[REDACTED:secret]" },
      redactions: [
        { path: "input.apiKey", reason: "secret" },
        { path: "output.customer.email", reason: "email" },
        { path: "output.customer.phone", reason: "phone" },
        { path: "output.card", reason: "card_number" },
      ],
    });
    for (const raw of RAW_VALUES) expect(res.body).not.toContain(raw);
    expect(body).not.toHaveProperty("input");
  });

  it("shows a step that is still running in the waterfall but not in run steps", async () => {
    const runId = await startRun();
    await append(runId, trace.slice(0, 3));

    const body = (await read(runId, "trace")).json();
    expect(body.run.steps.map((step: { id: string }) => step.id)).toEqual(["step_planreply"]);
    expect(body.waterfall.steps[1]).toMatchObject({ status: "running", endOffsetMs: null, durationMs: null });
    expect(body.waterfall.summary).toMatchObject({ runningSteps: 1, lastOffsetMs: 180 });
  });

  it("fills run detail steps from the trace, also after the run ends", async () => {
    const runId = await startRun();
    expect((await read(runId, "")).json().run.steps).toEqual([]);
    await append(runId, trace);
    await runs.transitionRun({ workspaceId: ACME, runId, to: "succeeded", at: new Date() });

    const detail = (await read(runId, "")).json();
    expect(detail.run.status).toBe("succeeded");
    expect(detail.run.steps.map((step: { id: string }) => step.id)).toEqual(["step_planreply", "step_lookuporder"]);
    expect(detail.input).toEqual({ orderNumber: "A-1001" });
    // The list stays cheap: it does not read traces.
    const list = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/runs`, headers: auth(tokens.viewer) });
    expect(list.json().runs[0].run.steps).toEqual([]);
  });

  it("an empty trace gives an empty waterfall", async () => {
    const runId = await startRun(ACME, tokens.editor, "queued");
    const body = (await read(runId, "trace")).json();
    expect(body.run.steps).toEqual([]);
    expect(body.waterfall.steps).toEqual([]);
    expect(body.waterfall.summary.events).toBe(0);
  });

  it("hides other workspaces' traces from readers", async () => {
    const runId = await startRun();
    await append(runId, trace);
    for (const path of ["trace", "trace-events"] as const) {
      expect((await read(runId, path, tokens.globex, GLOBEX)).json().error.code).toBe("run_not_found");
      expect((await read(runId, path, tokens.globex)).json().error.code).toBe("workspace_not_found");
      expect((await read("run_missing00", path)).statusCode).toBe(404);
      expect((await read("not-a-run", path)).statusCode).toBe(404);
      expect((await read(runId, path, "alk_nope")).statusCode).toBe(401);
    }
  });
});
