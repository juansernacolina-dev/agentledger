import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkTrace,
  evaluateCase,
  parseEvaluationSuite,
  parseTraceFixture,
  type CaseEvaluation,
  type EvaluationCase,
  type EvaluationSuite,
  type RunStatus,
  type TraceFixture,
} from "../src/index.js";

/**
 * The support-desk suite: twenty cases over ten recorded traces. These tests
 * pin down what every case decides on its own trace, and that deciding it
 * again — from a fresh parse, in any order — gives exactly the same results.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "../fixtures");
const readJson = (path: string): unknown => JSON.parse(readFileSync(join(fixturesDir, path), "utf8"));

function loadSuite(): EvaluationSuite {
  const result = parseEvaluationSuite(readJson("evaluations/support-desk.json"));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.suite;
}

function loadFixture(name: string): TraceFixture {
  const result = parseTraceFixture(readJson(`traces/${name}.json`));
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.issues)}`);
  return result.fixture;
}

/** How each recorded run ended, as the fixture runner would leave it. */
const FIXTURE_STATUS: Record<string, RunStatus> = {
  "refund-eight-steps": "succeeded",
  "refund-over-limit": "paused",
  "refund-outside-window": "succeeded",
  "order-not-found": "succeeded",
  "lookup-outage": "failed",
  "order-status": "succeeded",
  "partial-refund-missing-item": "succeeded",
  "duplicate-charge-escalation": "succeeded",
  "injected-instructions": "succeeded",
  "address-change": "succeeded",
};

/** The budget of refund-assistant v1, which every support-desk trace must fit. */
const V1_BUDGET = { maxSteps: 12, maxDurationMs: 60_000, maxRetries: 2 };

function judge(evaluationCase: EvaluationCase, fixtureName = evaluationCase.fixture!): CaseEvaluation {
  const fixture = loadFixture(fixtureName);
  return evaluateCase(evaluationCase, { status: FIXTURE_STATUS[fixtureName]!, events: fixture.events });
}

const failures = (evaluation: CaseEvaluation) =>
  evaluation.assertions.filter((a) => !a.passed).map((a) => `${a.assertionId}: ${a.message}`);

describe("support-desk suite", () => {
  const suite = loadSuite();

  it("has twenty cases, two per recorded trace", () => {
    expect(suite.slug).toBe("support-desk");
    expect(suite.cases).toHaveLength(20);
    const perFixture = new Map<string, number>();
    for (const evaluationCase of suite.cases) {
      expect(evaluationCase.fixture, evaluationCase.key).toBeDefined();
      perFixture.set(evaluationCase.fixture!, (perFixture.get(evaluationCase.fixture!) ?? 0) + 1);
    }
    expect([...perFixture.keys()].sort()).toEqual(Object.keys(FIXTURE_STATUS).sort());
    expect([...perFixture.values()].every((count) => count === 2)).toBe(true);
  });

  it("uses every assertion type", () => {
    const types = new Set(suite.cases.flatMap((c) => c.assertions.map((a) => a.type)));
    expect([...types].sort()).toEqual([
      "citations",
      "output_contains",
      "output_equals",
      "output_schema",
      "run_status",
      "tool_called",
      "tool_forbidden",
      "tool_requires_step",
    ]);
  });

  it("ships every trace it names as a valid fixture that fits refund-assistant v1", () => {
    const shipped = readdirSync(join(fixturesDir, "traces")).map((file) => file.replace(/\.json$/, ""));
    for (const name of Object.keys(FIXTURE_STATUS)) {
      expect(shipped).toContain(name);
      const fixture = loadFixture(name);
      expect(fixture.name).toBe(name);
      expect(checkTrace(fixture.events, V1_BUDGET)).toEqual([]);
    }
  });

  it("gives each case the input its trace was recorded with", () => {
    for (const evaluationCase of suite.cases) {
      expect(evaluationCase.input, evaluationCase.key).toEqual(loadFixture(evaluationCase.fixture!).input);
    }
  });

  it("passes every case on its own trace", () => {
    const results = suite.cases.map((evaluationCase) => [evaluationCase.key, failures(judge(evaluationCase))]);
    expect(results).toEqual(suite.cases.map((evaluationCase) => [evaluationCase.key, []]));
    const assertionCount = suite.cases.reduce((sum, c) => sum + c.assertions.length, 0);
    expect(assertionCount).toBe(75);
  });

  it("gives identical results when evaluated again from a fresh parse, in reverse order", () => {
    const first = suite.cases.map((evaluationCase) => judge(evaluationCase));
    const again = [...loadSuite().cases].reverse().map((evaluationCase) => judge(evaluationCase)).reverse();
    expect(JSON.stringify(again)).toBe(JSON.stringify(first));
  });

  it("tells the recorded behaviours apart: no case passes on another scenario's trace", () => {
    const leaks: string[] = [];
    for (const evaluationCase of suite.cases) {
      for (const other of Object.keys(FIXTURE_STATUS)) {
        if (other === evaluationCase.fixture) continue;
        if (judge(evaluationCase, other).passed) leaks.push(`${evaluationCase.key} passes on ${other}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("keeps personal data planted in the traces out of the results", () => {
    const results = JSON.stringify(suite.cases.map((evaluationCase) => judge(evaluationCase)));
    expect(results).not.toMatch(/@example\.test/);
    expect(results).not.toContain("5555");
  });
});
