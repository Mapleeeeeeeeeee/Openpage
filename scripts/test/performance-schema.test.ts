import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  mkdir,
  open,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { comparePerformance } from "../performance/comparator.ts";
import { FULL_PROFILE, QUICK_PROFILE } from "../performance/profiles.ts";
import {
  calculateFingerprint,
  comparisonDefinitions,
  performanceResultSchema,
  type ComparisonMetric,
  type WorkloadResult,
} from "../performance/schema.ts";
import { updateBaseline } from "../performance/update-baseline.ts";
import { renderResultMarkdown } from "../performance/report.ts";
import {
  latencyStatistics,
  readRoundMethods,
  createDirectoryFixture,
  createExactZip,
} from "../performance/workloads.ts";
import {
  verifyDirectoryFixture,
  verifyZipFixture,
} from "../performance/fixture-verifier.ts";
import {
  completeResult,
  TEST_COMPARISON_DEFINITIONS,
  TEST_FULL_PROFILE,
  TEST_QUICK_PROFILE,
} from "./performance-test-fixtures.ts";
import {
  type PollerTimerAdapter,
  recursiveSize,
  SingleFlightPoller,
} from "../performance/resource-sampler.ts";
import { combineRunFailures } from "../performance/run.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

test("quick-v1 and full-v1 profiles exactly match the independent PM/arch oracle", () => {
  assert.deepEqual(QUICK_PROFILE, TEST_QUICK_PROFILE);
  assert.deepEqual(FULL_PROFILE, TEST_FULL_PROFILE);
});

test("comparison metric order, units, directions, and floors match the independent PM/arch oracle", () => {
  assert.deepEqual(comparisonDefinitions, TEST_COMPARISON_DEFINITIONS);
});

test("strict result rejects unknown, non-finite, negative, insufficient, and incomplete profile data", () => {
  const valid = completeResult(TEST_QUICK_PROFILE);
  assert.equal(performanceResultSchema.parse(valid).status, "complete");
  assert.throws(() =>
    performanceResultSchema.parse({ ...valid, surprise: true }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      environment: { ...valid.environment, fingerprint: "0".repeat(64) },
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      workloads: valid.workloads.map((item, index) =>
        index === 0 ? { ...item, wallDurationMs: Number.NaN } : item,
      ),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      comparisons: valid.comparisons.map((item, index) =>
        index === 0 ? { ...item, direction: "decrease_is_regression" } : item,
      ),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      comparisons: [
        valid.comparisons[1],
        valid.comparisons[0],
        ...valid.comparisons.slice(2),
      ],
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      workloads: valid.workloads.map((item, index) =>
        index === 0 ? { ...item, wallDurationMs: -1 } : item,
      ),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      workloads: valid.workloads.map((item, index) =>
        index === 0
          ? { ...item, completedSamples: item.requiredSamples - 1 }
          : item,
      ),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      workloads: valid.workloads.slice(1),
      comparisons: valid.comparisons.slice(7),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      comparisons: valid.comparisons.slice(1),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      comparisons: valid.comparisons.map((item, index) =>
        index === 0 ? { ...item, unit: "bytes" } : item,
      ),
    }),
  );
  assert.throws(() =>
    performanceResultSchema.parse({
      ...valid,
      workloads: valid.workloads.map((item, index) =>
        index === 0
          ? { ...item, parameters: { ...item.parameters, arbitrary: true } }
          : item,
      ),
    }),
  );
});

test("fingerprint uses the canonical stable fields only", () => {
  const result = completeResult(TEST_QUICK_PROFILE);
  const identity = result.environment;
  assert.equal(calculateFingerprint(identity), result.environment.fingerprint);
  assert.equal(
    calculateFingerprint({
      ...identity,
      machineModel: { available: true, value: "different" },
    }),
    result.environment.fingerprint,
  );
  assert.notEqual(
    calculateFingerprint({ ...identity, cpuModel: "different cpu" }),
    result.environment.fingerprint,
  );
});

test("comparator applies hand-calculated direction, exact threshold, floors and ordering", () => {
  const baselineResult = completeResult(TEST_QUICK_PROFILE);
  const baseline = {
    schemaVersion: 1 as const,
    name: "same-machine",
    sourceRunId: baselineResult.runId,
    recordedAt: baselineResult.completedAt,
    environment: baselineResult.environment,
    profile: baselineResult.profile,
    workloads: baselineResult.workloads,
  };
  const changed = baselineResult.workloads.map((workload, index) =>
    index === 0
      ? {
          ...workload,
          metrics: {
            ...workload.metrics,
            latencyMs: { p50: 5, p95: 12.01, p99: 20 },
            throughputPerSecond: 80,
          },
        }
      : workload,
  );
  const comparisons = comparePerformance(
    changed,
    baselineResult.environment,
    baselineResult.profile,
    baseline,
  );
  assert.equal(comparisons[0]?.status, "warning");
  assert.ok((comparisons[0]?.changePercent ?? 0) > 20);
  assert.equal(
    comparisons[2]?.status,
    "ok",
    "exactly 20% throughput decrease is not a warning",
  );
  assert.deepEqual(
    comparisons.slice(0, 7).map(({ metric }) => metric),
    [
      "latency_p95",
      "cpu_per_operation",
      "throughput",
      "throughput_mib",
      "peak_rss",
      "event_loop_p95",
      "queue_wait_p95",
    ],
  );
  const noBaseline = comparePerformance(
    changed,
    baselineResult.environment,
    baselineResult.profile,
    null,
  );
  assert.ok(
    noBaseline.every(
      (item) => item.status === "incomparable" && item.reason === "no_baseline",
    ),
  );
});

test("nearest-rank latency percentiles match hand-calculated sample positions", () => {
  const samples = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.deepEqual(latencyStatistics(samples), { p50: 10, p95: 19, p99: 20 });
});

test("read rounds preserve exact 9:1 GET/HEAD mix while reaching declared concurrency", () => {
  for (const concurrency of [1, 10, 50]) {
    const methods = readRoundMethods(concurrency);
    assert.ok(methods.length >= concurrency);
    assert.equal(
      methods.filter((method) => method === "GET").length,
      methods.length * 0.9,
    );
    assert.equal(
      methods.filter((method) => method === "HEAD").length,
      methods.length * 0.1,
    );
  }
});

test("Markdown exposes machine metadata and every workload resource/comparison dimension", () => {
  const result = completeResult(TEST_QUICK_PROFILE);
  const markdown = renderResultMarkdown(result);
  for (const text of [
    "CPU model: test cpu",
    "Logical CPUs: 4",
    "server CPU user/system",
    "CLI RSS current/peak",
    "event loop mean/p50/p95/p99",
    "FD before/peak/after",
    "disk before/peak/after",
    "queue p95",
    "## Comparisons",
    "no_baseline",
  ]) {
    assert.match(markdown, new RegExp(text, "u"));
  }
  for (const workload of result.workloads)
    assert.match(markdown, new RegExp(workload.id, "u"));
  assert.equal(
    markdown.indexOf("latency_p95") < markdown.indexOf("cpu_per_operation"),
    true,
  );
});

test("comparator emits each closed incomparable reason without inventing a percentage", () => {
  const currentResult = completeResult(TEST_QUICK_PROFILE);
  const baseline = {
    schemaVersion: 1 as const,
    name: "test",
    sourceRunId: currentResult.runId,
    recordedAt: currentResult.completedAt,
    environment: currentResult.environment,
    profile: currentResult.profile,
    workloads: currentResult.workloads,
  };
  const first = (comparisons: ReturnType<typeof comparePerformance>) =>
    comparisons[0]!;
  const cases = [
    first(
      comparePerformance(
        currentResult.workloads,
        currentResult.environment,
        currentResult.profile,
        null,
      ),
    ),
    first(
      comparePerformance(
        currentResult.workloads,
        { fingerprint: "different" },
        currentResult.profile,
        baseline,
      ),
    ),
    first(
      comparePerformance(
        currentResult.workloads,
        currentResult.environment,
        { ...currentResult.profile, identity: "override", overridden: true },
        baseline,
      ),
    ),
    first(
      comparePerformance(
        currentResult.workloads.map((item, index) =>
          index === 0
            ? {
                ...item,
                metrics: {
                  ...item.metrics,
                  eventLoopDelayP95Ms: {
                    available: false as const,
                    reason: "measurement-failed" as const,
                  },
                },
              }
            : item,
        ),
        currentResult.environment,
        currentResult.profile,
        baseline,
      ).filter(({ metric }) => metric === "event_loop_p95"),
    ),
    first(
      comparePerformance(
        currentResult.workloads,
        currentResult.environment,
        currentResult.profile,
        {
          ...baseline,
          workloads: baseline.workloads.map((item, index) =>
            index === 0
              ? {
                  ...item,
                  metrics: {
                    ...item.metrics,
                    eventLoopDelayP95Ms: {
                      available: false as const,
                      reason: "tool-unavailable" as const,
                    },
                  },
                }
              : item,
          ),
        },
      ).filter(({ metric }) => metric === "event_loop_p95"),
    ),
    first(
      comparePerformance(
        currentResult.workloads,
        currentResult.environment,
        currentResult.profile,
        {
          ...baseline,
          workloads: baseline.workloads.map((item, index) =>
            index === 0
              ? {
                  ...item,
                  metrics: {
                    ...item.metrics,
                    latencyMs: { p50: 0.1, p95: 0.5, p99: 0.5 },
                  },
                }
              : item,
          ),
        },
      ),
    ),
    first(
      comparePerformance(
        currentResult.workloads.map((item, index) =>
          index === 0 ? { ...item, completedSamples: 0 } : item,
        ),
        currentResult.environment,
        currentResult.profile,
        baseline,
      ),
    ),
  ];
  assert.deepEqual(
    cases.map((item) => (item.status === "incomparable" ? item.reason : null)),
    [
      "no_baseline",
      "fingerprint_mismatch",
      "profile_mismatch",
      "current_unavailable",
      "baseline_unavailable",
      "below_resolution_floor",
      "insufficient_samples",
    ],
  );
  assert.ok(
    cases.every(
      (item) => item.status === "incomparable" && item.changePercent === null,
    ),
  );
});

test("all seven comparison metrics apply floors, directions, exact 20%, over-20%, and signed improvement", () => {
  const source = completeResult(TEST_QUICK_PROFILE);
  for (const definition of TEST_COMPARISON_DEFINITIONS) {
    const baseValue = definition.floor * 100;
    const baselineWorkloads = source.workloads.map((workload, index) =>
      index === 0
        ? setMetric(workload, definition.metric, baseValue)
        : workload,
    );
    const baseline = {
      schemaVersion: 1 as const,
      name: "metric-table",
      sourceRunId: source.runId,
      recordedAt: source.completedAt,
      environment: source.environment,
      profile: source.profile,
      workloads: baselineWorkloads,
    };
    const currentFor = (factor: number) =>
      source.workloads.map((workload, index) =>
        index === 0
          ? setMetric(workload, definition.metric, baseValue * factor)
          : workload,
      );
    const expected =
      definition.direction === "increase_is_regression"
        ? {
            exactCurrent: baseValue * 1.2,
            warningCurrent: baseValue * 1.201,
            improvementCurrent: baseValue * 0.9,
            improvementPercent: -10,
          }
        : {
            exactCurrent: baseValue * 0.8,
            warningCurrent: baseValue * 0.799,
            improvementCurrent: baseValue * 1.1,
            improvementPercent: -10,
          };
    const pick = (workloads: WorkloadResult[]) =>
      comparePerformance(
        workloads,
        source.environment,
        source.profile,
        baseline,
      ).find(
        ({ workloadId, metric }) =>
          workloadId === source.workloads[0]!.id &&
          metric === definition.metric,
      )!;
    const exact = pick(
      source.workloads.map((workload, index) =>
        index === 0
          ? setMetric(workload, definition.metric, expected.exactCurrent)
          : workload,
      ),
    );
    assert.equal(exact.status, "ok");
    assert.equal(exact.baseline, baseValue);
    assert.equal(exact.current, expected.exactCurrent);
    assert.ok(Math.abs((exact.changePercent ?? 0) - 20) < 1e-9);

    const warning = pick(
      source.workloads.map((workload, index) =>
        index === 0
          ? setMetric(workload, definition.metric, expected.warningCurrent)
          : workload,
      ),
    );
    assert.equal(warning.status, "warning");
    assert.equal(warning.baseline, baseValue);
    assert.equal(warning.current, expected.warningCurrent);
    assert.ok(Math.abs((warning.changePercent ?? 0) - 20.1) < 1e-9);

    const improvement = pick(
      source.workloads.map((workload, index) =>
        index === 0
          ? setMetric(workload, definition.metric, expected.improvementCurrent)
          : workload,
      ),
    );
    assert.equal(improvement.status, "ok");
    assert.equal(improvement.baseline, baseValue);
    assert.equal(improvement.current, expected.improvementCurrent);
    assert.ok(
      Math.abs((improvement.changePercent ?? 0) - expected.improvementPercent) <
        1e-9,
    );
    const belowFloorBaseline = {
      ...baseline,
      workloads: baseline.workloads.map((workload, index) =>
        index === 0
          ? setMetric(workload, definition.metric, definition.floor / 2)
          : workload,
      ),
    };
    const floorResult = comparePerformance(
      currentFor(1),
      source.environment,
      source.profile,
      belowFloorBaseline,
    ).find(({ metric }) => metric === definition.metric)!;
    assert.equal(floorResult.status, "incomparable");
    if (floorResult.status === "incomparable")
      assert.equal(floorResult.reason, "below_resolution_floor");
  }
});

test("retention comparator current values come from the legacy isolated-sample fields", () => {
  const result = completeResult(TEST_QUICK_PROFILE);
  const retention = result.workloads.find(
    ({ id }) => id === "quick.retention.100",
  )!;
  const baseline = {
    schemaVersion: 1 as const,
    name: "retention-current",
    sourceRunId: result.runId,
    recordedAt: result.completedAt,
    environment: result.environment,
    profile: result.profile,
    workloads: result.workloads,
  };
  const comparisons = comparePerformance(
    result.workloads,
    result.environment,
    result.profile,
    baseline,
  ).filter(({ workloadId }) => workloadId === retention.id);
  assert.equal(
    comparisons.find(({ metric }) => metric === "peak_rss")?.current,
    retention.metrics.peakRssBytes.available
      ? retention.metrics.peakRssBytes.value
      : null,
  );
  assert.equal(
    comparisons.find(({ metric }) => metric === "queue_wait_p95")?.current,
    retention.metrics.mutationWaitP95Ms.available
      ? retention.metrics.mutationWaitP95Ms.value
      : null,
  );
});

test("baseline update validates latest JSON and atomically writes JSON plus derived Markdown", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "page-baseline-test-"));
  try {
    const result = completeResult(TEST_QUICK_PROFILE);
    await mkdir(path.join(root, "performance-results"));
    await writeFile(
      path.join(root, "performance-results/latest.json"),
      JSON.stringify(result),
    );
    await updateBaseline({ workspaceRoot: root, name: "test-machine" });
    const baseline = JSON.parse(
      await readFile(
        path.join(root, "performance-baselines/test-machine.json"),
        "utf8",
      ),
    );
    assert.equal(baseline.sourceRunId, result.runId);
    const markdown = await readFile(
      path.join(root, "docs/performance/test-machine.md"),
      "utf8",
    );
    assert.match(markdown, /Tools read the JSON file only/u);
    await assert.rejects(
      updateBaseline({ workspaceRoot: root, name: "../escape" }),
    );
    await updateBaseline({ workspaceRoot: root, name: `a${"b".repeat(63)}` });
    await assert.rejects(
      updateBaseline({ workspaceRoot: root, name: `a${"b".repeat(64)}` }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "fixture verification rejects directory extras and ZIP manifest count or size mutation",
  { timeout: 20_000 },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "page-fixture-verify-"));
    try {
      const directory = path.join(root, "directory");
      await createDirectoryFixture(directory, 10);
      await writeFile(path.join(directory, "extra.html"), "x");
      await assert.rejects(
        verifyDirectoryFixture({
          root: directory,
          fileCount: 10,
          totalBytes: 10_240,
        }),
      );

      const zipPath = path.join(root, "fixture.zip");
      await createExactZip(zipPath, 100, 104_857_600, 26_214_400);
      const file = await open(zipPath, "r+");
      try {
        const count = Buffer.alloc(2);
        count.writeUInt16LE(99);
        await file.write(count, 0, count.length, 26_214_400 - 12);
      } finally {
        await file.close();
      }
      await assert.rejects(
        verifyZipFixture({
          filePath: zipPath,
          sourceBytes: 26_214_400,
          expandedBytes: 104_857_600,
          fileCount: 100,
        }),
        /entry count/u,
      );
      const mutated = await open(zipPath, "r+");
      try {
        const count = Buffer.alloc(2);
        count.writeUInt16LE(100);
        await mutated.write(count, 0, count.length, 26_214_400 - 12);
        const end = Buffer.alloc(22);
        await mutated.read(end, 0, end.length, 26_214_400 - 22);
        const expanded = Buffer.alloc(4);
        expanded.writeUInt32LE(1_048_575);
        await mutated.write(
          expanded,
          0,
          expanded.length,
          end.readUInt32LE(16) + 24,
        );
      } finally {
        await mutated.close();
      }
      await assert.rejects(
        verifyZipFixture({
          filePath: zipPath,
          sourceBytes: 26_214_400,
          expandedBytes: 104_857_600,
          fileCount: 100,
        }),
        /expanded bytes/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "single-flight disk sampling scans 10k files once while an idle child keeps completing heartbeats",
  { timeout: 30_000 },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "page-sampler-stress-"));
    const files = path.join(root, "artifacts");
    await mkdir(files);
    for (let offset = 0; offset < 10_000; offset += 250) {
      await Promise.all(
        Array.from({ length: 250 }, (_, index) =>
          writeFile(path.join(files, String(offset + index)), "x"),
        ),
      );
    }
    const child = fork(
      path.join(
        workspaceRoot,
        "scripts/test/fixtures/performance-heartbeat-child.ts",
      ),
      [],
      {
        cwd: workspaceRoot,
        execArgv: ["--experimental-strip-types"],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    try {
      const reset = waitForChildMessage(child, "reset");
      child.send({ type: "reset" });
      await reset;
      let measuredBytes = 0;
      const poller = new SingleFlightPoller(async () => {
        measuredBytes = await recursiveSize(root);
      }, 500);
      const first = poller.pollNow();
      const duplicates = Array.from({ length: 100 }, () => poller.pollNow());
      await Promise.all([first, ...duplicates]);
      assert.equal(measuredBytes, 10_000);
      assert.deepEqual(poller.stats(), {
        completed: 1,
        maxConcurrent: 1,
        ticks: 0,
        skipped: 0,
      });
      await poller.pollNow();
      await poller.stop();
      assert.deepEqual(poller.stats(), {
        completed: 2,
        maxConcurrent: 1,
        ticks: 0,
        skipped: 0,
      });
      const stoppedMessage = waitForChildMessage(child, "stopped");
      child.send({ type: "stop" });
      const stopped = await stoppedMessage;
      assert.ok(stopped.count > 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("automatic single-flight cadence skips overlap and stop clears then awaits the active tail", async () => {
  const timer = new ManualPollerTimer();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const poller = new SingleFlightPoller(async () => await barrier, 500, timer);
  poller.start();
  assert.equal(timer.milliseconds, 500);
  timer.tick();
  timer.tick();
  let stopped = false;
  const stopping = poller.stop().then(() => {
    stopped = true;
  });
  assert.equal(stopped, false);
  assert.equal(timer.cleared, 1);
  release();
  await stopping;
  assert.deepEqual(poller.stats(), {
    completed: 1,
    maxConcurrent: 1,
    ticks: 2,
    skipped: 1,
  });
});

test("automatic sampler rejection is observed once by stop without an unhandled tail", async () => {
  const timer = new ManualPollerTimer();
  const failure = new Error("sampler failed");
  const poller = new SingleFlightPoller(
    async () => {
      throw failure;
    },
    1_000,
    timer,
  );
  poller.start();
  timer.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(poller.stop(), (error: unknown) => error === failure);
  await poller.stop();
  assert.equal(timer.cleared, 1);
});

test("run and cleanup dual failure preserves leaf identity and causal order exactly once", () => {
  const primary = new Error("primary");
  const cleanupOne = new Error("cleanup-one");
  const cleanupTwo = new Error("cleanup-two");
  const combined = combineRunFailures(
    primary,
    new AggregateError([cleanupOne, cleanupTwo]),
  );
  assert.deepEqual(combined.errors, [primary, cleanupOne, cleanupTwo]);
  assert.strictEqual(combined.errors[0], primary);
  assert.equal(new Set(combined.errors).size, 3);
});

async function waitForChildMessage(
  child: ChildProcess,
  type: "reset" | "heartbeat" | "stopped",
): Promise<{ count: number }> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error(`Heartbeat child did not send ${type}`)),
      10_000,
    );
    const onMessage = (message: unknown): void => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === type &&
        typeof (message as { count?: unknown }).count === "number"
      )
        finish(null, message as { count: number });
    };
    const onExit = (): void =>
      finish(new Error("Heartbeat child exited before the expected message"));
    const finish = (error: Error | null, value?: { count: number }): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error === null && value !== undefined) resolve(value);
      else reject(error ?? new Error("Heartbeat message was invalid"));
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

class ManualPollerTimer implements PollerTimerAdapter {
  callback: (() => void) | null = null;
  milliseconds: number | null = null;
  cleared = 0;

  public setInterval(callback: () => void, milliseconds: number): unknown {
    this.callback = callback;
    this.milliseconds = milliseconds;
    return this;
  }

  public clearInterval(handle: unknown): void {
    assert.strictEqual(handle, this);
    this.cleared += 1;
    this.callback = null;
  }

  public tick(): void {
    const callback = this.callback;
    if (callback === null) throw new Error("Timer is not active");
    callback();
  }
}

function setMetric(
  workload: WorkloadResult,
  metric: ComparisonMetric,
  value: number,
): WorkloadResult {
  const metrics = { ...workload.metrics };
  switch (metric) {
    case "latency_p95":
      metrics.latencyMs = {
        p50: Math.min(metrics.latencyMs.p50, value),
        p95: value,
        p99: Math.max(metrics.latencyMs.p99, value),
      };
      break;
    case "cpu_per_operation":
      metrics.cpuSecondsPerOperation = { available: true, value };
      break;
    case "throughput":
      metrics.throughputPerSecond = value;
      break;
    case "throughput_mib":
      metrics.throughputMiBPerSecond = { available: true, value };
      break;
    case "peak_rss":
      metrics.peakRssBytes = { available: true, value };
      break;
    case "event_loop_p95":
      metrics.eventLoopDelayP95Ms = { available: true, value };
      break;
    case "queue_wait_p95":
      metrics.mutationWaitP95Ms = { available: true, value };
      break;
  }
  return { ...workload, metrics } as WorkloadResult;
}
