import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import type { PerformanceBaselineV1, PerformanceResultV1 } from "./schema.ts";

export async function writeLatestReport(
  workspaceRoot: string,
  result: PerformanceResultV1,
  resultsDirectory = path.join(workspaceRoot, "performance-results"),
): Promise<void> {
  const directory = resultsDirectory;
  await mkdir(directory, { recursive: true });
  await Promise.all([
    atomicWrite(
      path.join(directory, "latest.json"),
      `${JSON.stringify(result, null, 2)}\n`,
    ),
    atomicWrite(
      path.join(directory, "latest.md"),
      renderResultMarkdown(result),
    ),
  ]);
}

export async function writeBaselineReport(
  workspaceRoot: string,
  baseline: PerformanceBaselineV1,
): Promise<void> {
  const jsonPath = path.join(
    workspaceRoot,
    "performance-baselines",
    `${baseline.name}.json`,
  );
  const markdownPath = path.join(
    workspaceRoot,
    "docs",
    "performance",
    `${baseline.name}.md`,
  );
  await Promise.all([
    atomicWrite(jsonPath, `${JSON.stringify(baseline, null, 2)}\n`),
    atomicWrite(markdownPath, renderBaselineMarkdown(baseline)),
  ]);
}

export async function atomicWrite(
  target: string,
  contents: string,
): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { encoding: "utf8", flag: "wx" });
  await rename(temporary, target);
}

export function renderResultMarkdown(result: PerformanceResultV1): string {
  const warnings = result.comparisons.filter(
    ({ status }) => status === "warning",
  ).length;
  return [
    `# Performance run ${result.runId}`,
    "",
    `Status: ${result.status}`,
    `Profile: ${result.profile.identity}`,
    `Fingerprint: ${result.environment.fingerprint}`,
    `Platform: ${result.environment.platform}`,
    `Architecture: ${result.environment.architecture}`,
    `Machine model: ${formatAvailability(result.environment.machineModel)}`,
    `CPU model: ${result.environment.cpuModel}`,
    `Logical CPUs: ${result.environment.logicalCpuCount}`,
    `Total RAM bytes: ${result.environment.totalRamBytes}`,
    `OS version: ${result.environment.osVersion}`,
    `Node version: ${result.environment.nodeVersion}`,
    `pnpm version: ${result.environment.pnpmVersion}`,
    `Git commit: ${result.gitCommit}`,
    `Warnings: ${warnings}`,
    "",
    "| Workload | Samples | latency p50/p95/p99 ms | req/s | MiB/s | server CPU user/system s | server RSS current/peak/native | CLI CPU user/system s | CLI RSS current/peak | event loop mean/p50/p95/p99 ms | FD before/peak/after | disk before/peak/after (db/wal/shm/artifacts sampled; tmp exact; total component sum) | queue p95 ms |",
    "|---|---:|---|---:|---:|---|---|---|---|---|---|---|---:|",
    ...result.workloads.map((workload) => renderWorkload(workload)),
    "",
    "## Comparisons",
    "",
    "| Workload | Metric | Status | Baseline | Current | Change % | Reason |",
    "|---|---|---|---:|---:|---:|---|",
    ...result.comparisons.map(
      (comparison) =>
        `| ${comparison.workloadId} | ${comparison.metric} | ${comparison.status} | ${comparison.baseline ?? "-"} | ${comparison.current ?? "-"} | ${comparison.changePercent ?? "-"} | ${comparison.status === "incomparable" ? comparison.reason : "-"} |`,
    ),
    "",
  ].join("\n");
}

function renderBaselineMarkdown(baseline: PerformanceBaselineV1): string {
  return [
    `# Performance baseline ${baseline.name}`,
    "",
    `Source run: ${baseline.sourceRunId}`,
    `Recorded: ${baseline.recordedAt}`,
    `Profile: ${baseline.profile.identity}`,
    `Fingerprint: ${baseline.environment.fingerprint}`,
    `Platform: ${baseline.environment.platform}`,
    `Architecture: ${baseline.environment.architecture}`,
    `CPU model: ${baseline.environment.cpuModel}`,
    `Logical CPUs: ${baseline.environment.logicalCpuCount}`,
    `Total RAM bytes: ${baseline.environment.totalRamBytes}`,
    `OS version: ${baseline.environment.osVersion}`,
    `Node version: ${baseline.environment.nodeVersion}`,
    `pnpm version: ${baseline.environment.pnpmVersion}`,
    "",
    "This Markdown is derived from the tracked JSON baseline. Tools read the JSON file only.",
    "",
    "| Workload | Samples | latency p50/p95/p99 ms | req/s | MiB/s | server CPU user/system s | server RSS current/peak/native | CLI CPU user/system s | CLI RSS current/peak | event loop mean/p50/p95/p99 ms | FD before/peak/after | disk before/peak/after (db/wal/shm/artifacts sampled; tmp exact; total component sum) | queue p95 ms |",
    "|---|---:|---|---:|---:|---|---|---|---|---|---|---|---:|",
    ...baseline.workloads.map((workload) =>
      renderWorkload(workload as PerformanceResultV1["workloads"][number]),
    ),
    "",
  ].join("\n");
}

function formatAvailability<T>(
  value: { available: true; value: T } | { available: false; reason: string },
): string {
  return value.available
    ? String(
        typeof value.value === "number" ? Math.round(value.value) : value.value,
      )
    : `unavailable (${value.reason})`;
}

function renderWorkload(
  workload: PerformanceResultV1["workloads"][number],
): string {
  const metrics = workload.metrics;
  const cli = metrics.processes.cli.available
    ? metrics.processes.cli.value
    : null;
  const disk = (value: typeof metrics.diskBytes.before) =>
    [
      value.database,
      value.wal,
      value.shm,
      value.artifacts,
      value.temporary,
      value.total,
    ].join("/");
  return `| ${workload.id} | ${workload.completedSamples} | ${metrics.latencyMs.p50.toFixed(3)}/${metrics.latencyMs.p95.toFixed(3)}/${metrics.latencyMs.p99.toFixed(3)} | ${metrics.throughputPerSecond.toFixed(3)} | ${formatAvailability(metrics.throughputMiBPerSecond)} | ${metrics.processes.server.cpuUserSeconds}/${metrics.processes.server.cpuSystemSeconds} | ${metrics.processes.server.currentRssBytes}/${metrics.processes.server.peakRssBytes}/${metrics.processes.server.nativePeakRssBytes} | ${cli === null ? "unavailable" : `${cli.cpuUserSeconds}/${cli.cpuSystemSeconds}`} | ${cli === null ? "unavailable" : `${cli.currentRssBytes}/${cli.peakRssBytes}`} | ${formatAvailability(metrics.eventLoopDelayMeanMs)}/${formatAvailability(metrics.eventLoopDelayP50Ms)}/${formatAvailability(metrics.eventLoopDelayP95Ms)}/${formatAvailability(metrics.eventLoopDelayP99Ms)} | ${formatAvailability(metrics.openFileDescriptorsBefore)}/${formatAvailability(metrics.openFileDescriptorsPeak)}/${formatAvailability(metrics.openFileDescriptorsAfter)} | ${disk(metrics.diskBytes.before)};${disk(metrics.diskBytes.peak)};${disk(metrics.diskBytes.after)} | ${formatAvailability(metrics.mutationWaitP95Ms)} |`;
}
