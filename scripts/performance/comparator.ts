import type {
  Availability,
  ComparisonMetric,
  ComparisonResult,
  PerformanceBaselineV1,
  WorkloadResult,
} from "./schema.ts";
import { comparisonDefinitions } from "./schema.ts";

export function comparePerformance(
  workloads: readonly WorkloadResult[],
  environment: { fingerprint: string },
  profile: { identity: string; overridden: boolean },
  baseline: PerformanceBaselineV1 | null,
): ComparisonResult[] {
  return workloads.flatMap((workload) =>
    comparisonDefinitions.map((definition): ComparisonResult => {
      const current = metricValue(workload, definition.metric);
      const baselineWorkload = baseline?.workloads.find(
        ({ id }) => id === workload.id,
      );
      const previous =
        baselineWorkload === undefined
          ? null
          : metricValue(baselineWorkload, definition.metric);
      const common = {
        workloadId: workload.id,
        metric: definition.metric,
        unit: definition.unit,
        direction: definition.direction,
      } as const;

      if (baseline === null) {
        return incomparable(
          common,
          "no_baseline",
          null,
          availableValue(current),
        );
      }
      if (
        baseline.profile.identity !== profile.identity ||
        profile.overridden
      ) {
        return incomparable(
          common,
          "profile_mismatch",
          availableValue(previous),
          availableValue(current),
        );
      }
      if (baseline.environment.fingerprint !== environment.fingerprint) {
        return incomparable(
          common,
          "fingerprint_mismatch",
          availableValue(previous),
          availableValue(current),
        );
      }
      if (
        workload.completedSamples < workload.requiredSamples ||
        (baselineWorkload !== undefined &&
          baselineWorkload.completedSamples < baselineWorkload.requiredSamples)
      ) {
        return incomparable(
          common,
          "insufficient_samples",
          availableValue(previous),
          availableValue(current),
        );
      }
      if (previous === null || !previous.available) {
        return incomparable(
          common,
          "baseline_unavailable",
          null,
          availableValue(current),
        );
      }
      if (!current.available) {
        return incomparable(
          common,
          "current_unavailable",
          previous.value,
          null,
        );
      }
      if (previous.value < definition.floor) {
        return incomparable(
          common,
          "below_resolution_floor",
          previous.value,
          current.value,
        );
      }
      const fraction =
        definition.direction === "increase_is_regression"
          ? (current.value - previous.value) / previous.value
          : (previous.value - current.value) / previous.value;
      const changePercent = fraction * 100;
      return {
        ...common,
        status: changePercent > 20 ? "warning" : "ok",
        baseline: previous.value,
        current: current.value,
        changePercent,
        thresholdPercent: 20,
      };
    }),
  );
}

type NumericMetric = Availability<number>;

function metricValue(
  workload: WorkloadResult,
  metric: ComparisonMetric,
): NumericMetric {
  switch (metric) {
    case "latency_p95":
      return { available: true, value: workload.metrics.latencyMs.p95 };
    case "cpu_per_operation":
      return workload.metrics.cpuSecondsPerOperation;
    case "throughput":
      return { available: true, value: workload.metrics.throughputPerSecond };
    case "throughput_mib":
      return workload.metrics.throughputMiBPerSecond;
    case "peak_rss":
      return workload.metrics.peakRssBytes;
    case "event_loop_p95":
      return workload.metrics.eventLoopDelayP95Ms;
    case "queue_wait_p95":
      return workload.metrics.mutationWaitP95Ms;
  }
}

function availableValue(value: NumericMetric | null): number | null {
  return value?.available === true ? value.value : null;
}

function incomparable(
  common: Pick<
    ComparisonResult,
    "workloadId" | "metric" | "unit" | "direction"
  >,
  reason: Extract<ComparisonResult, { status: "incomparable" }>["reason"],
  baseline: number | null,
  current: number | null,
): ComparisonResult {
  return {
    ...common,
    status: "incomparable",
    baseline,
    current,
    changePercent: null,
    reason,
  };
}
