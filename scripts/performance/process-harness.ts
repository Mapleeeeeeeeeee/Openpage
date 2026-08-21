import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { createServer } from "node:net";
import path from "node:path";

import {
  freshProcessPeakRssBytes,
  readProcessResources,
  recursiveSize,
  SingleFlightPoller,
} from "./resource-sampler.ts";
import { installPackedCli, type InstalledCli } from "./installed-cli.ts";
import type { Availability } from "./schema.ts";

export type ChildTelemetry = {
  cpuUserMicroseconds: number;
  cpuSystemMicroseconds: number;
  rssBytes: number;
  runPeakRssBytes: number;
  storageTemporaryEpochCurrentBytes: number;
  storageTemporaryEpochPeakBytes: number;
  heapUsedBytes: number;
  eventLoopDelayMeanMs: number;
  eventLoopDelayP50Ms: number;
  eventLoopDelayP95Ms: number;
  eventLoopDelayP99Ms: number;
  mutationWaitBuckets: Array<{ upperMs: number; count: number }> | null;
};

export type RetentionSweepTelemetry = {
  durationMs: number;
  cpuUserSeconds: number;
  cpuSystemSeconds: number;
  rssBytes: number;
  peakRssBytes: number;
  nativePeakRssBytes: number;
  heapUsedBytes: number;
  storageTemporaryEpochCurrentBytes: number;
  storageTemporaryEpochPeakBytes: number;
  eventLoopDelayMeanMs: number;
  eventLoopDelayP50Ms: number;
  eventLoopDelayP95Ms: number;
  eventLoopDelayP99Ms: number;
  expiredSites: number;
  purgedSites: number;
  mutationWaitP95Ms: number | null;
  fdBefore: Availability<number>;
  fdPeak: Availability<number>;
  fdAfter: Availability<number>;
  diskBefore: DiskSnapshot;
  diskPeak: DiskSnapshot;
  diskAfter: DiskSnapshot;
};

export type CliResourceUsage = {
  cpuUserSeconds: number;
  cpuSystemSeconds: number;
  currentRssBytes: number;
  peakRssBytes: number;
};

type ReadyMessage = {
  type: "ready";
  managementUrl: string;
  artifactUrl: string;
  metricsUrl: string;
};
type ResultMessage = { type: "result"; requestId: string; result: unknown };
type FailureMessage = {
  type: "failure";
  requestId?: string;
  stage: string;
  message: string;
};
type ChildMessage = ReadyMessage | ResultMessage | FailureMessage;

export type HarnessCleanup = {
  childExited: boolean;
  listenersClosed: boolean;
  tempRootRemoved: boolean;
  residueBytes: number;
  workloadRootCount: number;
  workloadRootsRemoved: boolean;
};

export type DiskSnapshot = {
  database: number;
  wal: number;
  shm: number;
  artifacts: number;
  temporary: number;
  total: number;
};

export class DiskHighWaterObserver {
  readonly #readSnapshot: () => Promise<DiskSnapshot>;
  readonly #poller: SingleFlightPoller;
  #peak: DiskSnapshot;

  public constructor(
    readSnapshot: () => Promise<DiskSnapshot>,
    initial: DiskSnapshot,
    intervalMs = 1_000,
  ) {
    this.#readSnapshot = readSnapshot;
    this.#peak = initial;
    this.#poller = new SingleFlightPoller(
      async () => this.#capture(),
      intervalMs,
    );
  }

  public start(): void {
    this.#poller.start();
  }

  public async pollNow(): Promise<void> {
    await this.#poller.pollNow();
  }

  public async stop(): Promise<DiskSnapshot> {
    await this.#poller.stop();
    await this.#capture();
    return this.peak();
  }

  public peak(): DiskSnapshot {
    return { ...this.#peak };
  }

  async #capture(): Promise<void> {
    this.#peak = maxDiskSnapshot(this.#peak, await this.#readSnapshot());
  }
}

export class PerformanceCleanupError extends AggregateError {
  public readonly cleanup: HarnessCleanup | undefined;

  public constructor(errors: readonly unknown[], cleanup?: HarnessCleanup) {
    super(errors, "Performance harness cleanup failed");
    this.name = "PerformanceCleanupError";
    this.cleanup = cleanup;
  }
}

export class PerformanceHarnessStartError extends AggregateError {
  public readonly cleanup: HarnessCleanup;

  public constructor(errors: readonly unknown[], cleanup: HarnessCleanup) {
    super(errors, "Performance harness startup and cleanup failed");
    this.name = "PerformanceHarnessStartError";
    this.cleanup = cleanup;
  }
}

export type PerformanceRootIdentity = {
  path: string;
  device: number;
  inode: number;
  token: string;
};

export type PerformanceHarnessAdapters = {
  removeSampleDirectory(sampleDirectory: string): Promise<void>;
  installCli(workspaceRoot: string, tempRoot: string): Promise<InstalledCli>;
  removePerformanceRoot(identity: PerformanceRootIdentity): Promise<void>;
};

const defaultHarnessAdapters: PerformanceHarnessAdapters = {
  async removeSampleDirectory(sampleDirectory) {
    await rm(sampleDirectory, { recursive: true, force: true });
  },
  installCli: installPackedCli,
  removePerformanceRoot: removeOwnedPerformanceRoot,
};

export async function verifyPerformanceRootOwnership(
  identity: PerformanceRootIdentity,
): Promise<void> {
  const root = await lstat(identity.path);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    root.dev !== identity.device ||
    root.ino !== identity.inode ||
    (process.getuid !== undefined && root.uid !== process.getuid()) ||
    (root.mode & 0o777) !== 0o700
  )
    throw new Error("Performance root identity changed");
  const markerPath = path.join(
    identity.path,
    ".performance-harness-owner.json",
  );
  const markerStats = await lstat(markerPath);
  if (
    !markerStats.isFile() ||
    markerStats.isSymbolicLink() ||
    (markerStats.mode & 0o777) !== 0o600 ||
    (process.getuid !== undefined && markerStats.uid !== process.getuid())
  )
    throw new Error("Performance root owner marker is not a regular file");
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as {
    kind?: unknown;
    rootName?: unknown;
    token?: unknown;
  };
  if (
    marker.kind !== "page-performance-root-v1" ||
    marker.rootName !== path.basename(identity.path) ||
    marker.token !== identity.token
  )
    throw new Error("Performance root owner marker mismatch");
}

export async function removeOwnedPerformanceRoot(
  identity: PerformanceRootIdentity,
  removeRoot: (rootPath: string) => Promise<void> = async (rootPath) => {
    await rm(rootPath, { recursive: true, force: true });
  },
): Promise<void> {
  await verifyPerformanceRootOwnership(identity);
  const markerPath = path.join(
    identity.path,
    ".performance-harness-owner.json",
  );
  const markerContents = await readFile(markerPath, "utf8");
  try {
    await removeRoot(identity.path);
  } catch (error: unknown) {
    const restorationErrors: unknown[] = [error];
    try {
      const root = await lstat(identity.path);
      if (root.dev !== identity.device || root.ino !== identity.inode)
        throw new Error("Performance root identity changed during removal");
      if (!(await exists(markerPath)))
        await writeFile(markerPath, markerContents, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
    } catch (restorationError: unknown) {
      restorationErrors.push(restorationError);
    }
    throw new PerformanceCleanupError(restorationErrors);
  }
  if (await exists(identity.path))
    throw new PerformanceCleanupError([
      new Error("Performance root remained after recursive removal"),
    ]);
}

export class PerformanceProcessHarness {
  readonly workspaceRoot: string;
  readonly tempRoot: string;
  readonly dataDirectory: string;
  managementUrl: string;
  artifactUrl: string;
  metricsUrl: string;
  child: ChildProcess;
  readonly installedCli: InstalledCli;
  readonly #rootIdentity: PerformanceRootIdentity;
  readonly #adapters: PerformanceHarnessAdapters;
  #pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: NodeJS.Timeout;
    }
  >();
  #cliChildren = new Set<ChildProcess>();
  #sampleChildren = new Set<ChildProcess>();
  #activeSamples = new Set<Promise<void>>();
  #terminationPromises = new Map<ChildProcess, Promise<void>>();
  #sampleCleanupErrors: unknown[] = [];
  #closed = false;
  #serverTransition: Promise<void> | null = null;
  #closePromise: Promise<HarnessCleanup> | null = null;
  #ownedPaths = new Set<string>();
  #listenerOrigins = new Set<string>();

  private constructor(input: {
    workspaceRoot: string;
    tempRoot: string;
    dataDirectory: string;
    managementUrl: string;
    artifactUrl: string;
    metricsUrl: string;
    child: ChildProcess;
    installedCli: InstalledCli;
    rootIdentity: PerformanceRootIdentity;
    adapters: PerformanceHarnessAdapters;
  }) {
    this.workspaceRoot = input.workspaceRoot;
    this.tempRoot = input.tempRoot;
    this.dataDirectory = input.dataDirectory;
    this.managementUrl = input.managementUrl;
    this.artifactUrl = input.artifactUrl;
    this.metricsUrl = input.metricsUrl;
    this.child = input.child;
    this.installedCli = input.installedCli;
    this.#rootIdentity = input.rootIdentity;
    this.#adapters = input.adapters;
    this.#ownedPaths.add(input.dataDirectory);
    this.#ownedPaths.add(path.join(input.tempRoot, "fixtures"));
    for (const name of ["packs", "installed-cli", "npm-cache", "npmrc"]) {
      this.#ownedPaths.add(path.join(input.tempRoot, name));
    }
    this.#recordListenerOrigins(input);
    this.#bindChild(input.child);
  }

  #bindChild(child: ChildProcess): void {
    child.on("message", (message: ChildMessage) => this.#onMessage(message));
    child.once("exit", () => {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error("Benchmark child exited while IPC was pending"),
        );
      }
      this.#pending.clear();
    });
  }

  public static async start(
    workspaceRoot: string,
    adapterOverrides: Partial<PerformanceHarnessAdapters> = {},
  ): Promise<PerformanceProcessHarness> {
    const adapters = { ...defaultHarnessAdapters, ...adapterOverrides };
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "page-performance-"));
    const ownerToken = randomUUID();
    const rootStats = await lstat(tempRoot);
    const rootIdentity: PerformanceRootIdentity = {
      path: tempRoot,
      device: rootStats.dev,
      inode: rootStats.ino,
      token: ownerToken,
    };
    let child: ChildProcess | null = null;
    let markerWritten = false;
    try {
      await writeFile(
        path.join(tempRoot, ".performance-harness-owner.json"),
        `${JSON.stringify({
          kind: "page-performance-root-v1",
          pid: process.pid,
          rootName: path.basename(tempRoot),
          token: ownerToken,
        })}\n`,
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
      markerWritten = true;
      const dataDirectory = path.join(tempRoot, "data");
      await mkdir(dataDirectory, { recursive: true });
      const installedCli = await adapters.installCli(workspaceRoot, tempRoot);
      child = spawnBenchmarkChild(workspaceRoot, dataDirectory);
      const ready = await waitForReady(child, 30_000);
      return new PerformanceProcessHarness({
        workspaceRoot,
        tempRoot,
        dataDirectory,
        ...ready,
        child,
        installedCli,
        rootIdentity,
        adapters,
      });
    } catch (error: unknown) {
      const cleanupErrors: unknown[] = [];
      if (child !== null)
        await terminateAndReap(child).catch((cleanupError: unknown) =>
          cleanupErrors.push(cleanupError),
        );
      await (
        markerWritten
          ? adapters.removePerformanceRoot(rootIdentity)
          : removeFreshUnmarkedRoot(rootIdentity)
      ).catch((cleanupError: unknown) => cleanupErrors.push(cleanupError));
      const tempRootRemoved = !(await exists(tempRoot));
      if (cleanupErrors.length > 0 || !tempRootRemoved) {
        throw new PerformanceHarnessStartError([error, ...cleanupErrors], {
          childExited:
            child === null ||
            child.exitCode !== null ||
            child.signalCode !== null,
          listenersClosed: child === null,
          tempRootRemoved,
          residueBytes: await performanceRootResidueBytes(tempRoot),
          workloadRootCount: 1,
          workloadRootsRemoved: tempRootRemoved,
        });
      }
      throw error;
    }
  }

  public async restartServer(preserveData: boolean): Promise<void> {
    if (this.#serverTransition !== null)
      throw new Error("Benchmark server transition is already active");
    const transition = this.#restartServer(preserveData).finally(() => {
      if (this.#serverTransition === transition) this.#serverTransition = null;
    });
    this.#serverTransition = transition;
    await transition;
  }

  async #restartServer(preserveData: boolean): Promise<void> {
    if (this.#closed) throw new Error("Performance harness is closing");
    if (this.#pending.size !== 0)
      throw new Error("Cannot restart benchmark server with pending IPC");
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await this.#request("shutdown", {}, 10_000);
      await this.#terminate(this.child);
    }
    if (this.#closed) throw new Error("Performance harness is closing");
    if (!preserveData) {
      await rm(this.dataDirectory, { recursive: true, force: true });
      await mkdir(this.dataDirectory, { recursive: true });
    }
    const child = spawnBenchmarkChild(this.workspaceRoot, this.dataDirectory);
    try {
      const ready = await waitForReady(child, 30_000);
      this.child = child;
      this.managementUrl = ready.managementUrl;
      this.artifactUrl = ready.artifactUrl;
      this.metricsUrl = ready.metricsUrl;
      this.#recordListenerOrigins(ready);
      this.#bindChild(child);
    } catch (error: unknown) {
      await this.#terminate(child);
      throw error;
    }
  }

  public async sample(): Promise<ChildTelemetry> {
    return (await this.#request("sample", {})) as ChildTelemetry;
  }

  public async resetStorageEpoch(): Promise<void> {
    const result = (await this.#request("resetStorageEpoch", {})) as {
      currentTemporaryBytes?: unknown;
      epochPeakTemporaryBytes?: unknown;
    };
    if (
      result.currentTemporaryBytes !== 0 ||
      result.epochPeakTemporaryBytes !== 0
    )
      throw new Error("Storage epoch reset returned a contaminated snapshot");
  }

  public async peekMemory(): Promise<{
    rssBytes: number;
    heapUsedBytes: number;
  }> {
    return (await this.#request("peek", {})) as {
      rssBytes: number;
      heapUsedBytes: number;
    };
  }

  #terminate(child: ChildProcess): Promise<void> {
    const existing = this.#terminationPromises.get(child);
    if (existing !== undefined) return existing;
    const termination = terminateAndReap(child);
    this.#terminationPromises.set(child, termination);
    return termination;
  }

  public async createRetentionTemplate(input: {
    siteCount: number;
    targetDirectory: string;
    now: string;
  }): Promise<void> {
    this.registerOwnedPath(input.targetDirectory);
    await rm(input.targetDirectory, { recursive: true, force: true });
    await mkdir(input.targetDirectory, { recursive: true });
    const child = fork(
      path.join(
        this.workspaceRoot,
        "scripts/performance/retention-template-child.ts",
      ),
      [],
      {
        cwd: this.workspaceRoot,
        env: {
          ...process.env,
          PERF_DATA_DIR: input.targetDirectory,
          PERF_FIXED_NOW: input.now,
          PERF_SITE_COUNT: String(input.siteCount),
        },
        execArgv: ["--experimental-strip-types"],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    this.#cliChildren.add(child);
    try {
      await waitForTemplate(child, input.siteCount, 120_000);
      await this.#terminate(child);
    } finally {
      await this.#terminate(child);
      this.#cliChildren.delete(child);
    }
  }

  public async runFreshRetentionSample(input: {
    templateDirectory: string;
    siteCount: number;
    now: string;
    barrierFile?: string;
    onSamplerStarted?: (pid: number) => void;
  }): Promise<RetentionSweepTelemetry> {
    if (this.#closed) throw new Error("Performance harness is closing");
    const sampleDirectory = path.join(
      this.tempRoot,
      "retention-samples",
      randomUUID(),
    );
    this.registerOwnedPath(path.join(this.tempRoot, "retention-samples"));
    let completeLifecycle!: () => void;
    const lifecycle = new Promise<void>((resolve) => {
      completeLifecycle = resolve;
    });
    this.#activeSamples.add(lifecycle);
    let child: ChildProcess | null = null;
    let sampler: SingleFlightPoller | null = null;
    let diskObserver: DiskHighWaterObserver | null = null;
    let operationError: unknown;
    try {
      await cp(input.templateDirectory, sampleDirectory, { recursive: true });
      if (this.#closed) throw new Error("Performance harness is closing");
      child = fork(
        path.join(this.workspaceRoot, "scripts/performance/benchmark-child.ts"),
        [],
        {
          cwd: this.workspaceRoot,
          env: {
            ...process.env,
            PERF_DATA_DIR: sampleDirectory,
            PERF_RETENTION_ONLY: "true",
            PERF_FIXED_NOW: input.now,
            ...(input.barrierFile === undefined
              ? {}
              : { PERF_RETENTION_BARRIER_FILE: input.barrierFile }),
          },
          execArgv: ["--experimental-strip-types"],
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      this.#sampleChildren.add(child);
      const ready = await waitForReady(child, 30_000);
      this.#recordListenerOrigins(ready);
      await requestChild(child, "resetStorageEpoch", {}, 10_000);
      if (child.pid === undefined)
        throw new Error("Retention child has no pid");
      const [resourceBefore, diskBefore] = await Promise.all([
        readProcessResources(child.pid),
        diskSnapshotFor(sampleDirectory),
      ]);
      let peakRssBytes = resourceBefore.rssBytes.available
        ? resourceBefore.rssBytes.value
        : 0;
      diskObserver = new DiskHighWaterObserver(
        async () => diskSnapshotFor(sampleDirectory),
        diskBefore,
      );
      sampler = new SingleFlightPoller(async () => {
        if (child?.pid === undefined) return;
        const resource = await readProcessResources(child.pid);
        if (resource.rssBytes.available)
          peakRssBytes = Math.max(peakRssBytes, resource.rssBytes.value);
      }, 500);
      sampler.start();
      diskObserver.start();
      input.onSamplerStarted?.(child.pid);
      const result = await requestChild<
        Omit<
          RetentionSweepTelemetry,
          | "fdBefore"
          | "fdPeak"
          | "fdAfter"
          | "diskBefore"
          | "diskPeak"
          | "diskAfter"
          | "peakRssBytes"
        > & { runPeakRssBytes: number }
      >(child, "runRetentionSweep", { siteCount: input.siteCount }, 120_000);
      await requestChild(child, "resetStorageEpoch", {}, 10_000);
      await sampler.stop();
      sampler = null;
      const diskPeak = await diskObserver.stop();
      diskObserver = null;
      const [resourceAfter, diskAfter] = await Promise.all([
        readProcessResources(child.pid),
        diskSnapshotFor(sampleDirectory),
      ]);
      if (resourceAfter.rssBytes.available)
        peakRssBytes = Math.max(peakRssBytes, resourceAfter.rssBytes.value);
      peakRssBytes = freshProcessPeakRssBytes(
        peakRssBytes,
        result.runPeakRssBytes,
      );
      await requestChild(child, "shutdown", {}, 10_000).catch(() => undefined);
      await this.#terminate(child);
      const { runPeakRssBytes: _runPeakRssBytes, ...telemetry } = result;
      return {
        ...telemetry,
        peakRssBytes,
        nativePeakRssBytes: result.runPeakRssBytes,
        fdBefore: resourceBefore.openFileDescriptors,
        fdPeak: maxAvailability(
          resourceBefore.openFileDescriptors,
          resourceAfter.openFileDescriptors,
        ),
        fdAfter: resourceAfter.openFileDescriptors,
        diskBefore,
        diskPeak: maxDiskSnapshot(diskPeak, diskAfter),
        diskAfter,
      };
    } catch (error: unknown) {
      operationError = error;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      if (sampler !== null) {
        try {
          await sampler.stop();
        } catch (error: unknown) {
          cleanupErrors.push(error);
        }
      }
      if (diskObserver !== null) {
        try {
          await diskObserver.stop();
        } catch (error: unknown) {
          cleanupErrors.push(error);
        }
      }
      if (child !== null) {
        try {
          await this.#terminate(child);
        } catch (error: unknown) {
          cleanupErrors.push(error);
        }
        this.#sampleChildren.delete(child);
      }
      try {
        await this.#adapters.removeSampleDirectory(sampleDirectory);
      } catch (error: unknown) {
        cleanupErrors.push(error);
      }
      this.#activeSamples.delete(lifecycle);
      completeLifecycle();
      if (cleanupErrors.length > 0) {
        this.#sampleCleanupErrors.push(...cleanupErrors);
        throw new PerformanceCleanupError(
          operationError === undefined
            ? cleanupErrors
            : [operationError, ...cleanupErrors],
        );
      }
    }
  }

  public async sampleExternalResources(): Promise<
    Awaited<ReturnType<typeof readProcessResources>>
  > {
    if (this.child.pid === undefined)
      throw new Error("Benchmark child has no pid");
    return await readProcessResources(this.child.pid);
  }

  public async runCli(arguments_: readonly string[]): Promise<{
    stdout: string;
    wallDurationMs: number;
    resources: CliResourceUsage;
  }> {
    const started = performance.now();
    const result = await new Promise<{
      stdout: string;
      resources: CliResourceUsage;
    }>((resolve, reject) => {
      const cli = fork(
        path.join(
          this.workspaceRoot,
          "scripts/performance/cli-benchmark-child.ts",
        ),
        [],
        {
          cwd: this.workspaceRoot,
          env: {
            ...process.env,
            NO_COLOR: "1",
            PERF_CLI_PACKAGE_DIR: this.installedCli.packageDirectory,
            PERF_CLI_ARGUMENTS: JSON.stringify(arguments_),
            PERF_CLI_CWD: this.workspaceRoot,
          },
          execArgv: ["--experimental-strip-types"],
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      this.#cliChildren.add(cli);
      cli.once("error", reject);
      cli.once("message", (message: unknown) => {
        if (!isCliResultMessage(message)) return;
        if (message.result.exitCode === 0) {
          resolve({
            stdout: message.result.stdout,
            resources: {
              cpuUserSeconds: message.result.cpuUserSeconds,
              cpuSystemSeconds: message.result.cpuSystemSeconds,
              currentRssBytes: message.result.currentRssBytes,
              peakRssBytes: message.result.peakRssBytes,
            },
          });
        } else {
          reject(
            new Error(
              `CLI failed (${message.result.exitCode}): ${(message.result.stderr || message.result.stdout).trim()}`,
            ),
          );
        }
      });
      cli.once("exit", (code, signal) => {
        this.#cliChildren.delete(cli);
        if (code !== 0)
          reject(
            new Error(
              `CLI benchmark child exited without a successful result (${code ?? signal})`,
            ),
          );
      });
    });
    return {
      stdout: result.stdout,
      wallDurationMs: performance.now() - started,
      resources: result.resources,
    };
  }

  public async diskSize(): Promise<number> {
    return await recursiveSize(this.tempRoot);
  }

  public registerOwnedPath(ownedPath: string): void {
    const resolved = path.resolve(ownedPath);
    const relative = path.relative(this.tempRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Owned benchmark paths must stay inside the temp root");
    this.#ownedPaths.add(resolved);
  }

  public async sqliteSizes(): Promise<{
    sqliteBytes: number;
    walBytes: number;
  }> {
    const databasePath = path.join(this.dataDirectory, "db", "app.sqlite");
    return {
      sqliteBytes: await sizeOrZero(databasePath),
      walBytes:
        (await sizeOrZero(`${databasePath}-wal`)) +
        (await sizeOrZero(`${databasePath}-shm`)),
    };
  }

  public async diskSnapshot(): Promise<DiskSnapshot> {
    return await diskSnapshotFor(this.dataDirectory);
  }

  public close(): Promise<HarnessCleanup> {
    if (this.#closePromise !== null) return this.#closePromise;
    const pendingClose = this.#close();
    this.#closePromise = pendingClose;
    return pendingClose;
  }

  #recordListenerOrigins(input: {
    managementUrl: string;
    artifactUrl: string;
    metricsUrl: string;
  }): void {
    this.#listenerOrigins.add(new URL(input.managementUrl).origin);
    this.#listenerOrigins.add(new URL(input.artifactUrl).origin);
    this.#listenerOrigins.add(new URL(input.metricsUrl).origin);
  }

  async #close(): Promise<HarnessCleanup> {
    this.#closed = true;
    const errors: unknown[] = [];
    await this.#serverTransition?.catch(() => undefined);
    await collectCleanupErrors(
      [...this.#sampleChildren].map((child) => this.#terminate(child)),
      errors,
    );
    await Promise.all([...this.#activeSamples]);
    await collectCleanupErrors(
      [...this.#cliChildren].map(async (cli) => {
        await this.#terminate(cli);
        this.#cliChildren.delete(cli);
      }),
      errors,
    );
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        await this.#request("shutdown", {}, 10_000);
      } catch {
        // terminateAndReap below is the bounded fallback.
      }
    }
    try {
      await this.#terminate(this.child);
    } catch (error: unknown) {
      errors.push(error);
    }
    const childExited =
      this.child.exitCode !== null || this.child.signalCode !== null;
    let listenersClosed = false;
    try {
      listenersClosed = await listenerOriginsReleased(this.#listenerOrigins);
    } catch (error: unknown) {
      errors.push(error);
    }
    let ownsRoot = true;
    try {
      await verifyPerformanceRootOwnership(this.#rootIdentity);
    } catch (error: unknown) {
      errors.push(error);
      ownsRoot = false;
    }
    if (ownsRoot) {
      for (const ownedPath of this.#ownedPaths) {
        try {
          await rm(ownedPath, { recursive: true, force: true });
        } catch (error: unknown) {
          errors.push(error);
        }
      }
    }
    let residueBeforeRemoval = 0;
    try {
      residueBeforeRemoval = await performanceRootResidueBytes(this.tempRoot);
    } catch (error: unknown) {
      errors.push(error);
    }
    if (ownsRoot) {
      try {
        await this.#adapters.removePerformanceRoot(this.#rootIdentity);
      } catch (error: unknown) {
        errors.push(error);
      }
    }
    const tempRootRemoved = !(await exists(this.tempRoot));
    const outcome = {
      childExited,
      listenersClosed,
      tempRootRemoved,
      residueBytes: residueBeforeRemoval,
      workloadRootCount: 1,
      workloadRootsRemoved: tempRootRemoved,
    };
    errors.push(...this.#sampleCleanupErrors);
    const uniqueErrors = [...new Set(errors)];
    if (uniqueErrors.length > 0)
      throw new PerformanceCleanupError(uniqueErrors, outcome);
    return outcome;
  }

  async #request(
    type: string,
    body: object,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    if (this.child.connected !== true)
      throw new Error("Benchmark child IPC is closed");
    const requestId = randomUUID();
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`${type} IPC timed out`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(requestId, { resolve, reject, timer });
      this.child.send({ type, requestId, ...body }, (error) => {
        if (error !== null) {
          clearTimeout(timer);
          this.#pending.delete(requestId);
          reject(error);
        }
      });
    });
  }

  #onMessage(message: ChildMessage): void {
    if (message.type === "ready") return;
    if (message.type === "failure" && message.requestId === undefined) {
      for (const pending of this.#pending.values())
        pending.reject(new Error(`${message.stage}: ${message.message}`));
      this.#pending.clear();
      return;
    }
    const requestId = message.requestId;
    if (requestId === undefined) return;
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.#pending.delete(requestId);
    if (message.type === "failure")
      pending.reject(new Error(`${message.stage}: ${message.message}`));
    else pending.resolve(message.result);
  }
}

async function waitForReady(
  child: ChildProcess,
  timeoutMs: number,
): Promise<Omit<ReadyMessage, "type">> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error("Benchmark child startup timed out")),
      timeoutMs,
    );
    const onMessage = (message: ChildMessage): void => {
      if (message.type === "ready") finish(null, message);
      else if (message.type === "failure")
        finish(new Error(`${message.stage}: ${message.message}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(
        new Error(`Benchmark child exited before ready (${code ?? signal})`),
      );
    const finish = (error: Error | null, message?: ReadyMessage): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error !== null) reject(error);
      else if (message !== undefined)
        resolve({
          managementUrl: message.managementUrl,
          artifactUrl: message.artifactUrl,
          metricsUrl: message.metricsUrl,
        });
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

function spawnBenchmarkChild(
  workspaceRoot: string,
  dataDirectory: string,
): ChildProcess {
  return fork(
    path.join(workspaceRoot, "scripts/performance/benchmark-child.ts"),
    [],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PERF_DATA_DIR: dataDirectory },
      execArgv: ["--experimental-strip-types"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
}

async function waitForTemplate(
  child: ChildProcess,
  siteCount: number,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error("Retention template child timed out")),
      timeoutMs,
    );
    const onMessage = (message: unknown): void => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "templateReady" &&
        (message as { siteCount?: unknown }).siteCount === siteCount
      )
        finish(null);
    };
    const onExit = (code: number | null): void => {
      if (code !== 0)
        finish(new Error(`Retention template child failed (${code})`));
    };
    const finish = (error: Error | null): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error === null) resolve();
      else reject(error);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
  });
}

async function requestChild<T>(
  child: ChildProcess,
  type: string,
  body: object,
  timeoutMs: number,
): Promise<T> {
  const requestId = randomUUID();
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error(`${type} IPC timed out`)),
      timeoutMs,
    );
    const onMessage = (message: ChildMessage): void => {
      if (message.type === "result" && message.requestId === requestId)
        finish(null, message.result as T);
      else if (message.type === "failure" && message.requestId === requestId)
        finish(new Error(`${message.stage}: ${message.message}`));
    };
    const onExit = (): void =>
      finish(new Error(`${type} child exited before replying`));
    const finish = (error: Error | null, value?: T): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (error !== null) reject(error);
      else resolve(value as T);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.send({ type, requestId, ...body }, (error) => {
      if (error !== null) finish(error);
    });
  });
}

async function terminateAndReap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitExit(child, 5_000)) return;
  child.kill("SIGKILL");
  if (!(await waitExit(child, 5_000))) {
    throw new PerformanceCleanupError([
      new Error(`Child ${child.pid ?? "unknown"} remained alive after SIGKILL`),
    ]);
  }
}

async function waitExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function collectCleanupErrors(
  operations: readonly Promise<void>[],
  errors: unknown[],
): Promise<void> {
  const results = await Promise.allSettled(operations);
  for (const result of results)
    if (result.status === "rejected") errors.push(result.reason);
}

async function sizeOrZero(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return 0;
    throw error;
  }
}

async function diskSnapshotFor(
  dataRoot: string,
  totalRoot = dataRoot,
): Promise<DiskSnapshot> {
  const databasePath = path.join(dataRoot, "db", "app.sqlite");
  const [database, wal, shm, artifacts, temporary, total] = await Promise.all([
    sizeOrZero(databasePath),
    sizeOrZero(`${databasePath}-wal`),
    sizeOrZero(`${databasePath}-shm`),
    recursiveSize(path.join(dataRoot, "artifacts")),
    recursiveSize(path.join(dataRoot, "tmp")),
    recursiveSize(totalRoot),
  ]);
  return { database, wal, shm, artifacts, temporary, total };
}

function maxAvailability(
  left: Availability<number>,
  right: Availability<number>,
): Availability<number> {
  if (left.available && right.available)
    return { available: true, value: Math.max(left.value, right.value) };
  if (left.available) return left;
  if (right.available) return right;
  return left;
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

async function performanceRootResidueBytes(rootPath: string): Promise<number> {
  const totalBytes = await recursiveSize(rootPath);
  const markerBytes = await sizeOrZero(
    path.join(rootPath, ".performance-harness-owner.json"),
  );
  return Math.max(0, totalBytes - markerBytes);
}

async function removeFreshUnmarkedRoot(
  identity: PerformanceRootIdentity,
): Promise<void> {
  const root = await lstat(identity.path);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    root.dev !== identity.device ||
    root.ino !== identity.inode ||
    (process.getuid !== undefined && root.uid !== process.getuid()) ||
    (root.mode & 0o777) !== 0o700
  )
    throw new Error("Fresh performance root identity changed");
  await rm(identity.path, { recursive: true, force: true });
}

async function listenerOriginsReleased(
  origins: ReadonlySet<string>,
): Promise<boolean> {
  const results = await Promise.all(
    [...origins].map(async (origin) => await listenerOriginReleased(origin)),
  );
  return results.every(Boolean);
}

async function listenerOriginReleased(origin: string): Promise<boolean> {
  const parsed = new URL(origin);
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
    throw new Error(`Benchmark listener origin has an invalid port: ${origin}`);
  const server = createServer();
  return await new Promise<boolean>((resolve, reject) => {
    const finish = (error: Error | null, released = false): void => {
      server.removeAllListeners();
      if (error !== null) reject(error);
      else resolve(released);
    };
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") finish(null, false);
      else finish(error);
    });
    server.listen(port, parsed.hostname, () => {
      server.close((error) => finish(error ?? null, error === undefined));
    });
  });
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function isCliResultMessage(message: unknown): message is {
  type: "cliResult";
  result: CliResourceUsage & {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
} {
  if (typeof message !== "object" || message === null) return false;
  const candidate = message as { type?: unknown; result?: unknown };
  if (
    candidate.type !== "cliResult" ||
    typeof candidate.result !== "object" ||
    candidate.result === null
  )
    return false;
  const result = candidate.result as Record<string, unknown>;
  return (
    typeof result.exitCode === "number" &&
    typeof result.stdout === "string" &&
    typeof result.stderr === "string" &&
    [
      result.cpuUserSeconds,
      result.cpuSystemSeconds,
      result.currentRssBytes,
      result.peakRssBytes,
    ].every((value) => typeof value === "number" && Number.isFinite(value))
  );
}
