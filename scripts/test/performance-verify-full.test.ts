import assert from "node:assert/strict";
import test from "node:test";

import { FULL_PROFILE } from "../performance/profiles.ts";
import {
  createFullVerifyReceipt,
  validateFullResult,
} from "../performance/verify-full.ts";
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

test("full verifier independently rejects every resource hard-gate mutation", () => {
  const mutations: Array<(result: ReturnType<typeof completeResult>) => void> =
    [
      (result) => {
        result.workloads[0]!.metrics.diskBytes.before.total += 1;
      },
      (result) => {
        result.workloads[0]!.metrics.diskBytes.before.database =
          Number.MAX_SAFE_INTEGER + 1;
      },
      (result) => {
        const disk = result.workloads[0]!.metrics.diskBytes;
        disk.peak.database = disk.before.database - 1;
        disk.peak.total =
          disk.peak.database +
          disk.peak.wal +
          disk.peak.shm +
          disk.peak.artifacts +
          disk.peak.temporary;
      },
      (result) => {
        result.workloads[0]!.metrics.tempDiskPeakBytes = {
          available: true,
          value: result.workloads[0]!.metrics.diskBytes.peak.total + 1,
        };
      },
      (result) => {
        result.workloads[0]!.metrics.openFileDescriptorsPeak = {
          available: true,
          value: 17,
        };
      },
      (result) => {
        result.workloads[0]!.metrics.openFileDescriptorsAfter = {
          available: true,
          value: 19,
        };
      },
      (result) => {
        const retention = result.workloads.find(
          ({ id }) => id === "full.retention.100",
        )!;
        retention.metrics.diskBytes.after.artifacts =
          retention.metrics.diskBytes.before.artifacts + 1;
        retention.metrics.diskBytes.after.total = diskTotal(
          retention.metrics.diskBytes.after,
        );
      },
      (result) => {
        const retention = result.workloads.find(
          ({ id }) => id === "full.retention.100",
        )!;
        retention.metrics.diskBytes.after.temporary = 1;
        retention.metrics.diskBytes.after.total = diskTotal(
          retention.metrics.diskBytes.after,
        );
      },
      (result) => {
        result.workloads[0]!.metrics.processes.cli = {
          available: false,
          reason: "source-missing",
        };
      },
    ];
  for (const mutate of mutations) {
    const result = structuredClone(completeResult(FULL_PROFILE));
    mutate(result);
    assert.throws(() => validateFullResult(result));
  }
});

function diskTotal(disk: {
  database: number;
  wal: number;
  shm: number;
  artifacts: number;
  temporary: number;
}): number {
  return disk.database + disk.wal + disk.shm + disk.artifacts + disk.temporary;
}

test("full verification receipt binds result hash, exact profile, workloads, soak, suites, and cleanup", () => {
  const result = completeResult(FULL_PROFILE);
  const receipt = createFullVerifyReceipt({
    result,
    resultSha256: "a".repeat(64),
    startedAt: "2026-08-20T00:00:00.000Z",
    completedAt: "2026-08-20T00:12:00.000Z",
  });
  assert.equal(receipt.resultSha256, "a".repeat(64));
  assert.equal(receipt.profile, "full-v1");
  assert.equal(receipt.workloadIds.length, 17);
  assert.equal(receipt.soakSeconds, 300);
  assert.deepEqual(receipt.hardSuites, [
    "cli-artifact-memory",
    "server-publishing-compensation",
    "artifact-policy-scaling",
  ]);
  assert.deepEqual(receipt.cleanup, result.cleanup);
  assert.equal(receipt.exitCode, 0);
});
