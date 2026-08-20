import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FilesystemDataMutationCoordinator,
  InProcessDataMutationCoordinator,
} from "./data-mutation-coordinator.js";
import { ApplicationMetrics } from "../observability/metrics.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) =>
      await rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("FilesystemDataMutationCoordinator", () => {
  it("reports production filesystem-lock queue depth and wait at the real lock boundary", async () => {
    const dataDirectory = await createDataDirectory();
    const metrics = new ApplicationMetrics();
    let nowMilliseconds = 0;
    const coordinator = new FilesystemDataMutationCoordinator(
      dataDirectory,
      metrics,
      () => nowMilliseconds,
    );
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const first = coordinator.runExclusive(async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    }, "createSite");
    await firstEntered.promise;
    expect(metricValue(await metrics.registry.metrics(), "page_mutation_queue_depth")).toBe(1);

    nowMilliseconds = 10;
    const second = coordinator.runExclusive(async () => undefined, "deleteSite");
    expect(metricValue(await metrics.registry.metrics(), "page_mutation_queue_depth")).toBe(2);
    nowMilliseconds = 20;
    releaseFirst.resolve();
    await Promise.all([first, second]);

    const exposition = await metrics.registry.metrics();
    expect(metricValue(exposition, "page_mutation_queue_depth")).toBe(0);
    expect(exposition).toContain(
      'page_mutation_wait_duration_seconds_count{operation="deleteSite"} 1',
    );
    expect(exposition).toContain(
      'page_mutation_wait_duration_seconds_sum{operation="deleteSite"} 0.01',
    );
  });

  it("moves queue depth through real barriers and records each acquisition wait", async () => {
    const metrics = new ApplicationMetrics();
    const coordinator = new InProcessDataMutationCoordinator(metrics);
    const releaseFirst = deferred<void>();
    const firstEntered = deferred<void>();
    const first = coordinator.runExclusive(async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    }, "createSite");
    await firstEntered.promise;
    expect(metricValue(await metrics.registry.metrics(), "page_mutation_queue_depth")).toBe(1);

    const second = coordinator.runExclusive(async () => undefined, "deleteSite");
    expect(metricValue(await metrics.registry.metrics(), "page_mutation_queue_depth")).toBe(2);
    releaseFirst.resolve();
    await Promise.all([first, second]);

    const exposition = await metrics.registry.metrics();
    expect(metricValue(exposition, "page_mutation_queue_depth")).toBe(0);
    expect(exposition).toContain(
      'page_mutation_wait_duration_seconds_count{operation="createSite"} 1',
    );
    expect(exposition).toContain(
      'page_mutation_wait_duration_seconds_count{operation="deleteSite"} 1',
    );
  });
  it("serializes two coordinator instances for the same data directory", async () => {
    const dataDirectory = await createDataDirectory();
    const first = new FilesystemDataMutationCoordinator(dataDirectory);
    const second = new FilesystemDataMutationCoordinator(dataDirectory);
    const entered: string[] = [];
    const firstGate = deferred<void>();
    const firstEntered = deferred<void>();

    const firstOperation = first.runExclusive(async () => {
      entered.push("first");
      firstEntered.resolve();
      await firstGate.promise;
    });
    await firstEntered.promise;
    const secondOperation = second.runExclusive(async () => {
      entered.push("second");
    });

    await Promise.resolve();
    expect(entered).toEqual(["first"]);
    firstGate.resolve();
    await Promise.all([firstOperation, secondOperation]);
    expect(entered).toEqual(["first", "second"]);
  });

  it("releases the filesystem lock when an operation throws", async () => {
    const dataDirectory = await createDataDirectory();
    const first = new FilesystemDataMutationCoordinator(dataDirectory);
    const second = new FilesystemDataMutationCoordinator(dataDirectory);

    await expect(
      first.runExclusive(async () => {
        throw new Error("operation failed");
      }),
    ).rejects.toThrow("operation failed");

    await expect(second.runExclusive(async () => "recovered")).resolves.toBe(
      "recovered",
    );
  });

  it("recovers the package lock directory when its heartbeat is stale", async () => {
    const dataDirectory = await createDataDirectory();
    const lockTarget = path.join(dataDirectory, ".mutation");
    const lockDirectory = `${lockTarget}.lock`;
    await mkdir(lockTarget, { recursive: true });
    await mkdir(lockDirectory);
    const staleTime = new Date(0);
    await utimes(lockDirectory, staleTime, staleTime);

    const coordinator = new FilesystemDataMutationCoordinator(dataDirectory);
    await expect(coordinator.runExclusive(async () => "acquired")).resolves.toBe(
      "acquired",
    );
  });
});

async function createDataDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "mutation-coordinator-"));
  temporaryDirectories.push(directory);
  return directory;
}

function metricValue(exposition: string, name: string): number {
  const line = exposition.split("\n").find((candidate) => candidate.startsWith(`${name} `));
  if (line === undefined) throw new Error(`Missing metric ${name}`);
  return Number(line.slice(name.length + 1));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}
