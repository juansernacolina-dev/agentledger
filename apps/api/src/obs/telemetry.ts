import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Meter,
  type Span,
} from "@opentelemetry/api";
import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * OpenTelemetry instrumentation for the API and the evaluation runner.
 *
 * Only `@opentelemetry/api` is used here: with no SDK registered (telemetry
 * off, the default) every call is a no-op. `@agentledger/telemetry` starts
 * the SDK in `main.ts`.
 *
 * What is recorded, on purpose, is limited to labels the code controls:
 * route templates (never the URL with its IDs or query string), methods,
 * status codes, error codes, outcome enums, record IDs and counts. Request
 * and response bodies, headers, tokens, trace text, approval notes and
 * exception messages never reach a span or a metric.
 */
export const INSTRUMENTATION_SCOPE = "@agentledger/api";

export const ATTR = {
  httpMethod: "http.request.method",
  httpRoute: "http.route",
  httpStatus: "http.response.status_code",
  errorType: "error.type",
  errorCode: "agentledger.error.code",
  workspaceId: "agentledger.workspace.id",
  evaluationRunId: "agentledger.evaluation_run.id",
  suiteVersionId: "agentledger.suite_version.id",
  agentVersionId: "agentledger.agent_version.id",
  caseCount: "agentledger.evaluation.case_count",
  casesRun: "agentledger.evaluation.cases_run",
  caseKey: "agentledger.evaluation.case_key",
  casePosition: "agentledger.evaluation.case_position",
  runId: "agentledger.run.id",
  outcome: "agentledger.outcome",
  decision: "agentledger.approval.decision",
} as const;

export const METRIC = {
  requestDuration: "http.server.request.duration",
  traceEventsStored: "agentledger.trace_events.stored",
  traceEventsReplayed: "agentledger.trace_events.replayed",
  traceAppends: "agentledger.trace_appends",
  approvalsOpened: "agentledger.approvals.opened",
  approvalDecisions: "agentledger.approvals.decided",
  evaluationCases: "agentledger.evaluation.cases",
  evaluationRuns: "agentledger.evaluation.runs",
} as const;

export const UNMATCHED_ROUTE = "unmatched";

const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export function tracer() {
  return trace.getTracer(INSTRUMENTATION_SCOPE);
}

interface Instruments {
  requestDuration: Histogram;
  traceEventsStored: Counter;
  traceEventsReplayed: Counter;
  traceAppends: Counter;
  approvalsOpened: Counter;
  approvalDecisions: Counter;
  evaluationCases: Counter;
  evaluationRuns: Counter;
}

// `metrics.getMeter` is not a proxy: a meter taken before the SDK starts stays
// a no-op. Instruments are therefore looked up per call and cached per meter.
const instrumentCache = new WeakMap<Meter, Instruments>();

function instruments(): Instruments {
  const meter = metrics.getMeter(INSTRUMENTATION_SCOPE);
  let cached = instrumentCache.get(meter);
  if (cached === undefined) {
    cached = {
      requestDuration: meter.createHistogram(METRIC.requestDuration, {
        description: "Duration of HTTP requests handled by the API.",
        unit: "s",
        advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] },
      }),
      traceEventsStored: meter.createCounter(METRIC.traceEventsStored, {
        description: "Trace events stored (after redaction).",
        unit: "{event}",
      }),
      traceEventsReplayed: meter.createCounter(METRIC.traceEventsReplayed, {
        description: "Re-sent trace events that were already stored.",
        unit: "{event}",
      }),
      traceAppends: meter.createCounter(METRIC.traceAppends, {
        description: "Trace append requests by result.",
        unit: "{request}",
      }),
      approvalsOpened: meter.createCounter(METRIC.approvalsOpened, {
        description: "Approval requests opened by steps waiting for a reviewer.",
        unit: "{approval}",
      }),
      approvalDecisions: meter.createCounter(METRIC.approvalDecisions, {
        description: "Approval decisions stored.",
        unit: "{decision}",
      }),
      evaluationCases: meter.createCounter(METRIC.evaluationCases, {
        description: "Evaluation cases judged, by outcome.",
        unit: "{case}",
      }),
      evaluationRuns: meter.createCounter(METRIC.evaluationRuns, {
        description: "Evaluation runs completed, by whether every case passed.",
        unit: "{evaluation}",
      }),
    };
    instrumentCache.set(meter, cached);
  }
  return cached;
}

/** Results of a trace append request, as counted in metrics. */
export type TraceAppendResultKind =
  | "stored"
  | "replayed"
  | "budget_exceeded"
  | "awaiting_approval"
  | "not_accepting"
  | "conflict"
  | "invalid";

export const record = {
  traceAppend(result: TraceAppendResultKind, counts: { stored?: number; replayed?: number; approvalsOpened?: number } = {}) {
    const meters = instruments();
    meters.traceAppends.add(1, { [ATTR.outcome]: result });
    if ((counts.stored ?? 0) > 0) meters.traceEventsStored.add(counts.stored ?? 0);
    if ((counts.replayed ?? 0) > 0) meters.traceEventsReplayed.add(counts.replayed ?? 0);
    if ((counts.approvalsOpened ?? 0) > 0) meters.approvalsOpened.add(counts.approvalsOpened ?? 0);
  },
  approvalDecision(decision: "approve" | "reject") {
    instruments().approvalDecisions.add(1, { [ATTR.decision]: decision });
  },
  evaluationCase(outcome: "passed" | "failed" | "error") {
    instruments().evaluationCases.add(1, { [ATTR.outcome]: outcome });
  },
  evaluationRun(passed: boolean) {
    instruments().evaluationRuns.add(1, { [ATTR.outcome]: passed ? "passed" : "not_passed" });
  },
};

/**
 * Runs `work` inside a new active span. A thrown error marks the span as
 * failed with the error's class name only (messages can carry user data),
 * and is rethrown unchanged.
 */
export async function inSpan<T>(name: string, attributes: Attributes, work: (span: Span) => Promise<T>): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.setAttribute(ATTR.errorType, error instanceof Error ? error.name : "unknown");
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

interface RequestTelemetry {
  span: Span;
  route: string;
  method: string;
  startedAt: bigint;
  ended: boolean;
}

/**
 * One server span and one duration measurement per request. The span is the
 * active context while the route runs, so spans started by the handler (the
 * evaluation runner) are its children. An incoming W3C `traceparent` header
 * makes the request part of the caller's trace.
 */
export function registerRequestTelemetry(app: FastifyInstance): void {
  const active = new WeakMap<FastifyRequest, RequestTelemetry>();

  app.addHook("onRequest", (request, _reply, done) => {
    const route = request.routeOptions.url ?? UNMATCHED_ROUTE;
    const method = KNOWN_METHODS.has(request.method) ? request.method : "_OTHER";
    const parent = propagation.extract(ROOT_CONTEXT, request.headers);
    const span = tracer().startSpan(
      `${method} ${route}`,
      { kind: SpanKind.SERVER, attributes: { [ATTR.httpMethod]: method, [ATTR.httpRoute]: route } },
      parent,
    );
    active.set(request, { span, route, method, startedAt: process.hrtime.bigint(), ended: false });
    context.with(trace.setSpan(parent, span), done);
  });

  // The error code of the JSON envelope, read before it is serialized.
  app.addHook("onSend", (request, _reply, payload, done) => {
    const state = active.get(request);
    if (state !== undefined && typeof payload === "string" && payload.startsWith('{"error":')) {
      const code = errorCodeOf(payload);
      if (code !== null) state.span.setAttribute(ATTR.errorCode, code);
    }
    done(null, payload);
  });

  const finish = (request: FastifyRequest, statusCode: number | null) => {
    const state = active.get(request);
    if (state === undefined || state.ended) return;
    state.ended = true;
    const seconds = Number(process.hrtime.bigint() - state.startedAt) / 1e9;
    const attributes: Attributes = { [ATTR.httpMethod]: state.method, [ATTR.httpRoute]: state.route };
    if (statusCode === null) {
      attributes[ATTR.errorType] = "request_aborted";
      state.span.setStatus({ code: SpanStatusCode.ERROR });
    } else {
      attributes[ATTR.httpStatus] = statusCode;
      if (statusCode >= 500) {
        attributes[ATTR.errorType] = String(statusCode);
        state.span.setStatus({ code: SpanStatusCode.ERROR });
      }
    }
    state.span.setAttributes(attributes);
    state.span.end();
    instruments().requestDuration.record(seconds, attributes);
  };

  app.addHook("onResponse", (request, reply, done) => {
    finish(request, reply.statusCode);
    done();
  });
  app.addHook("onRequestAbort", (request, done) => {
    finish(request, null);
    done();
  });
}

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

function errorCodeOf(payload: string): string | null {
  try {
    const code = (JSON.parse(payload) as { error?: { code?: unknown } }).error?.code;
    return typeof code === "string" && ERROR_CODE.test(code) ? code : null;
  } catch {
    return null;
  }
}
