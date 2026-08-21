import {
  freshProcessPeakRssBytes,
  resourceUsageMaxRssBytes,
  SampledRssHighWater,
} from "../performance/resource-sampler.ts";

const spikeBytes = Number(process.env.PERF_TEST_RSS_SPIKE_BYTES);
if (
  !Number.isSafeInteger(spikeBytes) ||
  spikeBytes < 0 ||
  process.send === undefined
)
  throw new Error("RSS spike fixture configuration is invalid");

const sampled = new SampledRssHighWater(process.memoryUsage().rss);
let allocation = Buffer.allocUnsafe(spikeBytes);
for (let offset = 0; offset < allocation.length; offset += 4_096)
  allocation[offset] = 1;
const nativePeakRssBytes = resourceUsageMaxRssBytes();
allocation = Buffer.alloc(0);
global.gc?.();
await new Promise<void>((resolve) => setImmediate(resolve));
process.send(
  {
    sampledPeakRssBytes: sampled.value(),
    nativePeakRssBytes,
    attributablePeakRssBytes: freshProcessPeakRssBytes(
      sampled.value(),
      nativePeakRssBytes,
    ),
    finalCurrentRssBytes: process.memoryUsage().rss,
  },
  () => process.exit(0),
);
