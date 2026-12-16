import {
  buildTraceWaterfall,
  redactTraceEvent,
  toRunSteps,
  TraceEventInputSchema,
} from "@agentledger/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HttpError, runNotFound } from "../errors.js";
import { record } from "../obs/telemetry.js";
import {
  InvalidTraceError,
  RunAwaitingApprovalError,
  RunNotAcceptingTraceError,
  RunNotFoundError,
  TraceConflictError,
  type RunStore,
  type TraceStore,
  type WorkspaceStore,
} from "../store/types.js";
import { toApprovalView } from "./approvals.js";
import { loadRun, toRunView } from "./runs.js";

/** Events per request; workers send a run's trace in batches. */
export const MAX_TRACE_BATCH = 100;

/** Page size limits for reading raw events. */
export const DEFAULT_TRACE_PAGE = 100;
export const MAX_TRACE_PAGE = 500;

const ListTraceQuery = z
  .object({
    /** Events with a sequence greater than this; omit to start at 0. */
    after: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TRACE_PAGE).default(DEFAULT_TRACE_PAGE),
  })
  .strict();

const AppendTraceBody = z
  .object({ events: z.array(TraceEventInputSchema).min(1).max(MAX_TRACE_BATCH) })
  .strict();

export function registerTraceRoutes(
  app: FastifyInstance,
  store: WorkspaceStore,
  runs: RunStore,
  traces: TraceStore,
): void {
  /**
   * The stored (redacted) events of a run in sequence order, paged with
   * `after` = the last sequence already read. `nextAfter` is null on the last
   * page; for a run that is still going, poll again with the last sequence.
   */
  app.get("/v1/workspaces/:workspaceId/runs/:runId/trace-events", async (request) => {
    const run = await loadRun(request, store, runs, "viewer");
    const query = ListTraceQuery.parse(request.query);
    const events = await traces.listTraceEvents(run.workspaceId, run.id);
    const from = query.after === undefined ? 0 : query.after + 1;
    const page = events.slice(from, from + query.limit);
    const last = page.at(-1);
    return {
      events: page,
      total: events.length,
      nextAfter: last !== undefined && last.sequence < events.length - 1 ? last.sequence : null,
    };
  });

  /**
   * Everything a reviewer needs to inspect a run in one response: the run
   * with its contract steps, and the waterfall (steps, every attempt with its
   * redacted input/output/error and timings, and a summary). Timings are
   * labelled by the run's `timingSource`, so fixture replays are never shown
   * as measurements. Works without any model key: it only reads stored data.
   */
  app.get("/v1/workspaces/:workspaceId/runs/:runId/trace", async (request) => {
    const run = await loadRun(request, store, runs, "viewer");
    const waterfall = buildTraceWaterfall(await traces.listTraceEvents(run.workspaceId, run.id));
    return {
      ...toRunView(run, toRunSteps(waterfall)),
      waterfall: { timingSource: run.timingSource, ...waterfall },
    };
  });

  /**
   * Appends trace events to a run. Inputs, outputs and errors are redacted
   * here, before anything reaches the store, and the response returns the
   * stored (redacted) events. Re-sending stored events is a no-op, so a
   * worker can retry a batch; 201 means something new was stored. A step
   * that finishes with `pending_approval` opens an approval request and
   * pauses the run; it must be the batch's last new event, and the run takes
   * no new events until a reviewer approves it. An event past the run budget
   * (steps, duration, retries) ends the run: the events before it are
   * stored, the run fails with the reason, and the response is 409
   * `budget_exceeded` with the breach and what was stored in `details`.
   */
  app.post("/v1/workspaces/:workspaceId/runs/:runId/trace-events", async (request, reply) => {
    const run = await loadRun(request, store, runs, "editor");
    const body = AppendTraceBody.parse(request.body);
    const events = body.events.map(redactTraceEvent).sort((a, b) => a.sequence - b.sequence);

    try {
      const result = await traces.appendTraceEvents({ workspaceId: run.workspaceId, runId: run.id, events });
      const counts = { stored: result.appended.length, replayed: result.replayed, approvalsOpened: result.approvals.length };
      if (result.budgetBreach !== null) {
        record.traceAppend("budget_exceeded", counts);
        throw new HttpError(409, "budget_exceeded", result.budgetBreach.message, {
          budget: run.budget,
          breach: result.budgetBreach,
          appended: result.appended.length,
          replayed: result.replayed,
          nextSequence: result.nextSequence,
          runStatus: "failed",
        });
      }
      record.traceAppend(result.appended.length > 0 ? "stored" : "replayed", counts);
      reply.code(result.appended.length > 0 ? 201 : 200);
      return {
        appended: result.appended.length,
        replayed: result.replayed,
        nextSequence: result.nextSequence,
        events: result.appended,
        approvals: result.approvals.map(toApprovalView),
      };
    } catch (error) {
      if (error instanceof RunAwaitingApprovalError) {
        record.traceAppend("awaiting_approval");
        throw new HttpError(409, "run_awaiting_approval", error.message);
      }
      if (error instanceof RunNotAcceptingTraceError) {
        record.traceAppend("not_accepting");
        throw new HttpError(409, "run_not_accepting_trace", error.message);
      }
      if (error instanceof TraceConflictError) {
        record.traceAppend("conflict");
        throw new HttpError(409, error.code, error.message, { nextSequence: error.nextSequence });
      }
      if (error instanceof InvalidTraceError) {
        record.traceAppend("invalid");
        throw new HttpError(422, "invalid_trace", error.message, error.issues);
      }
      if (error instanceof RunNotFoundError) throw runNotFound();
      throw error;
    }
  });
}
