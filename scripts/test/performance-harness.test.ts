import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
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

import {
  PerformanceCleanupError,
  PerformanceProcessHarness,
  verifyPerformanceRootOwnership,
} from "../performance/process-harness.ts";
import { QUICK_PROFILE } from "../performance/profiles.ts";
import { runProfileWorkloads } from "../performance/workloads.ts";
import { assertNoFdLeak } from "../performance/workloads.ts";
import { acquireRunLock, runPerformance } from "../performance/run.ts";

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
      const reducedResults = await runProfileWorkloads(harness, reducedProfile);
      assert.deepEqual(
        reducedResults.map(({ id }) => id),
        ["quick.retention.100", "quick.read.c1"],
      );
      const retentionResult = reducedResults[0]!;
      assert.deepEqual(retentionResult.metrics.peakRssBytes, {
        available: true,
        value: retentionResult.metrics.processes.server.peakRssBytes,
      });
      assert.deepEqual(retentionResult.metrics.tempDiskPeakBytes, {
        available: true,
        value: retentionResult.metrics.diskBytes.peak.total,
      });
      assert.deepEqual(retentionResult.metrics.mutationWaitP95Ms, {
        available: true,
        value: 1,
      });
      const sentinelAfter = await fetch(document.data.site.artifactUrl);
      assert.equal(sentinelAfter.status, 200);
      let sentinelBytes = 0;
      for await (const chunk of sentinelAfter.body ?? [])
        sentinelBytes += chunk.byteLength;
      assert.equal(sentinelBytes, 1_048_576);

      const fdBefore = (await harness.sampleExternalResources())
        .openFileDescriptors;
      await harness.leakFileDescriptorForTest();
      const fdAfter = (await harness.sampleExternalResources())
        .openFileDescriptors;
      if (fdBefore.available && fdAfter.available) {
        assert.equal(fdAfter.value, fdBefore.value + 1);
        assert.throws(
          () => assertNoFdLeak(fdBefore, fdAfter, "leak-fixture"),
          /File descriptor leak/u,
        );
      }
    } finally {
      const cleanup = await harness.close();
      assert.deepEqual(cleanup, {
        childExited: true,
        listenersClosed: true,
        tempRootRemoved: true,
        residueBytes: 0,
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
    await writeFile(lockPath, "2147483647\n", { flag: "wx" });
    const second = await acquireRunLock(root);
    await second.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
  "timed-out reduced run cleans completely and an immediate isolated retry completes",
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
    const latestBefore = await readFile(workspaceLatest);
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
      assert.deepEqual(await readFile(workspaceLatest), latestBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "forced child exit is reaped and owned temp data is removed without claiming graceful listener shutdown",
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
    assert.equal(cleanup.listenersClosed, false);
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
    const harness = await PerformanceProcessHarness.start(workspaceRoot);
    const templateDirectory = path.join(harness.tempRoot, "failure-template");
    await harness.createRetentionTemplate({
      siteCount: 100,
      targetDirectory: templateDirectory,
      now: "2026-01-01T00:00:00.000Z",
    });
    harness.failNextSampleRemovalForTest();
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
