import { mkdir } from "node:fs/promises";
import path from "node:path";

import lockfile from "proper-lockfile";

export interface DataMutationCoordinator {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
}

const LOCK_OPTIONS = {
  realpath: false,
  stale: 30_000,
  update: 10_000,
  retries: {
    forever: true,
    factor: 1.2,
    minTimeout: 10,
    maxTimeout: 250,
    randomize: true,
  },
} as const;

export class FilesystemDataMutationCoordinator implements DataMutationCoordinator {
  readonly #lockTarget: string;

  public constructor(dataDirectory: string) {
    this.#lockTarget = path.resolve(dataDirectory, ".mutation");
  }

  public async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.#lockTarget, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.#lockTarget, LOCK_OPTIONS);
    try {
      return await operation();
    } finally {
      await release();
    }
  }
}

export class InProcessDataMutationCoordinator implements DataMutationCoordinator {
  #tail: Promise<void> = Promise.resolve();

  public async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
