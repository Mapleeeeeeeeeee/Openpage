import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { QUEUE_WAIT_BUCKETS } from "../../apps/server/src/observability/metrics.ts";
import {
  DiskHighWaterObserver,
  PerformanceCleanupError,
  PerformanceProcessHarness,
  removeOwnedPerformanceRoot,
  verifyPerformanceRootOwnership,
} from "../performance/process-harness.ts";
import { FULL_PROFILE, QUICK_PROFILE } from "../performance/profiles.ts";
import { runProfileWorkloads } from "../performance/workloads.ts";
import {
  assertNoFdLeak,
  waitForFileDescriptorQuiescence,
} from "../performance/workloads.ts";
import { acquireRunLock, runPerformance } from "../performance/run.ts";
import {
  freshProcessPeakRssBytes,
  resourceUsageMaxRssBytes,
  SampledRssHighWater,
} from "../performance/resource-sampler.ts";
import {
  StorageEpochContaminationError,
  StorageResourceRecorder,
} from "../performance/storage-resource-recorder.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));

test(
  "real built Server, installed-shape CLI, SQLite, filesystem, HTTP, IPC and cleanup form one benchmark journey",
  { timeout: 60_000 },
  async () => {
    const harness = await PerformanceProcessHarness.start(workspaceRoot);
    const tempRoot = harness.tempRoot;
    const managementUrl = harness.managementUrl;
    const artifactUrlBase = harness.artifactUrl;
    try {
      const fixture = path.join(tempRoot, "journey.html");
      harness.registerOwnedPath(fixture);
      const file = await open(fixture, "w");
      await file.write("<!doctype html><title>benchmark journey</title>");
      await file.truncate(1_048_576);
      await file.close();

      const before = await harness.sample();
      const deployed = await harness.runCli([
        "--api-url",
        managementUrl,
        "--json",
        "deploy",
        fixture,
      ]);
      assert.match(
        harness.installedCli.packageDirectory,
        /installed-cli\/node_modules\/@static-html-publishing\/cli$/u,
      );
      assert.ok(deployed.resources.cpuUserSeconds > 0);
      assert.ok(
        deployed.resources.peakRssBytes >= deployed.resources.currentRssBytes,
      );
      const document = JSON.parse(deployed.stdout) as {
        data: { site: { artifactUrl: string } };
      };
      assert.match(
        document.data.site.artifactUrl,
        new RegExp(`^${escapeRegex(artifactUrlBase)}/`),
      );
      const response = await fetch(document.data.site.artifactUrl);
      assert.equal(response.status, 200);
      let received = 0;
      for await (const chunk of response.body ?? [])
        received += chunk.byteLength;
      assert.equal(received, 1_048_576);

      const after = await harness.sample();
      assert.ok(after.cpuUserMicroseconds >= before.cpuUserMicroseconds);
      assert.ok(after.rssBytes > 0);
      assert.ok(after.runPeakRssBytes >= after.rssBytes);
      assert.equal(after.storageTemporaryEpochCurrentBytes, 0);
      assert.equal(after.storageTemporaryEpochPeakBytes, 2 * 1_048_576);
      await harness.resetStorageEpoch();
      assert.equal(
        (await fetch(`${harness.managementUrl}/health`)).status,
        200,
      );
      const cleanEpoch = await harness.sample();
      assert.equal(cleanEpoch.storageTemporaryEpochCurrentBytes, 0);
      assert.equal(cleanEpoch.storageTemporaryEpochPeakBytes, 0);
      const external = await harness.sampleExternalResources();
      if (process.platform === "linux" || process.platform === "darwin") {
        assert.equal(external.openFileDescriptors.available, true);
      } else {
        assert.deepEqual(external.openFileDescriptors, {
          available: false,
          reason: "unsupported-platform",
        });
      }

      const templateDirectory = path.join(tempRoot, "retention-template-test");
      const fixedNow = "2026-01-01T00:00:00.000Z";
      await harness.createRetentionTemplate({
        siteCount: 100,
        targetDirectory: templateDirectory,
        now: fixedNow,
      });
      const databasePath = path.join(templateDirectory, "db", "app.sqlite");
      const beforeHash = sha256(await readFile(databasePath));
      const firstSweep = await harness.runFreshRetentionSample({
        templateDirectory,
        siteCount: 100,
        now: fixedNow,
      });
      const secondSweep = await harness.runFreshRetentionSample({
        templateDirectory,
        siteCount: 100,
        now: fixedNow,
      });
      assert.deepEqual(
        [firstSweep.expiredSites, firstSweep.purgedSites],
        [50, 25],
      );
      assert.deepEqual(
        [secondSweep.expiredSites, secondSweep.purgedSites],
        [50, 25],
      );
      assert.equal(sha256(await readFile(databasePath)), beforeHash);

      const reducedProfile = {
        ...QUICK_PROFILE,
        identity: "quick-v1-retention-read-test",
        overridden: true,
        workloads: [
          ...QUICK_PROFILE.workloads.slice(0, 3).map((workload) => ({
            ...workload,
            warmup: { kind: "samples" as const, value: 0 },
            requiredSamples: 1,
          })),
          {
            ...QUICK_PROFILE.workloads[6]!,
            warmup: { kind: "samples" as const, value: 1 },
            requiredSamples: 1,
          },
          {
            ...QUICK_PROFILE.workloads[3]!,
            warmup: { kind: "samples" as const, value: 10 },
            requiredSamples: 10,
          },
        ],
      };
      const workloadPids: number[] = [];
      const reducedResults = await runProfileWorkloads(
        harness,
        reducedProfile,
        {
          workloadStarted() {
            if (harness.child.pid === undefined)
              throw new Error("Fresh workload child has no pid");
            workloadPids.push(harness.child.pid);
          },
        },
      );
      assert.deepEqual(
        reducedResults.map(({ id }) => id),
        [
          "quick.deploy.html-1m.c1",
          "quick.deploy.html-1m.c2",
          "quick.deploy.html-1m.c4",
          "quick.retention.100",
          "quick.read.c1",
        ],
      );
      assert.equal(new Set(workloadPids).size, workloadPids.length);
      for (const workload of reducedResults) {
        assert.ok(
          workload.metrics.processes.server.peakRssBytes >=
            workload.metrics.processes.server.nativePeakRssBytes,
        );
      }
      for (const deploy of reducedResults.filter(
        ({ kind }) => kind === "deploy",
      )) {
        assert.deepEqual(deploy.metrics.tempDiskPeakBytes, {
          available: true,
          value: 2 * 1_048_576,
        });
        assert.equal(deploy.metrics.diskBytes.peak.temporary, 2 * 1_048_576);
      }
      const retentionResult = reducedResults.find(
        ({ kind }) => kind === "retention-sweep",
      )!;
      assert.deepEqual(retentionResult.metrics.peakRssBytes, {
        available: true,
        value: retentionResult.metrics.processes.server.peakRssBytes,
      });
      assert.deepEqual(retentionResult.metrics.tempDiskPeakBytes, {
        available: true,
        value: retentionResult.metrics.diskBytes.peak.temporary,
      });
      const mutationWaitP95Ms = retentionResult.metrics.mutationWaitP95Ms;
      assert.equal(mutationWaitP95Ms.available, true);
      if (!mutationWaitP95Ms.available)
        assert.fail("Retention mutation wait p95 must be available");
      assert.ok(Number.isFinite(mutationWaitP95Ms.value));
      assert.ok(mutationWaitP95Ms.value > 0);
      // This functional journey verifies histogram reporting, not runner latency;
      // the baseline comparator is responsible for detecting latency regressions.
      assert.ok(
        QUEUE_WAIT_BUCKETS.some(
          (bucketSeconds) => bucketSeconds * 1_000 === mutationWaitP95Ms.value,
        ),
      );
      const readResult = reducedResults.find(
        ({ kind }) => kind === "artifact-read",
      )!;
      assert.deepEqual(readResult.metrics.tempDiskPeakBytes, {
        available: true,
        value: 0,
      });
      assert.equal(readResult.metrics.diskBytes.peak.temporary, 0);
      assert.throws(
        () =>
          assertNoFdLeak(
            { available: true, value: 10 },
            { available: true, value: 11 },
            "leak-fixture",
          ),
        /File descriptor leak/u,
      );
    } finally {
      const cleanup = await harness.close();
      assert.deepEqual(cleanup, {
        childExited: true,
        listenersClosed: true,
        tempRootRemoved: true,
        residueBytes: 0,
        workloadRootCount: 1,
        workloadRootsRemoved: true,
      });
      await assert.rejects(fetch(`${managementUrl}/health`));
    }

    const restarted = await PerformanceProcessHarness.start(workspaceRoot);
    const firstClose = restarted.close();
    const concurrentClose = restarted.close();
    assert.strictEqual(concurrentClose, firstClose);
    const restartCleanup = await firstClose;
    assert.deepEqual(restartCleanup, {
      childExited: true,
      listenersClosed: true,
      tempRootRemoved: true,
      residueBytes: 0,
      workloadRootCount: 1,
      workloadRootsRemoved: true,
    });
  },
);

test("run lock rejects a parallel benchmark and becomes reusable after release", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "page-performance-lock-"));
  try {
    const first = await acquireRunLock(root);
    const lockPath = path.join(root, "performance-results/.benchmark.lock");
    const activeContents = await readFile(lockPath, "utf8");
    await assert.rejects(acquireRunLock(root), /already active/u);
    assert.equal(await readFile(lockPath, "utf8"), activeContents);
    await first.release();
    for (const foreign of [
      "not-a-lock\n",
      `${JSON.stringify({ kind: "foreign-lock", pid: process.pid })}\n`,
      `${process.pid}\n`,
    ]) {
      await writeFile(lockPath, foreign, { flag: "wx" });
      await assert.rejects(acquireRunLock(root));
      assert.equal(await readFile(lockPath, "utf8"), foreign);
      await rm(lockPath);
    }
    await writeFile(
      lockPath,
      `${JSON.stringify({ kind: "page-performance-lock-v1", pid: 2147483647 })}\n`,
      { flag: "wx" },
    );
    const second = await acquireRunLock(root);
    await second.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "quick and full reduced runs remove every root in their isolated temp namespace and report an injected startup leak",
  { timeout: 120_000 },
  async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "page-root-sandbox-"));
    const previousTemp = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    process.env.TMPDIR = sandbox;
    process.env.TMP = sandbox;
    process.env.TEMP = sandbox;
    let leakedRoot: Parameters<typeof removeOwnedPerformanceRoot>[0] | null =
      null;
    try {
      const profiles = [
        {
          ...QUICK_PROFILE,
          identity: "quick-root-cleanup-test",
          overridden: true,
          workloads: [
            {
              ...QUICK_PROFILE.workloads[0]!,
              warmup: { kind: "samples" as const, value: 0 },
              requiredSamples: 1,
            },
            {
              ...QUICK_PROFILE.workloads[3]!,
              warmup: { kind: "samples" as const, value: 10 },
              requiredSamples: 10,
            },
          ],
        },
        {
          ...FULL_PROFILE,
          identity: "full-root-cleanup-test",
          overridden: true,
          workloads: [
            {
              ...FULL_PROFILE.workloads[0]!,
              warmup: { kind: "samples" as const, value: 0 },
              requiredSamples: 1,
            },
          ],
        },
      ];
      for (const [index, profile] of profiles.entries()) {
        const resultsDirectory = path.join(sandbox, `results-${index}`);
        const result = await runPerformance({
          workspaceRoot,
          resultsDirectory,
          profile,
        });
        assert.equal(result.status, "complete");
        assert.deepEqual(result.cleanup, {
          childExited: true,
          listenersClosed: true,
          tempRootRemoved: true,
          residueBytes: 0,
          workloadRootCount: 1,
          workloadRootsRemoved: true,
          runLockReleased: true,
        });
        await assert.rejects(
          stat(path.join(resultsDirectory, ".benchmark.lock")),
          { code: "ENOENT" },
        );
        assert.deepEqual(await performanceRoots(sandbox), []);
      }

      const installFailedCleanly = await runPerformance({
        workspaceRoot,
        resultsDirectory: path.join(sandbox, "install-failed-results"),
        profile: {
          ...QUICK_PROFILE,
          identity: "quick-install-failure-test",
          overridden: true,
          workloads: [],
        },
        harnessAdapters: {
          async installCli() {
            throw new Error("Injected CLI install failure");
          },
        },
      });
      assert.equal(installFailedCleanly.status, "incomplete");
      assert.deepEqual(installFailedCleanly.cleanup, {
        childExited: true,
        listenersClosed: true,
        tempRootRemoved: true,
        residueBytes: 0,
        workloadRootCount: 1,
        workloadRootsRemoved: true,
        runLockReleased: true,
      });
      await assert.rejects(
        stat(path.join(sandbox, "install-failed-results/.benchmark.lock")),
        { code: "ENOENT" },
      );
      assert.deepEqual(await performanceRoots(sandbox), []);

      const failed = await runPerformance({
        workspaceRoot,
        resultsDirectory: path.join(sandbox, "failed-results"),
        profile: {
          ...QUICK_PROFILE,
          identity: "quick-root-leak-test",
          overridden: true,
          workloads: [],
        },
        harnessAdapters: {
          async installCli() {
            throw new Error("Injected CLI install failure");
          },
          async removePerformanceRoot(identity) {
            leakedRoot = identity;
            throw new Error("Injected performance root removal failure");
          },
        },
      });
      assert.equal(failed.status, "incomplete");
      assert.equal(failed.failure?.stage, "harness");
      assert.deepEqual(failed.cleanup, {
        childExited: true,
        listenersClosed: true,
        tempRootRemoved: false,
        residueBytes: 0,
        workloadRootCount: 1,
        workloadRootsRemoved: false,
        runLockReleased: true,
      });
      await assert.rejects(
        stat(path.join(sandbox, "failed-results/.benchmark.lock")),
        { code: "ENOENT" },
      );
      assert.equal((await performanceRoots(sandbox)).length, 1);
      assert.notEqual(leakedRoot, null);
      if (leakedRoot !== null) await removeOwnedPerformanceRoot(leakedRoot);
      assert.deepEqual(await performanceRoots(sandbox), []);
    } finally {
      restoreEnvironment("TMPDIR", previousTemp.TMPDIR);
      restoreEnvironment("TMP", previousTemp.TMP);
      restoreEnvironment("TEMP", previousTemp.TEMP);
      if (leakedRoot !== null)
        await removeOwnedPerformanceRoot(leakedRoot).catch(() => undefined);
      await rm(sandbox, { recursive: true, force: true });
    }
  },
);

test("root ownership verification preserves missing, mismatched, symlinked, and identity-swapped roots", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "page-root-owner-test-"));
  const root = path.join(parent, "page-performance-owned");
  await mkdir(root, { mode: 0o700 });
  const token = "00000000-0000-4000-8000-000000000001";
  const markerPath = path.join(root, ".performance-harness-owner.json");
  const marker = `${JSON.stringify({
    kind: "page-performance-root-v1",
    pid: process.pid,
    rootName: path.basename(root),
    token,
  })}\n`;
  await writeFile(markerPath, marker, { mode: 0o600 });
  const rootStats = await lstat(root);
  const identity = {
    path: root,
    device: rootStats.dev,
    inode: rootStats.ino,
    token,
  };
  try {
    await verifyPerformanceRootOwnership(identity);
    await assert.rejects(
      removeOwnedPerformanceRoot(identity, async () => {
        await rm(markerPath);
        throw new Error("Injected recursive root removal failure");
      }),
      PerformanceCleanupError,
    );
    assert.equal(await readFile(markerPath, "utf8"), marker);
    await verifyPerformanceRootOwnership(identity);
    await rm(markerPath);
    await assert.rejects(verifyPerformanceRootOwnership(identity));
    assert.equal((await stat(root)).isDirectory(), true);
    await writeFile(markerPath, marker.replace(token, "wrong"));
    await assert.rejects(verifyPerformanceRootOwnership(identity));
    await rm(markerPath);
    await symlink(path.join(parent, "missing-marker"), markerPath);
    await assert.rejects(verifyPerformanceRootOwnership(identity));
    assert.equal((await lstat(markerPath)).isSymbolicLink(), true);
    await rm(markerPath);
    await writeFile(markerPath, marker);
    const original = `${root}-original`;
    await rename(root, original);
    await mkdir(root, { mode: 0o700 });
    await writeFile(markerPath, marker);
    await assert.rejects(verifyPerformanceRootOwnership(identity));
    assert.equal((await stat(root)).isDirectory(), true);
    assert.equal((await stat(original)).isDirectory(), true);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test(
  "timed-out reduced run cleans completely, preserves absent-or-present workspace latest, and an isolated retry completes",
  { timeout: 60_000 },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "page-timeout-retry-"));
    const firstResults = path.join(root, "first");
    const secondResults = path.join(root, "second");
    await Promise.all([mkdir(firstResults), mkdir(secondResults)]);
    const workspaceLatest = path.join(
      workspaceRoot,
      "performance-results/latest.json",
    );
    const latestBefore = await readOptionalFile(workspaceLatest);
    try {
      const workload = {
        ...QUICK_PROFILE.workloads[0]!,
        warmup: { kind: "samples" as const, value: 0 },
        requiredSamples: 1,
      };
      const timedOut = await runPerformance({
        workspaceRoot,
        resultsDirectory: firstResults,
        profile: {
          ...QUICK_PROFILE,
          identity: "quick-timeout-test",
          overridden: true,
          commandTimeoutMs: 1,
          workloads: [workload],
        },
      });
      assert.equal(timedOut.status, "incomplete");
      assert.deepEqual(timedOut.cleanup, {
        childExited: true,
        listenersClosed: true,
        tempRootRemoved: true,
        residueBytes: 0,
        workloadRootCount: 1,
        workloadRootsRemoved: true,
        runLockReleased: true,
      });
      const retry = await runPerformance({
        workspaceRoot,
        resultsDirectory: secondResults,
        profile: {
          ...QUICK_PROFILE,
          identity: "quick-retry-test",
          overridden: true,
          commandTimeoutMs: 60_000,
          workloads: [workload],
        },
      });
      assert.equal(retry.status, "complete");
      assert.equal(
        JSON.parse(
          await readFile(path.join(firstResults, "latest.json"), "utf8"),
        ).status,
        "incomplete",
      );
      assert.equal(
        JSON.parse(
          await readFile(path.join(secondResults, "latest.json"), "utf8"),
        ).status,
        "complete",
      );
    } finally {
      try {
        await assertOptionalFileUnchanged(workspaceLatest, latestBefore);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

test(
  "forced child exit is reaped and reports listeners closed only after their ports are released",
  { timeout: 30_000 },
  async () => {
    const harness = await PerformanceProcessHarness.start(workspaceRoot);
    await writeFile(path.join(harness.tempRoot, "unexpected-residue"), "x");
    harness.child.kill("SIGKILL");
    await new Promise<void>((resolve) =>
      harness.child.once("exit", () => resolve()),
    );
    const cleanup = await harness.close();
    assert.equal(cleanup.childExited, true);
    assert.equal(cleanup.listenersClosed, true);
    assert.equal(cleanup.tempRootRemoved, true);
    assert.equal(cleanup.residueBytes, 1);
  },
);

test(
  "closing the harness terminates an in-flight installed CLI child and leaves no owned residue",
  { timeout: 30_000 },
  async () => {
    const harness = await PerformanceProcessHarness.start(workspaceRoot);
    const fixture = path.join(harness.tempRoot, "interrupted.html");
    harness.registerOwnedPath(fixture);
    const file = await open(fixture, "w");
    await file.write("<!doctype html><title>interrupted</title>");
    await file.truncate(25 * 1_048_576);
    await file.close();
    const cliFailure = assert.rejects(
      harness.runCli([
        "--api-url",
        harness.managementUrl,
        "--json",
        "deploy",
        fixture,
      ]),
    );
    const cleanup = await harness.close();
    await cliFailure;
    assert.deepEqual(cleanup, {
      childExited: true,
      listenersClosed: true,
      tempRootRemoved: true,
      residueBytes: 0,
      workloadRootCount: 1,
      workloadRootsRemoved: true,
    });
  },
);

test(
  "five interrupted retention samples share close ownership and leave no child, timer, lock, or root",
  { timeout: 120_000 },
  async () => {
    for (let iteration = 0; iteration < 5; iteration += 1) {
      const harness = await PerformanceProcessHarness.start(workspaceRoot);
      const templateDirectory = path.join(
        harness.tempRoot,
        "interruption-template",
      );
      const barrierFile = path.join(harness.tempRoot, "retention-barrier");
      harness.registerOwnedPath(barrierFile);
      await writeFile(barrierFile, "blocked");
      await harness.createRetentionTemplate({
        siteCount: 100,
        targetDirectory: templateDirectory,
        now: "2026-01-01T00:00:00.000Z",
      });
      let signalStarted!: (pid: number) => void;
      const started = new Promise<number>((resolve) => {
        signalStarted = resolve;
      });
      const sample = harness.runFreshRetentionSample({
        templateDirectory,
        siteCount: 100,
        now: "2026-01-01T00:00:00.000Z",
        barrierFile,
        onSamplerStarted: signalStarted,
      });
      const sampleFailure = assert.rejects(sample);
      const samplePid = await started;
      const firstClose = harness.close();
      const repeatedClose = harness.close();
      assert.strictEqual(repeatedClose, firstClose);
      const [firstOutcome, repeatedOutcome] = await Promise.all([
        firstClose,
        repeatedClose,
      ]);
      assert.strictEqual(firstOutcome, repeatedOutcome);
      assert.equal(firstOutcome.childExited, true);
      assert.equal(firstOutcome.tempRootRemoved, true);
      assert.equal(firstOutcome.residueBytes, 0);
      await sampleFailure;
      assert.equal(processAlive(samplePid), false);
      await assert.rejects(stat(harness.tempRoot), { code: "ENOENT" });
      await assert.rejects(
        stat(path.join(workspaceRoot, "performance-results/.benchmark.lock")),
        { code: "ENOENT" },
      );
    }
  },
);

test(
  "sample removal failure is preserved once while close safely removes the known outer root",
  { timeout: 30_000 },
  async () => {
    let failed = false;
    const harness = await PerformanceProcessHarness.start(workspaceRoot, {
      async removeSampleDirectory(sampleDirectory) {
        if (!failed) {
          failed = true;
          throw new Error("Injected retention sample removal failure");
        }
        await rm(sampleDirectory, { recursive: true, force: true });
      },
    });
    const templateDirectory = path.join(harness.tempRoot, "failure-template");
    await harness.createRetentionTemplate({
      siteCount: 100,
      targetDirectory: templateDirectory,
      now: "2026-01-01T00:00:00.000Z",
    });
    const sampleError = await harness
      .runFreshRetentionSample({
        templateDirectory,
        siteCount: 100,
        now: "2026-01-01T00:00:00.000Z",
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    assert.equal(sampleError instanceof PerformanceCleanupError, true);
    if (sampleError instanceof PerformanceCleanupError)
      assert.match(
        String(sampleError.errors[0]),
        /Injected retention sample removal failure/u,
      );
    const close = harness.close();
    await assert.rejects(close, (error: unknown) => {
      assert.equal(error instanceof PerformanceCleanupError, true);
      if (error instanceof PerformanceCleanupError)
        assert.equal(error.errors.length, 1);
      return true;
    });
    await assert.rejects(stat(harness.tempRoot), { code: "ENOENT" });
  },
);

test("disk observer retains a transient component peak after staging is removed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "page-disk-peak-test-"));
  const databaseDirectory = path.join(root, "db");
  const temporary = path.join(root, "tmp");
  const artifacts = path.join(root, "artifacts");
  await Promise.all([
    mkdir(databaseDirectory),
    mkdir(temporary),
    mkdir(artifacts),
  ]);
  const database = path.join(databaseDirectory, "app.sqlite");
  const wal = `${database}-wal`;
  const staging = path.join(temporary, "deploy-staging");
  const artifact = path.join(artifacts, "published.html");
  await writeFile(database, Buffer.alloc(128));
  const sizeOrZero = async (filePath: string) =>
    await stat(filePath).then(
      (value) => value.size,
      () => 0,
    );
  const snapshot = async () => {
    const [databaseBytes, walBytes, artifactBytes, temporaryBytes] =
      await Promise.all([
        sizeOrZero(database),
        sizeOrZero(wal),
        sizeOrZero(artifact),
        sizeOrZero(staging),
      ]);
    return {
      database: databaseBytes,
      wal: walBytes,
      shm: 0,
      artifacts: artifactBytes,
      temporary: temporaryBytes,
      total: databaseBytes + walBytes + artifactBytes + temporaryBytes,
    };
  };
  try {
    const observer = new DiskHighWaterObserver(snapshot, await snapshot(), 500);
    observer.start();
    await Promise.all([
      writeFile(wal, Buffer.alloc(1_024)),
      writeFile(staging, Buffer.alloc(4_096)),
    ]);
    await waitForCondition(
      () =>
        observer.peak().wal === 1_024 && observer.peak().temporary === 4_096,
      2_000,
    );
    await Promise.all([rm(wal), rm(staging)]);
    await writeFile(artifact, Buffer.alloc(2_048));
    const peak = await observer.stop();
    assert.deepEqual(await snapshot(), {
      database: 128,
      wal: 0,
      shm: 0,
      artifacts: 2_048,
      temporary: 0,
      total: 2_176,
    });
    assert.equal(peak.database, 128);
    assert.equal(peak.wal, 1_024);
    assert.equal(peak.artifacts, 2_048);
    assert.equal(peak.temporary, 4_096);
    assert.equal(peak.total, 7_296);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native max RSS is normalized to bytes while workload sampling may decrease", () => {
  assert.equal(
    resourceUsageMaxRssBytes({ maxRSS: 12 } as NodeJS.ResourceUsage),
    12_288,
  );
  assert.equal(freshProcessPeakRssBytes(120, 200), 200);
  const firstWorkload = new SampledRssHighWater(180);
  firstWorkload.capture(200);
  firstWorkload.capture(160);
  const laterWorkload = new SampledRssHighWater(110);
  laterWorkload.capture(120);
  laterWorkload.capture(100);
  const runWideNativePeak = 200;
  assert.equal(firstWorkload.value(), 200);
  assert.equal(laterWorkload.value(), 120);
  assert.ok(laterWorkload.value() < firstWorkload.value());
  assert.ok(runWideNativePeak > laterWorkload.value());
});

test("FD quiescence accepts delayed socket closure but preserves a persistent increase for the hard gate", async () => {
  const before = { available: true as const, value: 30 };
  const timer = new ManualQuiescenceTimer();
  const transientValues = [31, 31, 30];
  const transient = await waitForFileDescriptorQuiescence(
    before,
    async () => resourceSnapshot(transientValues.shift() ?? 30),
    { timeoutMs: 100, intervalMs: 25, timer },
  );
  assert.deepEqual(transient.after.openFileDescriptors, before);
  assert.deepEqual(transient.peak, { available: true, value: 31 });
  assert.equal(transient.sampleCount, 3);
  assert.doesNotThrow(() =>
    assertNoFdLeak(
      before,
      transient.after.openFileDescriptors,
      "delayed-close",
    ),
  );

  const persistentTimer = new ManualQuiescenceTimer();
  const persistent = await waitForFileDescriptorQuiescence(
    before,
    async () => resourceSnapshot(31),
    { timeoutMs: 50, intervalMs: 25, timer: persistentTimer },
  );
  assert.equal(persistent.sampleCount, 3);
  assert.throws(
    () =>
      assertNoFdLeak(
        before,
        persistent.after.openFileDescriptors,
        "persistent-leak",
      ),
    /File descriptor leak in persistent-leak: 30 -> 31/u,
  );
});

test("storage epochs reject contamination and reset only after temporary bytes return to zero", () => {
  const recorder = new StorageResourceRecorder();
  recorder.temporaryBytesChanged(4_096);
  assert.throws(
    () => recorder.resetEpoch(),
    (error: unknown) => {
      assert.ok(error instanceof StorageEpochContaminationError);
      assert.equal(error.code, "STORAGE_EPOCH_CONTAMINATED");
      return true;
    },
  );
  recorder.temporaryBytesChanged(-4_096);
  assert.deepEqual(recorder.snapshot(), {
    currentTemporaryBytes: 0,
    epochPeakTemporaryBytes: 4_096,
  });
  recorder.resetEpoch();
  assert.deepEqual(recorder.snapshot(), {
    currentTemporaryBytes: 0,
    epochPeakTemporaryBytes: 0,
  });
});

test("fresh workload children capture a short native RSS spike and allow the next peak to decrease", async () => {
  const first = await runFreshRssSpike(64 * 1_048_576);
  const second = await runFreshRssSpike(1 * 1_048_576);
  assert.ok(first.nativePeakRssBytes > first.sampledPeakRssBytes);
  assert.equal(first.attributablePeakRssBytes, first.nativePeakRssBytes);
  assert.ok(second.attributablePeakRssBytes < first.attributablePeakRssBytes);
});

async function runFreshRssSpike(spikeBytes: number): Promise<{
  sampledPeakRssBytes: number;
  nativePeakRssBytes: number;
  attributablePeakRssBytes: number;
  finalCurrentRssBytes: number;
}> {
  const child = fork(
    path.join(workspaceRoot, "scripts/test/performance-rss-spike-child.ts"),
    [],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PERF_TEST_RSS_SPIKE_BYTES: String(spikeBytes),
      },
      execArgv: ["--experimental-strip-types", "--expose-gc"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) reject(new Error(`RSS spike child failed (${code})`));
    });
    child.once("message", (message: unknown) => {
      resolve(
        message as {
          sampledPeakRssBytes: number;
          nativePeakRssBytes: number;
          attributablePeakRssBytes: number;
          finalCurrentRssBytes: number;
        },
      );
    });
  });
}

async function waitForCondition(
  condition: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for resource observation");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "EPERM"
    );
  }
}

async function performanceRoots(directory: string): Promise<string[]> {
  return (await readdir(directory))
    .filter((entry) => entry.startsWith("page-performance-"))
    .sort();
}

function restoreEnvironment(
  name: "TMPDIR" | "TMP" | "TEMP",
  value: string | undefined,
): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

class ManualQuiescenceTimer {
  #now = 0;

  public now(): number {
    return this.#now;
  }

  public async sleep(milliseconds: number): Promise<void> {
    this.#now += milliseconds;
  }
}

function resourceSnapshot(openFileDescriptors: number) {
  return {
    rssBytes: { available: true as const, value: 1 },
    openFileDescriptors: {
      available: true as const,
      value: openFileDescriptors,
    },
  };
}

type OptionalFileState = { exists: false } | { exists: true; bytes: Buffer };

async function readOptionalFile(filePath: string): Promise<OptionalFileState> {
  try {
    return { exists: true, bytes: await readFile(filePath) };
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return { exists: false };
    throw error;
  }
}

async function assertOptionalFileUnchanged(
  filePath: string,
  before: OptionalFileState,
): Promise<void> {
  const after = await readOptionalFile(filePath);
  assert.equal(after.exists, before.exists);
  if (before.exists && after.exists)
    assert.deepEqual(after.bytes, before.bytes);
}
