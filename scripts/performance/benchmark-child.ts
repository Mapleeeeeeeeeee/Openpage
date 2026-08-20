import { randomUUID } from "node:crypto";
import { access, open, type FileHandle } from "node:fs/promises";
import { createServer } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type ParentMessage =
  | { type: "sample"; requestId: string }
  | { type: "peek"; requestId: string }
  | { type: "leakFd"; requestId: string }
  | { type: "runRetentionSweep"; requestId: string; siteCount: number }
  | { type: "shutdown"; requestId: string };

type ApplicationShape = {
  database: {
    exec(sql: string): void;
    prepare(sql: string): { run(...parameters: unknown[]): unknown };
    transaction<T>(work: () => T): () => T;
  };
  retentionService: { sweep(): Promise<unknown> };
  applicationMetrics: { registry: { metrics(): Promise<string> } } | null;
  managementServer: { server: { address(): string | { port: number } | null } };
  artifactServer: { server: { address(): string | { port: number } | null } };
  start(): Promise<void>;
  close(): Promise<void>;
};

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
const dataDirectory = process.env.PERF_DATA_DIR;
if (dataDirectory === undefined || process.send === undefined) {
  throw new Error("benchmark-child requires PERF_DATA_DIR and an IPC channel");
}

const [{ createApplication }, { defaultApplicationPaths }] = await Promise.all([
  import(
    pathToFileURL(path.join(workspaceRoot, "apps/server/dist/app.js")).href
  ),
  import(
    pathToFileURL(path.join(workspaceRoot, "apps/server/dist/main.js")).href
  ),
]);

const [managementPort, artifactPort, metricsPort] = await freePorts(3);
if (
  managementPort === undefined ||
  artifactPort === undefined ||
  metricsPort === undefined
) {
  throw new Error("Could not allocate all benchmark ports");
}
const config = {
  nodeEnvironment: "production",
  managementHost: "127.0.0.1",
  managementPort,
  managementPublicUrl: `http://localhost:${managementPort}`,
  artifactHost: "127.0.0.1",
  artifactPort,
  artifactPublicBaseUrl: `http://127.0.0.1:${artifactPort}`,
  dataDirectory,
  maxUploadBytes: 128 * 1_048_576,
  maxExtractedBytes: 256 * 1_048_576,
  maxFileBytes: 128 * 1_048_576,
  maxArchiveEntries: 2_000,
  maxPathBytes: 1_024,
  maxPathDepth: 32,
  defaultSiteRetentionDays: 14,
  retentionSweepIntervalSeconds: 86_400,
  auditRetentionDays: 90,
  metricsEnabled: true,
  metricsPort,
  webDevelopmentServerUrl: "http://127.0.0.1:5173",
};

const fixedNow = process.env.PERF_FIXED_NOW ?? "2026-01-01T00:00:00.000Z";
const application = (await createApplication(
  config,
  defaultApplicationPaths(),
  { clock: { now: () => new Date(fixedNow) } },
)) as ApplicationShape;
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
let closing = false;
const leakedHandles: FileHandle[] = [];

try {
  if (process.env.PERF_RETENTION_ONLY !== "true") await application.start();
  loopDelay.enable();
  process.send({
    type: "ready",
    managementUrl: `http://127.0.0.1:${managementPort}`,
    artifactUrl: `http://127.0.0.1:${artifactPort}`,
    metricsUrl: `http://127.0.0.1:${metricsPort}`,
  });
} catch (error: unknown) {
  process.send({
    type: "failure",
    stage: "startup",
    message: safeMessage(error),
  });
  process.exitCode = 1;
}

process.on("message", (message: ParentMessage) => {
  void handleMessage(message).catch((error: unknown) => {
    process.send?.({
      type: "failure",
      requestId: message.requestId,
      stage: message.type,
      message: safeMessage(error),
    });
  });
});
process.once("SIGTERM", () => void shutdown("signal"));
process.once("SIGINT", () => void shutdown("signal"));

async function handleMessage(message: ParentMessage): Promise<void> {
  switch (message.type) {
    case "sample": {
      const cpu = process.cpuUsage();
      const memory = process.memoryUsage();
      const metricsText =
        await application.applicationMetrics?.registry.metrics();
      process.send?.({
        type: "result",
        requestId: message.requestId,
        result: {
          cpuUserMicroseconds: cpu.user,
          cpuSystemMicroseconds: cpu.system,
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          eventLoopDelayMeanMs: finiteDelay(loopDelay.mean / 1e6),
          eventLoopDelayP50Ms: finiteDelay(loopDelay.percentile(50) / 1e6),
          eventLoopDelayP95Ms: finiteDelay(loopDelay.percentile(95) / 1e6),
          eventLoopDelayP99Ms: finiteDelay(loopDelay.percentile(99) / 1e6),
          mutationWaitBuckets:
            metricsText === undefined ? null : histogramBuckets(metricsText),
        },
      });
      loopDelay.reset();
      return;
    }
    case "peek": {
      const memory = process.memoryUsage();
      process.send?.({
        type: "result",
        requestId: message.requestId,
        result: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
      });
      return;
    }
    case "leakFd": {
      leakedHandles.push(await open("/dev/null", "r"));
      process.send?.({
        type: "result",
        requestId: message.requestId,
        result: { leaked: true },
      });
      return;
    }
    case "runRetentionSweep":
      if (process.env.PERF_RETENTION_ONLY !== "true")
        throw new Error("Retention sweep requires an isolated cloned sample");
      await waitForRetentionBarrier(process.env.PERF_RETENTION_BARRIER_FILE);
      loopDelay.reset();
      const cpuBeforeSweep = process.cpuUsage();
      const sweepStartedAt = performance.now();
      const sweepResult = (await application.retentionService.sweep()) as {
        expiredSites: number;
        purgedSites: number;
      };
      const sweepDurationMs = performance.now() - sweepStartedAt;
      const sweepCpu = process.cpuUsage(cpuBeforeSweep);
      const sweepMemory = process.memoryUsage();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const sweepMetrics =
        await application.applicationMetrics?.registry.metrics();
      process.send?.({
        type: "result",
        requestId: message.requestId,
        result: {
          durationMs: sweepDurationMs,
          cpuUserSeconds: sweepCpu.user / 1e6,
          cpuSystemSeconds: sweepCpu.system / 1e6,
          rssBytes: sweepMemory.rss,
          heapUsedBytes: sweepMemory.heapUsed,
          eventLoopDelayMeanMs: finiteDelay(loopDelay.mean / 1e6),
          eventLoopDelayP50Ms: finiteDelay(loopDelay.percentile(50) / 1e6),
          eventLoopDelayP95Ms: finiteDelay(loopDelay.percentile(95) / 1e6),
          eventLoopDelayP99Ms: finiteDelay(loopDelay.percentile(99) / 1e6),
          expiredSites: sweepResult.expiredSites,
          purgedSites: sweepResult.purgedSites,
          mutationWaitP95Ms:
            sweepMetrics === undefined
              ? null
              : histogramP95ForOperation(sweepMetrics, "retentionSweep"),
        },
      });
      loopDelay.reset();
      return;
    case "shutdown":
      await shutdown(message.requestId);
  }
}

async function waitForRetentionBarrier(
  barrierFile: string | undefined,
): Promise<void> {
  if (barrierFile === undefined) return;
  for (;;) {
    try {
      await access(barrierFile);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return;
      throw error;
    }
  }
}

async function shutdown(requestId: string): Promise<void> {
  if (closing) return;
  closing = true;
  loopDelay.disable();
  await application.close();
  process.send?.({ type: "result", requestId, result: { closed: true } }, () =>
    process.exit(0),
  );
}

function histogramBuckets(
  text: string,
): Array<{ upperMs: number; count: number }> {
  const aggregated = new Map<number, number>();
  for (const match of text.matchAll(
    /^page_mutation_wait_duration_seconds_bucket\{[^}]*le="([^"]+)"[^}]*\} ([0-9.]+)$/gmu,
  )) {
    const upperMs =
      match[1] === "+Inf" ? Number.POSITIVE_INFINITY : Number(match[1]) * 1_000;
    aggregated.set(upperMs, (aggregated.get(upperMs) ?? 0) + Number(match[2]));
  }
  return [...aggregated.entries()]
    .map(([upperMs, count]) => ({ upperMs, count }))
    .sort((left, right) => left.upperMs - right.upperMs);
}

function histogramP95ForOperation(
  text: string,
  operation: string,
): number | null {
  const buckets = text
    .split("\n")
    .filter((line) =>
      line.startsWith("page_mutation_wait_duration_seconds_bucket{"),
    )
    .map((line) => ({
      operation: /operation="([^"]+)"/u.exec(line)?.[1],
      upper: /le="([^"]+)"/u.exec(line)?.[1],
      count: Number(/ ([0-9.]+)$/u.exec(line)?.[1]),
    }))
    .filter(
      (bucket) =>
        bucket.operation === operation &&
        bucket.upper !== undefined &&
        Number.isFinite(bucket.count),
    )
    .map((bucket) => ({
      upperMs:
        bucket.upper === "+Inf"
          ? Number.POSITIVE_INFINITY
          : Number(bucket.upper) * 1_000,
      count: bucket.count,
    }))
    .sort((left, right) => left.upperMs - right.upperMs);
  const total = buckets.at(-1)?.count ?? 0;
  if (total === 0) return null;
  return buckets.find(({ count }) => count >= total * 0.95)?.upperMs ?? null;
}

function finiteDelay(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      ),
    );
    return servers.map((server) => {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Could not allocate port");
      return address.port;
    });
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  }
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
