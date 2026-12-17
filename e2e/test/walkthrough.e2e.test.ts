import { beforeAll, describe, expect, inject, it } from "vitest";
import { apiClient, page, type Json } from "../src/client.js";

/**
 * One reviewer's walkthrough of the running product, in order: access rules,
 * publishing agent versions, a run's lifecycle, a redacted fixture trace,
 * evaluating two agent versions and comparing them, deciding approval
 * requests, then the same answers in the web app. Every step goes over HTTP
 * to the built API and `next start`, backed by PostgreSQL. Each run creates
 * its own agent and evaluations, so the suite can be rerun against the same
 * database.
 */

const WS = "ws_acmesupport";
const MISSING_WS = "ws_doesnotexist00";
const SEEDED_AGENT = "agt_acmerefunds";
const SEEDED_RUN = "run_acmerefund8steps";

/** Lowercase letters and digits only, so it fits slugs and IDs. */
const stamp = Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);

const config = (instructions: string) => ({
  model: { provider: "fixture", name: "e2e-replay", temperature: 0, maxOutputTokens: 256 },
  instructions,
  tools: [{ name: "lookup_order", description: "Read a fictional order.", sensitive: false }],
  budget: { maxSteps: 4, maxDurationMs: 10_000, maxRetries: 1 },
});

describe("AgentLedger end to end", () => {
  const api = apiClient(inject("apiUrl"));
  const webUrl = inject("webUrl");
  const tokens = inject("tokens");
  const ws = `/v1/workspaces/${WS}`;

  /** Filled in by earlier steps, read by later ones. */
  const state: {
    agentId?: string;
    runId?: string;
    suiteId?: string;
    evaluations: Record<"v1" | "v1Again" | "v2", Json>;
    approvals: Json[];
  } = { evaluations: {} as Record<"v1" | "v1Again" | "v2", Json>, approvals: [] };

  beforeAll(async () => {
    const health = await api.get("/health", null);
    expect(health.body).toEqual({ status: "ok" });
  });

  it("1. asks for a token and keeps other tenants out", async () => {
    const anonymous = await api.get(ws, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("unauthorized");

    // Globex's admin sees Acme exactly like a workspace that does not exist.
    const intruder = await api.get(`${ws}/runs`, tokens.globexAdmin);
    const missing = await api.get(`/v1/workspaces/${MISSING_WS}/runs`, tokens.globexAdmin);
    expect(intruder.status).toBe(404);
    expect(intruder.text).toBe(missing.text);
    expect(intruder.body.error.code).toBe("workspace_not_found");

    // Roles: only admins see the members.
    expect((await api.get(`${ws}/members`, tokens.reviewer)).status).toBe(403);
    const members = await api.get(`${ws}/members`, tokens.admin);
    expect(members.status).toBe(200);
    expect(members.body.members.map((m: Json) => m.role).sort()).toEqual(["admin", "editor", "reviewer"]);

    const mine = await api.get("/v1/workspaces", tokens.reviewer);
    expect(mine.body.workspaces.map((w: Json) => [w.workspace?.id ?? w.id, w.role]).sort()).toEqual([
      ["ws_acmesupport", "reviewer"],
      ["ws_globexops", "viewer"],
    ]);
  });

  it("2. publishes immutable agent versions", async () => {
    expect((await api.post(`${ws}/agents`, tokens.reviewer, { slug: `e2e-${stamp}`, name: "E2E" })).status).toBe(403);

    const created = await api.post(`${ws}/agents`, tokens.editor, { slug: `e2e-${stamp}`, name: "E2E agent" });
    expect(created.status).toBe(201);
    const agentId = created.body.agent.id as string;
    state.agentId = agentId;
    const again = await api.post(`${ws}/agents`, tokens.editor, { slug: `e2e-${stamp}`, name: "E2E agent" });
    expect(again.body.error.code).toBe("agent_slug_taken");

    const versions = `${ws}/agents/${agentId}/versions`;
    const v1 = await api.post(versions, tokens.editor, { config: config("Look up the order."), expectedLatestVersion: null });
    expect(v1.status).toBe(201);
    expect(v1.body.version.version).toBe(1);
    expect(v1.body.version.configHash).toMatch(/^[0-9a-f]{64}$/);

    // The same config, with its keys in another order, is the same version.
    const { model, instructions, tools, budget } = config("Look up the order.");
    const same = await api.post(versions, tokens.editor, { config: { budget, tools, instructions, model } });
    expect(same.status).toBe(409);
    expect(same.body.error.code).toBe("version_unchanged");

    const v2 = await api.post(versions, tokens.editor, { config: config("Look up the order, then answer."), expectedLatestVersion: 1 });
    expect(v2.status).toBe(201);
    expect(v2.body.version.version).toBe(2);
    const stale = await api.post(versions, tokens.editor, { config: config("Something else."), expectedLatestVersion: 1 });
    expect(stale.body.error.code).toBe("version_conflict");

    const removed = await api.delete(`${versions}/1`, tokens.admin);
    expect(removed.status).toBe(405);
    expect(removed.body.error.code).toBe("version_immutable");
    const stored = await api.get(`${versions}/1`, tokens.reviewer);
    expect(stored.body.version.config.instructions).toBe("Look up the order.");
    expect(stored.body.version.configHash).toBe(v1.body.version.configHash);
  });

  it("3. queues, lists and cancels a run", async () => {
    const agentId = state.agentId!;
    const created = await api.post(`${ws}/runs`, tokens.editor, { agentId, input: { orderNumber: "A-1001" } });
    expect(created.status).toBe(201);
    const run = created.body.run;
    expect(run.status).toBe("queued");
    expect(run.agent).toEqual({ definitionId: agentId, versionId: expect.any(String), version: 2 });
    state.runId = run.id;

    const listed = await api.get(`${ws}/runs?agentId=${agentId}`, tokens.reviewer);
    expect(listed.body.runs.map((r: Json) => r.run.id)).toEqual([run.id]);

    const cancelled = await api.post(`${ws}/runs/${run.id}/cancel`, tokens.editor);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.run.status).toBe("cancelled");

    const late = await api.post(`${ws}/runs/${run.id}/trace-events`, tokens.editor, {
      events: [
        {
          id: `evt_${stamp}`,
          sequence: 0,
          type: "step_started",
          stepId: "step_e2elookup",
          attempt: 1,
          offsetMs: 0,
          index: 0,
          kind: "tool",
          name: "Look up order",
          tool: "lookup_order",
          input: { orderNumber: "A-1001" },
        },
      ],
    });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("run_not_accepting_trace");
    expect((await api.post(`${ws}/runs/${run.id}/cancel`, tokens.editor)).body.error.code).toBe("invalid_run_transition");
  });

  it("4. shows the seeded eight-step trace redacted", async () => {
    const trace = await api.get(`${ws}/runs/${SEEDED_RUN}/trace`, tokens.reviewer);
    expect(trace.status).toBe(200);
    expect(trace.body.run.status).toBe("succeeded");
    expect(trace.body.run.timingSource).toBe("fixture");
    expect(trace.body.waterfall.timingSource).toBe("fixture");
    expect(trace.body.waterfall.steps).toHaveLength(8);
    expect(trace.body.waterfall.steps.some((step: Json) => step.attempts.length > 1)).toBe(true);

    const events = await api.get(`${ws}/runs/${SEEDED_RUN}/trace-events?limit=500`, tokens.reviewer);
    expect(events.body.events).toHaveLength(18);
    expect(events.body.events.map((event: Json) => event.sequence)).toEqual([...Array(18).keys()]);
    // Planted fictional personal data never comes back from the stored trace.
    for (const raw of ["noor.patel@example.test", "5555 5555 5555 4444", "+44 20 7946 0958"]) {
      expect(trace.text).not.toContain(raw);
      expect(events.text).not.toContain(raw);
    }
    expect(events.text).toContain("[REDACTED:email]");
  });

  it("5. evaluates two agent versions and repeats the same results", async () => {
    const suites = await api.get(`${ws}/evaluation-suites`, tokens.reviewer);
    const suite = suites.body.suites.find((s: Json) => s.slug === "support-desk");
    expect(suite).toBeDefined();
    state.suiteId = suite.id;

    const evaluate = async (agentVersion: number) => {
      const res = await api.post(`${ws}/evaluation-runs`, tokens.editor, {
        suiteId: suite.id,
        suiteVersion: 1,
        agentId: SEEDED_AGENT,
        agentVersion,
        mode: "fixture",
      });
      expect(res.status).toBe(201);
      expect(res.body.evaluationRun.status).toBe("completed");
      return res.body;
    };
    expect(
      (await api.post(`${ws}/evaluation-runs`, tokens.reviewer, {
        suiteId: suite.id,
        suiteVersion: 1,
        agentId: SEEDED_AGENT,
        agentVersion: 1,
        mode: "fixture",
      })).status,
    ).toBe(403);

    state.evaluations.v1 = await evaluate(1);
    state.evaluations.v2 = await evaluate(2);
    state.evaluations.v1Again = await evaluate(1);

    const { v1, v1Again, v2 } = state.evaluations;
    expect(v1.evaluationRun.casesTotal).toBe(20);
    expect(v1.evaluationRun.counts).toEqual({ passed: 20, failed: 0, errored: 0 });
    expect(v2.evaluationRun.counts).toEqual({ passed: 14, failed: 0, errored: 6 });

    // Fixture evaluations are deterministic: same outcomes, new judged runs.
    const outcomes = (evaluation: Json) => evaluation.results.map((r: Json) => [r.caseKey, r.outcome, r.summary]);
    expect(outcomes(v1Again)).toEqual(outcomes(v1));
    const runIds = (evaluation: Json) => evaluation.results.map((r: Json) => r.runId);
    expect(new Set([...runIds(v1), ...runIds(v1Again)]).size).toBe(40);

    const stored = await api.get(`${ws}/evaluation-runs/${v2.evaluationRun.id}`, tokens.reviewer);
    expect(stored.body.evaluationRun.counts).toEqual(v2.evaluationRun.counts);
    expect(outcomes(stored.body)).toEqual(outcomes(v2));
  });

  it("6. compares the versions and names the regressions", async () => {
    const { v1, v1Again, v2 } = state.evaluations;
    const compare = (baseline: Json, candidate: Json) =>
      api.get(
        `${ws}/evaluation-comparisons?baseline=${baseline.evaluationRun.id}&candidate=${candidate.evaluationRun.id}`,
        tokens.reviewer,
      );

    const regression = await compare(v1, v2);
    expect(regression.status).toBe(200);
    expect(regression.body.verdict).toBe("regressed");
    expect(regression.body.summary.regressed).toBe(6);
    const regressed = regression.body.cases.filter((c: Json) => c.change === "regressed").map((c: Json) => c.caseKey);
    const errored = v2.results.filter((r: Json) => r.outcome === "error").map((r: Json) => r.caseKey);
    expect(regressed.sort()).toEqual(errored.sort());

    const unchanged = await compare(v1, v1Again);
    expect(unchanged.body.verdict).toBe("no_regressions");
    expect(unchanged.body.summary.regressed).toBe(0);
  });

  it("7. pauses sensitive steps for a reviewer who did not start the run", async () => {
    // The judged runs of this walkthrough's v1 evaluations that stopped at an approval gate.
    const judged = [...state.evaluations.v1.results, ...state.evaluations.v1Again.results].map((r: Json) => r.runId);
    for (const runId of judged) {
      const list = await api.get(`${ws}/approvals?status=pending&runId=${runId}`, tokens.reviewer);
      state.approvals.push(...list.body.approvals);
    }
    expect(state.approvals.length).toBeGreaterThanOrEqual(2);
    const [first, second] = state.approvals;

    // Elias started the evaluation, so its runs are his: he cannot decide on them.
    const self = await api.post(`${ws}/approvals/${first.id}/decision`, tokens.editor, { decision: "approve" });
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe("self_approval");

    const approved = await api.post(`${ws}/approvals/${first.id}/decision`, tokens.reviewer, {
      decision: "approve",
      note: "Checked with ops@example.test",
    });
    expect(approved.status).toBe(200);
    expect(approved.body.approval.status).toBe("approved");
    expect(approved.body.approval.decision.note).toBe("Checked with [REDACTED:email]");
    expect(approved.body.run.status).toBe("running");
    const twice = await api.post(`${ws}/approvals/${first.id}/decision`, tokens.reviewer, { decision: "reject", note: "Too late" });
    expect(twice.body.error.code).toBe("approval_not_pending");

    const noNote = await api.post(`${ws}/approvals/${second.id}/decision`, tokens.reviewer, { decision: "reject" });
    expect(noNote.status).toBe(400);
    const rejected = await api.post(`${ws}/approvals/${second.id}/decision`, tokens.reviewer, {
      decision: "reject",
      note: "Over the refund limit.",
    });
    expect(rejected.body.approval.status).toBe("rejected");
    expect(rejected.body.run.status).toBe("failed");
  });

  it("8. shows the same answers in the web app", async () => {
    const runs = await page(webUrl, `/workspaces/${WS}/runs?agent=${state.agentId}`);
    expect(runs.status).toBe(200);
    expect(runs.html).toContain(state.runId!);
    expect(runs.html).toContain("cancelled");

    const trace = await page(webUrl, `/workspaces/${WS}/runs/${SEEDED_RUN}`);
    expect(trace.status).toBe(200);
    expect(trace.html).toContain("[REDACTED:email]");
    expect(trace.html).not.toContain("noor.patel@example.test");

    const { v1, v2 } = state.evaluations;
    const comparison = await page(
      webUrl,
      `/workspaces/${WS}/evaluations/compare?baseline=${v1.evaluationRun.id}&candidate=${v2.evaluationRun.id}`,
    );
    expect(comparison.status).toBe(200);
    for (const caseKey of v2.results.filter((r: Json) => r.outcome === "error").map((r: Json) => r.caseKey)) {
      expect(comparison.html).toContain(caseKey);
    }

    const approval = await page(webUrl, `/workspaces/${WS}/approvals/${state.approvals[0].id}`);
    expect(approval.status).toBe(200);
    expect(approval.html).toContain("Checked with [REDACTED:email]");

    // The web token never reaches the browser.
    for (const html of [runs.html, trace.html, comparison.html, approval.html]) {
      expect(html).not.toContain(tokens.reviewer);
    }

    const foreign = await page(webUrl, `/workspaces/ws_globexops/runs/${SEEDED_RUN}`);
    expect(foreign.html).not.toContain("[REDACTED:email]");
  });
});
