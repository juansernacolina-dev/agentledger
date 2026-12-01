import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AgentRunSchema,
  buildTraceWaterfall,
  parseTraceFixture,
  RUN_CONTRACT_VERSION,
  toRunSteps,
  type TraceEvent,
} from "../src/index.js";

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/traces/refund-eight-steps.json");

function fixtureEvents(): TraceEvent[] {
  const result = parseTraceFixture(JSON.parse(readFileSync(fixturePath, "utf8")));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.fixture.events;
}

describe("buildTraceWaterfall", () => {
  it("folds the eight-step fixture into steps with timings and attempts", () => {
    const { steps, summary } = buildTraceWaterfall(fixtureEvents());

    expect(steps.map((step) => [step.index, step.id, step.status, step.startOffsetMs, step.durationMs])).toEqual([
      [0, "step_classify", "ok", 0, 640],
      [1, "step_lookuporder", "ok", 640, 620],
      [2, "step_searchpolicy", "ok", 1260, 420],
      [3, "step_checkeligibility", "ok", 1680, 730],
      [4, "step_approvalgate", "ok", 2410, 5],
      [5, "step_issuerefund", "ok", 2415, 475],
      [6, "step_draftreply", "ok", 2890, 2280],
      [7, "step_auditsummary", "ok", 5170, 460],
    ]);
    expect(summary).toEqual({
      steps: 8,
      attempts: 9,
      failedAttempts: 1,
      retriedSteps: 1,
      runningSteps: 0,
      redactions: summary.redactions,
      lastOffsetMs: 5630,
      events: 18,
    });
    expect(summary.redactions).toBeGreaterThan(0);
  });

  it("keeps each attempt of a retried step, failed one first", () => {
    const lookup = buildTraceWaterfall(fixtureEvents()).steps[1]!;
    expect(lookup.tool).toBe("lookup_order");
    expect(lookup.attempts.map((attempt) => [attempt.attempt, attempt.status, attempt.startOffsetMs, attempt.durationMs])).toEqual([
      [1, "error", 640, 300],
      [2, "ok", 990, 270],
    ]);
    expect(lookup.attempts[0]!.error).toBeDefined();
    expect(lookup.attempts.map((attempt) => [attempt.startedSequence, attempt.finishedSequence])).toEqual([
      [2, 3],
      [4, 5],
    ]);
  });

  it("carries redacted payloads and their redaction paths, never raw values", () => {
    const { steps, summary } = buildTraceWaterfall(fixtureEvents());
    const text = JSON.stringify(steps);
    for (const raw of ["noor.patel@example.test", "sk-test-fixtureRefunds0123456789", "5555555555554444"]) {
      expect(text).not.toContain(raw);
    }
    const paths = steps.flatMap((step) => step.attempts.flatMap((attempt) => attempt.redactions));
    expect(paths).toHaveLength(summary.redactions);
    expect(paths.every((redaction) => /^(input|output|error)/.test(redaction.path))).toBe(true);
  });

  it("shows unfinished attempts as running, also after a failed attempt", () => {
    const events = fixtureEvents().slice(0, 5);
    const { steps, summary } = buildTraceWaterfall(events);
    const lookup = steps[1]!;
    expect(lookup.status).toBe("running");
    expect(lookup.endOffsetMs).toBeNull();
    expect(lookup.durationMs).toBeNull();
    expect(lookup.attempts.map((attempt) => attempt.status)).toEqual(["error", "running"]);
    expect(summary).toMatchObject({ steps: 2, attempts: 3, runningSteps: 1, lastOffsetMs: 990, events: 5 });
  });

  it("is empty for a run without events", () => {
    expect(buildTraceWaterfall([])).toEqual({
      steps: [],
      summary: { steps: 0, attempts: 0, failedAttempts: 0, retriedSteps: 0, runningSteps: 0, redactions: 0, lastOffsetMs: 0, events: 0 },
    });
  });
});

describe("toRunSteps", () => {
  const run = (steps: unknown[]) => ({
    contractVersion: RUN_CONTRACT_VERSION,
    id: "run_waterfall01",
    workspaceId: "ws_acmesupport",
    agent: { definitionId: "agt_refunds01", versionId: "agv_refunds01", version: 1 },
    status: "running",
    timingSource: "fixture",
    budget: { maxSteps: 8, maxDurationMs: 10_000, maxRetries: 1 },
    createdAt: "2026-01-15T09:00:00.000Z",
    steps,
  });

  it("gives run-contract steps with the latest attempt of each step", () => {
    const steps = toRunSteps(buildTraceWaterfall(fixtureEvents()));
    expect(steps).toHaveLength(8);
    expect(steps[1]).toEqual({
      id: "step_lookuporder",
      index: 1,
      kind: "tool",
      name: steps[1]!.name,
      status: "ok",
      startOffsetMs: 640,
      durationMs: 620,
      attempt: 2,
    });
    expect(AgentRunSchema.safeParse(run(steps)).success).toBe(true);
  });

  it("stops at the first running step so indexes stay contiguous", () => {
    const steps = toRunSteps(buildTraceWaterfall(fixtureEvents().slice(0, 5)));
    expect(steps.map((step) => step.id)).toEqual(["step_classify"]);
    expect(AgentRunSchema.safeParse(run(steps)).success).toBe(true);
  });
});
