import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RetentionScheduler,
  type RetentionSweeper,
  type SchedulerTimer,
} from "./retention-scheduler.js";
import type {
  RetentionLogContext,
  RetentionLogger,
  RetentionSweepResult,
} from "./site-retention-service.js";
import {
  AsyncOperationContextStore,
  type OperationContext,
} from "../observability/operation-context.js";
import { ApplicationMetrics, NOOP_METRICS } from "../observability/metrics.js";

const SWEEP_RESULT: RetentionSweepResult = {
  expiredSites: 0,
  purgedSites: 0,
  artifactCleanupFailures: 0,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RetentionScheduler", () => {
  it("shares one system operation context across successful startup and failed periodic sweeps", async () => {
    const store = new AsyncOperationContextStore();
    const timer = new FakeTimer();
    const seenBySweep: OperationContext[] = [];
    const seenByLogger: OperationContext[] = [];
    const periodicLogged = deferred<void>();
    let sweepNumber = 0;
    let epochMilliseconds = 1_000;
    const metrics = new ApplicationMetrics();
    const periodicError = new Error("periodic failure");
    const scheduler = new RetentionScheduler({
      retentionService: {
        async sweep() {
          seenBySweep.push(store.require());
          sweepNumber += 1;
          if (sweepNumber === 2) throw periodicError;
        },
      },
      intervalMilliseconds: 60_000,
      timer,
      operationContextStore: store,
      metrics,
      epochMilliseconds: () => epochMilliseconds,
      logger: {
        warn: () => undefined,
        error(context, message) {
          seenByLogger.push(store.require());
          expect(context).toEqual({
            event: "retention_sweep_failed",
            err: periodicError,
          });
          expect(message).toBe("Periodic retention sweep failed");
          periodicLogged.resolve(undefined);
        },
      },
    });

    await scheduler.start();
    let exposition = await metrics.registry.metrics();
    expect(exposition).toContain("page_retention_last_run_timestamp_seconds 1");
    expect(exposition).toContain(
      "page_retention_last_success_timestamp_seconds 1",
    );
    expect(exposition).toContain("page_retention_consecutive_failures 0");
    epochMilliseconds = 2_000;
    timer.fire();
    await periodicLogged.promise;
    exposition = await metrics.registry.metrics();
    expect(exposition).toContain("page_retention_last_run_timestamp_seconds 2");
    expect(exposition).toContain(
      "page_retention_last_success_timestamp_seconds 1",
    );
    expect(exposition).toContain("page_retention_consecutive_failures 1");

    expect(seenBySweep).toHaveLength(2);
    expect(seenByLogger).toHaveLength(1);
    expect(seenBySweep[0]).toMatchObject({
      operation: "retention.sweep",
      requestId: null,
      actor: { type: "system", id: null },
    });
    expect(seenBySweep[1]?.correlationId).not.toBe(
      seenBySweep[0]?.correlationId,
    );
    expect(seenByLogger[0]).toBe(seenBySweep[1]);
    await scheduler.stop();
  });

  it("logs startup failure inside the same retention operation context", async () => {
    const store = new AsyncOperationContextStore();
    const error = new Error("startup failure");
    let sweepContext: OperationContext | null = null;
    let logContext: OperationContext | null = null;
    const scheduler = new RetentionScheduler({
      retentionService: {
        async sweep() {
          sweepContext = store.require();
          throw error;
        },
      },
      intervalMilliseconds: 60_000,
      metrics: NOOP_METRICS,
      operationContextStore: store,
      logger: {
        warn: () => undefined,
        error(context, message) {
          logContext = store.require();
          expect(context).toEqual({
            event: "retention_sweep_failed",
            err: error,
          });
          expect(message).toBe("Startup retention sweep failed");
        },
      },
    });

    await expect(scheduler.start()).rejects.toBe(error);
    expect(logContext).toBe(sweepContext);
    expect(sweepContext).toMatchObject({ operation: "retention.sweep" });
  });

  it("rejects startup and installs no timer when the startup sweep fails", async () => {
    const context = createContext();
    context.sweeper.queueFailure(new Error("database unavailable"));

    await expect(context.scheduler.start()).rejects.toThrow(
      "database unavailable",
    );

    expect(context.timer.activeIntervals).toBe(0);
    expect(context.sweeper.completedSweeps).toBe(0);
  });

  it("starts once, is idempotent while running, and can retry after startup failure", async () => {
    const context = createContext();
    context.sweeper.queueFailure(new Error("first startup failed"));

    await expect(context.scheduler.start()).rejects.toThrow(
      "first startup failed",
    );
    await context.scheduler.start();
    await context.scheduler.start();

    expect(context.sweeper.startedSweeps).toBe(2);
    expect(context.sweeper.completedSweeps).toBe(1);
    expect(context.timer.activeIntervals).toBe(1);
    expect(context.timer.lastIntervalMilliseconds).toBe(60_000);
  });

  it("drops ticks while a sweep is running and permits a later tick", async () => {
    const context = createContext();
    await context.scheduler.start();
    const firstTick = context.sweeper.queueBarrier();

    context.timer.fire();
    context.timer.fire();

    expect(context.sweeper.activeSweeps).toBe(1);
    expect(context.sweeper.maximumConcurrentSweeps).toBe(1);
    expect(context.sweeper.startedSweeps).toBe(2);

    firstTick.release();
    await firstTick.settled;
    await flushPromiseHandlers();
    context.timer.fire();
    await flushPromiseHandlers();

    expect(context.sweeper.startedSweeps).toBe(3);
    expect(context.sweeper.completedSweeps).toBe(3);
    expect(context.sweeper.maximumConcurrentSweeps).toBe(1);
  });

  it("logs a periodic error and continues with the next tick", async () => {
    const context = createContext();
    await context.scheduler.start();
    const error = new Error("temporary database failure");
    context.sweeper.queueFailure(error);

    context.timer.fire();
    await context.sweeper.lastSettled;
    await flushPromiseHandlers();
    context.timer.fire();
    await context.sweeper.lastSettled;

    expect(context.errors).toEqual([
      {
        context: { event: "retention_sweep_failed", err: error },
        message: "Periodic retention sweep failed",
      },
    ]);
    expect(context.sweeper.completedSweeps).toBe(2);
    expect(context.timer.activeIntervals).toBe(1);
  });

  it("uses the production timer and logger adapters when they are omitted", async () => {
    vi.useFakeTimers();
    const sweeper = new ControllableSweeper();
    const error = new Error("temporary database failure");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const scheduler = new RetentionScheduler({
      retentionService: sweeper,
      intervalMilliseconds: 60_000,
      metrics: NOOP_METRICS,
    });
    await scheduler.start();
    sweeper.queueFailure(error);

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(consoleError).toHaveBeenCalledWith(
      { event: "retention_sweep_failed", err: error },
      "Periodic retention sweep failed",
    );
    expect(sweeper.completedSweeps).toBe(2);

    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sweeper.startedSweeps).toBe(3);
  });

  it("clears the interval and waits for an in-flight tick before stopping", async () => {
    const context = createContext();
    await context.scheduler.start();
    const tick = context.sweeper.queueBarrier();
    context.timer.fire();
    let stopped = false;

    const firstStop = context.scheduler.stop().then(() => {
      stopped = true;
    });
    const secondStop = context.scheduler.stop();
    await flushPromiseHandlers();

    expect(context.timer.activeIntervals).toBe(0);
    expect(stopped).toBe(false);
    context.timer.fire();
    expect(context.sweeper.startedSweeps).toBe(2);

    tick.release();
    await Promise.all([firstStop, secondStop]);

    expect(stopped).toBe(true);
    await context.scheduler.stop();
    expect(context.sweeper.completedSweeps).toBe(2);
  });

  it("can stop during startup without installing an interval", async () => {
    const context = createContext();
    const startup = context.sweeper.queueBarrier();

    const start = context.scheduler.start();
    const stop = context.scheduler.stop();
    startup.release();

    await Promise.all([start, stop]);
    expect(context.timer.activeIntervals).toBe(0);
    expect(context.sweeper.completedSweeps).toBe(1);
  });

  it("coalesces concurrent starts requested while stopping", async () => {
    const context = createContext();
    await context.scheduler.start();
    const tick = context.sweeper.queueBarrier();
    context.timer.fire();
    const stop = context.scheduler.stop();

    const firstRestart = context.scheduler.start();
    const secondRestart = context.scheduler.start();
    tick.release();

    await Promise.all([stop, firstRestart, secondRestart]);
    expect(context.sweeper.startedSweeps).toBe(3);
    expect(context.sweeper.maximumConcurrentSweeps).toBe(1);
    expect(context.timer.activeIntervals).toBe(1);
  });

  it.each([0, -1, 1.5])(
    "rejects an invalid interval of %s milliseconds",
    (intervalMilliseconds) => {
      const timer = new FakeTimer();
      const sweeper = new ControllableSweeper();
      expect(
        () =>
          new RetentionScheduler({
            retentionService: sweeper,
            intervalMilliseconds,
            timer,
            metrics: NOOP_METRICS,
          }),
      ).toThrow(RangeError);
    },
  );
});

function createContext() {
  const timer = new FakeTimer();
  const sweeper = new ControllableSweeper();
  const errors: Array<{ context: RetentionLogContext; message: string }> = [];
  const logger: RetentionLogger = {
    warn() {
      throw new Error("Unexpected cleanup warning from scheduler test");
    },
    error(context, message) {
      errors.push({ context, message });
    },
  };
  const scheduler = new RetentionScheduler({
    retentionService: sweeper,
    intervalMilliseconds: 60_000,
    logger,
    timer,
    metrics: NOOP_METRICS,
  });
  return { scheduler, sweeper, timer, errors };
}

class FakeTimer implements SchedulerTimer {
  readonly #callbacks = new Map<number, () => void>();
  #nextHandle = 1;
  lastIntervalMilliseconds: number | null = null;

  public get activeIntervals(): number {
    return this.#callbacks.size;
  }

  public setInterval(callback: () => void, milliseconds: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.lastIntervalMilliseconds = milliseconds;
    this.#callbacks.set(handle, callback);
    return handle;
  }

  public clearInterval(handle: unknown): void {
    this.#callbacks.delete(handle as number);
  }

  public fire(): void {
    for (const callback of [...this.#callbacks.values()]) {
      callback();
    }
  }
}

type QueuedSweep =
  | { kind: "success" }
  | { kind: "failure"; error: Error }
  | {
      kind: "barrier";
      releasePromise: Promise<void>;
      settled: Deferred<void>;
    };

class ControllableSweeper implements RetentionSweeper {
  readonly #queue: QueuedSweep[] = [];
  activeSweeps = 0;
  maximumConcurrentSweeps = 0;
  startedSweeps = 0;
  completedSweeps = 0;
  lastSettled: Promise<void> = Promise.resolve();

  public queueFailure(error: Error): void {
    this.#queue.push({ kind: "failure", error });
  }

  public queueBarrier(): { release(): void; settled: Promise<void> } {
    const release = deferred<void>();
    const settled = deferred<void>();
    this.#queue.push({
      kind: "barrier",
      releasePromise: release.promise,
      settled,
    });
    return {
      release: () => release.resolve(undefined),
      settled: settled.promise,
    };
  }

  public async sweep(): Promise<RetentionSweepResult> {
    this.startedSweeps += 1;
    this.activeSweeps += 1;
    this.maximumConcurrentSweeps = Math.max(
      this.maximumConcurrentSweeps,
      this.activeSweeps,
    );
    const settled = deferred<void>();
    this.lastSettled = settled.promise;
    const outcome = this.#queue.shift() ?? { kind: "success" };

    try {
      if (outcome.kind === "failure") {
        throw outcome.error;
      }
      if (outcome.kind === "barrier") {
        await outcome.releasePromise;
      }
      this.completedSweeps += 1;
      return SWEEP_RESULT;
    } finally {
      this.activeSweeps -= 1;
      if (outcome.kind === "barrier") {
        outcome.settled.resolve(undefined);
      }
      settled.resolve(undefined);
    }
  }
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

async function flushPromiseHandlers(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
