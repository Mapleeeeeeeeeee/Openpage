import { describe, expect, it, vi } from "vitest";

import { NOOP_METRICS, type ProcessMetricSample } from "./metrics.js";
import {
  ProcessSampler,
  type ProcessSamplerAdapters,
} from "./process-sampler.js";

describe("ProcessSampler", () => {
  it("requires complete 10 and 60 second windows and preserves single-core-equivalent CPU", () => {
    let monotonic = 0;
    let cpu = { user: 0, system: 0 };
    let callback: (() => void) | null = null;
    const samples: ProcessMetricSample[] = [];
    const adapters: ProcessSamplerAdapters = {
      monotonicMicroseconds: () => monotonic,
      cpuUsage: (previous) =>
        previous === undefined
          ? { ...cpu }
          : {
              user: cpu.user - previous.user,
              system: cpu.system - previous.system,
            },
      memoryUsage: () => ({ rss: 100, heapUsed: 50 }),
      uptime: () => monotonic / 1_000_000,
      timer: {
        setInterval(next) {
          callback = next;
          return 1;
        },
        clearInterval() {
          callback = null;
        },
      },
      eventLoopDelay: {
        enable: vi.fn(),
        disable: vi.fn(),
        reset: vi.fn(),
        mean: 2_000_000,
        percentile: () => 4_000_000,
      },
    };
    const sampler = new ProcessSampler(
      { ...NOOP_METRICS, setProcessSample: (sample) => samples.push(sample) },
      { adapters },
    );

    sampler.start();
    for (let second = 1; second <= 60; second += 1) {
      monotonic = second * 1_000_000;
      cpu = { user: second * 2_000_000, system: 0 };
      if (callback === null) throw new Error("Expected sampler timer");
      callback();
      const latest = samples.at(-1);
      if (latest === undefined) throw new Error("Expected process sample");
      if (second === 9) expect(latest.cpuUtilization10sAvailable).toBe(false);
      if (second === 10) {
        expect(latest.cpuUtilization10sAvailable).toBe(true);
        expect(latest.cpuUtilization10sRatio).toBe(2);
        expect(latest.cpuUtilization60sAvailable).toBe(false);
      }
    }
    expect(samples.at(-1)).toMatchObject({
      cpuUtilization60sAvailable: true,
      cpuUtilization60sRatio: 2,
      eventLoopLagSeconds: 0.002,
      eventLoopLagP95Seconds: 0.004,
    });
    sampler.stop();
    expect(callback).toBeNull();
    expect(adapters.eventLoopDelay.disable).toHaveBeenCalledOnce();
  });
});
