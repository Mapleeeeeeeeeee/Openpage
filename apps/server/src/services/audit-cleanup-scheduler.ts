import type { SqliteAuditRepository } from "../repositories/audit-repository.js";
import { performance } from "node:perf_hooks";
import {
  NOOP_METRICS,
  type MetricsObserver,
} from "../observability/metrics.js";

export const AUDIT_CLEANUP_INTERVAL_MS = 30 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface AuditCleanupTimer {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AuditCleanupLogger {
  completed(deletedCount: number): void;
  failed(error: unknown): void;
}

export type AuditCleanupSchedulerOptions = {
  repository: Pick<
    SqliteAuditRepository,
    "requestCleanup" | "completeCleanup" | "expireSnapshotLeases"
  >;
  retentionDays: number;
  clock?: () => number;
  timer?: AuditCleanupTimer;
  intervalMilliseconds?: number;
  logger?: AuditCleanupLogger;
  metrics?: MetricsObserver;
};

const systemTimer: AuditCleanupTimer = {
  setInterval: (callback, milliseconds) =>
    globalThis.setInterval(callback, milliseconds),
  clearInterval: (handle) =>
    globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  setTimeout: (callback, milliseconds) =>
    globalThis.setTimeout(callback, milliseconds),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};
const noOpLogger: AuditCleanupLogger = { completed() {}, failed() {} };

export class AuditCleanupScheduler {
  readonly #repository: AuditCleanupSchedulerOptions["repository"];
  readonly #retentionDays: number;
  readonly #clock: () => number;
  readonly #timer: AuditCleanupTimer;
  readonly #intervalMilliseconds: number;
  readonly #logger: AuditCleanupLogger;
  readonly #metrics: MetricsObserver;
  #started = false;
  #stopped = false;
  #queued = false;
  #running: Promise<void> | null = null;
  #intervalHandle: unknown;
  #expiryHandle: unknown;

  public constructor(options: AuditCleanupSchedulerOptions) {
    this.#repository = options.repository;
    this.#retentionDays = options.retentionDays;
    this.#clock = options.clock ?? Date.now;
    this.#timer = options.timer ?? systemTimer;
    this.#intervalMilliseconds =
      options.intervalMilliseconds ?? AUDIT_CLEANUP_INTERVAL_MS;
    this.#logger = options.logger ?? noOpLogger;
    this.#metrics = options.metrics ?? NOOP_METRICS;
  }

  public async start(): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    await this.#runSafely();
    if (this.#stopped) return;
    this.#intervalHandle = this.#timer.setInterval(
      () => this.requestRunNow(),
      this.#intervalMilliseconds,
    );
  }

  public requestRunNow(): void {
    if (this.#stopped || !this.#started) return;
    if (this.#running !== null) {
      this.#queued = true;
      return;
    }
    const run = Promise.resolve().then(async () => this.#runSafely());
    this.#running = run;
    void run.finally(() => {
      if (this.#running !== run) return;
      this.#running = null;
      if (this.#queued && !this.#stopped) {
        this.#queued = false;
        this.requestRunNow();
      }
    });
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    this.#queued = false;
    if (this.#intervalHandle !== undefined)
      this.#timer.clearInterval(this.#intervalHandle);
    this.#clearExpiry();
    await this.#running;
  }

  async #runSafely(): Promise<void> {
    const startedAt = performance.now();
    this.#metrics.auditCleanupRunStarted(this.#clock() / 1_000);
    try {
      const now = this.#clock();
      this.#repository.expireSnapshotLeases(now);
      const decision = this.#repository.requestCleanup(
        now - this.#retentionDays * DAY_MS,
        now,
      );
      this.#metrics.auditCleanupPending(true);
      if (decision.kind === "waiting") {
        this.#scheduleExpiry(decision.nextExpiryAt);
        return;
      }
      this.#clearExpiry();
      const result = this.#repository.completeCleanup(this.#clock());
      if (result.kind === "waiting") {
        this.#metrics.auditCleanupPending(true);
        this.#scheduleExpiry(result.nextExpiryAt);
      } else if (result.kind === "completed") {
        this.#metrics.auditCleanupPending(false);
        this.#metrics.auditCleanupCompleted({
          outcome: "succeeded",
          durationSeconds: (performance.now() - startedAt) / 1_000,
          deletedCount: result.deletedCount,
        });
        this.#metrics.auditCleanupRunSucceeded(this.#clock() / 1_000);
        this.#logger.completed(result.deletedCount);
      } else {
        this.#metrics.auditCleanupPending(false);
        this.#metrics.auditCleanupRunSucceeded(this.#clock() / 1_000);
      }
    } catch (error: unknown) {
      this.#metrics.auditCleanupCompleted({
        outcome: "failed",
        durationSeconds: (performance.now() - startedAt) / 1_000,
        deletedCount: 0,
      });
      this.#metrics.auditCleanupRunFailed();
      this.#metrics.cleanupFailed("audit", "cleanup");
      this.#logger.failed(error);
    }
  }

  #scheduleExpiry(expiryAt: number): void {
    this.#clearExpiry();
    this.#expiryHandle = this.#timer.setTimeout(
      () => {
        this.#expiryHandle = undefined;
        this.requestRunNow();
      },
      Math.max(0, expiryAt - this.#clock()),
    );
  }

  #clearExpiry(): void {
    if (this.#expiryHandle === undefined) return;
    this.#timer.clearTimeout(this.#expiryHandle);
    this.#expiryHandle = undefined;
  }
}
