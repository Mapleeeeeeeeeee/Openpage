import { mkdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import lockfile from "proper-lockfile";
import {
  NOOP_METRICS,
  type MetricsObserver,
  type MutationOperation,
} from "../observability/metrics.js";

export interface DataMutationCoordinator {
  runExclusive<T>(
    operation: () => Promise<T>,
    name?: MutationOperation,
  ): Promise<T>;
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
  readonly #metrics: MetricsObserver;
  #depth = 0;

  public constructor(
    dataDirectory: string,
    metrics: MetricsObserver = NOOP_METRICS,
    private readonly nowMilliseconds: () => number = () => performance.now(),
  ) {
    this.#lockTarget = path.resolve(dataDirectory, ".mutation");
    this.#metrics = metrics;
  }

  public async runExclusive<T>(
    operation: () => Promise<T>,
    name: MutationOperation = "publishDeployment",
  ): Promise<T> {
    const enteredAt = this.nowMilliseconds();
    this.#depth += 1;
    this.#metrics.mutationDepthChanged(this.#depth);
    let release: (() => Promise<void>) | undefined;
    try {
      await mkdir(this.#lockTarget, { recursive: true, mode: 0o700 });
      release = await lockfile.lock(this.#lockTarget, LOCK_OPTIONS);
      this.#metrics.mutationWaited(
        name,
        Math.max(0, this.nowMilliseconds() - enteredAt) / 1_000,
      );
      return await operation();
    } finally {
      try {
        await release?.();
      } finally {
        this.#depth -= 1;
        this.#metrics.mutationDepthChanged(this.#depth);
      }
    }
  }
}

export class InProcessDataMutationCoordinator implements DataMutationCoordinator {
  #tail: Promise<void> = Promise.resolve();
  #depth = 0;

  public constructor(
    private readonly metrics: MetricsObserver = NOOP_METRICS,
  ) {}

  public async runExclusive<T>(
    operation: () => Promise<T>,
    name: MutationOperation = "publishDeployment",
  ): Promise<T> {
    const enteredAt = performance.now();
    this.#depth += 1;
    this.metrics.mutationDepthChanged(this.#depth);
    const predecessor = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    this.metrics.mutationWaited(
      name,
      Math.max(0, performance.now() - enteredAt) / 1_000,
    );
    try {
      return await operation();
    } finally {
      release();
      this.#depth -= 1;
      this.metrics.mutationDepthChanged(this.#depth);
    }
  }
}
