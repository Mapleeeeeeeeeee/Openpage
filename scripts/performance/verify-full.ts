import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FULL_PROFILE } from "./profiles.ts";
import { performanceResultSchema, type PerformanceResultV1 } from "./schema.ts";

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
    result.cleanup.residueBytes !== 0
  ) {
    throw new Error("Full result cleanup is incomplete");
  }
  if (
    result.workloads.some(
      ({ kind, metrics, fixtureVerified }) =>
        fixtureVerified !== true ||
        !metrics.tempDiskPeakBytes.available ||
        ((process.platform === "linux" || process.platform === "darwin") &&
          (!metrics.openFileDescriptorsBefore.available ||
            !metrics.openFileDescriptorsPeak.available ||
            !metrics.openFileDescriptorsAfter.available ||
            metrics.openFileDescriptorsAfter.value >
              metrics.openFileDescriptorsBefore.value)) ||
        (kind === "deploy" && !metrics.processes.cli.available) ||
        metrics.diskBytes.peak.total < metrics.diskBytes.before.total ||
        metrics.processes.server.peakRssBytes <
          metrics.processes.server.currentRssBytes,
    )
  ) {
    throw new Error("Full result failed resource, FD, disk, or CLI hard gates");
  }
  return result;
}

export async function runFullVerification(root: string): Promise<void> {
  await spawnChecked(
    process.execPath,
    ["--experimental-strip-types", "scripts/performance/run.ts", "full"],
    root,
  );
  const latest = JSON.parse(
    await readFile(
      path.join(root, "performance-results", "latest.json"),
      "utf8",
    ),
  );
  validateFullResult(latest);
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
    await spawnChecked("pnpm", arguments_, root);
}

async function spawnChecked(
  command: string,
  arguments_: readonly string[],
  cwd: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...arguments_], {
      cwd,
      stdio: "inherit",
      shell: false,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} failed (${code ?? signal})`)),
    );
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
  runFullVerification(workspaceRoot).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
