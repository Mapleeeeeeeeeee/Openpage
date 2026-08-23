import { createWriteStream } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { DiskHighWaterObserver } from "./process-harness.ts";
import type {
  PerformanceProcessHarness,
  ChildTelemetry,
  CliResourceUsage,
  DiskSnapshot,
  RetentionSweepTelemetry,
} from "./process-harness.ts";
import type { Availability, WorkloadResult } from "./schema.ts";
import type { PerformanceProfile, WorkloadDefinition } from "./profiles.ts";
import {
  verifyDirectoryFixture,
  verifyZipFixture,
} from "./fixture-verifier.ts";
import {
  freshProcessPeakRssBytes,
  SampledRssHighWater,
  SingleFlightPoller,
  type ProcessResourceSnapshot,
} from "./resource-sampler.ts";

export async function runProfileWorkloads(
  harness: PerformanceProcessHarness,
  profile: PerformanceProfile,
  observer: {
    workloadStarted?(id: string): void;
    workloadCompleted?(id: string): void;
  } = {},
): Promise<WorkloadResult[]> {
  const fixtureDirectory = path.join(harness.tempRoot, "fixtures");
  await mkdir(fixtureDirectory, { recursive: true });
  const oneMiBHtml = path.join(fixtureDirectory, "one-mib.html");
  await createSizedHtml(oneMiBHtml, 1_048_576);
  const results: WorkloadResult[] = [];
  for (const workload of profile.workloads) {
    await harness.restartServer(false);
    let readArtifactUrl = "";
    if (workload.kind === "artifact-read" || workload.kind === "read-soak") {
      const setupArtifactUrl = await deployFixture(harness, oneMiBHtml);
      const artifactPath = new URL(setupArtifactUrl).pathname;
      await harness.restartServer(true);
      readArtifactUrl = new URL(artifactPath, harness.artifactUrl).href;
    }
    observer.workloadStarted?.(workload.id);
    results.push(
      await runWorkload(harness, workload, fixtureDirectory, readArtifactUrl),
    );
    observer.workloadCompleted?.(workload.id);
  }
  return results;
}

async function runWorkload(
  harness: PerformanceProcessHarness,
  definition: WorkloadDefinition,
  fixtureDirectory: string,
  readArtifactUrl: string,
): Promise<WorkloadResult> {
  switch (definition.kind) {
    case "deploy":
      return await runDeploy(
        harness,
        definition as WorkloadDefinition<"deploy">,
        fixtureDirectory,
      );
    case "artifact-read":
      return await runReads(
        harness,
        definition as WorkloadDefinition<"artifact-read">,
        readArtifactUrl,
      );
    case "retention-sweep":
      return await runRetention(
        harness,
        definition as WorkloadDefinition<"retention-sweep">,
      );
    case "read-soak":
      return await runSoak(
        harness,
        definition as WorkloadDefinition<"read-soak">,
        readArtifactUrl,
      );
  }
}

async function runDeploy(
  harness: PerformanceProcessHarness,
  definition: WorkloadDefinition<"deploy">,
  fixtureDirectory: string,
): Promise<WorkloadResult> {
  const fixture = await deployFixtureFor(definition, fixtureDirectory);
  const warmupCount =
    definition.warmup.kind === "samples" ? definition.warmup.value : 1;
  for (let index = 0; index < warmupCount; index += 1) {
    await runConcurrentDeploys(
      harness,
      fixture,
      definition.parameters.concurrency,
      definition.parameters.concurrency,
    );
  }
  await harness.restartServer(false);
  const cliResources: CliResourceUsage[] = [];
  const result = await measureWorkload(
    harness,
    definition,
    definition.requiredSamples,
    async () => {
      const measured = await runConcurrentDeploys(
        harness,
        fixture,
        definition.parameters.concurrency,
        definition.requiredSamples,
      );
      cliResources.push(...measured.resources);
      return measured.latencies;
    },
    warmupCount,
    definition.parameters.artifact.sourceBytes,
  );
  return {
    ...result,
    metrics: {
      ...result.metrics,
      processes: {
        ...result.metrics.processes,
        cli: available({
          cpuUserSeconds: cliResources.reduce(
            (sum, value) => sum + value.cpuUserSeconds,
            0,
          ),
          cpuSystemSeconds: cliResources.reduce(
            (sum, value) => sum + value.cpuSystemSeconds,
            0,
          ),
          currentRssBytes: Math.max(
            ...cliResources.map(({ currentRssBytes }) => currentRssBytes),
          ),
          peakRssBytes: Math.max(
            ...cliResources.map(({ peakRssBytes }) => peakRssBytes),
          ),
        }),
      },
    },
  };
}

async function runConcurrentDeploys(
  harness: PerformanceProcessHarness,
  fixture: string,
  concurrency: number,
  count: number,
): Promise<{ latencies: number[]; resources: CliResourceUsage[] }> {
  const latencies: number[] = [];
  const resources: CliResourceUsage[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < count) {
        next += 1;
        const result = await harness.runCli([
          "--api-url",
          harness.managementUrl,
          "--json",
          "deploy",
          fixture,
        ]);
        latencies.push(result.wallDurationMs);
        resources.push(result.resources);
      }
    }),
  );
  return { latencies, resources };
}

async function runReads(
  harness: PerformanceProcessHarness,
  definition: WorkloadDefinition<"artifact-read">,
  artifactUrl: string,
): Promise<WorkloadResult> {
  const client = new PersistentReadClient(definition.parameters.concurrency);
  const warmupCompleted = await runReadWarmup(artifactUrl, definition, client);
  await client.close();
  const artifactPath = new URL(artifactUrl).pathname;
  await harness.restartServer(true);
  const measuredArtifactUrl = new URL(artifactPath, harness.artifactUrl).href;
  const measuredClient = new PersistentReadClient(
    definition.parameters.concurrency,
  );
  return await measureWorkload(
    harness,
    definition,
    definition.requiredSamples,
    async () => {
      const measuredSeconds = definition.parameters.measuredSeconds;
      try {
        return await readRequests(
          {
            artifactUrl: measuredArtifactUrl,
            concurrency: definition.parameters.concurrency,
            minimum: definition.requiredSamples,
            durationMs:
              measuredSeconds === null ? null : measuredSeconds * 1_000,
          },
          measuredClient,
        );
      } finally {
        await measuredClient.close();
      }
    },
    warmupCompleted,
    definition.parameters.artifactBytes * 0.9,
  );
}

async function runSoak(
  harness: PerformanceProcessHarness,
  definition: WorkloadDefinition<"read-soak">,
  artifactUrl: string,
): Promise<WorkloadResult> {
  const client = new PersistentReadClient(definition.parameters.concurrency);
  const warmupCompleted = await runReadWarmup(artifactUrl, definition, client);
  await client.close();
  const artifactPath = new URL(artifactUrl).pathname;
  await harness.restartServer(true);
  const measuredArtifactUrl = new URL(artifactPath, harness.artifactUrl).href;
  const measuredClient = new PersistentReadClient(
    definition.parameters.concurrency,
  );
  return await measureWorkload(
    harness,
    definition,
    definition.requiredSamples,
    async () => {
      try {
        return await readRequests(
          {
            artifactUrl: measuredArtifactUrl,
            concurrency: definition.parameters.concurrency,
            minimum: definition.requiredSamples,
            durationMs: definition.parameters.measuredSeconds * 1_000,
          },
          measuredClient,
        );
      } finally {
        await measuredClient.close();
      }
    },
    warmupCompleted,
    definition.parameters.artifactBytes * 0.9,
  );
}

async function runReadWarmup(
  artifactUrl: string,
  definition:
    WorkloadDefinition<"artifact-read"> | WorkloadDefinition<"read-soak">,
  client: PersistentReadClient,
): Promise<number> {
  if (definition.warmup.kind === "samples") {
    return (
      await readRequests(
        {
          artifactUrl,
          concurrency: definition.parameters.concurrency,
          minimum: definition.warmup.value,
          durationMs: null,
        },
        client,
      )
    ).length;
  }
  return (
    await readRequests(
      {
        artifactUrl,
        concurrency: definition.parameters.concurrency,
        minimum: 1,
        durationMs: definition.warmup.milliseconds,
      },
      client,
    )
  ).length;
}

async function readRequests(
  input: {
    artifactUrl: string;
    concurrency: number;
    minimum: number;
    durationMs: number | null;
  },
  client: PersistentReadClient,
): Promise<number[]> {
  const latencies: number[] = [];
  const started = performance.now();
  let scheduledRequests = 0;
  do {
    const standardRoundSize = readRoundMethods(input.concurrency).length;
    const remaining = Math.max(0, input.minimum - latencies.length);
    const roundSize =
      input.durationMs === null && remaining > 0
        ? Math.min(standardRoundSize, Math.ceil(remaining / 10) * 10)
        : standardRoundSize;
    const methods = readRoundMethods(input.concurrency, roundSize);
    let next = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(input.concurrency, methods.length) },
        async () => {
          while (next < methods.length) {
            const current = next;
            next += 1;
            const method = methods[current];
            if (method === undefined)
              throw new Error(
                "Read scheduler produced an invalid method index",
              );
            const requestStarted = performance.now();
            const status = await client.request(input.artifactUrl, method);
            if (status < 200 || status >= 300)
              throw new Error(`Artifact read failed with HTTP ${status}`);
            latencies.push(performance.now() - requestStarted);
          }
        },
      ),
    );
    scheduledRequests += methods.length;
  } while (
    latencies.length < input.minimum ||
    (input.durationMs !== null &&
      performance.now() - started < input.durationMs)
  );
  if (latencies.length !== scheduledRequests)
    throw new Error("Read round lost requests");
  return latencies;
}

class PersistentReadClient {
  readonly #agent: http.Agent;

  public constructor(concurrency: number) {
    this.#agent = new http.Agent({
      keepAlive: true,
      maxSockets: concurrency,
      maxFreeSockets: concurrency,
    });
  }

  public async request(
    artifactUrl: string,
    method: "GET" | "HEAD",
  ): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      const request = http.request(
        artifactUrl,
        { method, agent: this.#agent },
        (response) => {
          response.once("error", reject);
          response.resume();
          response.once("end", () => resolve(response.statusCode ?? 0));
        },
      );
      request.once("error", reject);
      request.end();
    });
  }

  public async close(): Promise<void> {
    this.#agent.destroy();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function readRoundMethods(
  concurrency: number,
  requestCount = Math.ceil(concurrency / 10) * 10,
): Array<"GET" | "HEAD"> {
  if (![1, 10, 50].includes(concurrency))
    throw new Error("Read concurrency must be 1, 10, or 50");
  if (requestCount < 10 || requestCount % 10 !== 0)
    throw new Error(
      "Read round request count must be a positive multiple of 10",
    );
  return Array.from({ length: requestCount }, (_, index) =>
    index % 10 === 9 ? "HEAD" : "GET",
  );
}

async function runRetention(
  harness: PerformanceProcessHarness,
  definition: WorkloadDefinition<"retention-sweep">,
): Promise<WorkloadResult> {
  const fixedNow = "2026-01-01T00:00:00.000Z";
  const templateDirectory = path.join(
    harness.tempRoot,
    "retention-templates",
    String(definition.parameters.siteCount),
  );
  await harness.createRetentionTemplate({
    siteCount: definition.parameters.siteCount,
    targetDirectory: templateDirectory,
    now: fixedNow,
  });
  const warmup =
    definition.warmup.kind === "samples" ? definition.warmup.value : 1;
  for (let index = 0; index < warmup; index += 1) {
    await harness.runFreshRetentionSample({
      templateDirectory,
      siteCount: definition.parameters.siteCount,
      now: fixedNow,
    });
  }
  const measured: RetentionSweepTelemetry[] = [];
  const result = await measureWorkload(
    harness,
    definition,
    definition.requiredSamples,
    async () => {
      const latencies: number[] = [];
      for (let index = 0; index < definition.requiredSamples; index += 1) {
        const sample = await harness.runFreshRetentionSample({
          templateDirectory,
          siteCount: definition.parameters.siteCount,
          now: fixedNow,
        });
        measured.push(sample);
        latencies.push(sample.durationMs);
      }
      return latencies;
    },
    warmup,
    0,
  );
  const cpuUserSeconds = measured.reduce(
    (total, sample) => total + sample.cpuUserSeconds,
    0,
  );
  const cpuSystemSeconds = measured.reduce(
    (total, sample) => total + sample.cpuSystemSeconds,
    0,
  );
  const sweepWallDurationMs = measured.reduce(
    (total, sample) => total + sample.durationMs,
    0,
  );
  const isolatedPeakRssBytes = Math.max(
    ...measured.map(({ peakRssBytes }) => peakRssBytes),
  );
  let isolatedDiskPeak = measured.reduce(
    (peak, sample) => maxDiskSnapshot(peak, sample.diskPeak),
    measured[0]!.diskPeak,
  );
  isolatedDiskPeak = withExactTemporaryPeak(
    isolatedDiskPeak,
    Math.max(
      ...measured.map((sample) => sample.storageTemporaryEpochPeakBytes),
    ),
  );
  for (const sample of measured)
    assertNoFdLeak(sample.fdBefore, sample.fdAfter, definition.id);
  return {
    ...result,
    wallDurationMs: sweepWallDurationMs,
    metrics: {
      ...result.metrics,
      throughputPerSecond:
        measured.length / Math.max(sweepWallDurationMs / 1_000, Number.EPSILON),
      cpuUserSeconds: available(cpuUserSeconds),
      cpuSystemSeconds: available(cpuSystemSeconds),
      cpuSecondsPerOperation: available(
        (cpuUserSeconds + cpuSystemSeconds) / measured.length,
      ),
      peakRssBytes: available(isolatedPeakRssBytes),
      peakHeapUsedBytes: available(
        Math.max(...measured.map(({ heapUsedBytes }) => heapUsedBytes)),
      ),
      eventLoopDelayMeanMs: available(
        measured.reduce(
          (total, sample) => total + sample.eventLoopDelayMeanMs,
          0,
        ) / measured.length,
      ),
      eventLoopDelayP50Ms: available(
        Math.max(
          ...measured.map(({ eventLoopDelayP50Ms }) => eventLoopDelayP50Ms),
        ),
      ),
      eventLoopDelayP95Ms: available(
        Math.max(
          ...measured.map(({ eventLoopDelayP95Ms }) => eventLoopDelayP95Ms),
        ),
      ),
      eventLoopDelayP99Ms: available(
        Math.max(
          ...measured.map(({ eventLoopDelayP99Ms }) => eventLoopDelayP99Ms),
        ),
      ),
      mutationWaitP95Ms: measured.every(
        ({ mutationWaitP95Ms }) => mutationWaitP95Ms === null,
      )
        ? unavailable("measurement-failed")
        : available(
            Math.max(
              ...measured.map(
                ({ mutationWaitP95Ms }) => mutationWaitP95Ms ?? 0,
              ),
            ),
          ),
      tempDiskPeakBytes: available(isolatedDiskPeak.temporary),
      sqliteBytes: available(isolatedDiskPeak.database),
      walBytes: available(isolatedDiskPeak.wal),
      processes: {
        ...result.metrics.processes,
        server: {
          ...result.metrics.processes.server,
          cpuUserSeconds,
          cpuSystemSeconds,
          peakRssBytes: isolatedPeakRssBytes,
          nativePeakRssBytes: Math.max(
            ...measured.map(({ nativePeakRssBytes }) => nativePeakRssBytes),
          ),
          currentRssBytes: measured.at(-1)?.rssBytes ?? 0,
        },
      },
      openFileDescriptorsBefore:
        measured[0]?.fdBefore ?? unavailable("measurement-failed"),
      openFileDescriptorsPeak: measured.reduce(
        (peak, sample) => maxNumberAvailability(peak, sample.fdPeak),
        unavailable("measurement-failed") as Availability<number>,
      ),
      openFileDescriptorsAfter:
        measured.at(-1)?.fdAfter ?? unavailable("measurement-failed"),
      diskBytes: {
        before: measured[0]?.diskBefore ?? result.metrics.diskBytes.before,
        peak: isolatedDiskPeak,
        after: measured.at(-1)?.diskAfter ?? result.metrics.diskBytes.after,
        peakMeasurement: diskPeakMeasurement(),
      },
    },
  };
}

async function measureWorkload<K extends WorkloadDefinition>(
  harness: PerformanceProcessHarness,
  definition: K,
  requiredSamples: number,
  operation: () => Promise<number[]>,
  warmupCompleted: number,
  bytesPerOperation: number,
): Promise<WorkloadResult> {
  await harness.resetStorageEpoch();
  const before = await harness.sample();
  const initialExternal = await harness.sampleExternalResources();
  const diskBefore = await harness.diskSnapshot();
  const peakRss = new SampledRssHighWater(
    availableValue(initialExternal.rssBytes, before.rssBytes),
  );
  let peakHeap = before.heapUsedBytes;
  let peakFd = initialExternal.openFileDescriptors;
  let diskPeak = diskBefore;
  const diskObserver = new DiskHighWaterObserver(
    async () => harness.diskSnapshot(),
    diskBefore,
  );
  const resourceSampler = new SingleFlightPoller(async () => {
    const resources = await harness.sampleExternalResources();
    if (resources.rssBytes.available) peakRss.capture(resources.rssBytes.value);
    if (
      resources.openFileDescriptors.available &&
      (!peakFd.available || resources.openFileDescriptors.value > peakFd.value)
    )
      peakFd = resources.openFileDescriptors;
  }, 500);
  const childSampler = new SingleFlightPoller(async () => {
    const sample = await harness.peekMemory();
    peakRss.capture(sample.rssBytes);
    peakHeap = Math.max(peakHeap, sample.heapUsedBytes);
  }, 1_000);
  resourceSampler.start();
  childSampler.start();
  diskObserver.start();
  const started = performance.now();
  let latencies: number[];
  try {
    latencies = await operation();
  } finally {
    const [, , observedDiskPeak] = await Promise.all([
      resourceSampler.stop(),
      childSampler.stop(),
      diskObserver.stop(),
    ]);
    diskPeak = maxDiskSnapshot(diskPeak, observedDiskPeak);
  }
  const wallDurationMs = performance.now() - started;
  const after = await harness.sample();
  await harness.resetStorageEpoch();
  const fdQuiescence = await waitForFileDescriptorQuiescence(
    initialExternal.openFileDescriptors,
    async () => await harness.sampleExternalResources(),
  );
  const external = fdQuiescence.after;
  if (external.rssBytes.available) peakRss.capture(external.rssBytes.value);
  peakRss.capture(after.rssBytes);
  const attributablePeakRss = freshProcessPeakRssBytes(
    peakRss.value(),
    after.runPeakRssBytes,
  );
  peakHeap = Math.max(peakHeap, after.heapUsedBytes);
  if (
    external.openFileDescriptors.available &&
    (!peakFd.available || external.openFileDescriptors.value > peakFd.value)
  )
    peakFd = external.openFileDescriptors;
  peakFd = maxNumberAvailability(peakFd, fdQuiescence.peak);
  const diskAfter = await harness.diskSnapshot();
  diskPeak = maxDiskSnapshot(diskPeak, diskAfter);
  diskPeak = withExactTemporaryPeak(
    diskPeak,
    after.storageTemporaryEpochPeakBytes,
  );
  const sizes = await harness.sqliteSizes();
  const operations = latencies.length;
  const cpuUserSeconds =
    Math.max(0, after.cpuUserMicroseconds - before.cpuUserMicroseconds) / 1e6;
  const cpuSystemSeconds =
    Math.max(0, after.cpuSystemMicroseconds - before.cpuSystemMicroseconds) /
    1e6;
  const throughputPerSecond =
    operations / Math.max(wallDurationMs / 1_000, Number.EPSILON);
  const metrics = {
    latencyMs: latencyStatistics(latencies),
    throughputPerSecond,
    throughputMiBPerSecond:
      bytesPerOperation === 0
        ? unavailable("source-missing")
        : available((throughputPerSecond * bytesPerOperation) / 1_048_576),
    cpuUserSeconds: available(cpuUserSeconds),
    cpuSystemSeconds: available(cpuSystemSeconds),
    cpuSecondsPerOperation: available(
      (cpuUserSeconds + cpuSystemSeconds) / Math.max(operations, 1),
    ),
    peakRssBytes: available(attributablePeakRss),
    peakHeapUsedBytes: available(peakHeap),
    eventLoopDelayMeanMs: available(after.eventLoopDelayMeanMs),
    eventLoopDelayP50Ms: available(after.eventLoopDelayP50Ms),
    eventLoopDelayP95Ms: available(after.eventLoopDelayP95Ms),
    eventLoopDelayP99Ms: available(after.eventLoopDelayP99Ms),
    mutationWaitP95Ms: mutationWaitP95(before, after),
    tempDiskPeakBytes: available(after.storageTemporaryEpochPeakBytes),
    sqliteBytes: available(sizes.sqliteBytes),
    walBytes: available(sizes.walBytes),
    openFileDescriptorsPeak: peakFd,
    openFileDescriptorsBefore: initialExternal.openFileDescriptors,
    openFileDescriptorsAfter: external.openFileDescriptors,
    processes: {
      server: {
        cpuUserSeconds,
        cpuSystemSeconds,
        currentRssBytes: after.rssBytes,
        peakRssBytes: attributablePeakRss,
        nativePeakRssBytes: after.runPeakRssBytes,
      },
      cli: unavailable("source-missing"),
    },
    diskBytes: {
      before: diskBefore,
      peak: diskPeak,
      after: diskAfter,
      peakMeasurement: diskPeakMeasurement(),
    },
  };
  assertNoFdLeak(
    initialExternal.openFileDescriptors,
    external.openFileDescriptors,
    definition.id,
  );
  return {
    id: definition.id,
    kind: definition.kind,
    parameters: definition.parameters,
    warmupCompleted,
    completedSamples: operations,
    requiredSamples,
    wallDurationMs,
    fixtureVerified: true,
    metrics,
  } as WorkloadResult;
}

export function assertNoFdLeak(
  before: Availability<number>,
  after: Availability<number>,
  workloadId: string,
): void {
  if (before.available && after.available && after.value > before.value) {
    throw new Error(
      `File descriptor leak in ${workloadId}: ${before.value} -> ${after.value}`,
    );
  }
}

export async function waitForFileDescriptorQuiescence(
  before: Availability<number>,
  readResources: () => Promise<ProcessResourceSnapshot>,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    timer?: {
      now(): number;
      sleep(milliseconds: number): Promise<void>;
    };
  } = {},
): Promise<{
  after: ProcessResourceSnapshot;
  peak: Availability<number>;
  sampleCount: number;
}> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const intervalMs = options.intervalMs ?? 25;
  if (timeoutMs < 0 || intervalMs <= 0)
    throw new Error("FD quiescence timing must be positive");
  const timer = options.timer ?? {
    now: () => performance.now(),
    sleep: async (milliseconds: number) =>
      await new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
  };
  let after = await readResources();
  let peak = after.openFileDescriptors;
  let sampleCount = 1;
  if (!before.available) return { after, peak, sampleCount };
  const deadline = timer.now() + timeoutMs;
  let lastAvailable = after.openFileDescriptors.available
    ? after.openFileDescriptors
    : null;
  while (lastAvailable === null || lastAvailable.value > before.value) {
    if (timer.now() >= deadline) break;
    await timer.sleep(intervalMs);
    after = await readResources();
    sampleCount += 1;
    peak = maxNumberAvailability(peak, after.openFileDescriptors);
    if (after.openFileDescriptors.available) {
      lastAvailable = after.openFileDescriptors;
      if (lastAvailable.value <= before.value)
        return { after, peak, sampleCount };
    }
  }
  if (lastAvailable === null)
    throw new Error("FD quiescence measurement became unavailable");
  if (!after.openFileDescriptors.available)
    after = { ...after, openFileDescriptors: lastAvailable };
  return { after, peak, sampleCount };
}

export function latencyStatistics(samples: readonly number[]): {
  p50: number;
  p95: number;
  p99: number;
} {
  if (
    samples.length === 0 ||
    samples.some((sample) => !Number.isFinite(sample) || sample < 0)
  )
    throw new Error("Latency samples must contain finite nonnegative values");
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
    p99: nearestRank(sorted, 99),
  };
}

function nearestRank(sorted: readonly number[], percentile: number): number {
  const index = Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1);
  const value = sorted[index];
  if (value === undefined) throw new Error("Percentile sample is missing");
  return value;
}

async function deployFixture(
  harness: PerformanceProcessHarness,
  fixture: string,
): Promise<string> {
  const result = await harness.runCli([
    "--api-url",
    harness.managementUrl,
    "--json",
    "deploy",
    fixture,
  ]);
  const parsed = JSON.parse(result.stdout) as {
    data?: { site?: { artifactUrl?: unknown } };
  };
  if (typeof parsed.data?.site?.artifactUrl !== "string")
    throw new Error("CLI deploy did not return an Artifact URL");
  return parsed.data.site.artifactUrl;
}

async function deployFixtureFor(
  definition: WorkloadDefinition<"deploy">,
  directory: string,
): Promise<string> {
  const artifact = definition.parameters.artifact;
  if (artifact.kind === "html") {
    const filePath = path.join(directory, `html-${artifact.sourceBytes}.html`);
    await createSizedHtml(filePath, artifact.sourceBytes);
    return filePath;
  }
  if (artifact.kind === "directory") {
    const root = path.join(directory, `directory-${artifact.fileCount}`);
    await createDirectoryFixture(root, artifact.fileCount);
    return root;
  }
  const filePath = path.join(directory, "archive-25m.zip");
  await createExactZip(
    filePath,
    artifact.fileCount,
    artifact.expandedBytes,
    artifact.sourceBytes,
  );
  return filePath;
}

async function createSizedHtml(filePath: string, bytes: number): Promise<void> {
  const file = await open(filePath, "w");
  try {
    await file.write("<!doctype html><title>performance fixture</title>\n");
    await file.truncate(bytes);
  } finally {
    await file.close();
  }
  if ((await stat(filePath)).size !== bytes)
    throw new Error("HTML fixture size mismatch");
}

export async function createDirectoryFixture(
  root: string,
  fileCount: number,
): Promise<void> {
  await mkdir(root, { recursive: true });
  const content = Buffer.alloc(1_024, 0x61);
  for (let index = 0; index < fileCount; index += 1) {
    const name =
      index === 0
        ? "index.html"
        : `file-${String(index).padStart(4, "0")}.html`;
    await writeFile(path.join(root, name), content);
  }
  await verifyDirectoryFixture({
    root,
    fileCount,
    totalBytes: fileCount * 1_024,
  });
}

export async function createExactZip(
  filePath: string,
  fileCount: number,
  expandedBytes: number,
  sourceBytes: number,
): Promise<void> {
  const bytesPerFile = expandedBytes / fileCount;
  if (!Number.isInteger(bytesPerFile))
    throw new Error("ZIP expanded size is not divisible by file count");
  const uncompressed = Buffer.alloc(bytesPerFile);
  const compressed = deflateRawSync(uncompressed, { level: 9 });
  const crc = crc32(uncompressed);
  const names = Array.from({ length: fileCount }, (_, index) =>
    Buffer.from(
      index === 0
        ? "index.html"
        : `file-${String(index).padStart(3, "0")}.html`,
    ),
  );
  const localSizes = names.map((name) => 30 + name.length + compressed.length);
  const centralSize = names.reduce(
    (total, name) => total + 46 + name.length,
    0,
  );
  const padding =
    sourceBytes -
    localSizes.reduce((sum, value) => sum + value, 0) -
    centralSize -
    22;
  if (padding < 0)
    throw new Error("ZIP target is smaller than encoded fixture");
  const stream = createWriteStream(filePath, { flags: "w" });
  let offset = 0;
  const central: Buffer[] = [];
  for (const name of names) {
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    await writeChunk(stream, local);
    await writeChunk(stream, compressed);
    const record = Buffer.alloc(46 + name.length);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(8, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(uncompressed.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(offset, 42);
    name.copy(record, 46);
    central.push(record);
    offset += local.length + compressed.length;
  }
  let remaining = padding;
  const zeroChunk = Buffer.alloc(Math.min(1_048_576, remaining));
  while (remaining > 0) {
    const chunk =
      remaining >= zeroChunk.length
        ? zeroChunk
        : zeroChunk.subarray(0, remaining);
    await writeChunk(stream, chunk);
    remaining -= chunk.length;
    offset += chunk.length;
  }
  for (const record of central) await writeChunk(stream, record);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(fileCount, 8);
  end.writeUInt16LE(fileCount, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  await writeChunk(stream, end);
  await new Promise<void>((resolve, reject) => {
    stream.once("error", reject);
    stream.end(resolve);
  });
  if ((await stat(filePath)).size !== sourceBytes)
    throw new Error("ZIP source size mismatch");
  await verifyZipFixture({
    filePath,
    sourceBytes,
    expandedBytes,
    fileCount,
  });
}

async function writeChunk(
  stream: NodeJS.WritableStream,
  chunk: Buffer,
): Promise<void> {
  if (!stream.write(chunk))
    await new Promise<void>((resolve) => stream.once("drain", resolve));
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function available<T>(value: T): Availability<T> {
  return { available: true, value };
}
function unavailable(
  reason: Extract<Availability<number>, { available: false }>["reason"],
): Availability<number> {
  return { available: false, reason };
}
function availableValue(value: Availability<number>, fallback: number): number {
  return value.available ? value.value : fallback;
}

function maxDiskSnapshot(
  left: DiskSnapshot,
  right: DiskSnapshot,
): DiskSnapshot {
  const peak = {
    database: Math.max(left.database, right.database),
    wal: Math.max(left.wal, right.wal),
    shm: Math.max(left.shm, right.shm),
    artifacts: Math.max(left.artifacts, right.artifacts),
    temporary: Math.max(left.temporary, right.temporary),
  };
  return {
    ...peak,
    total:
      peak.database + peak.wal + peak.shm + peak.artifacts + peak.temporary,
  };
}

function withExactTemporaryPeak(
  snapshot: DiskSnapshot,
  temporaryBytes: number,
): DiskSnapshot {
  const exact = { ...snapshot, temporary: temporaryBytes };
  return {
    ...exact,
    total:
      exact.database +
      exact.wal +
      exact.shm +
      exact.artifacts +
      exact.temporary,
  };
}

function diskPeakMeasurement() {
  return {
    database: "sampled" as const,
    wal: "sampled" as const,
    shm: "sampled" as const,
    artifacts: "sampled" as const,
    temporary: "exact-storage-lifecycle" as const,
  };
}

function maxNumberAvailability(
  left: Availability<number>,
  right: Availability<number>,
): Availability<number> {
  if (left.available && right.available)
    return available(Math.max(left.value, right.value));
  if (left.available) return left;
  if (right.available) return right;
  return left;
}

function mutationWaitP95(
  before: ChildTelemetry,
  after: ChildTelemetry,
): Availability<number> {
  if (
    before.mutationWaitBuckets === null ||
    after.mutationWaitBuckets === null ||
    before.mutationWaitBuckets.length !== after.mutationWaitBuckets.length
  ) {
    return unavailable("measurement-failed");
  }
  const deltas = after.mutationWaitBuckets.map((bucket, index) => ({
    upperMs: bucket.upperMs,
    count: Math.max(
      0,
      bucket.count - (before.mutationWaitBuckets?.[index]?.count ?? 0),
    ),
  }));
  const total = deltas.at(-1)?.count ?? 0;
  if (total === 0) return available(0);
  const target = total * 0.95;
  return available(deltas.find(({ count }) => count >= target)?.upperMs ?? 0);
}
