import assert from "node:assert/strict";
import test from "node:test";

import {
  createFullVerifyReceipt,
  validateFullResult,
} from "../performance/verify-full.ts";
import {
  completeResult,
  TEST_FULL_PROFILE,
} from "./performance-test-fixtures.ts";

test("full verifier accepts the exact 17-workload profile and warning-only comparisons", () => {
  const result = completeResult(TEST_FULL_PROFILE);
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
  const result = completeResult(TEST_FULL_PROFILE);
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
  assert.throws(() =>
    validateFullResult({
      ...result,
      cleanup: { ...result.cleanup, workloadRootsRemoved: false },
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      cleanup: { ...result.cleanup, workloadRootCount: 0 },
    }),
  );
  assert.throws(() =>
    validateFullResult({
      ...result,
      cleanup: { ...result.cleanup, runLockReleased: false },
    }),
  );
});

test("full verifier rejects independent v1 profile field and workload-type mutations", () => {
  type MutableResult = ReturnType<typeof completeResult>;
  const deploy = (result: MutableResult) => result.workloads[0]!;
  const read = (result: MutableResult) =>
    result.workloads.find(({ id }) => id === "full.read.c1")!;
  const retention = (result: MutableResult) =>
    result.workloads.find(({ id }) => id === "full.retention.100")!;
  const soak = (result: MutableResult) =>
    result.workloads.find(({ id }) => id === "full.soak.c50")!;
  const mutations: ReadonlyArray<{
    name: string;
    mutate: (result: MutableResult) => void;
  }> = [
    {
      name: "profile name",
      mutate: (result) =>
        void ((result.profile as { name: string }).name = "quick"),
    },
    {
      name: "profile version",
      mutate: (result) =>
        void ((result.profile as { version: number }).version = 2),
    },
    {
      name: "profile identity",
      mutate: (result) => void (result.profile.identity = "full-v2"),
    },
    {
      name: "profile override",
      mutate: (result) => void (result.profile.overridden = true),
    },
    {
      name: "profile timeout",
      mutate: (result) => void (result.profile.commandTimeoutMs = 1),
    },
    {
      name: "workload id/order",
      mutate: (result) =>
        void ((deploy(result) as { id: string }).id = "full.deploy.html-1m.c2"),
    },
    {
      name: "workload kind",
      mutate: (result) =>
        void ((deploy(result) as { kind: string }).kind = "artifact-read"),
    },
    {
      name: "HTML source bytes",
      mutate: (result) =>
        setArtifactParameter(deploy(result), "sourceBytes", 26_214_400),
    },
    {
      name: "HTML expanded bytes",
      mutate: (result) =>
        setArtifactParameter(deploy(result), "expandedBytes", 26_214_400),
    },
    {
      name: "HTML file count",
      mutate: (result) =>
        setArtifactParameter(deploy(result), "fileCount", 100),
    },
    {
      name: "deploy concurrency",
      mutate: (result) => setParameter(deploy(result), "concurrency", 2),
    },
    {
      name: "warmup minimum",
      mutate: (result) => void (deploy(result).warmupCompleted = 1),
    },
    {
      name: "required samples",
      mutate: (result) => void (deploy(result).requiredSamples = 19),
    },
    {
      name: "completed samples",
      mutate: (result) => void (deploy(result).completedSamples = 19),
    },
    {
      name: "fixture verification",
      mutate: (result) =>
        void ((deploy(result) as { fixtureVerified: boolean }).fixtureVerified =
          false),
    },
    {
      name: "read artifact bytes",
      mutate: (result) => setParameter(read(result), "artifactBytes", 1),
    },
    {
      name: "read concurrency",
      mutate: (result) => setParameter(read(result), "concurrency", 10),
    },
    {
      name: "read GET ratio",
      mutate: (result) => setParameter(read(result), "getPerBatch", 8),
    },
    {
      name: "read HEAD ratio",
      mutate: (result) => setParameter(read(result), "headPerBatch", 2),
    },
    {
      name: "read duration",
      mutate: (result) => setParameter(read(result), "measuredSeconds", null),
    },
    {
      name: "retention site count",
      mutate: (result) => setParameter(retention(result), "siteCount", 1_000),
    },
    {
      name: "retention active due",
      mutate: (result) =>
        setParameter(retention(result), "activeDueExpirePercent", 49),
    },
    {
      name: "retention expired due",
      mutate: (result) =>
        setParameter(retention(result), "expiredDuePurgePercent", 24),
    },
    {
      name: "retention active not due",
      mutate: (result) =>
        setParameter(retention(result), "activeNotDuePercent", 26),
    },
    {
      name: "retention clone per sample",
      mutate: (result) =>
        setParameter(retention(result), "cloneTemplatePerSample", false),
    },
    {
      name: "soak artifact bytes",
      mutate: (result) => setParameter(soak(result), "artifactBytes", 1),
    },
    {
      name: "soak concurrency",
      mutate: (result) => setParameter(soak(result), "concurrency", 10),
    },
    {
      name: "soak GET ratio",
      mutate: (result) => setParameter(soak(result), "getPerBatch", 8),
    },
    {
      name: "soak HEAD ratio",
      mutate: (result) => setParameter(soak(result), "headPerBatch", 2),
    },
    {
      name: "soak declared duration",
      mutate: (result) => setParameter(soak(result), "measuredSeconds", 299),
    },
    {
      name: "soak measured duration",
      mutate: (result) => void (soak(result).wallDurationMs = 299_999),
    },
  ];
  for (const { name, mutate } of mutations) {
    const result = structuredClone(completeResult(TEST_FULL_PROFILE));
    mutate(result);
    assert.throws(() => validateFullResult(result), Error, name);
  }
});

function setParameter(
  workload: ReturnType<typeof completeResult>["workloads"][number],
  key: string,
  value: unknown,
): void {
  (workload.parameters as unknown as Record<string, unknown>)[key] = value;
}

function setArtifactParameter(
  workload: ReturnType<typeof completeResult>["workloads"][number],
  key: string,
  value: unknown,
): void {
  const parameters = workload.parameters as unknown as Record<string, unknown>;
  (parameters.artifact as Record<string, unknown>)[key] = value;
}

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
    const result = structuredClone(completeResult(TEST_FULL_PROFILE));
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
  const result = completeResult(TEST_FULL_PROFILE);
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
