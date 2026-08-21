import { execFile } from "node:child_process";
import { opendir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { Availability, MachineIdentity } from "./schema.ts";

const execFileAsync = promisify(execFile);

export type ProcessResourceSnapshot = {
  rssBytes: Availability<number>;
  openFileDescriptors: Availability<number>;
};

export function resourceUsageMaxRssBytes(
  usage: NodeJS.ResourceUsage = process.resourceUsage(),
): number {
  return usage.maxRSS * 1_024;
}

export function freshProcessPeakRssBytes(
  sampledPeakBytes: number,
  nativePeakBytes: number = resourceUsageMaxRssBytes(),
): number {
  return Math.max(
    nonnegativeBytes(sampledPeakBytes),
    nonnegativeBytes(nativePeakBytes),
  );
}

export class SampledRssHighWater {
  #peakBytes: number;

  public constructor(initialBytes: number) {
    this.#peakBytes = nonnegativeBytes(initialBytes);
  }

  public capture(currentBytes: number): void {
    this.#peakBytes = Math.max(this.#peakBytes, nonnegativeBytes(currentBytes));
  }

  public value(): number {
    return this.#peakBytes;
  }
}

function nonnegativeBytes(value: number): number {
  if (!Number.isFinite(value) || value < 0)
    throw new Error("RSS bytes must be finite and nonnegative");
  return value;
}

export interface PollerTimerAdapter {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

const nodePollerTimer: PollerTimerAdapter = {
  setInterval(callback, milliseconds) {
    const timer = setInterval(callback, milliseconds);
    timer.unref();
    return timer;
  },
  clearInterval(handle) {
    clearInterval(handle as NodeJS.Timeout);
  },
};

export class SingleFlightPoller {
  readonly #sample: () => Promise<void>;
  readonly #intervalMs: number;
  readonly #timerAdapter: PollerTimerAdapter;
  #timer: unknown | null = null;
  #inFlight: Promise<void> | null = null;
  #stopped = false;
  #active = 0;
  #completed = 0;
  #maxConcurrent = 0;
  #ticks = 0;
  #skipped = 0;
  #automaticError: unknown = null;

  public constructor(
    sample: () => Promise<void>,
    intervalMs: number,
    timerAdapter: PollerTimerAdapter = nodePollerTimer,
  ) {
    if (!Number.isInteger(intervalMs) || intervalMs < 500)
      throw new Error("Resource sampler interval must be at least 500ms");
    this.#sample = sample;
    this.#intervalMs = intervalMs;
    this.#timerAdapter = timerAdapter;
  }

  public start(): void {
    if (this.#stopped || this.#timer !== null) return;
    this.#timer = this.#timerAdapter.setInterval(() => {
      this.#ticks += 1;
      if (this.#inFlight !== null) {
        this.#skipped += 1;
        return;
      }
      void this.pollNow().catch((error: unknown) => {
        if (this.#automaticError === null) this.#automaticError = error;
      });
    }, this.#intervalMs);
  }

  public pollNow(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#inFlight !== null) return this.#inFlight;
    this.#active += 1;
    this.#maxConcurrent = Math.max(this.#maxConcurrent, this.#active);
    const operation = this.#sample().finally(() => {
      this.#active -= 1;
      this.#completed += 1;
      if (this.#inFlight === operation) this.#inFlight = null;
    });
    this.#inFlight = operation;
    return operation;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) this.#timerAdapter.clearInterval(this.#timer);
    this.#timer = null;
    try {
      await this.#inFlight;
    } catch (error: unknown) {
      if (this.#automaticError === null) this.#automaticError = error;
    }
    const error = this.#automaticError;
    this.#automaticError = null;
    if (error !== null) throw error;
  }

  public stats(): {
    completed: number;
    maxConcurrent: number;
    ticks: number;
    skipped: number;
  } {
    return {
      completed: this.#completed,
      maxConcurrent: this.#maxConcurrent,
      ticks: this.#ticks,
      skipped: this.#skipped,
    };
  }
}

export async function readProcessResources(
  pid: number,
): Promise<ProcessResourceSnapshot> {
  const [rssBytes, openFileDescriptors] = await Promise.all([
    readRssBytes(pid),
    readOpenFileDescriptors(pid),
  ]);
  return { rssBytes, openFileDescriptors };
}

export async function readRssBytes(pid: number): Promise<Availability<number>> {
  try {
    const { stdout } = await execFileAsync("ps", [
      "-o",
      "rss=",
      "-p",
      String(pid),
    ]);
    const kibibytes = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(kibibytes) && kibibytes >= 0
      ? { available: true, value: kibibytes * 1_024 }
      : { available: false, reason: "source-missing" };
  } catch {
    return { available: false, reason: "measurement-failed" };
  }
}

export async function readOpenFileDescriptors(
  pid: number,
): Promise<Availability<number>> {
  if (process.platform === "linux") {
    try {
      const directory = await opendir(`/proc/${pid}/fd`);
      let count = 0;
      for await (const _entry of directory) count += 1;
      return { available: true, value: count };
    } catch {
      return { available: false, reason: "measurement-failed" };
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/sbin/lsof", [
        "-p",
        String(pid),
        "-Ff",
      ]);
      const count = stdout
        .split("\n")
        .filter((line) => /^f[0-9]+$/u.test(line)).length;
      return { available: true, value: count };
    } catch (error: unknown) {
      const code =
        error instanceof Error && "code" in error
          ? String((error as NodeJS.ErrnoException).code)
          : "";
      return {
        available: false,
        reason: code === "ENOENT" ? "tool-unavailable" : "measurement-failed",
      };
    }
  }
  return { available: false, reason: "unsupported-platform" };
}

export async function recursiveSize(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directoryPath = pending.pop();
    if (directoryPath === undefined) break;
    let directory;
    try {
      directory = await opendir(directoryPath);
    } catch (error: unknown) {
      if (hasCode(error, "ENOENT")) continue;
      throw error;
    }
    for await (const entry of directory) {
      const entryPath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else if (entry.isFile()) {
        try {
          total += (await stat(entryPath)).size;
        } catch (error: unknown) {
          if (!hasCode(error, "ENOENT")) throw error;
        }
      }
    }
  }
  return total;
}

export async function machineIdentity(
  profileName: "quick" | "full",
): Promise<MachineIdentity> {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    architecture: process.arch,
    machineModel: await readMachineModel(),
    cpuModel: cpus[0]?.model.trim() || "unknown-cpu",
    logicalCpuCount: Math.max(cpus.length, 1),
    totalRamBytes: os.totalmem(),
    nodeMajor: Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10),
    profileName,
    profileVersion: 1,
  };
}

async function readMachineModel(): Promise<Availability<string>> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/sbin/sysctl", [
        "-n",
        "hw.model",
      ]);
      const value = stdout.trim();
      return value === ""
        ? { available: false, reason: "source-missing" }
        : { available: true, value };
    }
    if (process.platform === "linux") {
      const value = (
        await readFile("/sys/class/dmi/id/product_name", "utf8")
      ).trim();
      return value === ""
        ? { available: false, reason: "source-missing" }
        : { available: true, value };
    }
    return { available: false, reason: "unsupported-platform" };
  } catch (error: unknown) {
    return {
      available: false,
      reason: hasCode(error, "ENOENT")
        ? "source-missing"
        : "measurement-failed",
    };
  }
}

function hasCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
