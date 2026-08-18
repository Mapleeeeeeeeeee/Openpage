import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  cleanupOwnedRetentionQaRunDirectory,
  createOwnedRetentionQaRunDirectory,
  createRetentionQaControlServer,
  generateControlToken,
  hasValidControlAuthorization,
  isCanonicalUtcTimestamp,
  MonotonicQaClock,
  publishRetentionQaReadyFile,
  type OwnedRetentionQaRunDirectory,
  type QaMutableClock,
  type RetentionQaControlServer,
  type RetentionQaReadyState,
} from "../lib/retention-qa-control.ts";
import {
  createApplication as createProductApplication,
  type Application,
} from "../../apps/server/dist/app.js";
import { ApplicationStartupCancelledError } from "../../apps/server/dist/application-lifecycle-error.js";
import { loadConfig } from "../../apps/server/dist/config.js";
import {
  adaptApplicationForRetentionQaHarness,
  createDefaultRetentionQaHarnessDependencies,
  RetentionQaStartupCancelledError,
  runRetentionQaHarness,
  type RetentionQaHarnessApplication,
} from "../retention-qa-harness.ts";

const INITIAL_TIME = "2026-08-18T01:02:03.004Z";
const FORWARD_TIME = "2026-08-19T01:02:03.004Z";
const INVALID_CONTROL_JSON_BODIES = ["", "null", '"text"', "123"] as const;
const workspaceDirectory = fileURLToPath(new URL("../../", import.meta.url));

const openServers: RetentionQaControlServer[] = [];
const ownedDirectories: OwnedRetentionQaRunDirectory[] = [];
const testTemporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(openServers.splice(0).map(async (server) => await server.close()));
  await Promise.allSettled(
    ownedDirectories.splice(0).map(async (directory) => {
      await rm(directory.path, { recursive: true, force: true });
    }),
  );
  await Promise.allSettled(
    testTemporaryDirectories.splice(0).map(async (directoryPath) => {
      await rm(directoryPath, { recursive: true, force: true });
    }),
  );
});

describe("MonotonicQaClock", () => {
  test("accepts equality and forward canonical UTC values without exposing mutable dates", () => {
    const clock = new MonotonicQaClock(INITIAL_TIME);
    const firstRead = clock.now();
    firstRead.setUTCFullYear(2030);

    assert.equal(clock.now().toISOString(), INITIAL_TIME);
    assert.deepEqual(clock.setNow(INITIAL_TIME), { kind: "updated", now: INITIAL_TIME });
    assert.deepEqual(clock.setNow(FORWARD_TIME), { kind: "updated", now: FORWARD_TIME });
  });

  test("rejects backward movement without changing the clock", () => {
    const clock = new MonotonicQaClock(FORWARD_TIME);

    assert.deepEqual(clock.setNow(INITIAL_TIME), {
      kind: "backward",
      current: FORWARD_TIME,
    });
    assert.equal(clock.now().toISOString(), FORWARD_TIME);
  });

  test("accepts only canonical millisecond UTC timestamps", () => {
    assert.equal(isCanonicalUtcTimestamp(INITIAL_TIME), true);
    for (const value of [
      "2026-08-18T01:02:03Z",
      "2026-08-18T09:02:03.004+08:00",
      "2026-02-30T01:02:03.004Z",
      "not-a-date",
      123,
    ]) {
      assert.equal(isCanonicalUtcTimestamp(value), false);
    }
    assert.throws(
      () => new MonotonicQaClock("2026-08-18T01:02:03Z"),
      /canonical UTC/u,
    );
  });
});

describe("owned retention QA run directory", () => {
  test("removes its exact fresh directory when startup fails before marker publication", async () => {
    let runDirectoryPath: string | undefined;

    await assert.rejects(
      createOwnedRetentionQaRunDirectory("marker-failure", async (markerPath) => {
        runDirectoryPath = path.dirname(markerPath);
        throw new Error("simulated marker publication failure");
      }),
      /simulated marker publication failure/u,
    );
    assert.ok(runDirectoryPath !== undefined);
    await assert.rejects(stat(runDirectoryPath), { code: "ENOENT" });
  });

  test("preserves both paths when a marker failure follows a run-directory swap", async () => {
    let replacementPath: string | undefined;
    let originalPath: string | undefined;

    await assert.rejects(
      createOwnedRetentionQaRunDirectory("marker-swap", async (markerPath, runId) => {
        replacementPath = path.dirname(markerPath);
        originalPath = `${replacementPath}-original`;
        await rename(replacementPath, originalPath);
        await mkdir(replacementPath, { mode: 0o700 });
        await writeFile(markerPath, `${JSON.stringify({ runId })}\n`, { mode: 0o600 });
        throw new Error("simulated marker publication failure after swap");
      }),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.message.includes("directory was preserved"),
    );
    assert.ok(replacementPath !== undefined);
    assert.ok(originalPath !== undefined);
    assert.equal((await stat(replacementPath)).isDirectory(), true);
    assert.equal((await stat(originalPath)).isDirectory(), true);

    await rm(replacementPath, { recursive: true });
    await rm(originalPath, { recursive: true });
  });

  test("publishes an exact 0600 ready file inside a 0700 owned directory", async () => {
    const directory = await createTrackedDirectory("ready-file");
    const readyState = readyStateFor(directory);

    assert.equal((await stat(directory.path)).mode & 0o777, 0o700);
    const readyPath = await publishRetentionQaReadyFile(directory, readyState);
    assert.equal((await stat(readyPath)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(readyPath, "utf8")), readyState);
    assert.equal(path.basename(readyPath), "ready.json");

    await cleanupOwnedRetentionQaRunDirectory(directory);
    ownedDirectories.splice(ownedDirectories.indexOf(directory), 1);
    await assert.rejects(stat(directory.path), { code: "ENOENT" });
  });

  test("keeps the final ready file absent until the synced pending file is renamed", async () => {
    const directory = await createTrackedDirectory("ready-publication-order");
    const readyState = readyStateFor(directory);
    let releaseRename!: () => void;
    const renameRelease = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let publicationBlocked!: (paths: {
      pendingFilePath: string;
      readyFilePath: string;
    }) => void;
    const blocked = new Promise<{
      pendingFilePath: string;
      readyFilePath: string;
    }>((resolve) => {
      publicationBlocked = resolve;
    });

    const publication = publishRetentionQaReadyFile(directory, readyState, {
      async beforeRename(paths) {
        publicationBlocked(paths);
        await renameRelease;
      },
    });
    const paths = await promiseWithin(blocked, 1_000, "ready publication did not reach rename");

    await assert.rejects(stat(paths.readyFilePath), { code: "ENOENT" });
    assert.deepEqual((await readdir(directory.path)).sort(), [
      ".retention-qa-owner.json",
      path.basename(paths.pendingFilePath),
    ].sort());
    assert.deepEqual(JSON.parse(await readFile(paths.pendingFilePath, "utf8")), readyState);

    releaseRename();
    assert.equal(
      await promiseWithin(publication, 1_000, "ready publication did not finish"),
      paths.readyFilePath,
    );
    assert.deepEqual(JSON.parse(await readFile(paths.readyFilePath, "utf8")), readyState);
    assert.deepEqual((await readdir(directory.path)).sort(), [
      ".retention-qa-owner.json",
      "ready.json",
    ].sort());
  });

  test("preserves both ready publication and pending cleanup failures", async () => {
    const directory = await createTrackedDirectory("ready-cleanup-failure");
    const publicationError = new Error("simulated ready rename failure");
    const cleanupError = new Error("simulated pending cleanup failure");

    const outcome = await publishRetentionQaReadyFile(
      directory,
      readyStateFor(directory),
      {
        async beforeRename() {
          throw publicationError;
        },
        async cleanupPendingFile() {
          throw cleanupError;
        },
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(outcome instanceof AggregateError);
    assertDepthFirstErrorLeafIdentities(outcome, [publicationError, cleanupError]);
    assert.equal(
      (await readdir(directory.path)).some((entry) => entry.endsWith(".pending")),
      true,
    );
  });

  test("preserves a replacement directory when device or inode identity changes", async () => {
    const directory = await createTrackedDirectory("replacement");
    const originalPath = `${directory.path}-original`;
    await rename(directory.path, originalPath);
    await mkdir(directory.path, { mode: 0o700 });
    await writeFile(directory.ownershipMarkerPath, `${JSON.stringify({ runId: directory.runId })}\n`, {
      mode: 0o600,
    });

    await assert.rejects(
      cleanupOwnedRetentionQaRunDirectory(directory),
      /identity changed/u,
    );
    assert.equal((await stat(directory.path)).isDirectory(), true);

    await rm(originalPath, { recursive: true, force: true });
  });

  test("preserves an owned directory when its ownership marker changes", async () => {
    const directory = await createTrackedDirectory("marker");
    await writeFile(directory.ownershipMarkerPath, '{"runId":"different"}\n');

    await assert.rejects(
      cleanupOwnedRetentionQaRunDirectory(directory),
      /does not match/u,
    );
    assert.equal((await stat(directory.path)).isDirectory(), true);
  });

  test("preserves a published run directory when its ownership marker is missing", async () => {
    const directory = await createTrackedDirectory("missing-marker");
    await rm(directory.ownershipMarkerPath);

    await assert.rejects(
      cleanupOwnedRetentionQaRunDirectory(directory),
      { code: "ENOENT" },
    );
    assert.equal((await stat(directory.path)).isDirectory(), true);
  });
});

test("production source and build graphs do not reference QA control modules", async () => {
  const productionFiles = [
    ...(await listTypeScriptProductFiles(path.join(workspaceDirectory, "apps/server/src"))),
    ...(await listJavaScriptFiles(path.join(workspaceDirectory, "apps/server/dist"))),
  ];
  assert.ok(productionFiles.some((filePath) => filePath.endsWith("/src/main.ts")));
  assert.ok(productionFiles.some((filePath) => filePath.endsWith("/dist/main.js")));

  const violations: string[] = [];
  for (const filePath of productionFiles) {
    const contents = await readFile(filePath, "utf8");
    if (
      contents.includes("retention-qa-control") ||
      contents.includes("retention-qa-harness")
    ) {
      violations.push(path.relative(workspaceDirectory, filePath));
    }
  }
  assert.deepEqual(violations, []);
});

describe("retention QA harness startup failure cleanup", () => {
  test("rejects a product listener that reports a wildcard native address", async () => {
    const applicationFixture = createHarnessApplicationFixture({
      reportedManagementHost: "0.0.0.0",
    });
    const controlFixture = createHarnessControlFixture({ failAfterListen: false });
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    let runDirectoryPath: string | undefined;

    await assert.rejects(
      runRetentionQaHarness({
        ...defaultDependencies,
        async createApplication({ config }) {
          runDirectoryPath = path.dirname(config.dataDirectory);
          return applicationFixture.application;
        },
        createControlServer: () => controlFixture.controlServer,
      }),
      /product listeners must bind to 127\.0\.0\.1 over IPv4/u,
    );

    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
    await assertOriginsClosed([
      ...applicationFixture.origins(),
      controlFixture.origin(),
    ]);
    assert.ok(runDirectoryPath !== undefined);
    await assert.rejects(stat(runDirectoryPath), { code: "ENOENT" });
  });

  test("closes started application and control listeners when control startup fails", async () => {
    const applicationFixture = createHarnessApplicationFixture();
    const controlFixture = createHarnessControlFixture({ failAfterListen: true });
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    let runDirectoryPath: string | undefined;
    let readyPublicationCount = 0;

    await assert.rejects(
      runRetentionQaHarness({
        ...defaultDependencies,
        async createApplication({ config }) {
          runDirectoryPath = path.dirname(config.dataDirectory);
          return applicationFixture.application;
        },
        createControlServer: () => controlFixture.controlServer,
        async publishReadyFile() {
          readyPublicationCount += 1;
          throw new Error("ready publisher must not run after control startup fails");
        },
      }),
      /simulated control startup failure/u,
    );

    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
    assert.equal(readyPublicationCount, 0);
    assertNativeLoopbackAddresses([
      ...applicationFixture.addresses(),
      controlFixture.address(),
    ]);
    await assertOriginsClosed([
      ...applicationFixture.origins(),
      controlFixture.origin(),
    ]);
    assert.ok(runDirectoryPath !== undefined);
    await assert.rejects(stat(runDirectoryPath), { code: "ENOENT" });
  });

  test("closes all open resources and removes owned temp data when ready publication fails", async () => {
    const applicationFixture = createHarnessApplicationFixture();
    const controlFixture = createHarnessControlFixture({ failAfterListen: false });
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    let runDirectoryPath: string | undefined;

    await assert.rejects(
      runRetentionQaHarness({
        ...defaultDependencies,
        async createApplication({ config }) {
          runDirectoryPath = path.dirname(config.dataDirectory);
          return applicationFixture.application;
        },
        createControlServer: () => controlFixture.controlServer,
        async publishReadyFile() {
          throw new Error("simulated ready publication failure");
        },
      }),
      /simulated ready publication failure/u,
    );

    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
    assertNativeLoopbackAddresses([
      ...applicationFixture.addresses(),
      controlFixture.address(),
    ]);
    await assertOriginsClosed([
      ...applicationFixture.origins(),
      controlFixture.origin(),
    ]);
    assert.ok(runDirectoryPath !== undefined);
    await assert.rejects(stat(runDirectoryPath), { code: "ENOENT" });
  });
});

describe("retention QA harness lifecycle error collection", () => {
  test("keeps startup and cleanup failures once in fixed causal order", async () => {
    const startupError = new Error("simulated startup failure after signal");
    const cleanupError = new Error("simulated cleanup failure after startup");
    const fixture = createSignalLifecycleApplicationFixture({
      startupError,
      cleanupError,
    });
    const outcomePromise = runSignalLifecycleHarness(fixture);
    await fixture.startupReached.promise;

    process.emit("SIGTERM", "SIGTERM");
    const outcome = await outcomePromise;

    assert.ok(outcome instanceof AggregateError);
    assertDepthFirstErrorLeafIdentities(outcome, [startupError, cleanupError]);
    assert.equal(fixture.closeCount(), 1);
  });

  test("keeps control-listen and cleanup failures once in fixed causal order", async () => {
    const startupError = new Error("simulated control-listen lifecycle failure");
    const cleanupError = new Error("simulated cleanup failure after control listen");
    const applicationFixture = createHarnessApplicationFixture({ cleanupError });
    const controlFixture = createHarnessControlFixture({
      failAfterListen: true,
      listenError: startupError,
    });
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    const outcome = await runRetentionQaHarness({
      ...defaultDependencies,
      async createApplication({ config }) {
        testTemporaryDirectories.push(path.dirname(config.dataDirectory));
        return applicationFixture.application;
      },
      createControlServer: () => controlFixture.controlServer,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert.ok(outcome instanceof AggregateError);
    assertDepthFirstErrorLeafIdentities(outcome, [startupError, cleanupError]);
    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
  });

  test("keeps ready-publication and cleanup failures once in fixed causal order", async () => {
    const startupError = new Error("simulated ready-publication lifecycle failure");
    const cleanupError = new Error("simulated cleanup failure after ready publication");
    const applicationFixture = createHarnessApplicationFixture({ cleanupError });
    const controlFixture = createHarnessControlFixture({ failAfterListen: false });
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    const outcome = await runRetentionQaHarness({
      ...defaultDependencies,
      async createApplication({ config }) {
        testTemporaryDirectories.push(path.dirname(config.dataDirectory));
        return applicationFixture.application;
      },
      createControlServer: () => controlFixture.controlServer,
      async publishReadyFile() {
        throw startupError;
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    assert.ok(outcome instanceof AggregateError);
    assertDepthFirstErrorLeafIdentities(outcome, [startupError, cleanupError]);
    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
  });

  test("returns a startup failure unchanged when cleanup succeeds", async () => {
    const startupError = new Error("simulated standalone startup failure");
    const fixture = createSignalLifecycleApplicationFixture({ startupError });
    const outcomePromise = runSignalLifecycleHarness(fixture);
    await fixture.startupReached.promise;

    process.emit("SIGTERM", "SIGTERM");
    const outcome = await outcomePromise;

    assert.equal(outcome, startupError);
    assert.equal(fixture.closeCount(), 1);
  });

  test("returns one cleanup failure when signalled startup completes", async () => {
    const cleanupError = new Error("simulated standalone cleanup failure");
    const fixture = createSignalLifecycleApplicationFixture({ cleanupError });
    const outcomePromise = runSignalLifecycleHarness(fixture);
    await fixture.startupReached.promise;

    process.emit("SIGTERM", "SIGTERM");
    const outcome = await outcomePromise;

    assertDepthFirstErrorLeafIdentities(outcome, [cleanupError]);
    assert.equal(fixture.closeCount(), 1);
  });

  test("ignores typed cancellation while keeping one cleanup failure", async () => {
    const cleanupError = new Error("simulated cleanup failure after cancellation");
    const fixture = createSignalLifecycleApplicationFixture({
      startupError: new RetentionQaStartupCancelledError(),
      cleanupError,
    });
    const outcomePromise = runSignalLifecycleHarness(fixture);
    await fixture.startupReached.promise;

    process.emit("SIGTERM", "SIGTERM");
    const outcome = await outcomePromise;

    assertDepthFirstErrorLeafIdentities(outcome, [cleanupError]);
    assert.equal(fixture.closeCount(), 1);
  });

  test("keeps one cleanup failure when signal arrives during ready publication", async () => {
    const cleanupError = new Error("simulated ready-signal cleanup failure");
    const applicationFixture = createHarnessApplicationFixture({ cleanupError });
    const controlFixture = createHarnessControlFixture({ failAfterListen: false });
    const readyPublicationStarted = deferred<void>();
    const releaseReadyPublication = deferred<void>();
    const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
    let runDirectoryPath: string | undefined;
    const outcomePromise = runRetentionQaHarness({
      ...defaultDependencies,
      async createApplication({ config }) {
        runDirectoryPath = path.dirname(config.dataDirectory);
        testTemporaryDirectories.push(runDirectoryPath);
        return applicationFixture.application;
      },
      createControlServer: () => controlFixture.controlServer,
      async publishReadyFile(ownedDirectory) {
        readyPublicationStarted.resolve();
        await releaseReadyPublication.promise;
        return path.join(ownedDirectory.path, "ready.json");
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await readyPublicationStarted.promise;

    process.emit("SIGTERM", "SIGTERM");
    releaseReadyPublication.resolve();
    const outcome = await outcomePromise;

    assertDepthFirstErrorLeafIdentities(outcome, [cleanupError]);
    assert.equal(applicationFixture.closeCount(), 1);
    assert.equal(controlFixture.closeCount(), 1);
    assert.ok(runDirectoryPath !== undefined);
    assert.equal((await stat(runDirectoryPath)).isDirectory(), true);
  });
});

describe("retention QA product application adapter", () => {
  test("maps the real product startup cancellation type and preserves it as the cause", async () => {
    const application = await createProductApplicationFixture();
    const startupSweepStarted = deferred<void>();
    const releaseStartupSweep = deferred<void>();
    application.retentionService.sweep = async () => {
      startupSweepStarted.resolve();
      await releaseStartupSweep.promise;
      return {
        expiredSites: 0,
        purgedSites: 0,
        artifactCleanupFailures: 0,
      };
    };
    const harnessApplication = adaptApplicationForRetentionQaHarness(application);

    const startupOutcome = harnessApplication.start().then(
      () => ({ kind: "completed" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    await startupSweepStarted.promise;
    const closing = harnessApplication.close();
    releaseStartupSweep.resolve();

    const outcome = await startupOutcome;
    assert.equal(outcome.kind, "failed");
    if (outcome.kind !== "failed") {
      throw new Error("Expected product startup to be cancelled");
    }
    assert.ok(outcome.error instanceof RetentionQaStartupCancelledError);
    assert.ok(outcome.error.cause instanceof ApplicationStartupCancelledError);
    await closing;
  });

  test("does not map a generic failure that reuses the former cancellation message", async () => {
    const application = await createProductApplicationFixture();
    const startupSweepStarted = deferred<void>();
    const releaseStartupSweep = deferred<void>();
    const genericFailure = new Error("Application was closed during startup");
    application.retentionService.sweep = async () => {
      startupSweepStarted.resolve();
      await releaseStartupSweep.promise;
      throw genericFailure;
    };
    const harnessApplication = adaptApplicationForRetentionQaHarness(application);

    const startupOutcome = harnessApplication.start().catch(
      (error: unknown) => error,
    );
    await startupSweepStarted.promise;
    const closing = harnessApplication.close();
    releaseStartupSweep.resolve();

    assert.equal(await startupOutcome, genericFailure);
    await closing;
  });
});

describe("retention QA control listener", () => {
  test("makes concurrent listen calls idempotent and closes the shared listener once", async () => {
    const server = createRetentionQaControlServer({
      clock: new MonotonicQaClock(INITIAL_TIME),
      controlToken: generateControlToken(),
      sweep: async () => undefined,
      logger: { error() {} },
    });
    openServers.push(server);

    const [firstOrigin, secondOrigin] = await Promise.all([
      server.listen(),
      server.listen(),
    ]);
    assert.equal(secondOrigin, firstOrigin);

    await Promise.all([server.close(), server.close()]);
    assert.equal(server.server.listening, false);
    await assert.rejects(fetch(firstOrigin));
    await assert.rejects(
      server.listen(),
      /Cannot listen on a closed retention QA control server/u,
    );
  });

  test("does not let a same-turn listen complete after close has returned", async () => {
    const server = createRetentionQaControlServer({
      clock: new MonotonicQaClock(INITIAL_TIME),
      controlToken: generateControlToken(),
      sweep: async () => undefined,
      logger: { error() {} },
    });
    openServers.push(server);

    const listenPromise = server.listen();
    const closePromise = server.close();
    const origin = await listenPromise;
    await closePromise;

    assert.equal(server.server.listening, false);
    await assert.rejects(fetch(origin));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(server.server.listening, false);
  });

  test("rejects missing, wrong, and stale tokens for mutations without side effects", async () => {
    const staleFixture = await startControlFixture();
    const staleToken = staleFixture.token;
    await staleFixture.server.close();
    let clockMutationCount = 0;
    let sweepCount = 0;
    const clock = countingClock(INITIAL_TIME, () => {
      clockMutationCount += 1;
    });
    const fixture = await startControlFixture({
      clock,
      sweep: async () => {
        sweepCount += 1;
      },
    });
    assert.match(fixture.token, /^[A-Za-z0-9_-]{43}$/u);

    const authorizationCases: Array<{
      name: string;
      headers?: Record<string, string>;
    }> = [
      { name: "missing" },
      { name: "wrong", headers: { authorization: "Bearer wrong-token" } },
      { name: "stale", headers: { authorization: `Bearer ${staleToken}` } },
    ];
    const mutationCases = [
      { route: "/clock", method: "PUT", partialBody: '{"now":"' },
      { route: "/sweep", method: "POST", partialBody: "{" },
    ] as const;
    for (const authorizationCase of authorizationCases) {
      for (const mutationCase of mutationCases) {
        const authorizationHeader = authorizationCase.headers?.authorization;
        const rawResponse = await readRawHttpResponse(
          fixture.origin,
          [
            `${mutationCase.method} ${mutationCase.route} HTTP/1.1`,
            `Host: ${new URL(fixture.origin).host}`,
            ...(authorizationHeader === undefined
              ? []
              : [`Authorization: ${authorizationHeader}`]),
            "Content-Type: application/json",
            "Content-Length: 100",
            "Connection: keep-alive",
            "",
            mutationCase.partialBody,
          ].join("\r\n"),
        );
        assert.match(rawResponse, /^HTTP\/1\.1 401 Unauthorized\r\n/u);
        await assertControlError(
          responseFromRawHttp(rawResponse),
          401,
          "CONTROL_UNAUTHORIZED",
          "A valid control bearer token is required",
          `${authorizationCase.name} token for ${mutationCase.method} ${mutationCase.route}`,
        );
      }
    }
    assert.equal(clockMutationCount, 0);
    assert.equal(clock.now().toISOString(), INITIAL_TIME);
    assert.equal(sweepCount, 0);

    const representative = await fetch(`${fixture.origin}/clock`);
    assert.equal(representative.headers.get("cache-control"), "no-store");
    await representative.body?.cancel();

    assert.equal(
      hasValidControlAuthorization(
        {
          headers: { authorization: `Bearer ${fixture.token}` },
          rawHeaders: [
            "Authorization",
            `Bearer ${fixture.token}`,
            "Authorization",
            `Bearer ${fixture.token}`,
          ],
        },
        fixture.token,
      ),
      false,
    );
  });

  test("gets the clock and accepts equality and forward updates", async () => {
    const fixture = await startControlFixture();

    const initial = await controlFetch(fixture.origin, "/clock", fixture.token);
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { now: INITIAL_TIME });

    for (const now of [INITIAL_TIME, FORWARD_TIME]) {
      const response = await controlFetch(fixture.origin, "/clock", fixture.token, {
        method: "PUT",
        body: JSON.stringify({ now }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { now });
    }
  });

  test("rejects backward, malformed, noncanonical, inexact, and oversized inputs without mutation", async () => {
    const fixture = await startControlFixture({ initialTime: FORWARD_TIME });
    const invalidRequests: Array<{ body: string; expectedStatus?: number }> = [
      ...INVALID_CONTROL_JSON_BODIES.map((body) => ({ body })),
      { body: JSON.stringify({ now: INITIAL_TIME }), expectedStatus: 409 },
      { body: JSON.stringify({ now: "2026-08-20T01:02:03Z" }) },
      { body: JSON.stringify({ now: "2026-08-20T09:02:03.004+08:00" }) },
      { body: JSON.stringify({}) },
      { body: JSON.stringify({ now: FORWARD_TIME, unexpected: true }) },
      { body: JSON.stringify([FORWARD_TIME]) },
      { body: "{" },
      { body: JSON.stringify({ now: FORWARD_TIME, padding: "x".repeat(1_100) }), expectedStatus: 413 },
    ];

    for (const request of invalidRequests) {
      const response = await controlFetch(fixture.origin, "/clock", fixture.token, {
        method: "PUT",
        body: request.body,
      });
      const isBackward = request.expectedStatus === 409;
      const isOversized = request.expectedStatus === 413;
      await assertControlError(
        response,
        request.expectedStatus ?? 400,
        isBackward
          ? "CLOCK_CANNOT_MOVE_BACKWARD"
          : isOversized
            ? "CONTROL_PAYLOAD_TOO_LARGE"
            : "INVALID_CONTROL_INPUT",
        isBackward
          ? "Clock cannot move backward"
          : isOversized
            ? "Control request body must not exceed 1024 bytes"
            : "Control request must contain only a canonical UTC now timestamp",
      );
      assert.equal(fixture.clock.now().toISOString(), FORWARD_TIME);
    }

    const wrongMediaType = await fetch(`${fixture.origin}/clock`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${fixture.token}`,
        "content-type": "text/plain",
      },
      body: JSON.stringify({ now: "2026-08-21T01:02:03.004Z" }),
    });
    await assertControlError(
      wrongMediaType,
      400,
      "INVALID_CONTROL_INPUT",
      "Control request must contain only a canonical UTC now timestamp",
    );
    assert.equal(fixture.clock.now().toISOString(), FORWARD_TIME);

    const getWithBody = responseFromRawHttp(await readRawHttpResponse(
      fixture.origin,
      [
        "GET /clock HTTP/1.1",
        `Host: ${new URL(fixture.origin).host}`,
        `Authorization: Bearer ${fixture.token}`,
        "Content-Type: application/json",
        "Content-Length: 2",
        "Connection: close",
        "",
        "{}",
      ].join("\r\n"),
    ));
    await assertControlError(
      getWithBody,
      400,
      "INVALID_CONTROL_INPUT",
      "Control request must not contain a body",
    );
  });

  test("runs a real injected sweep only for an exact empty object", async () => {
    let sweepCount = 0;
    const fixture = await startControlFixture({
      sweep: async () => {
        sweepCount += 1;
      },
    });

    for (const body of [
      ...INVALID_CONTROL_JSON_BODIES,
      JSON.stringify({ unexpected: true }),
    ]) {
      const invalid = await controlFetch(fixture.origin, "/sweep", fixture.token, {
        method: "POST",
        body,
      });
      await assertControlError(
        invalid,
        400,
        "INVALID_CONTROL_INPUT",
        "Control request must contain only an empty JSON object",
      );
      assert.equal(sweepCount, 0);
    }

    const response = await controlFetch(fixture.origin, "/sweep", fixture.token, {
      method: "POST",
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { now: INITIAL_TIME, sweep: "completed" });
    assert.equal(sweepCount, 1);
  });

  test("returns CONTROL_BUSY while another control mutation is in flight", async () => {
    let releaseSweep: (() => void) | undefined;
    let markSweepStarted: (() => void) | undefined;
    const sweepStarted = new Promise<void>((resolve) => {
      markSweepStarted = resolve;
    });
    const fixture = await startControlFixture({
      sweep: async () => {
        markSweepStarted?.();
        await new Promise<void>((resolve) => {
          releaseSweep = resolve;
        });
      },
    });

    const sweepResponsePromise = controlFetch(fixture.origin, "/sweep", fixture.token, {
      method: "POST",
      body: "{}",
    });
    await sweepStarted;
    const busyResponse = await controlFetch(fixture.origin, "/clock", fixture.token, {
      method: "PUT",
      body: JSON.stringify({ now: FORWARD_TIME }),
    });
    await assertControlError(
      busyResponse,
      409,
      "CONTROL_BUSY",
      "Another control operation is already in progress",
    );
    assert.equal(fixture.clock.now().toISOString(), INITIAL_TIME);

    assert.ok(releaseSweep !== undefined);
    releaseSweep();
    assert.equal((await sweepResponsePromise).status, 200);
  });

  test("maps sweep failures to a stable 500 response and keeps the listener usable", async () => {
    const fixture = await startControlFixture({
      sweep: async () => {
        throw new Error("internal details");
      },
    });

    const response = await controlFetch(fixture.origin, "/sweep", fixture.token, {
      method: "POST",
      body: "{}",
    });
    await assertControlError(
      response,
      500,
      "SWEEP_FAILED",
      "Retention sweep failed",
    );
    assert.equal((await controlFetch(fixture.origin, "/clock", fixture.token)).status, 200);
  });

  test("returns 404 for unregistered methods and paths", async () => {
    const fixture = await startControlFixture();
    const response = await controlFetch(fixture.origin, "/clock?query=true", fixture.token);
    await assertControlError(
      response,
      404,
      "CONTROL_NOT_FOUND",
      "Control route not found",
    );
  });

  test("maps an unexpected request failure to an exact stable response", async () => {
    const clock: QaMutableClock = {
      now: () => new Date(INITIAL_TIME),
      setNow() {
        throw new Error("unexpected internal detail");
      },
    };
    const fixture = await startControlFixture({ clock });

    const response = await controlFetch(fixture.origin, "/clock", fixture.token, {
      method: "PUT",
      body: JSON.stringify({ now: FORWARD_TIME }),
    });
    await assertControlError(
      response,
      500,
      "CONTROL_REQUEST_FAILED",
      "Control request failed",
    );
  });

  test("force-closes a partial request when the injected short drain period elapses", async () => {
    const fixture = await startControlFixture({ listenerDrainTimeoutMilliseconds: 10 });
    const requestStarted = once(fixture.server.server, "request");
    const socket = await openPartialHttpRequest(
      fixture.origin,
      [
        "PUT /clock HTTP/1.1",
        `Host: ${new URL(fixture.origin).host}`,
        `Authorization: Bearer ${fixture.token}`,
        "Content-Type: application/json",
        "Content-Length: 100",
        "Connection: keep-alive",
        "",
        '{"now":"',
      ].join("\r\n"),
    );
    await requestStarted;

    await promiseWithin(fixture.server.close(), 1_000, "control listener did not drain");
    await promiseWithin(waitForSocketClosure(socket, 1_000), 1_100, "partial socket remained open");

    assert.equal(socket.destroyed, true);
  });

  test("waits for an accepted sweep after force-closing its client", async () => {
    let releaseSweep!: () => void;
    let markSweepStarted!: () => void;
    const sweepStarted = new Promise<void>((resolve) => {
      markSweepStarted = resolve;
    });
    const fixture = await startControlFixture({
      listenerDrainTimeoutMilliseconds: 10,
      sweep: async () => {
        markSweepStarted();
        await new Promise<void>((resolve) => {
          releaseSweep = resolve;
        });
      },
    });
    const responsePromise = controlFetch(fixture.origin, "/sweep", fixture.token, {
      method: "POST",
      body: "{}",
    }).catch(() => undefined);
    await sweepStarted;

    let closeSettled = false;
    const closePromise = fixture.server.close().then(() => {
      closeSettled = true;
    });
    await promiseWithin(
      responsePromise,
      1_000,
      "accepted sweep client was not force-closed after the drain period",
    );
    assert.equal(closeSettled, false);

    releaseSweep();
    await closePromise;
  });
});

describe("retention QA harness process shutdown", () => {
  test("refuses an existing APP_DATA_DIR before creating listeners or temporary data", async () => {
    const childTemporaryNamespace = await mkdtemp(
      path.join(tmpdir(), "retention-qa-child-temp-"),
    );
    testTemporaryDirectories.push(childTemporaryNamespace);
    const existingDataDirectory = path.join(
      childTemporaryNamespace,
      "existing-data",
    );
    await mkdir(existingDataDirectory);
    const sentinelPath = path.join(existingDataDirectory, "sentinel.txt");
    const sentinelContents = "existing production-like data\n";
    await writeFile(sentinelPath, sentinelContents);
    const namespaceEntriesBefore = await readdir(childTemporaryNamespace);
    const child = spawnNodeScript("scripts/retention-qa-harness.ts", {
      appDataDirectory: existingDataDirectory,
      temporaryDirectory: childTemporaryNamespace,
    });
    const stdoutPromise = child.stdout === null
      ? Promise.resolve("")
      : readStream(child.stdout);
    const stderrPromise = child.stderr === null
      ? Promise.resolve("")
      : readStream(child.stderr);

    const exit = await childExitWithin(child, 3_000);
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);

    assert.notEqual(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.equal(await readFile(sentinelPath, "utf8"), sentinelContents);
    assert.deepEqual(await readdir(existingDataDirectory), ["sentinel.txt"]);
    assert.doesNotMatch(stdout, /Retention QA ready file:/u);
    assert.match(stderr, /refuses APP_DATA_DIR overrides/u);
    assert.deepEqual(
      await readdir(childTemporaryNamespace),
      namespaceEntriesBefore,
    );
    await rm(childTemporaryNamespace, { recursive: true });
    testTemporaryDirectories.splice(
      testTemporaryDirectories.indexOf(childTemporaryNamespace),
      1,
    );
  });

  test("latches repeated signals during blocked startup and removes its temp data", async () => {
    const child = spawnNodeScript(
      "scripts/test/fixtures/retention-qa-blocked-startup.ts",
      { pipeStdin: true },
    );
    const blocked = await readChildJsonLine<{
      event: "blocked";
      runDirectory: string;
      managementOrigin: string;
      artifactOrigin: string;
    }>(child, "blocked");
    assert.deepEqual(
      (await readdir(blocked.runDirectory)).filter((entry) =>
        entry === "ready.json" || entry.endsWith(".pending"),
      ),
      [],
    );

    assert.equal(child.kill("SIGTERM"), true);
    await readChildJsonLine(child, "shutdown-started");
    assert.equal(child.kill("SIGINT"), true);
    assert.ok(child.stdin !== null);
    child.stdin.end("release\n");
    const exit = await childExitWithin(child, 3_000);

    assert.deepEqual(exit, { code: 0, signal: null });
    await assert.rejects(stat(blocked.runDirectory), { code: "ENOENT" });
    await assertOriginsClosed([blocked.managementOrigin, blocked.artifactOrigin]);
  });

  test("does not suppress a generic same-message startup failure after shutdown", async () => {
    const child = spawnNodeScript(
      "scripts/test/fixtures/retention-qa-blocked-startup.ts",
      { arguments: ["generic"], pipeStdin: true },
    );
    assert.ok(child.stderr !== null);
    const stderrPromise = readStream(child.stderr);
    const blocked = await readChildJsonLine<{
      event: "blocked";
      runDirectory: string;
      managementOrigin: string;
      artifactOrigin: string;
    }>(child, "blocked");

    assert.equal(child.kill("SIGTERM"), true);
    await readChildJsonLine(child, "shutdown-started");
    assert.ok(child.stdin !== null);
    child.stdin.end("release\n");
    const exit = await childExitWithin(child, 3_000);
    const stderr = await stderrPromise;

    assert.deepEqual(exit, { code: 1, signal: null });
    assert.match(stderr, /Error: Application was closed during startup/u);
    assert.doesNotMatch(stderr, /RetentionQaStartupCancelledError/u);
    await assert.rejects(stat(blocked.runDirectory), { code: "ENOENT" });
    await assertOriginsClosed([
      blocked.managementOrigin,
      blocked.artifactOrigin,
    ]);
  });

  test("closes a delayed control listener when signal cancellation wins", async () => {
    const child = spawnNodeScript(
      "scripts/test/fixtures/retention-qa-delayed-control-listen.ts",
      { arguments: ["cancel"] },
    );
    const delayed = await readChildJsonLine<{
      event: "control-listen-delayed";
      runDirectory: string;
      controlOrigin: string;
      managementOrigin: string;
      artifactOrigin: string;
    }>(child, "control-listen-delayed");

    assert.equal(child.kill("SIGTERM"), true);
    const exit = await childExitWithin(child, 3_000);

    assert.deepEqual(exit, { code: 0, signal: null });
    await assert.rejects(stat(delayed.runDirectory), { code: "ENOENT" });
    await assertOriginsClosed([
      delayed.controlOrigin,
      delayed.managementOrigin,
      delayed.artifactOrigin,
    ]);
  });

  test("reports an independent startup failure that follows a shutdown signal", async () => {
    const child = spawnNodeScript(
      "scripts/test/fixtures/retention-qa-delayed-control-listen.ts",
      { arguments: ["fail"] },
    );
    assert.ok(child.stderr !== null);
    const stderrPromise = readStream(child.stderr);
    const delayed = await readChildJsonLine<{
      event: "control-listen-delayed";
      runDirectory: string;
      controlOrigin: string;
      managementOrigin: string;
      artifactOrigin: string;
    }>(child, "control-listen-delayed");

    assert.equal(child.kill("SIGTERM"), true);
    const exit = await childExitWithin(child, 3_000);
    const stderr = await stderrPromise;

    assert.deepEqual(exit, { code: 1, signal: null });
    assert.equal(
      stderr,
      "Retention QA delayed-control fixture failed: simulated independent control startup failure\n",
    );
    await assert.rejects(stat(delayed.runDirectory), { code: "ENOENT" });
    await assertOriginsClosed([
      delayed.controlOrigin,
      delayed.managementOrigin,
      delayed.artifactOrigin,
    ]);
  });

  test("bounds shutdown with partial control, Management, and Artifact requests", async () => {
    const child = spawnNodeScript("scripts/retention-qa-harness.ts");
    const readyFilePath = await readReadyFilePath(child);
    const readyState = JSON.parse(
      await readFile(readyFilePath, "utf8"),
    ) as RetentionQaReadyState;
    const rawRequests = await Promise.all([
      openPartialHttpRequest(
        readyState.controlOrigin,
        partialRequestForControl(readyState),
      ),
      openPartialHttpRequest(
        readyState.managementOrigin,
        partialMultipartManagementRequest(readyState.managementOrigin),
      ),
      openPartialHttpRequest(
        readyState.artifactOrigin,
        partialArtifactRequest(readyState.artifactOrigin),
      ),
    ]);

    assert.equal(child.kill("SIGTERM"), true);
    const exit = await childExitWithin(child, 4_000);
    await Promise.all(rawRequests.map(async (socket) => {
      await waitForSocketClosure(socket, 1_000);
    }));

    assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(rawRequests.every((socket) => socket.destroyed), true);
    await assert.rejects(stat(path.dirname(readyFilePath)), { code: "ENOENT" });
    await assertOriginsClosed([
      readyState.controlOrigin,
      readyState.managementOrigin,
      readyState.artifactOrigin,
    ]);
  });
});

async function createTrackedDirectory(runId: string): Promise<OwnedRetentionQaRunDirectory> {
  const directory = await createOwnedRetentionQaRunDirectory(runId);
  ownedDirectories.push(directory);
  return directory;
}

async function createProductApplicationFixture(): Promise<Application> {
  const root = await mkdtemp(path.join(tmpdir(), "retention-qa-adapter-"));
  testTemporaryDirectories.push(root);
  const webDistributionDirectory = path.join(root, "web-dist");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html><p>retention QA adapter fixture</p>",
  );
  const loadedConfig = loadConfig(
    {
      NODE_ENV: "production",
      APP_DATA_DIR: path.join(root, "data"),
    },
    workspaceDirectory,
  );

  return await createProductApplication(
    {
      ...loadedConfig,
      managementHost: "127.0.0.1",
      managementPort: 0,
      artifactHost: "127.0.0.1",
      artifactPort: 0,
    },
    {
      migrationsDirectory: path.join(workspaceDirectory, "migrations"),
      webDistributionDirectory,
    },
  );
}

function readyStateFor(directory: OwnedRetentionQaRunDirectory): RetentionQaReadyState {
  const dataDirectory = path.join(directory.path, "data");
  return {
    schemaVersion: 1,
    runId: directory.runId,
    pid: process.pid,
    startedAt: INITIAL_TIME,
    clockNow: INITIAL_TIME,
    managementOrigin: "http://127.0.0.1:12345",
    artifactOrigin: "http://127.0.0.1:12346",
    artifactPublicBaseUrl: "http://artifact.retention-qa.invalid",
    controlOrigin: "http://127.0.0.1:12347",
    controlToken: generateControlToken(),
    dataDirectory,
    databasePath: path.join(dataDirectory, "db", "app.sqlite"),
    artifactsDirectory: path.join(dataDirectory, "artifacts"),
  };
}

async function startControlFixture(options: {
  token?: string;
  initialTime?: string;
  clock?: QaMutableClock;
  sweep?: () => Promise<void>;
  listenerDrainTimeoutMilliseconds?: number;
} = {}): Promise<{
  token: string;
  clock: QaMutableClock;
  origin: string;
  server: RetentionQaControlServer;
}> {
  const token = options.token ?? generateControlToken();
  const clock = options.clock ?? new MonotonicQaClock(options.initialTime ?? INITIAL_TIME);
  const server = createRetentionQaControlServer({
    clock,
    controlToken: token,
    sweep: options.sweep ?? (async () => undefined),
    logger: { error() {} },
    ...(options.listenerDrainTimeoutMilliseconds === undefined
      ? {}
      : {
          listenerDrainTimeoutMilliseconds: options.listenerDrainTimeoutMilliseconds,
        }),
  });
  openServers.push(server);
  const origin = await server.listen();
  const nativeAddress = server.server.address();
  assert.ok(nativeAddress !== null && typeof nativeAddress !== "string");
  assert.equal(nativeAddress.address, "127.0.0.1");
  assert.equal(nativeAddress.family, "IPv4");
  return { token, clock, origin, server };
}

function countingClock(
  initialTime: string,
  onMutation: () => void,
): QaMutableClock {
  const clock = new MonotonicQaClock(initialTime);
  return {
    now: () => clock.now(),
    setNow(timestamp) {
      onMutation();
      return clock.setNow(timestamp);
    },
  };
}

async function assertControlError(
  response: Response,
  expectedStatus: number,
  expectedCode: string,
  expectedMessage: string,
  context?: string,
): Promise<void> {
  assert.equal(response.status, expectedStatus, context);
  assert.deepEqual(await response.json(), {
    error: {
      code: expectedCode,
      message: expectedMessage,
    },
  }, context);
}

async function promiseWithin<T>(
  promise: Promise<T>,
  timeoutMilliseconds: number,
  timeoutMessage: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMilliseconds);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

async function controlFetch(
  origin: string,
  route: string,
  token: string,
  init: { method?: string; body?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return await fetch(`${origin}${route}`, {
    ...init,
    headers,
  });
}

async function listTypeScriptProductFiles(directory: string): Promise<string[]> {
  return await listFiles(directory, (filePath) =>
    filePath.endsWith(".ts") && !filePath.endsWith(".test.ts"),
  );
}

async function listJavaScriptFiles(directory: string): Promise<string[]> {
  return await listFiles(directory, (filePath) => filePath.endsWith(".js"));
}

async function listFiles(
  directory: string,
  include: (filePath: string) => boolean,
): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter(include);
}

function createHarnessApplicationFixture(options: {
  cleanupError?: Error;
  reportedManagementHost?: string;
} = {}): {
  application: RetentionQaHarnessApplication;
  closeCount(): number;
  origins(): string[];
  addresses(): AddressInfo[];
} {
  const managementServer = createServer((_request, response) => response.end("management"));
  const artifactServer = createServer((_request, response) => response.end("artifact"));
  let closeCount = 0;
  let managementOrigin: string | undefined;
  let artifactOrigin: string | undefined;
  const nativeAddresses: AddressInfo[] = [];

  return {
    application: {
      async start() {
        await listenOnLoopback(managementServer);
        nativeAddresses.push(nativeServerAddress(managementServer));
        managementOrigin = serverOrigin(managementServer);
        await listenOnLoopback(artifactServer);
        nativeAddresses.push(nativeServerAddress(artifactServer));
        artifactOrigin = serverOrigin(artifactServer);
      },
      async close() {
        closeCount += 1;
        await Promise.all([
          closeNativeServer(managementServer),
          closeNativeServer(artifactServer),
        ]);
        if (options.cleanupError !== undefined) {
          throw options.cleanupError;
        }
      },
      async sweep() {},
      managementAddress: () => {
        const address = managementServer.address();
        if (
          options.reportedManagementHost === undefined ||
          address === null ||
          typeof address === "string"
        ) {
          return address;
        }
        return { ...address, address: options.reportedManagementHost };
      },
      artifactAddress: () => artifactServer.address(),
      hasOpenListeners: () => managementServer.listening || artifactServer.listening,
      forceCloseConnections() {
        managementServer.closeAllConnections();
        artifactServer.closeAllConnections();
      },
    },
    closeCount: () => closeCount,
    addresses: () => nativeAddresses,
    origins: () => {
      assert.ok(managementOrigin !== undefined);
      assert.ok(artifactOrigin !== undefined);
      return [managementOrigin, artifactOrigin];
    },
  };
}

function createSignalLifecycleApplicationFixture(options: {
  startupError?: Error;
  cleanupError?: Error;
}): {
  application: RetentionQaHarnessApplication;
  startupReached: ReturnType<typeof deferred<void>>;
  closeCount(): number;
} {
  const startupReached = deferred<void>();
  const releaseStartup = deferred<void>();
  let closeCount = 0;
  return {
    application: {
      async start() {
        startupReached.resolve();
        await releaseStartup.promise;
        if (options.startupError !== undefined) {
          throw options.startupError;
        }
      },
      async close() {
        closeCount += 1;
        releaseStartup.resolve();
        if (options.cleanupError !== undefined) {
          throw options.cleanupError;
        }
      },
      async sweep() {},
      managementAddress: () => null,
      artifactAddress: () => null,
      hasOpenListeners: () => false,
      forceCloseConnections() {},
    },
    startupReached,
    closeCount: () => closeCount,
  };
}

async function runSignalLifecycleHarness(
  fixture: ReturnType<typeof createSignalLifecycleApplicationFixture>,
): Promise<unknown> {
  const defaultDependencies = createDefaultRetentionQaHarnessDependencies();
  return await runRetentionQaHarness({
    ...defaultDependencies,
    async createApplication({ config }) {
      const runDirectory = path.dirname(config.dataDirectory);
      testTemporaryDirectories.push(runDirectory);
      return fixture.application;
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
}

function assertDepthFirstErrorLeafIdentities(
  errorTree: unknown,
  expectedLeaves: readonly unknown[],
): void {
  const actualLeaves = depthFirstErrorLeaves(errorTree);
  assert.equal(actualLeaves.length, expectedLeaves.length);
  for (const [index, expectedLeaf] of expectedLeaves.entries()) {
    assert.equal(actualLeaves[index], expectedLeaf);
  }
}

function depthFirstErrorLeaves(errorTree: unknown): unknown[] {
  if (!(errorTree instanceof AggregateError)) {
    return [errorTree];
  }
  return errorTree.errors.flatMap((nestedError) =>
    depthFirstErrorLeaves(nestedError),
  );
}

function createHarnessControlFixture(options: {
  failAfterListen: boolean;
  listenError?: Error;
}): {
  controlServer: RetentionQaControlServer;
  closeCount(): number;
  origin(): string;
  address(): AddressInfo;
} {
  const server = createServer((_request, response) => response.end("control"));
  let closeCount = 0;
  let origin: string | undefined;
  let nativeAddress: AddressInfo | undefined;

  return {
    controlServer: {
      server,
      async listen() {
        await listenOnLoopback(server);
        nativeAddress = nativeServerAddress(server);
        origin = serverOrigin(server);
        if (options.failAfterListen) {
          throw options.listenError ?? new Error("simulated control startup failure");
        }
        return origin;
      },
      async close() {
        closeCount += 1;
        await closeNativeServer(server);
      },
    },
    closeCount: () => closeCount,
    address: () => {
      assert.ok(nativeAddress !== undefined);
      return nativeAddress;
    },
    origin: () => {
      assert.ok(origin !== undefined);
      return origin;
    },
  };
}

async function listenOnLoopback(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function closeNativeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function serverOrigin(server: Server): string {
  const address = nativeServerAddress(server);
  return `http://127.0.0.1:${address.port}`;
}

function nativeServerAddress(server: Server): AddressInfo {
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address;
}

function assertNativeLoopbackAddresses(
  addresses: AddressInfo[],
): void {
  assert.equal(addresses.length, 3);
  for (const address of addresses) {
    assert.equal(address.address, "127.0.0.1");
    assert.equal(address.family, "IPv4");
  }
}

async function assertOriginsClosed(origins: string[]): Promise<void> {
  for (const origin of origins) {
    await assert.rejects(fetch(origin));
  }
}

function spawnNodeScript(
  scriptPath: string,
  options: {
    appDataDirectory?: string;
    arguments?: string[];
    pipeStdin?: boolean;
    temporaryDirectory?: string;
  } = {},
): ChildProcess {
  const environment = { ...process.env };
  delete environment.APP_DATA_DIR;
  if (options.appDataDirectory !== undefined) {
    environment.APP_DATA_DIR = options.appDataDirectory;
  }
  if (options.temporaryDirectory !== undefined) {
    environment.TMPDIR = options.temporaryDirectory;
    environment.TMP = options.temporaryDirectory;
    environment.TEMP = options.temporaryDirectory;
  }
  return spawn(
    process.execPath,
    ["--experimental-strip-types", scriptPath, ...(options.arguments ?? [])],
    {
      cwd: workspaceDirectory,
      env: environment,
      stdio: [options.pipeStdin === true ? "pipe" : "ignore", "pipe", "pipe"],
    },
  );
}

async function readChildJsonLine<T extends { event: string }>(
  child: ChildProcess,
  expectedEvent: T["event"],
): Promise<T> {
  const message = JSON.parse(await readChildLine(child)) as T;
  assert.equal(message.event, expectedEvent);
  return message;
}

async function readReadyFilePath(child: ChildProcess): Promise<string> {
  const prefix = "Retention QA ready file: ";
  while (true) {
    const line = await readChildLine(child);
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length);
    }
  }
}

const childLineBuffers = new WeakMap<ChildProcess, string>();

async function readChildLine(child: ChildProcess): Promise<string> {
  assert.ok(child.stdout !== null);
  let buffer = childLineBuffers.get(child) ?? "";
  while (true) {
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      childLineBuffers.set(child, buffer.slice(newlineIndex + 1));
      return line;
    }
    const chunk = child.stdout.read() as Buffer | null;
    if (chunk !== null) {
      buffer += chunk.toString();
      continue;
    }
    const outcome = await Promise.race([
      once(child.stdout, "readable").then(() => "readable" as const),
      once(child, "exit").then(() => "exit" as const),
    ]);
    if (outcome === "exit") {
      const stderr = child.stderr === null ? "" : await readStream(child.stderr);
      throw new Error(`Child exited before emitting a complete line: ${stderr}`);
    }
  }
}

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  let contents = "";
  for await (const chunk of stream) {
    contents += chunk.toString();
  }
  return contents;
}

async function childExitWithin(
  child: ChildProcess,
  timeoutMilliseconds: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Child did not exit within ${timeoutMilliseconds}ms`));
    }, timeoutMilliseconds);
  });
  try {
    const [code, signal] = await Promise.race([once(child, "exit"), timeout]);
    return {
      code: code as number | null,
      signal: signal as NodeJS.Signals | null,
    };
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

async function openPartialHttpRequest(origin: string, request: string): Promise<Socket> {
  const url = new URL(origin);
  const socket = createConnection({
    host: url.hostname,
    port: Number(url.port),
  });
  await once(socket, "connect");
  socket.resume();
  socket.write(request);
  return socket;
}

async function readRawHttpResponse(origin: string, request: string): Promise<string> {
  const url = new URL(origin);
  const socket = createConnection({
    host: url.hostname,
    port: Number(url.port),
  });
  let response = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    response += chunk;
  });
  await once(socket, "connect");
  socket.write(request);
  await promiseWithin(
    once(socket, "close").then(() => undefined),
    1_000,
    "raw HTTP request did not receive an immediate response",
  );
  return response;
}

function responseFromRawHttp(rawResponse: string): Response {
  const separatorIndex = rawResponse.indexOf("\r\n\r\n");
  assert.notEqual(separatorIndex, -1);
  const headerLines = rawResponse.slice(0, separatorIndex).split("\r\n");
  const statusMatch = /^HTTP\/1\.1 (\d{3}) /u.exec(headerLines[0] ?? "");
  assert.ok(statusMatch?.[1] !== undefined);
  const headers = new Headers();
  for (const headerLine of headerLines.slice(1)) {
    const delimiterIndex = headerLine.indexOf(":");
    assert.notEqual(delimiterIndex, -1);
    headers.append(
      headerLine.slice(0, delimiterIndex),
      headerLine.slice(delimiterIndex + 1).trim(),
    );
  }
  return new Response(rawResponse.slice(separatorIndex + 4), {
    status: Number(statusMatch[1]),
    headers,
  });
}

async function waitForSocketClosure(
  socket: Socket,
  timeoutMilliseconds: number,
): Promise<void> {
  if (socket.destroyed) {
    return;
  }
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Socket did not close within ${timeoutMilliseconds}ms`));
    }, timeoutMilliseconds);
  });
  try {
    await Promise.race([once(socket, "close"), timeout]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

function partialRequestForControl(readyState: RetentionQaReadyState): string {
  return [
    "PUT /clock HTTP/1.1",
    `Host: ${new URL(readyState.controlOrigin).host}`,
    `Authorization: Bearer ${readyState.controlToken}`,
    "Content-Type: application/json",
    "Content-Length: 100",
    "Connection: keep-alive",
    "",
    '{"now":"',
  ].join("\r\n");
}

function partialMultipartManagementRequest(origin: string): string {
  return [
    "POST /api/sites HTTP/1.1",
    `Host: ${new URL(origin).host}`,
    "Content-Type: multipart/form-data; boundary=retention-qa-partial",
    "Content-Length: 1000",
    "Connection: keep-alive",
    "",
    "--retention-qa-partial\r\n",
  ].join("\r\n");
}

function partialArtifactRequest(origin: string): string {
  return [
    "GET /s/incomplete-artifact/ HTTP/1.1",
    `Host: ${new URL(origin).host}`,
    "Content-Length: 1000",
    "Connection: keep-alive",
    "",
    "partial",
  ].join("\r\n");
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}
