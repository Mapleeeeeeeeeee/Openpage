import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { comparePerformance } from "./comparator.ts";
import {
  PerformanceCleanupError,
  PerformanceHarnessStartError,
  PerformanceProcessHarness,
  type PerformanceHarnessAdapters,
} from "./process-harness.ts";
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
  resultsDirectory?: string;
  readyFile?: string;
  harnessAdapters?: Partial<PerformanceHarnessAdapters>;
};

export class PerformanceRunAggregateError extends AggregateError {
  public constructor(errors: readonly unknown[]) {
    super(errors, "Performance run and cleanup both failed");
    this.name = "PerformanceRunAggregateError";
  }
}

export function combineRunFailures(
  primary: unknown,
  cleanup: unknown,
): PerformanceRunAggregateError {
  return new PerformanceRunAggregateError([
    ...failureLeaves(primary),
    ...failureLeaves(cleanup),
  ]);
}

export async function runPerformance(
  options: RunPerformanceOptions,
): Promise<PerformanceResultV1> {
  const resultsDirectory =
    options.resultsDirectory ??
    path.join(options.workspaceRoot, "performance-results");
  const lock = await acquireRunLockDirectory(resultsDirectory);
  const startedAt = new Date();
  const runId = randomUUID();
  let harness: PerformanceProcessHarness | null = null;
  let cleanup: PerformanceResultV1["cleanup"] = {
    childExited: false,
    listenersClosed: false,
    tempRootRemoved: false,
    residueBytes: 0,
    workloadRootCount: 0,
    workloadRootsRemoved: false,
    runLockReleased: false,
  };
  let runLockReleased = false;
  let failure: { stage: string; message: string } | null = null;
  let primaryError: unknown = null;
  let workloads: PerformanceResultV1["workloads"] = [];
  try {
    const baseline = await readBaseline(
      options.workspaceRoot,
      options.baselineName,
    );
    try {
      harness = await PerformanceProcessHarness.start(
        options.workspaceRoot,
        options.harnessAdapters,
      );
      if (options.readyFile !== undefined) {
        await writeFile(
          options.readyFile,
          `${JSON.stringify({
            pid: process.pid,
            managementUrl: harness.managementUrl,
            artifactUrl: harness.artifactUrl,
            metricsUrl: harness.metricsUrl,
          })}\n`,
          { encoding: "utf8", mode: 0o600, flag: "wx" },
        );
      }
      let timeoutTriggered = false;
      const timeout = setTimeout(() => {
        timeoutTriggered = true;
        void harness?.close();
      }, options.profile.commandTimeoutMs);
      timeout.unref();
      const abort = (): void => void harness?.close();
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        workloads = await runProfileWorkloads(harness, options.profile, {
          workloadStarted(id) {
            process.stderr.write(`[perf] start ${id}\n`);
          },
          workloadCompleted(id) {
            process.stderr.write(`[perf] complete ${id}\n`);
          },
        });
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
        primaryError = error;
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
        try {
          cleanup = {
            ...(await harness.close()),
            runLockReleased: false,
          };
        } catch (cleanupError: unknown) {
          if (
            cleanupError instanceof PerformanceCleanupError &&
            cleanupError.cleanup !== undefined
          )
            cleanup = {
              ...cleanupError.cleanup,
              runLockReleased: false,
            };
          const combined = combineRunFailures(
            primaryError ??
              new Error(failure?.message ?? "Performance run failed"),
            cleanupError,
          );
          failure = {
            stage: "cleanup",
            message: combined.errors.map(safeMessage).join("; "),
          };
        } finally {
          harness = null;
        }
      }
    } catch (error: unknown) {
      primaryError ??= error;
      failure ??= { stage: "harness", message: safeMessage(error) };
      if (error instanceof PerformanceHarnessStartError)
        cleanup = { ...error.cleanup, runLockReleased: false };
      if (harness === null) {
        if (!(error instanceof PerformanceHarnessStartError))
          cleanup = {
            childExited: true,
            listenersClosed: true,
            tempRootRemoved: true,
            residueBytes: 0,
            workloadRootCount: 1,
            workloadRootsRemoved: true,
            runLockReleased: false,
          };
      }
    }
    if (
      !cleanup.childExited ||
      !cleanup.listenersClosed ||
      !cleanup.tempRootRemoved ||
      cleanup.residueBytes !== 0 ||
      !cleanup.workloadRootsRemoved
    ) {
      failure ??= {
        stage: "cleanup",
        message: "Benchmark cleanup did not complete without residue",
      };
    }
    try {
      await lock.release();
      runLockReleased = true;
      cleanup = { ...cleanup, runLockReleased: true };
    } catch (error: unknown) {
      primaryError ??= error;
      failure = {
        stage: "cleanup",
        message: `Performance run lock release failed: ${safeMessage(error)}`,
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
    await writeLatestReport(options.workspaceRoot, result, resultsDirectory);
    return result;
  } finally {
    if (harness !== null) await harness.close().catch(() => undefined);
    if (!runLockReleased) await lock.release();
  }
}

function failureLeaves(error: unknown): unknown[] {
  if (error instanceof AggregateError)
    return error.errors.flatMap((leaf: unknown) => failureLeaves(leaf));
  return [error];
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
  return await acquireRunLockDirectory(path.join(root, "performance-results"));
}

async function acquireRunLockDirectory(
  directory: string,
): Promise<{ release(): Promise<void> }> {
  await import("node:fs/promises").then(({ mkdir }) =>
    mkdir(directory, { recursive: true }),
  );
  const lockPath = path.join(directory, ".benchmark.lock");
  try {
    const handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(
      `${JSON.stringify({ kind: "page-performance-lock-v1", pid: process.pid })}\n`,
      "utf8",
    );
    await handle.close();
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) throw error;
    const owner = parseRunLockOwner(
      await readFile(lockPath, "utf8").catch(() => "0"),
    );
    if (owner === null)
      throw new Error(
        "Performance lock is malformed or owned by an unknown producer",
      );
    if (processIsAlive(owner.pid))
      throw new Error(`A performance run is already active (pid ${owner.pid})`);
    await unlink(lockPath).catch((unlinkError: unknown) => {
      if (!hasCode(unlinkError, "ENOENT")) throw unlinkError;
    });
    return await acquireRunLockDirectory(directory);
  }
  let released = false;
  return {
    async release() {
      if (!released) {
        await rm(lockPath, { force: true });
        released = true;
      }
    },
  };
}

function parseRunLockOwner(contents: string): { pid: number } | null {
  try {
    const parsed = JSON.parse(contents) as { kind?: unknown; pid?: unknown };
    if (
      parsed.kind === "page-performance-lock-v1" &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    )
      return { pid: parsed.pid };
  } catch {
    return null;
  }
  return null;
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
  let receivedSignal: "SIGINT" | "SIGTERM" | null = null;
  const stop = (signal: "SIGINT" | "SIGTERM"): void => {
    if (receivedSignal !== null) return;
    receivedSignal = signal;
    process.stderr.write(`[perf] shutdown ${signal}\n`);
    abortController.abort();
  };
  const onSigint = (): void => stop("SIGINT");
  const onSigterm = (): void => stop("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    const parsed = parseArguments(process.argv.slice(2));
    const testResultsDirectory = resolveTestOutputPath("PERF_TEST_RESULTS_DIR");
    const testReadyFile = resolveTestOutputPath("PERF_TEST_READY_FILE");
    const result = await runPerformance({
      workspaceRoot,
      profile: profileForName(parsed.profileName),
      signal: abortController.signal,
      ...(testResultsDirectory === undefined
        ? {}
        : { resultsDirectory: testResultsDirectory }),
      ...(testReadyFile === undefined ? {} : { readyFile: testReadyFile }),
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
    if (receivedSignal !== null)
      process.exitCode = receivedSignal === "SIGINT" ? 130 : 143;
    else if (result.status !== "complete") process.exitCode = 1;
  } catch (error: unknown) {
    process.stderr.write(`${safeMessage(error)}\n`);
    process.exitCode =
      receivedSignal === "SIGINT"
        ? 130
        : receivedSignal === "SIGTERM"
          ? 143
          : 1;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

function resolveTestOutputPath(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (process.env.NODE_ENV !== "test")
    throw new Error(`${name} is available only when NODE_ENV=test`);
  const resolved = path.resolve(value);
  const relative = path.relative(os.tmpdir(), resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`${name} must stay inside the system temp directory`);
  return resolved;
}
