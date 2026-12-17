export {
  DEFAULT_METRIC_INTERVAL_MS,
  MAX_METRIC_INTERVAL_MS,
  MIN_METRIC_INTERVAL_MS,
  TELEMETRY_MODES,
  TelemetryConfigError,
  readTelemetryConfig,
  type TelemetryConfig,
  type TelemetryMode,
} from "./config.js";
export { startTelemetry, type Telemetry } from "./start.js";
