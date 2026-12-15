import type { AgentVersionConfig, TraceEventInput } from "@agentledger/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { buildServer } from "../src/server.js";
import { InMemoryAgentStore, InMemoryRunStore, InMemoryTraceStore, InMemoryWorkspaceStore } from "../src/store/memory.js";
import { loadTraceFixture, readTraceFixture } from "../src/traces/fixture.js";

const ACME = "ws_acmesupport";
const GLOBEX = "ws_globexops";

const tokens = {
  editor: "alk_editor00000000000000000000000000000000000000000",
  reviewer: "alk_reviewer000000000000000000000000000000000000000",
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
    .addUser({ id: "usr_rina", email: "rina@example.test", displayName: "Rina" })
    .addUser({ id: "usr_vic", email: "vic@example.test", displayName: "Vic" })
    .addUser({ id: "usr_gus", email: "gus@example.test", displayName: "Gus" })
    .addMembership(ACME, "usr_eli", "editor")
    .addMembership(ACME, "usr_rina", "reviewer")
    .addMembership(ACME, "usr_vic", "viewer")
    .addMembership(GLOBEX, "usr_gus", "admin")
    .addToken(hashToken(tokens.editor), "usr_eli")
    .addToken(hashToken(tokens.reviewer), "usr_rina")
    .addToken(hashToken(tokens.viewer), "usr_vic")
    .addToken(hashToken(tokens.globex), "usr_gus");
}

const config: AgentVersionConfig = {
  model: { provider: "fixture", name: "support-replay", temperature: 0, maxOutputTokens: 1024 },
  instructions: "Request refunds with issue_refund and wait for approval.",
  tools: [{ name: "issue_refund", description: "Refund a fictional order.", sensitive: true }],
  budget: { maxSteps: 3, maxDurationMs: 60_000, maxRetries: 1 },
};

const evt = (sequence: number) => `evt_${String(sequence).padStart(6, "0")}`;

/** A model step, then a sensitive mock refund that waits for a reviewer. */
const pausedTrace: TraceEventInput[] = [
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
    input: { question: "Refund order A-2051?" },
  },
  { id: evt(1), sequence: 1, type: "step_finished", stepId: "step_planreply", attempt: 1, offsetMs: 150, status: "ok", output: { plan: "refund" } },
  {
    id: evt(2),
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
    id: evt(3),
    sequence: 3,
    type: "step_finished",
    stepId: "step_issuerefund",
    attempt: 1,
    offsetMs: 400,
    status: "pending_approval",
    output: { amountMinor: 12000, notify: "lena.ortiz@example.test" },
  },
];

/** What the run does once the refund is approved. */
const afterApproval: TraceEventInput[] = [
  {
    id: evt(4),
    sequence: 4,
    type: "step_started",
    stepId: "step_sendreply",
    attempt: 1,
    offsetMs: 5_000,
    index: 2,
    kind: "model",
    name: "Send reply",
    input: { refunded: true },
  },
  { id: evt(5), sequence: 5, type: "step_finished", stepId: "step_sendreply", attempt: 1, offsetMs: 5_200, status: "ok", output: { reply: "Done." } },
];

describe("approval requests", () => {
  let app: ReturnType<typeof buildServer>;
  let runs: InMemoryRunStore;
  let traces: InMemoryTraceStore;
  let agentCount = 0;
  const startedAt = new Date("2026-02-01T10:00:00.000Z");

  beforeEach(() => {
    runs = new InMemoryRunStore();
    traces = new InMemoryTraceStore(runs);
    app = buildServer({ store: workspaces(), agents: new InMemoryAgentStore(), runs, traces, approvals: runs, logger: false });
  });

  afterEach(async () => {
    await app.close();
  });

  async function startRun(workspaceId = ACME, token = tokens.editor) {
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
      payload: { agentId, input: { orderNumber: "A-2051" } },
    });
    const runId = res.json().run.id as string;
    await runs.transitionRun({ workspaceId, runId, to: "running", at: startedAt });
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

  function decide(approvalId: string, payload: unknown, token = tokens.reviewer, workspaceId = ACME) {
    return app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/approvals/${approvalId}/decision`,
      headers: auth(token),
      payload: payload as Record<string, unknown>,
    });
  }

  async function pausedRun() {
    const runId = await startRun();
    const res = await append(runId, pausedTrace);
    expect(res.statusCode).toBe(201);
    const approvalId = res.json().approvals[0].id as string;
    return { runId, approvalId };
  }

  it("opens a request and pauses the run when a step waits for approval", async () => {
    const runId = await startRun();
    const res = await append(runId, pausedTrace);
    expect(res.statusCode).toBe(201);
    const [approval] = res.json().approvals;
    expect(approval).toMatchObject({
      contractVersion: 1,
      runId,
      status: "pending",
      step: { id: "step_issuerefund", attempt: 1, name: "Issue refund", kind: "tool", tool: "issue_refund", eventSequence: 3 },
      // The request is the redacted step output.
      request: { amountMinor: 12000, notify: "[REDACTED:email]" },
      requestedAt: "2026-02-01T10:00:00.400Z",
      decision: null,
    });
    expect(approval.id).toMatch(/^apr_[a-z0-9]{16}$/);
    expect((await runs.findRun(ACME, runId))?.status).toBe("paused");
    expect(JSON.stringify(await runs.listApprovals(ACME, { limit: 10 }))).not.toContain("lena.ortiz");
  });

  it("takes no new events while paused, but still accepts retried batches", async () => {
    const { runId } = await pausedRun();
    const more = await append(runId, afterApproval);
    expect(more.statusCode).toBe(409);
    expect(more.json().error.code).toBe("run_awaiting_approval");

    const retry = await append(runId, pausedTrace);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ appended: 0, replayed: 4, approvals: [] });
    expect(await runs.listApprovals(ACME, { runId, limit: 10 })).toHaveLength(1);
    expect(await traces.listTraceEvents(ACME, runId)).toHaveLength(4);
  });

  it("refuses events after a waiting step in the same batch and stores nothing", async () => {
    const runId = await startRun();
    const res = await append(runId, [...pausedTrace, ...afterApproval]);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "run_awaiting_approval",
      message: "Event 4 follows step step_issuerefund, which is waiting for approval.",
    });
    expect(await traces.listTraceEvents(ACME, runId)).toEqual([]);
    expect(await runs.listApprovals(ACME, { limit: 10 })).toEqual([]);
    expect((await runs.findRun(ACME, runId))?.status).toBe("running");
  });

  it("lists requests for any member and hides them from other workspaces", async () => {
    const { runId, approvalId } = await pausedRun();
    const list = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${ACME}/approvals?status=pending`,
      headers: auth(tokens.viewer),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().approvals.map((a: { id: string }) => a.id)).toEqual([approvalId]);

    const byRun = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/approvals?runId=${runId}`, headers: auth(tokens.viewer) });
    expect(byRun.json().approvals).toHaveLength(1);
    const approved = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/approvals?status=approved`, headers: auth(tokens.viewer) });
    expect(approved.json().approvals).toEqual([]);

    const detail = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/approvals/${approvalId}`, headers: auth(tokens.viewer) });
    expect(detail.json().approval.id).toBe(approvalId);

    for (const [workspaceId, id] of [
      [GLOBEX, approvalId],
      [ACME, "apr_missing000000"],
      [ACME, "not-an-approval"],
    ] as const) {
      const res = await app.inject({ method: "GET", url: `/v1/workspaces/${workspaceId}/approvals/${id}`, headers: auth(tokens.globex) });
      expect(res.statusCode).toBe(404);
    }
    const foreign = await app.inject({ method: "GET", url: `/v1/workspaces/${GLOBEX}/approvals`, headers: auth(tokens.globex) });
    expect(foreign.json().approvals).toEqual([]);
    expect(await runs.findApproval(GLOBEX, approvalId)).toBeNull();

    const badQuery = await app.inject({ method: "GET", url: `/v1/workspaces/${ACME}/approvals?status=maybe`, headers: auth(tokens.viewer) });
    expect(badQuery.statusCode).toBe(400);
  });

  it("resumes the run on approval, and a decision is final", async () => {
    const { runId, approvalId } = await pausedRun();
    const res = await decide(approvalId, { decision: "approve", note: "Within policy." });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval).toMatchObject({
      status: "approved",
      decision: { decidedById: "usr_rina", note: "Within policy." },
    });
    expect(res.json().run.status).toBe("running");

    expect((await append(runId, afterApproval)).statusCode).toBe(201);
    const again = await decide(approvalId, { decision: "reject", note: "Changed my mind." });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({ code: "approval_not_pending", details: { status: "approved" } });
    expect((await runs.findRun(ACME, runId))?.status).toBe("running");
  });

  it("fails the run on rejection, with the step and a redacted note", async () => {
    const { runId, approvalId } = await pausedRun();
    const missingNote = await decide(approvalId, { decision: "reject" });
    expect(missingNote.statusCode).toBe(400);
    expect(missingNote.json().error.details).toEqual([{ path: "note", message: "a rejection must say why" }]);

    const res = await decide(approvalId, { decision: "reject", note: "Over the limit; ask lena.ortiz@example.test first." });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval).toMatchObject({
      status: "rejected",
      decision: { note: "Over the limit; ask [REDACTED:email] first." },
    });
    expect(res.json().run.status).toBe("failed");
    expect(res.json().lifecycle.failureReason).toBe(
      'A reviewer rejected step "Issue refund": Over the limit; ask [REDACTED:email] first.',
    );
    expect((await append(runId, afterApproval)).json().error.code).toBe("run_not_accepting_trace");
  });

  it("only lets reviewers who did not start the run decide", async () => {
    const { runId, approvalId } = await pausedRun();
    const self = await decide(approvalId, { decision: "approve" }, tokens.editor);
    expect(self.statusCode).toBe(403);
    expect(self.json().error.code).toBe("self_approval");
    expect((await decide(approvalId, { decision: "approve" }, tokens.viewer)).json().error.code).toBe("forbidden");
    expect((await decide(approvalId, { decision: "approve" }, tokens.globex, GLOBEX)).statusCode).toBe(404);
    expect((await decide(approvalId, { decision: "approve" }, "alk_nope")).statusCode).toBe(401);
    expect((await decide(approvalId, { decision: "maybe" })).statusCode).toBe(400);
    expect((await decide(approvalId, { decision: "approve", extra: true })).statusCode).toBe(400);

    expect((await runs.findApproval(ACME, approvalId))?.status).toBe("pending");
    expect((await runs.findRun(ACME, runId))?.status).toBe("paused");
  });

  it("closes open requests when the run is cancelled", async () => {
    const { runId, approvalId } = await pausedRun();
    const cancel = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ACME}/runs/${runId}/cancel`,
      headers: auth(tokens.editor),
    });
    expect(cancel.json().run.status).toBe("cancelled");
    const approval = await runs.findApproval(ACME, approvalId);
    expect(approval).toMatchObject({ status: "cancelled", decidedById: null, note: null });
    expect(approval?.decidedAt).not.toBeNull();
    expect((await decide(approvalId, { decision: "approve" })).json().error).toMatchObject({
      code: "approval_not_pending",
      details: { status: "cancelled" },
    });
  });

  it("pauses a replayed fixture at its approval gate, once", async () => {
    const runId = await startRun();
    const fixture = readTraceFixture("refund-over-limit");
    const fixtureRuns = new InMemoryRunStore();
    const fixtureTraces = new InMemoryTraceStore(fixtureRuns);
    const version = { id: "agv_fixture0001", workspaceId: ACME, agentId: "agt_fixture0001", version: 1 };
    await fixtureRuns.createRun({
      id: runId,
      version,
      timingSource: "fixture",
      budget: fixture.budget,
      input: fixture.input,
      createdById: "usr_eli",
      createdAt: startedAt,
    });
    const stores = { runs: fixtureRuns, traces: fixtureTraces };
    const first = await loadTraceFixture(stores, { workspaceId: ACME, runId, fixture, startedAt });
    expect(first.run.status).toBe("paused");
    const [approval] = await fixtureRuns.listApprovals(ACME, { limit: 10 });
    expect(approval).toMatchObject({ stepId: "step_approvalgate", stepKind: "decision", tool: null, status: "pending" });

    const second = await loadTraceFixture(stores, { workspaceId: ACME, runId, fixture, startedAt });
    expect(second).toMatchObject({ appended: 0, replayed: fixture.events.length });
    expect(second.run.status).toBe("paused");
    expect(await fixtureRuns.listApprovals(ACME, { limit: 10 })).toHaveLength(1);
  });
});
