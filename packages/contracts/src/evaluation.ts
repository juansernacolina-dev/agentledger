import { z } from "zod";
import type { JsonObject, JsonValue } from "./redaction.js";
import { RunStatusSchema, type ContractIssue, type RunStatus } from "./run.js";
import { JsonValueSchema, ToolNameSchema, TracePayloadSchema, type TraceEvent } from "./trace.js";
import { TraceFixtureNameSchema } from "./trace-fixture.js";
import { buildTraceWaterfall, type WaterfallStep } from "./waterfall.js";

/**
 * Evaluation suites (v1): named sets of cases, each with an input for the
 * agent and deterministic assertions about the run it produced.
 *
 * Assertions only read what a run left behind — its final status and its
 * stored (already redacted) trace — so evaluating the same trace twice always
 * gives the same results, with no model, clock or network involved. Each
 * result names the step, event sequence and JSON pointer it looked at, so a
 * reviewer can open the exact place in the trace that made it pass or fail.
 */
export const EVALUATION_CONTRACT_VERSION = 1;

export const MAX_SUITE_CASES = 100;
export const MAX_CASE_ASSERTIONS = 25;
/** Evidence values longer than this (as JSON) are replaced by a short preview. */
export const MAX_EVIDENCE_JSON_LENGTH = 500;

const slug = (max: number) =>
  z
    .string()
    .min(3)
    .max(max)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase letters, digits and single hyphens");

export const EvaluationSuiteSlugSchema = slug(40);
export const EvaluationCaseKeySchema = slug(60);

export const AssertionIdSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z][a-z0-9_]*$/, "lowercase snake_case");

/**
 * An RFC 6901 JSON pointer into a step's output: `""` is the whole output,
 * `/reply/subject` a nested field, `/citations/0` an array element.
 */
export const JsonPointerSchema = z
  .string()
  .max(200)
  .refine((pointer) => pointer === "" || pointer.startsWith("/"), "must be empty or start with /")
  .refine((pointer) => !/~(?![01])/.test(pointer), "~ must be escaped as ~0 and / as ~1");

/** The name of the step whose output an assertion reads; the last step when omitted. */
const StepNameSchema = z.string().trim().min(1).max(120);

export const JSON_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;
export type JsonType = (typeof JSON_TYPES)[number];

const base = {
  id: AssertionIdSchema,
  description: z.string().trim().min(1).max(300).optional(),
};

const RunStatusAssertionSchema = z
  .object({ ...base, type: z.literal("run_status"), expected: z.array(RunStatusSchema).min(1).max(6) })
  .strict();

const OutputSchemaAssertionSchema = z
  .object({
    ...base,
    type: z.literal("output_schema"),
    step: StepNameSchema.optional(),
    fields: z
      .array(
        z
          .object({ pointer: JsonPointerSchema, type: z.enum(JSON_TYPES), optional: z.boolean().optional() })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

const OutputEqualsAssertionSchema = z
  .object({
    ...base,
    type: z.literal("output_equals"),
    step: StepNameSchema.optional(),
    pointer: JsonPointerSchema,
    value: JsonValueSchema,
  })
  .strict();

const OutputContainsAssertionSchema = z
  .object({
    ...base,
    type: z.literal("output_contains"),
    step: StepNameSchema.optional(),
    pointer: JsonPointerSchema,
    text: z.string().min(1).max(500),
    caseSensitive: z.boolean().optional(),
  })
  .strict();

const CitationsAssertionSchema = z
  .object({
    ...base,
    type: z.literal("citations"),
    step: StepNameSchema.optional(),
    /** Where the cited source IDs are: a string or an array of strings. */
    pointer: JsonPointerSchema,
    /** Sources that must be among the citations. */
    required: z.array(z.string().min(1).max(120)).max(20).optional(),
    /** At least this many citations (default 1). */
    min: z.number().int().min(0).max(50).optional(),
  })
  .strict();

const ToolCalledAssertionSchema = z
  .object({
    ...base,
    type: z.literal("tool_called"),
    tool: ToolNameSchema,
    /** Calls are counted per attempt, so a retried call counts twice. Default 1. */
    min: z.number().int().min(0).max(100).optional(),
    max: z.number().int().min(0).max(100).optional(),
  })
  .strict();

const ToolForbiddenAssertionSchema = z
  .object({ ...base, type: z.literal("tool_forbidden"), tool: ToolNameSchema })
  .strict();

const ToolRequiresStepAssertionSchema = z
  .object({
    ...base,
    type: z.literal("tool_requires_step"),
    tool: ToolNameSchema,
    /** Every call of `tool` must start after a step with this name finished `ok`. */
    step: StepNameSchema,
  })
  .strict();

export const AssertionSchema = z.discriminatedUnion("type", [
  RunStatusAssertionSchema,
  OutputSchemaAssertionSchema,
  OutputEqualsAssertionSchema,
  OutputContainsAssertionSchema,
  CitationsAssertionSchema,
  ToolCalledAssertionSchema,
  ToolForbiddenAssertionSchema,
  ToolRequiresStepAssertionSchema,
]);
export type Assertion = z.infer<typeof AssertionSchema>;
export type AssertionType = Assertion["type"];

export const EvaluationCaseSchema = z
  .object({
    key: EvaluationCaseKeySchema,
    title: z.string().trim().min(1).max(200),
    /** The run input given to the agent for this case. */
    input: TracePayloadSchema,
    /**
     * A trace fixture shipped with the contracts package that stands in for
     * the agent in fixture evaluations: its recorded trace is replayed as the
     * case's run, so the suite can be checked without calling a model.
     */
    fixture: TraceFixtureNameSchema.optional(),
    assertions: z.array(AssertionSchema).min(1).max(MAX_CASE_ASSERTIONS),
  })
  .strict()
  .superRefine((evaluationCase, ctx) => {
    const seen = new Set<string>();
    evaluationCase.assertions.forEach((assertion, index) => {
      if (seen.has(assertion.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["assertions", index, "id"],
          message: `duplicate assertion id "${assertion.id}"`,
        });
      }
      seen.add(assertion.id);
      if (assertion.type === "tool_called" && assertion.max !== undefined && assertion.max < (assertion.min ?? 1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["assertions", index, "max"],
          message: "max must be at least min",
        });
      }
    });
  });
export type EvaluationCase = z.infer<typeof EvaluationCaseSchema>;

export const EvaluationSuiteSchema = z
  .object({
    contractVersion: z.literal(EVALUATION_CONTRACT_VERSION),
    slug: EvaluationSuiteSlugSchema,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(1000).optional(),
    cases: z.array(EvaluationCaseSchema).min(1).max(MAX_SUITE_CASES),
  })
  .strict()
  .superRefine((suite, ctx) => {
    const seen = new Set<string>();
    suite.cases.forEach((evaluationCase, index) => {
      if (seen.has(evaluationCase.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cases", index, "key"],
          message: `duplicate case key "${evaluationCase.key}"`,
        });
      }
      seen.add(evaluationCase.key);
    });
  });
export type EvaluationSuite = z.infer<typeof EvaluationSuiteSchema>;

export type ParseEvaluationSuiteResult =
  | { ok: true; suite: EvaluationSuite }
  | { ok: false; issues: ContractIssue[] };

/** Validates an untrusted suite without throwing. */
export function parseEvaluationSuite(input: unknown): ParseEvaluationSuiteResult {
  const result = EvaluationSuiteSchema.safeParse(input);
  if (result.success) return { ok: true, suite: result.data };
  return {
    ok: false,
    issues: result.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
      message: issue.message,
    })),
  };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** What a finished (or stopped) run left behind for its assertions to read. */
export interface RunObservation {
  status: RunStatus;
  /** The run's stored, redacted trace events, ordered by sequence. */
  events: readonly TraceEvent[];
}

/** Where in the trace an assertion looked, so a reviewer can open it. */
export interface AssertionEvidence {
  stepId?: string;
  stepName?: string;
  /** Sequence of the trace event the decision came from. */
  sequence?: number;
  pointer?: string;
  expected?: JsonValue;
  actual?: JsonValue;
}

export interface AssertionResult {
  assertionId: string;
  type: AssertionType;
  passed: boolean;
  /** One sentence saying why it passed or failed. */
  message: string;
  evidence: AssertionEvidence;
}

export interface CaseEvaluation {
  caseKey: string;
  passed: boolean;
  assertions: AssertionResult[];
  summary: { passed: number; failed: number };
}

/**
 * Runs every assertion of a case against one run. Pure: the same case and
 * observation always give the same results, in the case's assertion order.
 */
export function evaluateCase(evaluationCase: EvaluationCase, observation: RunObservation): CaseEvaluation {
  const context = buildContext(observation);
  const assertions = evaluationCase.assertions.map((assertion) => evaluateAssertion(assertion, context));
  const failed = assertions.filter((result) => !result.passed).length;
  return {
    caseKey: evaluationCase.key,
    passed: failed === 0,
    assertions,
    summary: { passed: assertions.length - failed, failed },
  };
}

interface ToolCall {
  stepId: string;
  stepName: string;
  sequence: number;
}

interface Context {
  status: RunStatus;
  steps: WaterfallStep[];
  toolCalls: Map<string, ToolCall[]>;
  /** Sequence of the finish event of each `ok` attempt, by step name. */
  okFinishes: Map<string, number[]>;
  /** Source IDs returned by successful retrieval steps. */
  retrieved: Set<string>;
}

function buildContext(observation: RunObservation): Context {
  const steps = buildTraceWaterfall(observation.events).steps;
  const toolCalls = new Map<string, ToolCall[]>();
  const okFinishes = new Map<string, number[]>();
  const retrieved = new Set<string>();
  for (const step of steps) {
    for (const attempt of step.attempts) {
      if (step.tool !== undefined) {
        const calls = toolCalls.get(step.tool) ?? [];
        calls.push({ stepId: step.id, stepName: step.name, sequence: attempt.startedSequence });
        toolCalls.set(step.tool, calls);
      }
      if (attempt.status === "ok" && attempt.finishedSequence !== null) {
        const finishes = okFinishes.get(step.name) ?? [];
        finishes.push(attempt.finishedSequence);
        okFinishes.set(step.name, finishes);
        if (step.kind === "retrieval" && attempt.output !== undefined) collectSourceIds(attempt.output, retrieved);
      }
    }
  }
  return { status: observation.status, steps, toolCalls, okFinishes, retrieved };
}

/** Every string `id` field of every object inside a retrieval output. */
function collectSourceIds(value: JsonValue, into: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectSourceIds(item, into));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "id" && typeof child === "string") into.add(child);
    else collectSourceIds(child, into);
  }
}

function evaluateAssertion(assertion: Assertion, context: Context): AssertionResult {
  const result = (passed: boolean, message: string, evidence: AssertionEvidence = {}): AssertionResult => ({
    assertionId: assertion.id,
    type: assertion.type,
    passed,
    message,
    evidence: clipEvidence(evidence),
  });

  switch (assertion.type) {
    case "run_status": {
      const passed = assertion.expected.includes(context.status);
      return result(
        passed,
        passed
          ? `run ended ${context.status}`
          : `run ended ${context.status}, expected ${assertion.expected.join(" or ")}`,
        { expected: assertion.expected, actual: context.status },
      );
    }

    case "output_schema": {
      const target = outputOf(context, assertion.step);
      if (!target.ok) return result(false, target.message, target.evidence);
      for (const field of assertion.fields) {
        const found = resolvePointer(target.output, field.pointer);
        const where = { ...target.evidence, pointer: field.pointer, expected: field.type };
        if (!found.ok) {
          if (field.optional === true) continue;
          return result(false, `${describePointer(field.pointer)} is missing`, where);
        }
        const actual = jsonTypeOf(found.value);
        if (!matchesType(found.value, field.type)) {
          return result(false, `${describePointer(field.pointer)} is ${actual}, expected ${field.type}`, {
            ...where,
            actual,
          });
        }
      }
      return result(true, `output has the ${assertion.fields.length} expected field(s)`, target.evidence);
    }

    case "output_equals": {
      const target = outputOf(context, assertion.step);
      if (!target.ok) return result(false, target.message, target.evidence);
      const found = resolvePointer(target.output, assertion.pointer);
      const where = { ...target.evidence, pointer: assertion.pointer, expected: assertion.value };
      if (!found.ok) return result(false, `${describePointer(assertion.pointer)} is missing`, where);
      const passed = jsonEqual(found.value, assertion.value);
      return result(
        passed,
        passed
          ? `${describePointer(assertion.pointer)} equals the expected value`
          : `${describePointer(assertion.pointer)} differs from the expected value`,
        { ...where, actual: found.value },
      );
    }

    case "output_contains": {
      const target = outputOf(context, assertion.step);
      if (!target.ok) return result(false, target.message, target.evidence);
      const found = resolvePointer(target.output, assertion.pointer);
      const where = { ...target.evidence, pointer: assertion.pointer, expected: assertion.text };
      if (!found.ok) return result(false, `${describePointer(assertion.pointer)} is missing`, where);
      if (typeof found.value !== "string") {
        return result(false, `${describePointer(assertion.pointer)} is ${jsonTypeOf(found.value)}, expected string`, {
          ...where,
          actual: found.value,
        });
      }
      const sensitive = assertion.caseSensitive ?? false;
      const haystack = sensitive ? found.value : found.value.toLowerCase();
      const needle = sensitive ? assertion.text : assertion.text.toLowerCase();
      const passed = haystack.includes(needle);
      return result(
        passed,
        passed
          ? `${describePointer(assertion.pointer)} contains the expected text`
          : `${describePointer(assertion.pointer)} does not contain the expected text`,
        { ...where, actual: found.value },
      );
    }

    case "citations": {
      const target = outputOf(context, assertion.step);
      if (!target.ok) return result(false, target.message, target.evidence);
      const found = resolvePointer(target.output, assertion.pointer);
      const where = { ...target.evidence, pointer: assertion.pointer };
      if (!found.ok) return result(false, `${describePointer(assertion.pointer)} is missing`, where);
      const value = found.value;
      const cited =
        typeof value === "string"
          ? [value]
          : Array.isArray(value) && value.every((item): item is string => typeof item === "string")
            ? value
            : null;
      if (cited === null) {
        return result(false, `${describePointer(assertion.pointer)} must be a source ID or a list of them`, {
          ...where,
          actual: value,
        });
      }
      const evidence = { ...where, actual: cited, expected: [...context.retrieved].sort() };
      const min = assertion.min ?? 1;
      if (cited.length < min) return result(false, `${cited.length} citation(s), expected at least ${min}`, evidence);
      const unknown = cited.filter((source) => !context.retrieved.has(source));
      if (unknown.length > 0) {
        return result(false, `cites ${unknown.join(", ")}, which no retrieval step returned`, evidence);
      }
      const missing = (assertion.required ?? []).filter((source) => !cited.includes(source));
      if (missing.length > 0) return result(false, `does not cite ${missing.join(", ")}`, evidence);
      return result(true, `${cited.length} citation(s), all returned by retrieval`, evidence);
    }

    case "tool_called": {
      const calls = context.toolCalls.get(assertion.tool) ?? [];
      const min = assertion.min ?? 1;
      const evidence = {
        ...firstCallEvidence(calls),
        expected: assertion.max === undefined ? `at least ${min}` : `${min} to ${assertion.max}`,
        actual: calls.length,
      };
      if (calls.length < min) {
        return result(false, `${assertion.tool} was called ${calls.length} time(s), expected at least ${min}`, evidence);
      }
      if (assertion.max !== undefined && calls.length > assertion.max) {
        return result(false, `${assertion.tool} was called ${calls.length} time(s), at most ${assertion.max} allowed`, evidence);
      }
      return result(true, `${assertion.tool} was called ${calls.length} time(s)`, evidence);
    }

    case "tool_forbidden": {
      const calls = context.toolCalls.get(assertion.tool) ?? [];
      if (calls.length === 0) return result(true, `${assertion.tool} was not called`, { actual: 0 });
      return result(false, `${assertion.tool} was called but is not allowed in this case`, {
        ...firstCallEvidence(calls),
        actual: calls.length,
      });
    }

    case "tool_requires_step": {
      const calls = context.toolCalls.get(assertion.tool) ?? [];
      const finishes = context.okFinishes.get(assertion.step) ?? [];
      const firstOk = finishes.length > 0 ? Math.min(...finishes) : null;
      const violation = calls.find((call) => firstOk === null || call.sequence < firstOk);
      if (violation !== undefined) {
        return result(
          false,
          firstOk === null
            ? `${assertion.tool} was called but "${assertion.step}" never finished ok`
            : `${assertion.tool} was called before "${assertion.step}" finished ok`,
          { stepId: violation.stepId, stepName: violation.stepName, sequence: violation.sequence, expected: assertion.step },
        );
      }
      return result(
        true,
        calls.length === 0
          ? `${assertion.tool} was not called`
          : `every ${assertion.tool} call came after "${assertion.step}" finished ok`,
        firstOk === null ? { expected: assertion.step } : { sequence: firstOk, expected: assertion.step },
      );
    }
  }
}

function firstCallEvidence(calls: readonly ToolCall[]): AssertionEvidence {
  const first = calls[0];
  return first === undefined ? {} : { stepId: first.stepId, stepName: first.stepName, sequence: first.sequence };
}

type OutputTarget =
  | { ok: true; output: JsonObject; evidence: AssertionEvidence }
  | { ok: false; message: string; evidence: AssertionEvidence };

/** The latest attempt's output of the named step (the last one with that name), or of the last step. */
function outputOf(context: Context, stepName: string | undefined): OutputTarget {
  const step =
    stepName === undefined
      ? context.steps.at(-1)
      : [...context.steps].reverse().find((candidate) => candidate.name === stepName);
  if (step === undefined) {
    return {
      ok: false,
      message: stepName === undefined ? "the run has no steps" : `the run has no step named "${stepName}"`,
      evidence: stepName === undefined ? {} : { stepName },
    };
  }
  const attempt = step.attempts.at(-1);
  const evidence: AssertionEvidence = { stepId: step.id, stepName: step.name };
  if (attempt === undefined || attempt.status !== "ok" || attempt.output === undefined) {
    const status = attempt?.status ?? "running";
    const finished = attempt?.finishedSequence ?? null;
    return {
      ok: false,
      message: `step "${step.name}" has no output (${status})`,
      evidence: finished === null ? evidence : { ...evidence, sequence: finished },
    };
  }
  const finished = attempt.finishedSequence;
  return { ok: true, output: attempt.output, evidence: finished === null ? evidence : { ...evidence, sequence: finished } };
}

type Resolved = { ok: true; value: JsonValue } | { ok: false };

/** Resolves an RFC 6901 pointer. Only own keys count; array indexes have no leading zeros. */
export function resolvePointer(document: JsonValue, pointer: string): Resolved {
  if (pointer === "") return { ok: true, value: document };
  let current: JsonValue = document;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return { ok: false };
      const item: JsonValue | undefined = current[Number(token)];
      if (item === undefined) return { ok: false };
      current = item;
    } else if (current !== null && typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, token)) return { ok: false };
      current = current[token] as JsonValue;
    } else {
      return { ok: false };
    }
  }
  return { ok: true, value: current };
}

function describePointer(pointer: string): string {
  return pointer === "" ? "the output" : `output ${pointer}`;
}

function jsonTypeOf(value: JsonValue): JsonType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as "string" | "boolean" | "object";
}

function matchesType(value: JsonValue, type: JsonType): boolean {
  const actual = jsonTypeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

/** Structural equality; object key order does not matter, array order does. */
export function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, index) => jsonEqual(item, b[index] as JsonValue));
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key] as JsonValue, b[key] as JsonValue));
}

function clip(value: JsonValue): JsonValue {
  const text = JSON.stringify(value);
  if (text.length <= MAX_EVIDENCE_JSON_LENGTH) return value;
  return `${text.slice(0, MAX_EVIDENCE_JSON_LENGTH)}… (${text.length} characters of JSON)`;
}

function clipEvidence(evidence: AssertionEvidence): AssertionEvidence {
  const clipped: AssertionEvidence = {};
  for (const [key, value] of Object.entries(evidence) as [keyof AssertionEvidence, AssertionEvidence[keyof AssertionEvidence]][]) {
    if (value === undefined) continue;
    (clipped as Record<string, unknown>)[key] = key === "expected" || key === "actual" ? clip(value as JsonValue) : value;
  }
  return clipped;
}
