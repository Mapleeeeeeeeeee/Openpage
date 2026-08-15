import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FilesystemDataMutationCoordinator } from "./data-mutation-coordinator.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) =>
      await rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("FilesystemDataMutationCoordinator", () => {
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
