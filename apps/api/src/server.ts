import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import { ZodError } from "zod";
import { HttpError } from "./errors.js";
import { registerRequestTelemetry } from "./obs/telemetry.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerApprovalRoutes } from "./routes/approvals.js";
import { registerEvaluationRoutes } from "./routes/evaluations.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerTraceRoutes } from "./routes/traces.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import type {
  AgentStore,
  ApprovalStore,
  EvaluationStore,
  RunStore,
  TraceStore,
  WorkspaceStore,
} from "./store/types.js";

export interface ServerOptions {
  store: WorkspaceStore;
  agents: AgentStore;
  runs: RunStore;
  traces: TraceStore;
  /** Evaluation routes are registered only when a store is given. */
  evaluations?: EvaluationStore;
  /** Approval routes are registered only when a store is given. */
  approvals?: ApprovalStore;
  logger?: FastifyServerOptions["logger"];
  /** Called once for every registered route (HEAD routes Fastify adds for GET excluded); used for the route inventory in docs/api.md. */
  onRoute?: (route: { method: string; url: string }) => void;
}

export function buildServer({
  store,
  agents,
  runs,
  traces,
  evaluations,
  approvals,
  logger = true,
  onRoute,
}: ServerOptions) {
  // Fastify's default request serializer logs method and URL only, never headers,
  // so bearer tokens stay out of the logs.
  const app = Fastify({ logger });
  if (onRoute !== undefined) {
    app.addHook("onRoute", (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        if (method !== "HEAD") onRoute({ method, url: route.url });
      }
    });
  }
  registerRequestTelemetry(app);

  app.setErrorHandler((error: FastifyError | HttpError | ZodError, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: "validation_failed",
          message: "The request is invalid.",
          details: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        },
      });
    }
    if (error.statusCode !== undefined && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: { code: "bad_request", message: error.message } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: "internal_error", message: "Something went wrong." } });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: "not_found", message: "Route not found." } }),
  );

  app.get("/health", async () => ({ status: "ok" }));
  registerWorkspaceRoutes(app, store);
  registerAgentRoutes(app, store, agents);
  registerRunRoutes(app, store, agents, runs, traces);
  registerTraceRoutes(app, store, runs, traces);
  if (approvals !== undefined) registerApprovalRoutes(app, store, approvals);
  if (evaluations !== undefined) {
    registerEvaluationRoutes(app, { store, agents, runs, traces, evaluations });
  }

  return app;
}
