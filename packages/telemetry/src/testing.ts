import { context, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  AggregationTemporality,
  MeterProvider,
  MetricReader,
  type DataPoint,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";

class CollectingReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

export interface TestTelemetry {
  /** Finished spans, oldest first. */
  spans(): ReadableSpan[];
  /** Every metric collected so far, flattened. */
  collectMetrics(): Promise<MetricData[]>;
  /** The data points of one metric (empty when it was never recorded). */
  points(name: string): Promise<DataPoint<unknown>[]>;
  clearSpans(): void;
  uninstall(): Promise<void>;
}

/**
 * Registers in-memory tracer and meter providers globally, for tests that
 * check what instrumented code reports. Call `uninstall` when done.
 */
export function installTestTelemetry(): TestTelemetry {
  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] });
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(tracerProvider);

  const reader = new CollectingReader();
  const meterProvider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(meterProvider);

  const collectMetrics = async () => {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
  };

  return {
    spans: () => spanExporter.getFinishedSpans(),
    collectMetrics,
    async points(name) {
      const metric = (await collectMetrics()).find((candidate) => candidate.descriptor.name === name);
      return metric === undefined ? [] : (metric.dataPoints as DataPoint<unknown>[]);
    },
    clearSpans: () => spanExporter.reset(),
    async uninstall() {
      await Promise.all([tracerProvider.shutdown(), meterProvider.shutdown()]);
      trace.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    },
  };
}
