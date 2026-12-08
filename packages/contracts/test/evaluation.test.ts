import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateCase,
  jsonEqual,
  parseEvaluationSuite,
  parseTraceFixture,
  resolvePointer,
  type Assertion,
  type EvaluationCase,
  type EvaluationSuite,
  type JsonObject,
  type RunObservation,
  type TraceEvent,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const readJson = (path: string) => JSON.parse(readFileSync(join(here, "../fixtures", path), "utf8")) as Record<string, unknown>;

function loadSuite(): EvaluationSuite {
  const result = parseEvaluationSuite(readJson("evaluations/refund-support.json"));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.suite;
}

function refundEvents(): TraceEvent[] {
  const result = parseTraceFixture(readJson("traces/refund-eight-steps.json"));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.fixture.events;
}

const refundCase = (): EvaluationCase => loadSuite().cases[0]!;
const observe = (events: TraceEvent[] = refundEvents(), status: RunObservation["status"] = "succeeded") => ({ status, events });
const caseWith = (...assertions: Assertion[]): EvaluationCase => ({ key: "probe", title: "Probe", input: {}, assertions });

/** Renumbers sequences after events were removed, as a real trace would have them. */
const renumber = (events: TraceEvent[]) => events.map((event, sequence) => ({ ...event, sequence }));

function withOutput(events: TraceEvent[], stepId: string, output: JsonObject): TraceEvent[] {
  return events.map((event) =>
    event.type === "step_finished" && event.stepId === stepId ? ({ ...event, output } as TraceEvent) : event,
  );
}

describe("evaluation suite contract", () => {
  it("parses the refund-support suite fixture", () => {
    const suite = loadSuite();
    expect(suite.slug).toBe("refund-support");
    expect(suite.cases.map((c) => c.key)).toEqual(["damaged-order-full-refund"]);
    expect(suite.cases[0]!.assertions).toHaveLength(9);
  });

  it("rejects unknown assertion types and bad pointers", () => {
    const raw = readJson("evaluations/refund-support.json") as { cases: Record<string, unknown>[] };
    const first = raw.cases[0] as { assertions: Record<string, unknown>[] };
    const broken = {
      ...raw,
      cases: [
        {
          ...first,
          assertions: [
            ...first.assertions,
            { id: "bad_pointer", type: "output_equals", pointer: "intent", value: 1 },
            { id: "bad_escape", type: "output_equals", pointer: "/a~2b", value: 1 },
            { id: "regex", type: "output_matches", pointer: "", pattern: "(a+)+$" },
          ],
        },
      ],
    };
    const result = parseEvaluationSuite(broken);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((issue) => issue.path);
    expect(paths).toEqual(["cases.0.assertions.9.pointer", "cases.0.assertions.10.pointer", "cases.0.assertions.11.type"]);
  });

  it("rejects duplicate case keys, assertion ids and inverted call ranges", () => {
    const raw = readJson("evaluations/refund-support.json") as { cases: Record<string, unknown>[] };
    const first = raw.cases[0] as { assertions: Record<string, unknown>[] };
    const result = parseEvaluationSuite({
      ...raw,
      cases: [
        {
          ...first,
          assertions: [
            ...first.assertions,
            { id: "run_succeeds", type: "run_status", expected: ["failed"] },
            { id: "range", type: "tool_called", tool: "issue_refund", min: 3, max: 2 },
          ],
        },
        first,
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.path)).toEqual(["cases.0.assertions.9.id", "cases.0.assertions.10.max", "cases.1.key"]);
  });

  it("rejects unknown fields and empty cases", () => {
    const raw = readJson("evaluations/refund-support.json");
    expect(parseEvaluationSuite({ ...raw, owner: "someone" }).ok).toBe(false);
    expect(parseEvaluationSuite({ ...raw, cases: [] }).ok).toBe(false);
    expect(parseEvaluationSuite({ ...raw, contractVersion: 2 }).ok).toBe(false);
  });
});

describe("evaluateCase on the eight-step refund trace", () => {
  it("passes every assertion of the refund case", () => {
    const result = evaluateCase(refundCase(), observe());
    expect(result.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(result).toMatchObject({ caseKey: "damaged-order-full-refund", passed: true, summary: { passed: 9, failed: 0 } });
  });

  it("is repeatable: the same trace gives identical results", () => {
    const a = evaluateCase(refundCase(), observe());
    const b = evaluateCase(refundCase(), observe(refundEvents()));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("points at the step and event behind each result", () => {
    const byId = Object.fromEntries(evaluateCase(refundCase(), observe()).assertions.map((a) => [a.assertionId, a]));
    expect(byId.full_amount!.evidence).toEqual({
      stepId: "step_checkeligibility",
      stepName: "Check eligibility",
      sequence: 9,
      pointer: "/refundMinor",
      expected: 4999,
      actual: 4999,
    });
    expect(byId.order_looked_up!).toMatchObject({
      message: "lookup_order was called 2 time(s)",
      evidence: { stepId: "step_lookuporder", sequence: 2, actual: 2 },
    });
    expect(byId.refund_after_gate!.evidence).toEqual({ sequence: 11, expected: "Approval gate" });
    expect(byId.cites_damaged_policy!.evidence).toMatchObject({ actual: ["kb_damaged_items"], expected: ["kb_damaged_items"] });
  });

  it("fails the tool policy when the refund runs without the approval gate", () => {
    const events = renumber(refundEvents().filter((event) => event.stepId !== "step_approvalgate")).map((event) =>
      event.type === "step_started" && event.index > 4 ? { ...event, index: event.index - 1 } : event,
    );
    const result = evaluateCase(refundCase(), observe(events));
    expect(result.passed).toBe(false);
    const failed = result.assertions.filter((a) => !a.passed);
    expect(failed.map((a) => a.assertionId)).toEqual(["refund_after_gate"]);
    expect(failed[0]).toMatchObject({
      message: 'issue_refund was called but "Approval gate" never finished ok',
      evidence: { stepId: "step_issuerefund", stepName: "Issue refund", sequence: 10 },
    });
  });

  it("fails when the refund starts before the gate finished", () => {
    const evaluation = evaluateCase(
      caseWith({ id: "gate", type: "tool_requires_step", tool: "issue_refund", step: "Approval gate" }),
      observe(),
    );
    expect(evaluation.passed).toBe(true);
    const late = evaluateCase(
      caseWith({ id: "gate", type: "tool_requires_step", tool: "issue_refund", step: "Write audit note" }),
      observe(),
    );
    expect(late.assertions[0]).toMatchObject({
      passed: false,
      message: 'issue_refund was called before "Write audit note" finished ok',
    });
  });

  it("fails citations that no retrieval step returned, and missing required ones", () => {
    const invented = withOutput(refundEvents(), "step_checkeligibility", {
      eligible: true,
      refundMinor: 4999,
      citation: "kb_goodwill_credit",
    });
    const result = evaluateCase(refundCase(), observe(invented));
    expect(result.assertions.find((a) => a.assertionId === "cites_damaged_policy")).toMatchObject({
      passed: false,
      message: "cites kb_goodwill_credit, which no retrieval step returned",
    });

    const none = evaluateCase(
      caseWith({ id: "cite", type: "citations", step: "Search refund policy", pointer: "/articles/0/id", required: ["kb_other"] }),
      observe(),
    );
    expect(none.assertions[0]!.message).toBe("does not cite kb_other");

    const notIds = evaluateCase(caseWith({ id: "cite", type: "citations", step: "Search refund policy", pointer: "/articles" }), observe());
    expect(notIds.assertions[0]!.message).toBe("output /articles must be a source ID or a list of them");
  });

  it("reports schema and value mismatches with the pointer", () => {
    const wrong = withOutput(refundEvents(), "step_checkeligibility", { eligible: "yes", refundMinor: 49.99 });
    const byId = Object.fromEntries(evaluateCase(refundCase(), observe(wrong)).assertions.map((a) => [a.assertionId, a]));
    expect(byId.eligibility_shape).toMatchObject({
      passed: false,
      message: "output /eligible is string, expected boolean",
      evidence: { pointer: "/eligible", expected: "boolean", actual: "string" },
    });
    expect(byId.full_amount).toMatchObject({ passed: false, evidence: { expected: 4999, actual: 49.99 } });
    expect(byId.cites_damaged_policy!.message).toBe("output /citation is missing");
  });

  it("treats integers as numbers and honours optional fields", () => {
    const result = evaluateCase(
      caseWith({
        id: "shape",
        type: "output_schema",
        step: "Check eligibility",
        fields: [
          { pointer: "/refundMinor", type: "number" },
          { pointer: "/notes", type: "string", optional: true },
          { pointer: "", type: "object" },
        ],
      }),
      observe(),
    );
    expect(result.passed).toBe(true);
  });

  it("fails output assertions on a failed or missing step", () => {
    const failedLast = refundEvents().map((event) =>
      event.type === "step_finished" && event.stepId === "step_auditsummary"
        ? ({ ...event, status: "error", error: "model timed out", output: undefined } as TraceEvent)
        : event,
    );
    const result = evaluateCase(
      caseWith(
        { id: "last", type: "output_schema", fields: [{ pointer: "/note", type: "string" }] },
        { id: "missing", type: "output_equals", step: "Escalate", pointer: "", value: {} },
        { id: "status", type: "run_status", expected: ["succeeded"] },
      ),
      observe(failedLast, "failed"),
    );
    expect(result.summary).toEqual({ passed: 0, failed: 3 });
    expect(result.assertions.map((a) => a.message)).toEqual([
      'step "Write audit note" has no output (error)',
      'the run has no step named "Escalate"',
      "run ended failed, expected succeeded",
    ]);
  });

  it("counts every attempt as a tool call and enforces forbidden tools", () => {
    const result = evaluateCase(
      caseWith(
        { id: "once", type: "tool_called", tool: "lookup_order", max: 1 },
        { id: "never", type: "tool_forbidden", tool: "issue_refund" },
        { id: "escalation", type: "tool_called", tool: "escalate_to_human" },
        { id: "no_escalation", type: "tool_forbidden", tool: "escalate_to_human" },
      ),
      observe(),
    );
    expect(result.assertions.map((a) => [a.assertionId, a.passed, a.message])).toEqual([
      ["once", false, "lookup_order was called 2 time(s), at most 1 allowed"],
      ["never", false, "issue_refund was called but is not allowed in this case"],
      ["escalation", false, "escalate_to_human was called 0 time(s), expected at least 1"],
      ["no_escalation", true, "escalate_to_human was not called"],
    ]);
  });

  it("matches text case-insensitively by default", () => {
    const result = evaluateCase(
      caseWith(
        { id: "loose", type: "output_contains", step: "Draft reply", pointer: "/subject", text: "YOUR REFUND" },
        { id: "strict", type: "output_contains", step: "Draft reply", pointer: "/subject", text: "YOUR REFUND", caseSensitive: true },
      ),
      observe(),
    );
    expect(result.assertions.map((a) => a.passed)).toEqual([true, false]);
  });

  it("evaluates redacted values only and clips long evidence", () => {
    const result = evaluateCase(
      caseWith(
        { id: "email", type: "output_equals", step: "Look up order", pointer: "/order/customer/email", value: "noor.patel@example.test" },
        { id: "whole", type: "output_equals", step: "Look up order", pointer: "", value: { note: "x".repeat(800) } },
      ),
      observe(),
    );
    expect(result.assertions[0]).toMatchObject({ passed: false, evidence: { actual: "[REDACTED:email]" } });
    const expected = result.assertions[1]!.evidence.expected;
    expect(typeof expected).toBe("string");
    expect(expected as string).toMatch(/… \(811 characters of JSON\)$/);
    expect(result.assertions[1]!.evidence.actual).toMatchObject({ order: { customer: { email: "[REDACTED:email]" } } });
    expect(JSON.stringify(result)).not.toContain("5555555555554444");
  });
});

describe("JSON helpers", () => {
  it("resolves RFC 6901 pointers", () => {
    const doc = { "a/b": { "m~n": [10, 20] }, list: [{ id: "x" }] };
    expect(resolvePointer(doc, "/a~1b/m~0n/1")).toEqual({ ok: true, value: 20 });
    expect(resolvePointer(doc, "/list/0/id")).toEqual({ ok: true, value: "x" });
    expect(resolvePointer(doc, "/list/01")).toEqual({ ok: false });
    expect(resolvePointer(doc, "/list/5")).toEqual({ ok: false });
    expect(resolvePointer(doc, "/toString")).toEqual({ ok: false });
    expect(resolvePointer(doc, "")).toEqual({ ok: true, value: doc });
  });

  it("compares JSON structurally", () => {
    expect(jsonEqual({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonEqual({}, [])).toBe(false);
    expect(jsonEqual(1, "1")).toBe(false);
  });
});
