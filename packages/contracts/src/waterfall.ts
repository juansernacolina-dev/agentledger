import type { JsonObject, Redaction } from "./redaction.js";
import type { RunStep } from "./run.js";
import type { StepFinishedEvent, StepStartedEvent, TraceEvent } from "./trace.js";

/**
 * Trace waterfall: a run's stored trace events folded into steps and attempts,
 * the shape a reviewer reads. It is derived, never stored, so it always agrees
 * with the append-only events it came from.
 */

/** A finished attempt's status, or `running` while it has no finish event yet. */
export type AttemptStatus = StepFinishedEvent["status"] | "running";

export interface WaterfallAttempt {
  attempt: number;
  status: AttemptStatus;
  startOffsetMs: number;
  /** Null while the attempt is still running. */
  endOffsetMs: number | null;
  durationMs: number | null;
  /** Sequences of the events this attempt was built from. */
  startedSequence: number;
  finishedSequence: number | null;
  input: JsonObject;
  output?: JsonObject;
  error?: string;
  /** What redaction removed from this attempt, input paths first. */
  redactions: Redaction[];
}

export interface WaterfallStep {
  id: string;
  index: number;
  kind: StepStartedEvent["kind"];
  name: string;
  tool?: string;
  /** The status of the latest attempt. */
  status: AttemptStatus;
  /** From the start of the first attempt to the end of the latest one. */
  startOffsetMs: number;
  endOffsetMs: number | null;
  durationMs: number | null;
  attempts: WaterfallAttempt[];
}

export interface WaterfallSummary {
  steps: number;
  attempts: number;
  /** Attempts that finished with `error`, including ones that were retried. */
  failedAttempts: number;
  retriedSteps: number;
  runningSteps: number;
  redactions: number;
  /** Offset of the last event, i.e. how far into the run the trace reaches. */
  lastOffsetMs: number;
  events: number;
}

export interface TraceWaterfall {
  steps: WaterfallStep[];
  summary: WaterfallSummary;
}

/**
 * Folds trace events into a waterfall. Expects the events of one run ordered
 * by sequence, as stored after `checkTrace`; an event that does not fit (a
 * finish without a start) is ignored rather than guessed at.
 */
export function buildTraceWaterfall(events: readonly TraceEvent[]): TraceWaterfall {
  const steps = new Map<string, WaterfallStep>();
  let lastOffsetMs = 0;

  for (const event of events) {
    lastOffsetMs = Math.max(lastOffsetMs, event.offsetMs);
    if (event.type === "step_started") {
      const attempt: WaterfallAttempt = {
        attempt: event.attempt,
        status: "running",
        startOffsetMs: event.offsetMs,
        endOffsetMs: null,
        durationMs: null,
        startedSequence: event.sequence,
        finishedSequence: null,
        input: event.input,
        redactions: [...event.redactions],
      };
      const step = steps.get(event.stepId);
      if (step === undefined) {
        steps.set(event.stepId, {
          id: event.stepId,
          index: event.index,
          kind: event.kind,
          name: event.name,
          ...(event.tool === undefined ? {} : { tool: event.tool }),
          status: "running",
          startOffsetMs: event.offsetMs,
          endOffsetMs: null,
          durationMs: null,
          attempts: [attempt],
        });
      } else {
        step.attempts.push(attempt);
        Object.assign(step, { status: "running", endOffsetMs: null, durationMs: null });
      }
      continue;
    }

    const step = steps.get(event.stepId);
    const attempt = step?.attempts.find((candidate) => candidate.attempt === event.attempt);
    if (step === undefined || attempt === undefined || attempt.finishedSequence !== null) continue;
    attempt.status = event.status;
    attempt.endOffsetMs = event.offsetMs;
    attempt.durationMs = event.offsetMs - attempt.startOffsetMs;
    attempt.finishedSequence = event.sequence;
    if (event.output !== undefined) attempt.output = event.output;
    if (event.error !== undefined) attempt.error = event.error;
    attempt.redactions.push(...event.redactions);
    if (step.attempts.at(-1) === attempt) {
      step.status = event.status;
      step.endOffsetMs = event.offsetMs;
      step.durationMs = event.offsetMs - step.startOffsetMs;
    }
  }

  const ordered = [...steps.values()].sort((a, b) => a.index - b.index);
  const attempts = ordered.flatMap((step) => step.attempts);
  return {
    steps: ordered,
    summary: {
      steps: ordered.length,
      attempts: attempts.length,
      failedAttempts: attempts.filter((attempt) => attempt.status === "error").length,
      retriedSteps: ordered.filter((step) => step.attempts.length > 1).length,
      runningSteps: ordered.filter((step) => step.status === "running").length,
      redactions: attempts.reduce((total, attempt) => total + attempt.redactions.length, 0),
      lastOffsetMs,
      events: events.length,
    },
  };
}

/**
 * The run contract's `steps` for a waterfall: one entry per step with the
 * status, attempt and error of its latest attempt. The run contract has no
 * "running" step, so the list stops at the first step that is still running,
 * keeping indexes contiguous from 0.
 */
export function toRunSteps(waterfall: TraceWaterfall): RunStep[] {
  const result: RunStep[] = [];
  for (const step of waterfall.steps) {
    const latest = step.attempts.at(-1);
    if (latest === undefined || latest.status === "running" || step.durationMs === null) break;
    result.push({
      id: step.id,
      index: step.index,
      kind: step.kind,
      name: step.name,
      status: latest.status,
      startOffsetMs: step.startOffsetMs,
      durationMs: step.durationMs,
      attempt: latest.attempt,
      ...(latest.error === undefined ? {} : { error: latest.error }),
    });
  }
  return result;
}
