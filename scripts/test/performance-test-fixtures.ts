import { comparePerformance } from "../performance/comparator.ts";
import type { PerformanceProfile } from "../performance/profiles.ts";
import {
  calculateFingerprint,
  type PerformanceResultV1,
  type WorkloadResult,
} from "../performance/schema.ts";

export function completeResult(
  profile: PerformanceProfile,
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
    },
    comparisons: comparePerformance(
      workloads,
      environment,
      resultProfile,
      null,
    ),
    failure: null,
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
