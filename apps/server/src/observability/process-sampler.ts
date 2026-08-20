import { monitorEventLoopDelay } from "node:perf_hooks";

import type { MetricsObserver, ProcessMetricSample } from "./metrics.js";

type CpuUsage = { user: number; system: number };
type MemoryUsage = { rss: number; heapUsed: number };
type IntervalSample = {
  startMicroseconds: number;
  endMicroseconds: number;
  cpuMicroseconds: number;
};

export interface ProcessSamplerTimer {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface EventLoopDelayMonitor {
  enable(): void;
  disable(): void;
  reset(): void;
  readonly mean: number;
  percentile(value: number): number;
}

export type ProcessSamplerAdapters = {
  monotonicMicroseconds: () => number;
  cpuUsage: (previous?: CpuUsage) => CpuUsage;
  memoryUsage: () => MemoryUsage;
  uptime: () => number;
  timer: ProcessSamplerTimer;
  eventLoopDelay: EventLoopDelayMonitor;
};

const systemTimer: ProcessSamplerTimer = {
  setInterval: (callback, milliseconds) =>
    globalThis.setInterval(callback, milliseconds),
  clearInterval: (handle) =>
    globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

function systemAdapters(): ProcessSamplerAdapters {
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  return {
    monotonicMicroseconds: () => Number(process.hrtime.bigint() / 1_000n),
    cpuUsage: (previous) => process.cpuUsage(previous),
    memoryUsage: () => process.memoryUsage(),
    uptime: () => process.uptime(),
    timer: systemTimer,
    eventLoopDelay,
  };
}

export class ProcessSampler {
  readonly #metrics: MetricsObserver;
  readonly #adapters: ProcessSamplerAdapters;
  readonly #intervalMilliseconds: number;
  #previousCpu: CpuUsage | null = null;
  #previousTimeMicroseconds: number | null = null;
  #samples: IntervalSample[] = [];
  #timerHandle: unknown;
  #started = false;

  public constructor(
    metrics: MetricsObserver,
    options: {
      adapters?: ProcessSamplerAdapters;
      intervalMilliseconds?: number;
    } = {},
  ) {
    this.#metrics = metrics;
    this.#adapters = options.adapters ?? systemAdapters();
    this.#intervalMilliseconds = options.intervalMilliseconds ?? 1_000;
    if (
      !Number.isInteger(this.#intervalMilliseconds) ||
      this.#intervalMilliseconds <= 0
    ) {
      throw new RangeError(
        "Process sampler interval must be a positive integer",
      );
    }
  }

  public start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#previousCpu = this.#adapters.cpuUsage();
    this.#previousTimeMicroseconds = this.#adapters.monotonicMicroseconds();
    this.#adapters.eventLoopDelay.enable();
    this.sampleOnce();
    this.#timerHandle = this.#adapters.timer.setInterval(
      () => this.sampleOnce(),
      this.#intervalMilliseconds,
    );
  }

  public stop(): void {
    if (!this.#started) return;
    this.#started = false;
    if (this.#timerHandle !== undefined) {
      this.#adapters.timer.clearInterval(this.#timerHandle);
      this.#timerHandle = undefined;
    }
    this.#adapters.eventLoopDelay.disable();
    this.#samples = [];
    this.#previousCpu = null;
    this.#previousTimeMicroseconds = null;
  }

  public sampleOnce(): ProcessMetricSample {
    const now = this.#adapters.monotonicMicroseconds();
    if (
      this.#previousCpu !== null &&
      this.#previousTimeMicroseconds !== null &&
      now > this.#previousTimeMicroseconds
    ) {
      const delta = this.#adapters.cpuUsage(this.#previousCpu);
      this.#samples.push({
        startMicroseconds: this.#previousTimeMicroseconds,
        endMicroseconds: now,
        cpuMicroseconds: delta.user + delta.system,
      });
      this.#samples = this.#samples.filter(
        (sample) => sample.endMicroseconds > now - 61_000_000,
      );
    }
    this.#previousCpu = this.#adapters.cpuUsage();
    this.#previousTimeMicroseconds = now;

    const lifetimeCpu = this.#adapters.cpuUsage();
    const memory = this.#adapters.memoryUsage();
    const tenSeconds = this.#window(now, 10_000_000);
    const sixtySeconds = this.#window(now, 60_000_000);
    const meanNanoseconds = finiteNonnegative(
      this.#adapters.eventLoopDelay.mean,
    );
    const p95Nanoseconds = finiteNonnegative(
      this.#adapters.eventLoopDelay.percentile(95),
    );
    const sample: ProcessMetricSample = {
      residentMemoryBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      cpuUserSeconds: lifetimeCpu.user / 1_000_000,
      cpuSystemSeconds: lifetimeCpu.system / 1_000_000,
      cpuUtilization10sRatio: tenSeconds.ratio,
      cpuUtilization10sAvailable: tenSeconds.available,
      cpuUtilization60sRatio: sixtySeconds.ratio,
      cpuUtilization60sAvailable: sixtySeconds.available,
      eventLoopLagSeconds: meanNanoseconds / 1_000_000_000,
      eventLoopLagP95Seconds: p95Nanoseconds / 1_000_000_000,
      uptimeSeconds: this.#adapters.uptime(),
    };
    this.#metrics.setProcessSample(sample);
    this.#adapters.eventLoopDelay.reset();
    return sample;
  }

  #window(
    now: number,
    windowMicroseconds: number,
  ): { ratio: number; available: boolean } {
    const boundary = now - windowMicroseconds;
    const included = this.#samples.filter(
      (sample) => sample.endMicroseconds > boundary,
    );
    if (included.length === 0) return { ratio: 0, available: false };
    const first = included[0];
    const last = included.at(-1);
    if (
      first === undefined ||
      last === undefined ||
      first.startMicroseconds > boundary ||
      last.endMicroseconds < now
    ) {
      return { ratio: 0, available: false };
    }
    let cpu = 0;
    for (const sample of included) {
      const overlapStart = Math.max(boundary, sample.startMicroseconds);
      const overlapEnd = Math.min(now, sample.endMicroseconds);
      if (overlapEnd <= overlapStart) continue;
      const fraction =
        (overlapEnd - overlapStart) /
        (sample.endMicroseconds - sample.startMicroseconds);
      cpu += sample.cpuMicroseconds * fraction;
    }
    return { ratio: cpu / windowMicroseconds, available: true };
  }
}

function finiteNonnegative(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
