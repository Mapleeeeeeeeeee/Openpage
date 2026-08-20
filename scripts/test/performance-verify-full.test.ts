import assert from "node:assert/strict";
import test from "node:test";

import { FULL_PROFILE } from "../performance/profiles.ts";
import { validateFullResult } from "../performance/verify-full.ts";
import { completeResult } from "./performance-test-fixtures.ts";

test("full verifier accepts the exact 17-workload profile and warning-only comparisons", () => {
  const result = completeResult(FULL_PROFILE);
  result.comparisons[0] = {
    workloadId: result.workloads[0]!.id,
    metric: "latency_p95",
    unit: "milliseconds",
    direction: "increase_is_regression",
    status: "warning",
    baseline: 10,
    current: 12.01,
    changePercent: 20.1,
    thresholdPercent: 20,
  };
  assert.equal(validateFullResult(result).workloads.length, 17);
});

test("full verifier rejects workload, soak, sample, status, and cleanup drift", () => {
  const result = completeResult(FULL_PROFILE);
  assert.throws(() =>
    validateFullResult({
      ...result,
      workloads: result.workloads.slice(1),
      comparisons: result.comparisons.slice(7),
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      workloads: result.workloads.map((item, index) =>
        index === 0 ? { ...item, fixtureVerified: false } : item,
      ),
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      workloads: result.workloads.map((item) =>
        item.id === "full.soak.c50"
          ? { ...item, parameters: { ...item.parameters, measuredSeconds: 30 } }
          : item,
      ),
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      workloads: result.workloads.map((item, index) =>
        index === 0 ? { ...item, completedSamples: 1 } : item,
      ),
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      status: "incomplete",
      failure: { stage: "workload", message: "failed" },
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      cleanup: { ...result.cleanup, residueBytes: 1 },
    }),
  );
});
