import {
  calculateFingerprint,
  type ComparisonDirection,
  type ComparisonMetric,
  type ComparisonUnit,
  type PerformanceResultV1,
  type WorkloadResult,
} from "../performance/schema.ts";

type TestPerformanceProfile = {
  name: "quick" | "full";
  version: 1;
  identity: "quick-v1" | "full-v1";
  overridden: false;
  commandTimeoutMs: number;
  workloads: readonly TestWorkloadDefinition[];
};

type TestWorkloadDefinition = {
  id: WorkloadResult["id"];
  kind: WorkloadResult["kind"];
  parameters: WorkloadResult["parameters"];
  warmup:
    | { kind: "samples"; value: number }
    | { kind: "duration"; milliseconds: 5_000 };
  requiredSamples: number;
};

// This is a deliberately hand-maintained oracle copied from the approved PM/arch v1
// contract. Do not derive it from profiles.ts: profile drift must make tests fail.
export const TEST_QUICK_PROFILE: TestPerformanceProfile = {
  name: "quick",
  version: 1,
  identity: "quick-v1",
  overridden: false,
  commandTimeoutMs: 1_200_000,
  workloads: [
    deploy("quick.deploy.html-1m.c1", "html", 1_048_576, 1_048_576, 1, 1, 1, 5),
    deploy("quick.deploy.html-1m.c2", "html", 1_048_576, 1_048_576, 1, 2, 1, 5),
    deploy("quick.deploy.html-1m.c4", "html", 1_048_576, 1_048_576, 1, 4, 1, 5),
    read("quick.read.c1", 1, null, { kind: "samples", value: 20 }, 200),
    read("quick.read.c10", 10, null, { kind: "samples", value: 20 }, 200),
    read("quick.read.c50", 50, null, { kind: "samples", value: 20 }, 200),
    retention("quick.retention.100", 100, 3),
    retention("quick.retention.1000", 1_000, 3),
  ],
};

export const TEST_FULL_PROFILE: TestPerformanceProfile = {
  name: "full",
  version: 1,
  identity: "full-v1",
  overridden: false,
  commandTimeoutMs: 7_200_000,
  workloads: [
    deploy("full.deploy.html-1m.c1", "html", 1_048_576, 1_048_576, 1, 1, 2, 20),
    deploy("full.deploy.html-1m.c2", "html", 1_048_576, 1_048_576, 1, 2, 2, 20),
    deploy("full.deploy.html-1m.c4", "html", 1_048_576, 1_048_576, 1, 4, 2, 20),
    deploy(
      "full.deploy.html-25m.c1",
      "html",
      26_214_400,
      26_214_400,
      1,
      1,
      2,
      20,
    ),
    deploy(
      "full.deploy.zip-25m-expanded-100m.c1",
      "zip",
      26_214_400,
      104_857_600,
      100,
      1,
      2,
      20,
    ),
    deploy("full.deploy.dir-10.c1", "directory", 10_240, 10_240, 10, 1, 2, 20),
    deploy(
      "full.deploy.dir-100.c1",
      "directory",
      102_400,
      102_400,
      100,
      1,
      2,
      20,
    ),
    deploy(
      "full.deploy.dir-100.c2",
      "directory",
      102_400,
      102_400,
      100,
      2,
      2,
      20,
    ),
    deploy(
      "full.deploy.dir-100.c4",
      "directory",
      102_400,
      102_400,
      100,
      4,
      2,
      20,
    ),
    deploy(
      "full.deploy.dir-1000.c1",
      "directory",
      1_024_000,
      1_024_000,
      1_000,
      1,
      2,
      20,
    ),
    read(
      "full.read.c1",
      1,
      30,
      { kind: "duration", milliseconds: 5_000 },
      1_000,
    ),
    read(
      "full.read.c10",
      10,
      30,
      { kind: "duration", milliseconds: 5_000 },
      1_000,
    ),
    read(
      "full.read.c50",
      50,
      30,
      { kind: "duration", milliseconds: 5_000 },
      1_000,
    ),
    retention("full.retention.100", 100, 5),
    retention("full.retention.1000", 1_000, 5),
    retention("full.retention.10000", 10_000, 5),
    {
      id: "full.soak.c50",
      kind: "read-soak",
      parameters: {
        artifactBytes: 1_048_576,
        concurrency: 50,
        getPerBatch: 9,
        headPerBatch: 1,
        measuredSeconds: 300,
      },
      warmup: { kind: "duration", milliseconds: 5_000 },
      requiredSamples: 1_000,
    },
  ],
};

export const TEST_COMPARISON_DEFINITIONS: ReadonlyArray<{
  metric: ComparisonMetric;
  unit: ComparisonUnit;
  direction: ComparisonDirection;
  floor: number;
}> = [
  {
    metric: "latency_p95",
    unit: "milliseconds",
    direction: "increase_is_regression",
    floor: 1,
  },
  {
    metric: "cpu_per_operation",
    unit: "seconds_per_operation",
    direction: "increase_is_regression",
    floor: 0.0001,
  },
  {
    metric: "throughput",
    unit: "requests_per_second",
    direction: "decrease_is_regression",
    floor: 0.01,
  },
  {
    metric: "throughput_mib",
    unit: "mibibytes_per_second",
    direction: "decrease_is_regression",
    floor: 0.01,
  },
  {
    metric: "peak_rss",
    unit: "bytes",
    direction: "increase_is_regression",
    floor: 1_048_576,
  },
  {
    metric: "event_loop_p95",
    unit: "milliseconds",
    direction: "increase_is_regression",
    floor: 1,
  },
  {
    metric: "queue_wait_p95",
    unit: "milliseconds",
    direction: "increase_is_regression",
    floor: 1,
  },
];

export function completeResult(
  profile: TestPerformanceProfile,
): PerformanceResultV1 {
  const identity = {
    platform: "test",
    architecture: "test-arch",
    machineModel: { available: true as const, value: "test-machine" },
    cpuModel: "test cpu",
    logicalCpuCount: 4,
    totalRamBytes: 8_589_934_592,
    nodeMajor: 24,
    profileName: profile.name,
    profileVersion: 1 as const,
  };
  const workloads = profile.workloads.map((definition): WorkloadResult => {
    const workloadMetrics = metrics();
    if (definition.kind === "deploy") {
      workloadMetrics.processes.cli = {
        available: true,
        value: {
          cpuUserSeconds: 1,
          cpuSystemSeconds: 0.2,
          currentRssBytes: 40 * 1_048_576,
          peakRssBytes: 45 * 1_048_576,
        },
      };
    }
    if (definition.kind === "retention-sweep") {
      workloadMetrics.diskBytes.after.artifacts =
        workloadMetrics.diskBytes.before.artifacts / 2;
      workloadMetrics.diskBytes.after.temporary = 0;
      workloadMetrics.diskBytes.after.total =
        workloadMetrics.diskBytes.after.database +
        workloadMetrics.diskBytes.after.wal +
        workloadMetrics.diskBytes.after.shm +
        workloadMetrics.diskBytes.after.artifacts;
    }
    return {
      id: definition.id,
      kind: definition.kind,
      parameters: definition.parameters,
      warmupCompleted:
        definition.warmup.kind === "samples" ? definition.warmup.value : 1,
      completedSamples: definition.requiredSamples,
      requiredSamples: definition.requiredSamples,
      wallDurationMs: definition.kind === "read-soak" ? 300_000 : 1_000,
      fixtureVerified: true,
      metrics: workloadMetrics,
    } as WorkloadResult;
  });
  const environment = {
    ...identity,
    fingerprint: calculateFingerprint(identity),
    osVersion: "test-os",
    nodeVersion: "24.0.0",
    pnpmVersion: "11.19.0",
  };
  const resultProfile = {
    name: profile.name,
    version: 1 as const,
    identity: profile.identity,
    overridden: profile.overridden,
    commandTimeoutMs: profile.commandTimeoutMs,
  };
  return {
    schemaVersion: 1,
    runId: "00000000-0000-4000-8000-000000000001",
    status: "complete",
    startedAt: "2026-08-20T00:00:00.000Z",
    completedAt: "2026-08-20T00:01:00.000Z",
    gitCommit: "0123456789abcdef",
    environment,
    profile: resultProfile,
    workloads,
    cleanup: {
      childExited: true,
      listenersClosed: true,
      tempRootRemoved: true,
      residueBytes: 0,
      workloadRootCount: 1,
      workloadRootsRemoved: true,
      runLockReleased: true,
    },
    comparisons: workloads.flatMap((workload) =>
      TEST_COMPARISON_DEFINITIONS.map((definition) => ({
        workloadId: workload.id,
        metric: definition.metric,
        unit: definition.unit,
        direction: definition.direction,
        status: "incomparable" as const,
        baseline: null,
        current: testMetricValue(workload, definition.metric),
        changePercent: null,
        reason: "no_baseline" as const,
      })),
    ),
    failure: null,
  };
}

function testMetricValue(
  workload: WorkloadResult,
  metric: ComparisonMetric,
): number | null {
  switch (metric) {
    case "latency_p95":
      return workload.metrics.latencyMs.p95;
    case "cpu_per_operation":
      return available(workload.metrics.cpuSecondsPerOperation);
    case "throughput":
      return workload.metrics.throughputPerSecond;
    case "throughput_mib":
      return available(workload.metrics.throughputMiBPerSecond);
    case "peak_rss":
      return available(workload.metrics.peakRssBytes);
    case "event_loop_p95":
      return available(workload.metrics.eventLoopDelayP95Ms);
    case "queue_wait_p95":
      return available(workload.metrics.mutationWaitP95Ms);
  }
}

function available(
  value: { available: true; value: number } | { available: false },
): number | null {
  return value.available ? value.value : null;
}

function deploy(
  id: WorkloadResult["id"],
  kind: "html" | "zip" | "directory",
  sourceBytes: 1_048_576 | 26_214_400 | 10_240 | 102_400 | 1_024_000,
  expandedBytes:
    1_048_576 | 26_214_400 | 104_857_600 | 10_240 | 102_400 | 1_024_000,
  fileCount: 1 | 10 | 100 | 1_000,
  concurrency: 1 | 2 | 4,
  warmup: number,
  requiredSamples: number,
): TestWorkloadDefinition {
  return {
    id,
    kind: "deploy",
    parameters: {
      artifact: { kind, sourceBytes, expandedBytes, fileCount },
      concurrency,
    } as WorkloadResult["parameters"],
    warmup: { kind: "samples", value: warmup },
    requiredSamples,
  };
}

function read(
  id: WorkloadResult["id"],
  concurrency: 1 | 10 | 50,
  measuredSeconds: 30 | null,
  warmup: TestWorkloadDefinition["warmup"],
  requiredSamples: number,
): TestWorkloadDefinition {
  return {
    id,
    kind: "artifact-read",
    parameters: {
      artifactBytes: 1_048_576,
      concurrency,
      getPerBatch: 9,
      headPerBatch: 1,
      measuredSeconds,
    },
    warmup,
    requiredSamples,
  };
}

function retention(
  id: WorkloadResult["id"],
  siteCount: 100 | 1_000 | 10_000,
  requiredSamples: number,
): TestWorkloadDefinition {
  return {
    id,
    kind: "retention-sweep",
    parameters: {
      siteCount,
      activeDueExpirePercent: 50,
      expiredDuePurgePercent: 25,
      activeNotDuePercent: 25,
      cloneTemplatePerSample: true,
    },
    warmup: { kind: "samples", value: 1 },
    requiredSamples,
  };
}

export function metrics(): WorkloadResult["metrics"] {
  const available = (value: number) => ({ available: true as const, value });
  return {
    latencyMs: { p50: 5, p95: 10, p99: 20 },
    throughputPerSecond: 100,
    throughputMiBPerSecond: available(100),
    cpuUserSeconds: available(1),
    cpuSystemSeconds: available(0.5),
    cpuSecondsPerOperation: available(0.001),
    peakRssBytes: available(100 * 1_048_576),
    peakHeapUsedBytes: available(50 * 1_048_576),
    eventLoopDelayMeanMs: available(2),
    eventLoopDelayP50Ms: available(3),
    eventLoopDelayP95Ms: available(5),
    eventLoopDelayP99Ms: available(8),
    mutationWaitP95Ms: available(2),
    tempDiskPeakBytes: available(40),
    sqliteBytes: available(2_000),
    walBytes: available(500),
    openFileDescriptorsPeak: available(20),
    openFileDescriptorsBefore: available(18),
    openFileDescriptorsAfter: available(18),
    processes: {
      server: {
        cpuUserSeconds: 1,
        cpuSystemSeconds: 0.5,
        currentRssBytes: 90 * 1_048_576,
        peakRssBytes: 100 * 1_048_576,
        nativePeakRssBytes: 95 * 1_048_576,
      },
      cli: { available: false, reason: "source-missing" },
    },
    diskBytes: {
      before: disk(100),
      peak: disk(200),
      after: disk(150),
      peakMeasurement: {
        database: "sampled",
        wal: "sampled",
        shm: "sampled",
        artifacts: "sampled",
        temporary: "exact-storage-lifecycle",
      },
    },
  };
}

function disk(total: number) {
  return {
    database: total / 5,
    wal: total / 5,
    shm: total / 5,
    artifacts: total / 5,
    temporary: total / 5,
    total,
  };
}
