/**
 * Telemetry settings read from the environment.
 *
 * - `AGENTLEDGER_OTEL`: `off` (default), `otlp` or `console`.
 * - `AGENTLEDGER_OTEL_METRIC_INTERVAL_MS`: how often metrics are exported,
 *   1,000–3,600,000 ms (default 60,000).
 * - `OTEL_SERVICE_NAME`: overrides the service name the process passes in.
 * - `AGENTLEDGER_VERSION`: optional `service.version` resource attribute.
 *
 * With `otlp`, the exporters read the standard `OTEL_EXPORTER_OTLP_*`
 * variables (endpoint, headers, timeout); nothing about them is parsed here.
 */
export const TELEMETRY_MODES = ["off", "otlp", "console"] as const;
export type TelemetryMode = (typeof TELEMETRY_MODES)[number];

export interface TelemetryConfig {
  mode: TelemetryMode;
  serviceName: string;
  serviceVersion: string | null;
  metricIntervalMs: number;
}

export const DEFAULT_METRIC_INTERVAL_MS = 60_000;
export const MIN_METRIC_INTERVAL_MS = 1_000;
export const MAX_METRIC_INTERVAL_MS = 3_600_000;

export class TelemetryConfigError extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = "TelemetryConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const SERVICE_NAME = /^[a-z][a-z0-9._-]{0,62}$/;

export function readTelemetryConfig(serviceName: string, env: Env): TelemetryConfig {
  const rawMode = (env.AGENTLEDGER_OTEL ?? "").trim().toLowerCase();
  const mode = rawMode === "" ? "off" : rawMode;
  if (!isMode(mode)) {
    throw new TelemetryConfigError(
      "AGENTLEDGER_OTEL",
      `AGENTLEDGER_OTEL must be one of ${TELEMETRY_MODES.join(", ")}.`,
    );
  }

  const name = (env.OTEL_SERVICE_NAME ?? "").trim() || serviceName;
  if (!SERVICE_NAME.test(name)) {
    throw new TelemetryConfigError(
      "OTEL_SERVICE_NAME",
      "The service name must be 1–63 lowercase letters, digits, dots, dashes or underscores.",
    );
  }

  const rawInterval = (env.AGENTLEDGER_OTEL_METRIC_INTERVAL_MS ?? "").trim();
  let metricIntervalMs = DEFAULT_METRIC_INTERVAL_MS;
  if (rawInterval !== "") {
    metricIntervalMs = /^\d+$/.test(rawInterval) ? Number(rawInterval) : Number.NaN;
    if (
      !Number.isSafeInteger(metricIntervalMs) ||
      metricIntervalMs < MIN_METRIC_INTERVAL_MS ||
      metricIntervalMs > MAX_METRIC_INTERVAL_MS
    ) {
      throw new TelemetryConfigError(
        "AGENTLEDGER_OTEL_METRIC_INTERVAL_MS",
        `AGENTLEDGER_OTEL_METRIC_INTERVAL_MS must be a whole number from ${MIN_METRIC_INTERVAL_MS} to ${MAX_METRIC_INTERVAL_MS}.`,
      );
    }
  }

  const version = (env.AGENTLEDGER_VERSION ?? "").trim();
  return { mode, serviceName: name, serviceVersion: version === "" ? null : version, metricIntervalMs };
}

function isMode(value: string): value is TelemetryMode {
  return (TELEMETRY_MODES as readonly string[]).includes(value);
}
