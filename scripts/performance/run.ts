import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { comparePerformance } from "./comparator.ts";
import { PerformanceProcessHarness } from "./process-harness.ts";
import {
  profileForName,
  type PerformanceProfile,
  type ProfileName,
} from "./profiles.ts";
import { writeLatestReport } from "./report.ts";
import {
  calculateFingerprint,
  machineIdentitySchema,
  performanceBaselineSchema,
  performanceResultSchema,
  type PerformanceBaselineV1,
  type PerformanceResultV1,
} from "./schema.ts";
import { machineIdentity } from "./resource-sampler.ts";
import { runProfileWorkloads } from "./workloads.ts";

const execFileAsync = promisify(execFile);
const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

export type RunPerformanceOptions = {
  workspaceRoot: string;
  profile: PerformanceProfile;
  baselineName?: string;
  signal?: AbortSignal;
};

export async function runPerformance(
  options: RunPerformanceOptions,
): Promise<PerformanceResultV1> {
  const lock = await acquireRunLock(options.workspaceRoot);
  const startedAt = new Date();
  const runId = randomUUID();
  let harness: PerformanceProcessHarness | null = null;
  let cleanup: PerformanceResultV1["cleanup"] = {
    childExited: false,
    listenersClosed: false,
    tempRootRemoved: false,
    residueBytes: 0,
  };
  let failure: { stage: string; message: string } | null = null;
  let workloads: PerformanceResultV1["workloads"] = [];
  try {
    const baseline = await readBaseline(
      options.workspaceRoot,
      options.baselineName,
    );
    try {
      harness = await PerformanceProcessHarness.start(options.workspaceRoot);
      let timeoutTriggered = false;
      const timeout = setTimeout(() => {
        timeoutTriggered = true;
        void harness?.close();
      }, options.profile.commandTimeoutMs);
      timeout.unref();
      const abort = (): void => void harness?.close();
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        workloads = await runProfileWorkloads(harness, options.profile);
        if (timeoutTriggered)
          failure = {
            stage: "timeout",
            message: "Benchmark command exceeded its profile timeout",
          };
        if (options.signal?.aborted === true)
          failure = {
            stage: "signal",
            message: "Benchmark run was interrupted",
          };
      } catch (error: unknown) {
        failure = {
          stage: timeoutTriggered
            ? "timeout"
            : options.signal?.aborted === true
              ? "signal"
              : "workloads",
          message: timeoutTriggered
            ? "Benchmark command exceeded its profile timeout"
            : options.signal?.aborted === true
              ? "Benchmark run was interrupted"
              : safeMessage(error),
        };
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
        cleanup = await harness.close();
        harness = null;
      }
    } catch (error: unknown) {
      failure ??= { stage: "harness", message: safeMessage(error) };
      if (harness === null) {
        cleanup = {
          childExited: true,
          listenersClosed: true,
          tempRootRemoved: true,
          residueBytes: 0,
        };
      }
    }
    if (
      !cleanup.childExited ||
      !cleanup.listenersClosed ||
      !cleanup.tempRootRemoved ||
      cleanup.residueBytes !== 0
    ) {
      failure ??= {
        stage: "cleanup",
        message: "Benchmark cleanup did not complete without residue",
      };
    }
    const identity = machineIdentitySchema.parse(
      await machineIdentity(options.profile.name),
    );
    const environment = {
      ...identity,
      fingerprint: calculateFingerprint(identity),
      osVersion: os.release(),
      nodeVersion: process.versions.node,
      pnpmVersion: await commandOutput("pnpm", ["--version"]),
    };
    const profile = {
      name: options.profile.name,
      version: 1 as const,
      identity: options.profile.identity,
      overridden: options.profile.overridden,
      commandTimeoutMs: options.profile.commandTimeoutMs,
    };
    const comparisons = comparePerformance(
      workloads,
      environment,
      profile,
      baseline,
    );
    const candidate = {
      schemaVersion: 1 as const,
      runId,
      status:
        failure === null ? ("complete" as const) : ("incomplete" as const),
      startedAt: startedAt.toISOString(),
      completedAt: new Date().toISOString(),
      gitCommit: await commandOutput("git", ["rev-parse", "HEAD"]),
      environment,
      profile,
      workloads,
      cleanup,
      comparisons,
      failure,
    };
    const result = performanceResultSchema.parse(candidate);
    await writeLatestReport(options.workspaceRoot, result);
    return result;
  } finally {
    if (harness !== null) await harness.close().catch(() => undefined);
    await lock.release();
  }
}

async function readBaseline(
  root: string,
  name: string | undefined,
): Promise<PerformanceBaselineV1 | null> {
  if (name === undefined) return null;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(name))
    throw new Error("Baseline name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  const target = path.join(root, "performance-baselines", `${name}.json`);
  const baseline = performanceBaselineSchema.parse(
    JSON.parse(await readFile(target, "utf8")),
  );
  if (baseline.name !== name)
    throw new Error("Baseline name does not match its filename");
  return baseline;
}

export async function acquireRunLock(
  root: string,
): Promise<{ release(): Promise<void> }> {
  const directory = path.join(root, "performance-results");
  await import("node:fs/promises").then(({ mkdir }) =>
    mkdir(directory, { recursive: true }),
  );
  const lockPath = path.join(directory, ".benchmark.lock");
  try {
    const handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(`${process.pid}\n`, "utf8");
    await handle.close();
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) throw error;
    const owner = Number.parseInt(
      await readFile(lockPath, "utf8").catch(() => "0"),
      10,
    );
    if (owner > 0 && processIsAlive(owner))
      throw new Error(`A performance run is already active (pid ${owner})`);
    await unlink(lockPath).catch((unlinkError: unknown) => {
      if (!hasCode(unlinkError, "ENOENT")) throw unlinkError;
    });
    return await acquireRunLock(root);
  }
  let released = false;
  return {
    async release() {
      if (!released) {
        released = true;
        await rm(lockPath, { force: true });
      }
    },
  };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return hasCode(error, "EPERM");
  }
}

async function commandOutput(
  command: string,
  arguments_: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync(command, [...arguments_], {
    cwd: workspaceRoot,
  });
  const value = stdout.trim();
  if (value === "") throw new Error(`${command} returned empty output`);
  return value;
}

function parseArguments(argv: readonly string[]): {
  profileName: ProfileName;
  baselineName?: string;
} {
  const [profileName, ...provided] = argv;
  const rest = provided[0] === "--" ? provided.slice(1) : provided;
  if (profileName !== "quick" && profileName !== "full")
    throw new Error("Usage: run.ts <quick|full> [--baseline <name>]");
  if (rest.length === 0) return { profileName };
  if (rest.length === 2 && rest[0] === "--baseline" && rest[1] !== undefined)
    return { profileName, baselineName: rest[1] };
  throw new Error("Usage: run.ts <quick|full> [--baseline <name>]");
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function hasCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  const abortController = new AbortController();
  const stop = (): void => {
    process.exitCode = 1;
    abortController.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const parsed = parseArguments(process.argv.slice(2));
    const result = await runPerformance({
      workspaceRoot,
      profile: profileForName(parsed.profileName),
      signal: abortController.signal,
      ...(parsed.baselineName === undefined
        ? {}
        : { baselineName: parsed.baselineName }),
    });
    const warnings = result.comparisons.filter(
      ({ status }) => status === "warning",
    ).length;
    process.stdout.write(
      `Performance ${result.profile.identity}: ${result.status}; ${result.workloads.length} workloads; ${warnings} warnings\n`,
    );
    if (result.status !== "complete") process.exitCode = 1;
  } catch (error: unknown) {
    process.stderr.write(`${safeMessage(error)}\n`);
    process.exitCode = 1;
  }
}
