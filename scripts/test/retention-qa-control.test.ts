import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createConnection, type Socket } from "node:net";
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
  type RetentionQaControlServer,
  type RetentionQaReadyState,
} from "../lib/retention-qa-control.ts";
import {
  createDefaultRetentionQaHarnessDependencies,
  runRetentionQaHarness,
  type RetentionQaHarnessApplication,
} from "../retention-qa-harness.ts";

const INITIAL_TIME = "2026-08-18T01:02:03.004Z";
const FORWARD_TIME = "2026-08-19T01:02:03.004Z";
const workspaceDirectory = fileURLToPath(new URL("../../", import.meta.url));

const openServers: RetentionQaControlServer[] = [];
const ownedDirectories: OwnedRetentionQaRunDirectory[] = [];

afterEach(async () => {
  await Promise.allSettled(openServers.splice(0).map(async (server) => await server.close()));
  await Promise.allSettled(
    ownedDirectories.splice(0).map(async (directory) => {
      await rm(directory.path, { recursive: true, force: true });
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
  test("closes started application and control listeners when control startup fails", async () => {
    const applicationFixture = createHarnessApplicationFixture();
    const controlFixture = createHarnessControlFixture({ failAfterListen: true });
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
      /simulated control startup failure/u,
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
    await assertOriginsClosed([
      ...applicationFixture.origins(),
      controlFixture.origin(),
    ]);
    assert.ok(runDirectoryPath !== undefined);
    await assert.rejects(stat(runDirectoryPath), { code: "ENOENT" });
  });
});

describe("retention QA control listener", () => {
  test("requires the current bearer token before reading or changing state", async () => {
    const token = generateControlToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
    const fixture = await startControlFixture({ token });

    const missing = await fetch(`${fixture.origin}/clock`);
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("cache-control"), "no-store");

    const wrong = await controlFetch(fixture.origin, "/clock", "wrong-token");
    assert.equal(wrong.status, 401);
    assert.equal(fixture.clock.now().toISOString(), INITIAL_TIME);

    assert.equal(
      hasValidControlAuthorization(
        {
          headers: { authorization: `Bearer ${token}` },
          rawHeaders: [
            "Authorization",
            `Bearer ${token}`,
            "Authorization",
            `Bearer ${token}`,
          ],
        },
        token,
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
      assert.equal(response.status, request.expectedStatus ?? 400, request.body.slice(0, 80));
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
    assert.equal(wrongMediaType.status, 400);
    assert.equal(fixture.clock.now().toISOString(), FORWARD_TIME);
  });

  test("runs a real injected sweep only for an exact empty object", async () => {
    let sweepCount = 0;
    const fixture = await startControlFixture({
      sweep: async () => {
        sweepCount += 1;
      },
    });

    const invalid = await controlFetch(fixture.origin, "/sweep", fixture.token, {
      method: "POST",
      body: JSON.stringify({ unexpected: true }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(sweepCount, 0);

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
    assert.equal(busyResponse.status, 409);
    assert.equal((await busyResponse.json() as { error: { code: string } }).error.code, "CONTROL_BUSY");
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
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: { code: "SWEEP_FAILED", message: "Retention sweep failed" },
    });
    assert.equal((await controlFetch(fixture.origin, "/clock", fixture.token)).status, 200);
  });

  test("returns 404 for unregistered methods and paths", async () => {
    const fixture = await startControlFixture();
    const response = await controlFetch(fixture.origin, "/clock?query=true", fixture.token);
    assert.equal(response.status, 404);
  });

  test("force-closes a partial request within the drain period", async () => {
    const fixture = await startControlFixture();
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

    const closeStartedAt = Date.now();
    await fixture.server.close();
    await waitForSocketClosure(socket, 1_000);

    assert.ok(Date.now() - closeStartedAt < 2_000);
    assert.equal(socket.destroyed, true);
  });

  test("waits for an accepted sweep after force-closing its client", async () => {
    let releaseSweep!: () => void;
    let markSweepStarted!: () => void;
    const sweepStarted = new Promise<void>((resolve) => {
      markSweepStarted = resolve;
    });
    const fixture = await startControlFixture({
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
    await new Promise<void>((resolve) => setTimeout(resolve, 700));
    assert.equal(closeSettled, false);

    releaseSweep();
    await closePromise;
    await responsePromise;
  });
});

describe("retention QA harness process shutdown", () => {
  test("latches repeated signals during blocked startup and removes its temp data", async () => {
    const child = spawnNodeScript("scripts/test/fixtures/retention-qa-blocked-startup.ts");
    const blocked = await readChildJsonLine<{
      event: "blocked";
      runDirectory: string;
      managementOrigin: string;
      artifactOrigin: string;
    }>(child, "blocked");

    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGINT"), 20).unref();
    const exit = await childExitWithin(child, 3_000);

    assert.deepEqual(exit, { code: 0, signal: null });
    await assert.rejects(stat(blocked.runDirectory), { code: "ENOENT" });
    await assertOriginsClosed([blocked.managementOrigin, blocked.artifactOrigin]);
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

    const shutdownStartedAt = Date.now();
    child.kill("SIGTERM");
    const exit = await childExitWithin(child, 4_000);
    await Promise.all(rawRequests.map(async (socket) => {
      await waitForSocketClosure(socket, 1_000);
    }));

    assert.deepEqual(exit, { code: 0, signal: null });
    assert.ok(Date.now() - shutdownStartedAt < 3_000);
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
  sweep?: () => Promise<void>;
} = {}): Promise<{
  token: string;
  clock: MonotonicQaClock;
  origin: string;
  server: RetentionQaControlServer;
}> {
  const token = options.token ?? generateControlToken();
  const clock = new MonotonicQaClock(options.initialTime ?? INITIAL_TIME);
  const server = createRetentionQaControlServer({
    clock,
    controlToken: token,
    sweep: options.sweep ?? (async () => undefined),
    logger: { error() {} },
  });
  openServers.push(server);
  const origin = await server.listen();
  return { token, clock, origin, server };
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

function createHarnessApplicationFixture(): {
  application: RetentionQaHarnessApplication;
  closeCount(): number;
  origins(): string[];
} {
  const managementServer = createServer((_request, response) => response.end("management"));
  const artifactServer = createServer((_request, response) => response.end("artifact"));
  let closeCount = 0;
  let managementOrigin: string | undefined;
  let artifactOrigin: string | undefined;

  return {
    application: {
      async start() {
        await listenOnLoopback(managementServer);
        managementOrigin = serverOrigin(managementServer);
        await listenOnLoopback(artifactServer);
        artifactOrigin = serverOrigin(artifactServer);
      },
      async close() {
        closeCount += 1;
        await Promise.all([
          closeNativeServer(managementServer),
          closeNativeServer(artifactServer),
        ]);
      },
      async sweep() {},
      managementAddress: () => managementServer.address(),
      artifactAddress: () => artifactServer.address(),
      hasOpenListeners: () => managementServer.listening || artifactServer.listening,
      forceCloseConnections() {
        managementServer.closeAllConnections();
        artifactServer.closeAllConnections();
      },
    },
    closeCount: () => closeCount,
    origins: () => {
      assert.ok(managementOrigin !== undefined);
      assert.ok(artifactOrigin !== undefined);
      return [managementOrigin, artifactOrigin];
    },
  };
}

function createHarnessControlFixture(options: { failAfterListen: boolean }): {
  controlServer: RetentionQaControlServer;
  closeCount(): number;
  origin(): string;
} {
  const server = createServer((_request, response) => response.end("control"));
  let closeCount = 0;
  let origin: string | undefined;

  return {
    controlServer: {
      server,
      async listen() {
        await listenOnLoopback(server);
        origin = serverOrigin(server);
        if (options.failAfterListen) {
          throw new Error("simulated control startup failure");
        }
        return origin;
      },
      async close() {
        closeCount += 1;
        await closeNativeServer(server);
      },
    },
    closeCount: () => closeCount,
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
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function assertOriginsClosed(origins: string[]): Promise<void> {
  for (const origin of origins) {
    await assert.rejects(fetch(origin));
  }
}

function spawnNodeScript(scriptPath: string): ChildProcess {
  const environment = { ...process.env };
  delete environment.APP_DATA_DIR;
  return spawn(
    process.execPath,
    ["--experimental-strip-types", scriptPath],
    {
      cwd: workspaceDirectory,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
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
