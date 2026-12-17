import { metrics, trace } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_METRIC_INTERVAL_MS,
  TelemetryConfigError,
  readTelemetryConfig,
  startTelemetry,
} from "../src/index.js";

describe("readTelemetryConfig", () => {
  it("is off by default and keeps the process's service name", () => {
    expect(readTelemetryConfig("agentledger-api", {})).toEqual({
      mode: "off",
      serviceName: "agentledger-api",
      serviceVersion: null,
      metricIntervalMs: DEFAULT_METRIC_INTERVAL_MS,
    });
  });

  it("reads mode, service name, version and metric interval", () => {
    expect(
      readTelemetryConfig("agentledger-api", {
        AGENTLEDGER_OTEL: " OTLP ",
        OTEL_SERVICE_NAME: "agentledger-api-staging",
        AGENTLEDGER_VERSION: "1.0.0",
        AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "15000",
      }),
    ).toEqual({
      mode: "otlp",
      serviceName: "agentledger-api-staging",
      serviceVersion: "1.0.0",
      metricIntervalMs: 15_000,
    });
  });

  it.each([
    [{ AGENTLEDGER_OTEL: "on" }, "AGENTLEDGER_OTEL"],
    [{ AGENTLEDGER_OTEL: "jaeger" }, "AGENTLEDGER_OTEL"],
    [{ OTEL_SERVICE_NAME: "Agent Ledger" }, "OTEL_SERVICE_NAME"],
    [{ AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "999" }, "AGENTLEDGER_OTEL_METRIC_INTERVAL_MS"],
    [{ AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "3600001" }, "AGENTLEDGER_OTEL_METRIC_INTERVAL_MS"],
    [{ AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "1e4" }, "AGENTLEDGER_OTEL_METRIC_INTERVAL_MS"],
    [{ AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "-5000" }, "AGENTLEDGER_OTEL_METRIC_INTERVAL_MS"],
  ])("refuses %j", (env, variable) => {
    expect(() => readTelemetryConfig("agentledger-api", env)).toThrow(TelemetryConfigError);
    try {
      readTelemetryConfig("agentledger-api", env);
    } catch (error) {
      expect((error as TelemetryConfigError).variable).toBe(variable);
    }
  });

  it("accepts both interval bounds", () => {
    expect(readTelemetryConfig("w", { AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "1000" }).metricIntervalMs).toBe(1000);
    expect(readTelemetryConfig("w", { AGENTLEDGER_OTEL_METRIC_INTERVAL_MS: "3600000" }).metricIntervalMs).toBe(
      3_600_000,
    );
  });
});

describe("startTelemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    trace.disable();
    metrics.disable();
  });

  it("registers nothing when off", async () => {
    const telemetry = startTelemetry("agentledger-api", {});
    expect(telemetry.mode).toBe("off");
    const span = trace.getTracer("t").startSpan("noop");
    expect(span.isRecording()).toBe(false);
    span.end();
    await telemetry.shutdown();
  });

  it("records spans while running and unregisters on shutdown", async () => {
    // The console exporters print what they flush; keep test output quiet.
    vi.spyOn(console, "dir").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const telemetry = startTelemetry("agentledger-worker", { AGENTLEDGER_OTEL: "console" });
    expect(telemetry).toMatchObject({ mode: "console", serviceName: "agentledger-worker" });

    const span = trace.getTracer("t").startSpan("job");
    expect(span.isRecording()).toBe(true);
    span.end();
    metrics.getMeter("t").createCounter("jobs").add(1);

    await telemetry.shutdown();
    await telemetry.shutdown();
    expect(trace.getTracer("t").startSpan("after").isRecording()).toBe(false);
  });

  it("fails at startup on a bad setting", () => {
    expect(() => startTelemetry("agentledger-api", { AGENTLEDGER_OTEL: "yes" })).toThrow(/AGENTLEDGER_OTEL/);
  });
});
