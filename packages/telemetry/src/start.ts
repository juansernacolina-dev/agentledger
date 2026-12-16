import { metrics, trace } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, ConsoleSpanExporter, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { readTelemetryConfig, type TelemetryConfig, type TelemetryMode } from "./config.js";

export interface Telemetry {
  readonly mode: TelemetryMode;
  readonly serviceName: string;
  /** Flushes what is buffered and unregisters the providers. Safe to call twice. */
  shutdown(): Promise<void>;
}

/**
 * Starts tracing and metrics for one process, or nothing when telemetry is
 * off. The SDK is registered globally, so code that only depends on
 * `@opentelemetry/api` (spans, counters) starts reporting without changes;
 * with telemetry off those calls stay no-ops.
 *
 * Throws `TelemetryConfigError` for invalid settings, so a typo fails at
 * startup instead of silently turning telemetry off.
 */
export function startTelemetry(
  serviceName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Telemetry {
  const config = readTelemetryConfig(serviceName, env);
  if (config.mode === "off") {
    return { mode: "off", serviceName: config.serviceName, shutdown: async () => {} };
  }
  return startProviders(config);
}

function startProviders(config: TelemetryConfig): Telemetry {
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: config.serviceName,
    ...(config.serviceVersion === null ? {} : { [ATTR_SERVICE_VERSION]: config.serviceVersion }),
  });

  const spanExporter: SpanExporter = config.mode === "otlp" ? new OTLPTraceExporter() : new ConsoleSpanExporter();
  const metricExporter: PushMetricExporter =
    config.mode === "otlp" ? new OTLPMetricExporter() : new ConsoleMetricExporter();

  const tracerProvider = new NodeTracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor(spanExporter)],
  });
  // Registers the global tracer provider, the AsyncLocalStorage context
  // manager and the W3C trace-context propagator.
  tracerProvider.register();

  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: config.metricIntervalMs,
        exportTimeoutMillis: Math.min(30_000, config.metricIntervalMs),
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  let stopped: Promise<void> | null = null;
  return {
    mode: config.mode,
    serviceName: config.serviceName,
    shutdown() {
      stopped ??= Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]).then(() => {
        trace.disable();
        metrics.disable();
      });
      return stopped;
    },
  };
}
