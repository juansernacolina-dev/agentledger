import { startTelemetry, type TelemetryMode } from "@agentledger/telemetry";

/**
 * Run worker entry point. Queue consumers (BullMQ) are added once the
 * shared run contract and Redis connection are in place; evaluation
 * fixture runs currently execute inside the API.
 */
export function describeWorker(telemetry: TelemetryMode = "off"): string {
  return `agentledger-worker: idle (no queues registered, telemetry ${telemetry})`;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;

if (isMain) {
  // Same settings as the API (AGENTLEDGER_OTEL, OTEL_EXPORTER_OTLP_*), so
  // queue consumers report spans and metrics as soon as they exist.
  const telemetry = startTelemetry("agentledger-worker");
  console.log(describeWorker(telemetry.mode));
  await telemetry.shutdown();
}
