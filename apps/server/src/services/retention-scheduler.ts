import type { RetentionLogger } from "./site-retention-service.js";
import { performance } from "node:perf_hooks";
import {
  AsyncOperationContextStore,
  createSystemOperationContext,
  type OperationContextStore,
} from "../observability/operation-context.js";
import {
  NOOP_METRICS,
  type MetricsObserver,
} from "../observability/metrics.js";

export interface RetentionSweeper {
  sweep(): Promise<unknown>;
}

export interface SchedulerTimer {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export type RetentionSchedulerOptions = {
  retentionService: RetentionSweeper;
  intervalMilliseconds: number;
  logger?: RetentionLogger;
  timer?: SchedulerTimer;
  operationContextStore?: OperationContextStore;
  metrics?: MetricsObserver;
  epochMilliseconds?: () => number;
};

const systemTimer: SchedulerTimer = {
  setInterval(callback, milliseconds) {
    return globalThis.setInterval(callback, milliseconds);
  },
  clearInterval(handle) {
    globalThis.clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

type SchedulerState = "stopped" | "starting" | "running" | "stopping";

export class RetentionScheduler {
  readonly #retentionService: RetentionSweeper;
  readonly #intervalMilliseconds: number;
  readonly #logger: RetentionLogger;
  readonly #timer: SchedulerTimer;
  readonly #operationContextStore: OperationContextStore;
  readonly #metrics: MetricsObserver;
  readonly #epochMilliseconds: () => number;
  #state: SchedulerState = "stopped";
  #timerHandle: unknown;
  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #inFlightTick: Promise<void> | null = null;
  #stopRequested = false;

  public constructor(options: RetentionSchedulerOptions) {
    if (
      !Number.isInteger(options.intervalMilliseconds) ||
      options.intervalMilliseconds <= 0
    ) {
      throw new RangeError(
        "Retention scheduler interval must be a positive integer",
      );
    }

    this.#retentionService = options.retentionService;
    this.#intervalMilliseconds = options.intervalMilliseconds;
    this.#logger = options.logger ?? console;
    this.#timer = options.timer ?? systemTimer;
    this.#operationContextStore =
      options.operationContextStore ?? new AsyncOperationContextStore();
    this.#metrics = options.metrics ?? NOOP_METRICS;
    this.#epochMilliseconds = options.epochMilliseconds ?? Date.now;
  }

  /** Starts one startup sweep and then periodic sweeps. Repeated starts do not add timers. */
  public async start(): Promise<void> {
    if (this.#state === "running") {
      return;
    }
    if (this.#state === "starting") {
      const startPromise = this.#startPromise;
      if (startPromise !== null) {
        return await startPromise;
      }
    }
    if (this.#state === "stopping") {
      const stopPromise = this.#stopPromise;
      if (stopPromise !== null) {
        await stopPromise;
        return await this.start();
      }
    }

    this.#state = "starting";
    this.#stopRequested = false;
    const startPromise = this.#start();
    this.#startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.#startPromise === startPromise) {
        this.#startPromise = null;
      }
    }
  }

  /** Stops future sweeps and resolves after startup and any periodic sweep have settled. */
  public async stop(): Promise<void> {
    if (this.#state === "stopped") {
      return;
    }
    if (this.#state === "stopping") {
      const stopPromise = this.#stopPromise;
      if (stopPromise !== null) {
        return await stopPromise;
      }
    }

    this.#state = "stopping";
    this.#stopRequested = true;
    if (this.#timerHandle !== undefined) {
      this.#timer.clearInterval(this.#timerHandle);
      this.#timerHandle = undefined;
    }

    const stopPromise = this.#stop();
    this.#stopPromise = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this.#stopPromise === stopPromise) {
        this.#stopPromise = null;
        this.#state = "stopped";
      }
    }
  }

  async #start(): Promise<void> {
    try {
      await this.#runSweep("Startup retention sweep failed");
    } catch (error: unknown) {
      this.#state = "stopped";
      throw error;
    }

    if (this.#stopRequested) {
      this.#state = "stopped";
      return;
    }

    this.#timerHandle = this.#timer.setInterval(
      () => void this.#runTick(),
      this.#intervalMilliseconds,
    );
    this.#state = "running";
  }

  async #stop(): Promise<void> {
    if (this.#startPromise !== null) {
      await this.#startPromise.catch(() => undefined);
    }
    if (this.#inFlightTick !== null) {
      await this.#inFlightTick;
    }
  }

  #runTick(): void {
    if (this.#state !== "running" || this.#inFlightTick !== null) {
      return;
    }

    const tick = (async () => {
      try {
        await this.#runSweep("Periodic retention sweep failed");
      } catch {
        /* the structured failure was written inside its operation context */
      }
    })().finally(() => {
      if (this.#inFlightTick === tick) {
        this.#inFlightTick = null;
      }
    });
    this.#inFlightTick = tick;
  }

  #runSweep(failureMessage: string): Promise<void> {
    const context = createSystemOperationContext("retention.sweep");
    return this.#operationContextStore.run(context, async () => {
      const startedAt = performance.now();
      this.#metrics.retentionRunStarted(this.#epochMilliseconds() / 1_000);
      try {
        await this.#retentionService.sweep();
        this.#metrics.retentionSweepCompleted(
          "succeeded",
          (performance.now() - startedAt) / 1_000,
        );
        this.#metrics.retentionRunSucceeded(this.#epochMilliseconds() / 1_000);
      } catch (error: unknown) {
        this.#metrics.retentionSweepCompleted(
          "failed",
          (performance.now() - startedAt) / 1_000,
        );
        this.#metrics.retentionRunFailed();
        this.#logger.error(
          { event: "retention_sweep_failed", err: error },
          failureMessage,
        );
        throw error;
      }
    });
  }
}
