import { startTelemetry } from "@agentledger/telemetry";
import { PrismaClient } from "@prisma/client";
import { buildServer } from "./server.js";
import {
  PrismaAgentStore,
  PrismaEvaluationStore,
  PrismaRunStore,
  PrismaTraceStore,
  PrismaWorkspaceStore,
} from "./store/prisma.js";

// Started before anything else so the first requests are traced too; off
// unless AGENTLEDGER_OTEL is set (see the README's Observability section).
const telemetry = startTelemetry("agentledger-api");

const prisma = new PrismaClient();
const runs = new PrismaRunStore(prisma);
const app = buildServer({
  store: new PrismaWorkspaceStore(prisma),
  agents: new PrismaAgentStore(prisma),
  runs,
  approvals: runs,
  traces: new PrismaTraceStore(prisma),
  evaluations: new PrismaEvaluationStore(prisma),
});

app.addHook("onClose", async () => {
  await prisma.$disconnect();
  await telemetry.shutdown();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}

if (telemetry.mode !== "off") app.log.info({ telemetry: telemetry.mode, service: telemetry.serviceName }, "telemetry started");

const port = Number(process.env.API_PORT ?? 4000);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
