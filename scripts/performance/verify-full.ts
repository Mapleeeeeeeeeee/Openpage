import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FULL_PROFILE } from "./profiles.ts";
import { performanceResultSchema, type PerformanceResultV1 } from "./schema.ts";
import { atomicWrite } from "./report.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

export function validateFullResult(value: unknown): PerformanceResultV1 {
  const result = performanceResultSchema.parse(value);
  if (
    result.status !== "complete" ||
    result.profile.name !== "full" ||
    result.profile.identity !== "full-v1" ||
    result.profile.overridden ||
    result.workloads.length !== 17
  ) {
    throw new Error(
      "Full verification requires a complete exact full-v1 result with 17 workloads",
    );
  }
  const expectedIds = FULL_PROFILE.workloads.map(({ id }) => id);
  if (result.workloads.some(({ id }, index) => id !== expectedIds[index])) {
    throw new Error(
      "Full workload IDs or declaration order differ from full-v1",
    );
  }
  const soak = result.workloads.find(({ id }) => id === "full.soak.c50");
  if (
    soak?.kind !== "read-soak" ||
    soak.wallDurationMs < 300_000 ||
    soak.parameters.measuredSeconds !== 300 ||
    soak.parameters.concurrency !== 50 ||
    soak.parameters.getPerBatch !== 9 ||
    soak.parameters.headPerBatch !== 1
  ) {
    throw new Error("Full result is missing the exact 300-second 9:1 c50 soak");
  }
  if (
    !result.cleanup.childExited ||
    !result.cleanup.listenersClosed ||
    !result.cleanup.tempRootRemoved ||
    result.cleanup.residueBytes !== 0 ||
    !result.cleanup.workloadRootsRemoved ||
    result.cleanup.workloadRootCount !== 1 ||
    !result.cleanup.runLockReleased
  ) {
    throw new Error("Full result cleanup is incomplete");
  }
  if (
    result.workloads.some(
      ({ kind, metrics, fixtureVerified }) =>
        fixtureVerified !== true ||
        !validDisk(metrics.diskBytes) ||
        metrics.tempDiskPeakBytes.available !== true ||
        metrics.tempDiskPeakBytes.value !== metrics.diskBytes.peak.temporary ||
        ((process.platform === "linux" || process.platform === "darwin") &&
          (!metrics.openFileDescriptorsBefore.available ||
            !metrics.openFileDescriptorsPeak.available ||
            !metrics.openFileDescriptorsAfter.available ||
            metrics.openFileDescriptorsAfter.value >
              metrics.openFileDescriptorsBefore.value ||
            metrics.openFileDescriptorsPeak.value <
              metrics.openFileDescriptorsBefore.value ||
            metrics.openFileDescriptorsPeak.value <
              metrics.openFileDescriptorsAfter.value)) ||
        (kind === "deploy" && !metrics.processes.cli.available) ||
        (kind === "retention-sweep" &&
          (metrics.diskBytes.after.artifacts >
            metrics.diskBytes.before.artifacts ||
            metrics.diskBytes.after.temporary !== 0)) ||
        metrics.processes.server.peakRssBytes <
          metrics.processes.server.currentRssBytes ||
        metrics.processes.server.peakRssBytes <
          metrics.processes.server.nativePeakRssBytes,
    )
  ) {
    throw new Error("Full result failed resource, FD, disk, or CLI hard gates");
  }
  return result;
}

function validDisk(
  disk: PerformanceResultV1["workloads"][number]["metrics"]["diskBytes"],
): boolean {
  const components = [
    "database",
    "wal",
    "shm",
    "artifacts",
    "temporary",
  ] as const;
  for (const snapshot of [disk.before, disk.peak, disk.after]) {
    const values = components.map((component) => snapshot[component]);
    if (
      values.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      snapshot.total !== values.reduce((sum, value) => sum + value, 0)
    )
      return false;
  }
  return (
    components.every(
      (component) =>
        disk.peak[component] >= disk.before[component] &&
        disk.peak[component] >= disk.after[component],
    ) &&
    disk.peak.total >= disk.before.total &&
    disk.peak.total >= disk.after.total
  );
}

export async function runFullVerification(
  root: string,
  interrupt: {
    signal: AbortSignal;
    terminationSignal: () => "SIGINT" | "SIGTERM";
  } | null = null,
  resultsDirectory = path.join(root, "performance-results"),
): Promise<void> {
  const startedAt = new Date().toISOString();
  await spawnChecked(
    process.execPath,
    ["--experimental-strip-types", "scripts/performance/run.ts", "full"],
    root,
    interrupt,
  );
  const latestBytes = await readFile(
    path.join(resultsDirectory, "latest.json"),
  );
  const result = validateFullResult(JSON.parse(latestBytes.toString("utf8")));
  const targeted: ReadonlyArray<readonly string[]> = [
    [
      "--filter",
      "@static-html-publishing/cli",
      "exec",
      "vitest",
      "run",
      "test/artifact-memory.test.ts",
    ],
    [
      "--filter",
      "@static-html-publishing/server",
      "exec",
      "vitest",
      "run",
      "test/integration/publishing-compensation.test.ts",
    ],
    [
      "--filter",
      "@static-html-publishing/artifact-policy",
      "exec",
      "vitest",
      "run",
      "src/artifact-entry-policy.test.ts",
    ],
  ];
  for (const arguments_ of targeted)
    await spawnChecked("pnpm", arguments_, root, interrupt);
  const receipt = createFullVerifyReceipt({
    result,
    resultSha256: createHash("sha256").update(latestBytes).digest("hex"),
    startedAt,
    completedAt: new Date().toISOString(),
  });
  await atomicWrite(
    path.join(resultsDirectory, "full-verify.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
}

export function createFullVerifyReceipt(input: {
  result: PerformanceResultV1;
  resultSha256: string;
  startedAt: string;
  completedAt: string;
}) {
  return {
    schemaVersion: 1 as const,
    exitCode: 0 as const,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    resultSha256: input.resultSha256,
    profile: input.result.profile.identity,
    workloadIds: input.result.workloads.map(({ id }) => id),
    soakSeconds:
      input.result.workloads.find(({ id }) => id === "full.soak.c50")!
        .wallDurationMs / 1_000,
    hardSuites: [
      "cli-artifact-memory",
      "server-publishing-compensation",
      "artifact-policy-scaling",
    ] as const,
    cleanup: input.result.cleanup,
  };
}

async function spawnChecked(
  command: string,
  arguments_: readonly string[],
  cwd: string,
  interrupt: {
    signal: AbortSignal;
    terminationSignal: () => "SIGINT" | "SIGTERM";
  } | null,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...arguments_], {
      cwd,
      stdio: "inherit",
      shell: false,
    });
    const terminate = (): void => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill(interrupt?.terminationSignal() ?? "SIGTERM");
    };
    interrupt?.signal.addEventListener("abort", terminate, { once: true });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      interrupt?.signal.removeEventListener("abort", terminate);
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${code ?? signal})`));
    });
  });
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  if (process.argv.slice(2).length > 0) {
    throw new Error(
      "perf:full:verify does not accept profile or workload overrides",
    );
  }
  const abortController = new AbortController();
  let receivedSignal: "SIGINT" | "SIGTERM" | null = null;
  const stop = (signal: "SIGINT" | "SIGTERM"): void => {
    if (receivedSignal !== null) return;
    receivedSignal = signal;
    abortController.abort();
  };
  const onSigint = (): void => stop("SIGINT");
  const onSigterm = (): void => stop("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const resultsDirectory = resolveTestResultsDirectory();
  runFullVerification(
    workspaceRoot,
    {
      signal: abortController.signal,
      terminationSignal: () => receivedSignal ?? "SIGTERM",
    },
    resultsDirectory,
  )
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode =
        receivedSignal === "SIGINT"
          ? 130
          : receivedSignal === "SIGTERM"
            ? 143
            : 1;
    })
    .finally(() => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    });
}

function resolveTestResultsDirectory(): string {
  const value = process.env.PERF_TEST_RESULTS_DIR;
  if (value === undefined)
    return path.join(workspaceRoot, "performance-results");
  if (process.env.NODE_ENV !== "test")
    throw new Error("PERF_TEST_RESULTS_DIR is available only in test mode");
  const resolved = path.resolve(value);
  const relative = path.relative(os.tmpdir(), resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("PERF_TEST_RESULTS_DIR must stay inside system temp");
  return resolved;
}
