import { createHash } from "node:crypto";

import { z } from "zod";

import {
  FULL_PROFILE,
  QUICK_PROFILE,
  type PerformanceProfile,
  type ProfileWorkloadId,
} from "./profiles.ts";

export const availabilityReasons = [
  "unsupported-platform",
  "source-missing",
  "tool-unavailable",
  "measurement-failed",
] as const;

const finiteNonnegative = z.number().finite().nonnegative();
const positiveInteger = z.number().int().positive();
const rfc3339 = z.iso.datetime({ offset: true });

export const availabilitySchema = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("available", [
    z.object({ available: z.literal(true), value }).strict(),
    z
      .object({
        available: z.literal(false),
        reason: z.enum(availabilityReasons),
      })
      .strict(),
  ]);

export type Availability<T> =
  | { available: true; value: T }
  | { available: false; reason: (typeof availabilityReasons)[number] };

export const profileWorkloadIds = [
  ...QUICK_PROFILE.workloads.map(({ id }) => id),
  ...FULL_PROFILE.workloads.map(({ id }) => id),
] as [ProfileWorkloadId, ...ProfileWorkloadId[]];

const htmlArtifactSchema = z.discriminatedUnion("sourceBytes", [
  z
    .object({
      kind: z.literal("html"),
      sourceBytes: z.literal(1_048_576),
      expandedBytes: z.literal(1_048_576),
      fileCount: z.literal(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("html"),
      sourceBytes: z.literal(26_214_400),
      expandedBytes: z.literal(26_214_400),
      fileCount: z.literal(1),
    })
    .strict(),
]);
const zipArtifactSchema = z
  .object({
    kind: z.literal("zip"),
    sourceBytes: z.literal(26_214_400),
    expandedBytes: z.literal(104_857_600),
    fileCount: z.literal(100),
  })
  .strict();
const directoryArtifactSchema = z.discriminatedUnion("fileCount", [
  z
    .object({
      kind: z.literal("directory"),
      sourceBytes: z.literal(10_240),
      expandedBytes: z.literal(10_240),
      fileCount: z.literal(10),
    })
    .strict(),
  z
    .object({
      kind: z.literal("directory"),
      sourceBytes: z.literal(102_400),
      expandedBytes: z.literal(102_400),
      fileCount: z.literal(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal("directory"),
      sourceBytes: z.literal(1_024_000),
      expandedBytes: z.literal(1_024_000),
      fileCount: z.literal(1_000),
    })
    .strict(),
]);
const deployParametersSchema = z
  .object({
    artifact: z.union([
      htmlArtifactSchema,
      zipArtifactSchema,
      directoryArtifactSchema,
    ]),
    concurrency: z.union([z.literal(1), z.literal(2), z.literal(4)]),
  })
  .strict()
  .superRefine((parameters, context) => {
    const { artifact, concurrency } = parameters;
    const allowed =
      (artifact.kind === "html" && artifact.sourceBytes === 1_048_576) ||
      (artifact.kind === "directory" && artifact.fileCount === 100) ||
      concurrency === 1;
    if (!allowed) {
      context.addIssue({
        code: "custom",
        message: "This artifact shape only supports concurrency 1",
        path: ["concurrency"],
      });
    }
  });
const artifactReadParametersSchema = z
  .object({
    artifactBytes: z.literal(1_048_576),
    concurrency: z.union([z.literal(1), z.literal(10), z.literal(50)]),
    getPerBatch: z.literal(9),
    headPerBatch: z.literal(1),
    measuredSeconds: z.union([z.literal(30), z.null()]),
  })
  .strict();
const retentionParametersSchema = z
  .object({
    siteCount: z.union([z.literal(100), z.literal(1_000), z.literal(10_000)]),
    activeDueExpirePercent: z.literal(50),
    expiredDuePurgePercent: z.literal(25),
    activeNotDuePercent: z.literal(25),
    cloneTemplatePerSample: z.literal(true),
  })
  .strict();
const readSoakParametersSchema = z
  .object({
    artifactBytes: z.literal(1_048_576),
    concurrency: z.literal(50),
    getPerBatch: z.literal(9),
    headPerBatch: z.literal(1),
    measuredSeconds: z.literal(300),
  })
  .strict();

const metricsSchema = z
  .object({
    latencyMs: z
      .object({
        p50: finiteNonnegative,
        p95: finiteNonnegative,
        p99: finiteNonnegative,
      })
      .strict()
      .refine((value) => value.p50 <= value.p95 && value.p95 <= value.p99, {
        message: "Latency percentiles must be monotonic",
      }),
    throughputPerSecond: finiteNonnegative,
    throughputMiBPerSecond: availabilitySchema(finiteNonnegative),
    cpuUserSeconds: availabilitySchema(finiteNonnegative),
    cpuSystemSeconds: availabilitySchema(finiteNonnegative),
    cpuSecondsPerOperation: availabilitySchema(finiteNonnegative),
    peakRssBytes: availabilitySchema(finiteNonnegative),
    peakHeapUsedBytes: availabilitySchema(finiteNonnegative),
    eventLoopDelayMeanMs: availabilitySchema(finiteNonnegative),
    eventLoopDelayP50Ms: availabilitySchema(finiteNonnegative),
    eventLoopDelayP95Ms: availabilitySchema(finiteNonnegative),
    eventLoopDelayP99Ms: availabilitySchema(finiteNonnegative),
    mutationWaitP95Ms: availabilitySchema(finiteNonnegative),
    tempDiskPeakBytes: availabilitySchema(finiteNonnegative),
    sqliteBytes: availabilitySchema(finiteNonnegative),
    walBytes: availabilitySchema(finiteNonnegative),
    openFileDescriptorsPeak: availabilitySchema(finiteNonnegative),
    openFileDescriptorsBefore: availabilitySchema(finiteNonnegative),
    openFileDescriptorsAfter: availabilitySchema(finiteNonnegative),
    processes: z
      .object({
        server: z
          .object({
            cpuUserSeconds: finiteNonnegative,
            cpuSystemSeconds: finiteNonnegative,
            currentRssBytes: finiteNonnegative,
            peakRssBytes: finiteNonnegative,
            nativePeakRssBytes: finiteNonnegative,
          })
          .strict(),
        cli: availabilitySchema(
          z
            .object({
              cpuUserSeconds: finiteNonnegative,
              cpuSystemSeconds: finiteNonnegative,
              currentRssBytes: finiteNonnegative,
              peakRssBytes: finiteNonnegative,
            })
            .strict(),
        ),
      })
      .strict(),
    diskBytes: z
      .object({
        before: diskSnapshotSchema(),
        peak: diskSnapshotSchema(),
        after: diskSnapshotSchema(),
        peakMeasurement: z
          .object({
            database: z.literal("sampled"),
            wal: z.literal("sampled"),
            shm: z.literal("sampled"),
            artifacts: z.literal("sampled"),
            temporary: z.literal("exact-storage-lifecycle"),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

function diskSnapshotSchema() {
  return z
    .object({
      database: finiteNonnegative,
      wal: finiteNonnegative,
      shm: finiteNonnegative,
      artifacts: finiteNonnegative,
      temporary: finiteNonnegative,
      total: finiteNonnegative,
    })
    .strict();
}

const workloadBase = {
  id: z.enum(profileWorkloadIds),
  warmupCompleted: z.number().int().nonnegative(),
  completedSamples: z.number().int().nonnegative(),
  requiredSamples: positiveInteger,
  wallDurationMs: finiteNonnegative,
  fixtureVerified: z.literal(true),
  metrics: metricsSchema,
};

export const workloadResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...workloadBase,
      kind: z.literal("deploy"),
      parameters: deployParametersSchema,
    })
    .strict(),
  z
    .object({
      ...workloadBase,
      kind: z.literal("artifact-read"),
      parameters: artifactReadParametersSchema,
    })
    .strict(),
  z
    .object({
      ...workloadBase,
      kind: z.literal("retention-sweep"),
      parameters: retentionParametersSchema,
    })
    .strict(),
  z
    .object({
      ...workloadBase,
      kind: z.literal("read-soak"),
      parameters: readSoakParametersSchema,
    })
    .strict(),
]);

export type WorkloadResult = z.infer<typeof workloadResultSchema>;

export const comparisonMetrics = [
  "latency_p95",
  "cpu_per_operation",
  "throughput",
  "throughput_mib",
  "peak_rss",
  "event_loop_p95",
  "queue_wait_p95",
] as const;
export type ComparisonMetric = (typeof comparisonMetrics)[number];
export type ComparisonUnit =
  | "milliseconds"
  | "seconds_per_operation"
  | "requests_per_second"
  | "mibibytes_per_second"
  | "bytes";
export type ComparisonDirection =
  "increase_is_regression" | "decrease_is_regression";

export const comparisonDefinitions: ReadonlyArray<{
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
] as const;

const comparisonBase = {
  workloadId: z.enum(profileWorkloadIds),
  metric: z.enum(comparisonMetrics),
  unit: z.enum([
    "milliseconds",
    "seconds_per_operation",
    "requests_per_second",
    "mibibytes_per_second",
    "bytes",
  ]),
  direction: z.enum(["increase_is_regression", "decrease_is_regression"]),
};
export const incomparableReasons = [
  "no_baseline",
  "fingerprint_mismatch",
  "profile_mismatch",
  "current_unavailable",
  "baseline_unavailable",
  "below_resolution_floor",
  "insufficient_samples",
] as const;
export const comparisonResultSchema = z
  .discriminatedUnion("status", [
    z
      .object({
        ...comparisonBase,
        status: z.enum(["ok", "warning"]),
        baseline: finiteNonnegative,
        current: finiteNonnegative,
        changePercent: z.number().finite(),
        thresholdPercent: z.literal(20),
      })
      .strict(),
    z
      .object({
        ...comparisonBase,
        status: z.literal("incomparable"),
        baseline: z.union([finiteNonnegative, z.null()]),
        current: z.union([finiteNonnegative, z.null()]),
        changePercent: z.null(),
        reason: z.enum(incomparableReasons),
      })
      .strict(),
  ])
  .superRefine((comparison, context) => {
    const expected = comparisonDefinitions.find(
      ({ metric }) => metric === comparison.metric,
    );
    if (
      expected === undefined ||
      expected.unit !== comparison.unit ||
      expected.direction !== comparison.direction
    ) {
      context.addIssue({
        code: "custom",
        message: "Metric, unit, and direction do not match",
      });
    }
  });

export type ComparisonResult = z.infer<typeof comparisonResultSchema>;

export const machineIdentitySchema = z
  .object({
    platform: z.string().min(1),
    architecture: z.string().min(1),
    machineModel: availabilitySchema(z.string().trim().min(1)),
    cpuModel: z.string().trim().min(1),
    logicalCpuCount: positiveInteger,
    totalRamBytes: positiveInteger,
    nodeMajor: positiveInteger,
    profileName: z.enum(["quick", "full"]),
    profileVersion: z.literal(1),
  })
  .strict();
export type MachineIdentity = z.infer<typeof machineIdentitySchema>;

export const environmentSchema = machineIdentitySchema
  .extend({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    osVersion: z.string().min(1),
    nodeVersion: z.string().min(1),
    pnpmVersion: z.string().min(1),
  })
  .strict()
  .superRefine((environment, context) => {
    if (environment.fingerprint !== calculateFingerprint(environment)) {
      context.addIssue({
        code: "custom",
        message: "Fingerprint does not match the canonical machine identity",
        path: ["fingerprint"],
      });
    }
  });

const profileResultSchema = z
  .object({
    name: z.enum(["quick", "full"]),
    version: z.literal(1),
    identity: z.string().min(1),
    overridden: z.boolean(),
    commandTimeoutMs: positiveInteger,
  })
  .strict();

const cleanupSchema = z
  .object({
    childExited: z.boolean(),
    listenersClosed: z.boolean(),
    tempRootRemoved: z.boolean(),
    residueBytes: z.number().int().nonnegative(),
    workloadRootCount: z.number().int().nonnegative(),
    workloadRootsRemoved: z.boolean(),
    runLockReleased: z.boolean(),
  })
  .strict();

export const performanceResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: z.uuid(),
    status: z.enum(["complete", "incomplete"]),
    startedAt: rfc3339,
    completedAt: rfc3339,
    gitCommit: z.string().min(1),
    environment: environmentSchema,
    profile: profileResultSchema,
    workloads: z.array(workloadResultSchema),
    cleanup: cleanupSchema,
    comparisons: z.array(comparisonResultSchema),
    failure: z.union([
      z
        .object({ stage: z.string().min(1), message: z.string().min(1) })
        .strict(),
      z.null(),
    ]),
  })
  .strict()
  .superRefine((result, context) => {
    if ((result.status === "complete") !== (result.failure === null)) {
      context.addIssue({
        code: "custom",
        message:
          "Complete results cannot contain failure and incomplete results must contain one",
      });
    }
    if (result.environment.profileName !== result.profile.name) {
      context.addIssue({
        code: "custom",
        message: "Environment and result profile differ",
        path: ["environment", "profileName"],
      });
    }
    const standard =
      result.profile.name === "quick" ? QUICK_PROFILE : FULL_PROFILE;
    if (!result.profile.overridden) {
      if (
        result.profile.identity !== standard.identity ||
        result.profile.commandTimeoutMs !== standard.commandTimeoutMs
      ) {
        context.addIssue({
          code: "custom",
          message: "Standard profile identity or timeout differs",
          path: ["profile"],
        });
      }
      validateProfileCompleteness(
        result.workloads,
        standard,
        context,
        result.status === "complete",
      );
    }
    validateComparisonPairs(result.workloads, result.comparisons, context);
    for (const [index, workload] of result.workloads.entries()) {
      if (
        result.status === "complete" &&
        workload.completedSamples < workload.requiredSamples
      ) {
        context.addIssue({
          code: "custom",
          message: "A complete result has insufficient samples",
          path: ["workloads", index, "completedSamples"],
        });
      }
    }
  });

export type PerformanceResultV1 = z.infer<typeof performanceResultSchema>;

export const performanceBaselineSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    sourceRunId: z.uuid(),
    recordedAt: rfc3339,
    environment: environmentSchema,
    profile: profileResultSchema,
    workloads: z.array(workloadResultSchema),
  })
  .strict()
  .superRefine((baseline, context) => {
    const standard =
      baseline.profile.name === "quick" ? QUICK_PROFILE : FULL_PROFILE;
    if (baseline.profile.overridden) {
      context.addIssue({
        code: "custom",
        message: "An overridden profile cannot become a baseline",
        path: ["profile", "overridden"],
      });
    } else {
      if (
        baseline.profile.identity !== standard.identity ||
        baseline.profile.commandTimeoutMs !== standard.commandTimeoutMs
      ) {
        context.addIssue({
          code: "custom",
          message: "Baseline profile identity or timeout differs",
          path: ["profile"],
        });
      }
      validateProfileCompleteness(baseline.workloads, standard, context, true);
    }
  });
export type PerformanceBaselineV1 = z.infer<typeof performanceBaselineSchema>;

export function calculateFingerprint(identity: MachineIdentity): string {
  const canonical = JSON.stringify({
    platform: identity.platform,
    architecture: identity.architecture,
    cpuModel: identity.cpuModel.trim(),
    logicalCpuCount: identity.logicalCpuCount,
    totalRamBytes: identity.totalRamBytes,
    nodeMajor: identity.nodeMajor,
    profileName: identity.profileName,
    profileVersion: identity.profileVersion,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function validateProfileCompleteness(
  workloads: readonly WorkloadResult[],
  profile: PerformanceProfile,
  context: z.core.$RefinementCtx,
  requireComplete: boolean,
): void {
  const expected = profile.workloads.map(({ id }) => id);
  const actual = workloads.map(({ id }) => id);
  if (
    (requireComplete && actual.length !== expected.length) ||
    actual.length > expected.length ||
    actual.some((id, index) => id !== expected[index])
  ) {
    context.addIssue({
      code: "custom",
      message: `Workloads must exactly match ${profile.identity} declaration order`,
      path: ["workloads"],
    });
    return;
  }
  const definitions = requireComplete
    ? profile.workloads
    : profile.workloads.slice(0, workloads.length);
  for (const [index, definition] of definitions.entries()) {
    const result = workloads[index];
    if (
      result === undefined ||
      result.kind !== definition.kind ||
      JSON.stringify(result.parameters) !==
        JSON.stringify(definition.parameters) ||
      (requireComplete &&
        definition.warmup.kind === "samples" &&
        result.warmupCompleted < definition.warmup.value) ||
      (requireComplete &&
        definition.warmup.kind === "duration" &&
        result.warmupCompleted < 1) ||
      result.requiredSamples !== definition.requiredSamples
    ) {
      context.addIssue({
        code: "custom",
        message: `Workload ${definition.id} does not match the profile`,
        path: ["workloads", index],
      });
    }
  }
}

function validateComparisonPairs(
  workloads: readonly WorkloadResult[],
  comparisons: readonly ComparisonResult[],
  context: z.core.$RefinementCtx,
): void {
  const expected = workloads.flatMap(({ id }) =>
    comparisonMetrics.map((metric) => `${id}:${metric}`),
  );
  const actual = comparisons.map(
    ({ workloadId, metric }) => `${workloadId}:${metric}`,
  );
  if (
    actual.length !== expected.length ||
    actual.some((pair, index) => pair !== expected[index])
  ) {
    context.addIssue({
      code: "custom",
      message: "Comparison pairs are missing, duplicated, or out of order",
      path: ["comparisons"],
    });
  }
}
