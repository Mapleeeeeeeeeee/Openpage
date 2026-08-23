import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createApplication,
  createApplicationResources,
  isCloseDrivenStartupError,
  managementMultipartStagingDirectory,
  type ApplicationPaths,
} from "./app.js";
import {
  ApplicationLifecycleError,
  ApplicationStartupCancelledError,
  ApplicationStartupPhaseError,
} from "./application-lifecycle-error.js";
import type { ProcessSamplerAdapters } from "./observability/process-sampler.js";
import { loadConfig } from "./config.js";
import type { ServiceClock } from "./domain/models.js";
import type { SchedulerTimer } from "./services/retention-scheduler.js";
import type { RetentionSweepResult } from "./services/site-retention-service.js";
import type { OperationalEventInput } from "./observability/structured-logger.js";

const temporaryDirectories: string[] = [];
const migrationsDirectory = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("runtime composition", () => {
  it("classifies database initialization failures without masking the cause", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const emptyMigrations = path.join(
      fixture.paths.webDistributionDirectory,
      "empty-migrations",
    );
    await mkdir(emptyMigrations);

    const error = await createApplicationResources(fixture.config, {
      migrationsDirectory: emptyMigrations,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApplicationStartupPhaseError);
    expect(error).toMatchObject({
      component: "database",
      cause: expect.objectContaining({
        message: expect.stringMatching(/No migrations found/iu),
      }),
    });
  });

  it("observes a malformed Management URL once without logging its raw path", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const lines: string[] = [];
    const application = await createApplication(
      { ...fixture.config, metricsEnabled: true, metricsPort: 0 },
      fixture.paths,
      {
        structuredLogger: {
          write(event) {
            lines.push(JSON.stringify(event));
          },
        },
      },
    );
    try {
      await application.start();
      const address = application.managementServer.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected Management listener address");
      }

      const response = await sendRawRequest(
        address.port,
        "GET /api/sites/%zz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );

      expect(response).toMatch(/^HTTP\/1\.1 400/iu);
      expect(response).toMatch(/x-request-id: [0-9a-f-]{36}/iu);
      const completions = lines
        .map((line) => JSON.parse(line) as OperationalEventInput)
        .filter(
          (event) =>
            event.event === "request.completed" &&
            event.operation === "managementFrontend" &&
            event.statusClass === "4xx",
        );
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({
        level: "info",
        outcome: "rejected",
        errorCode: "INVALID_INPUT",
      });
      expect(lines.join("\n")).not.toContain("%zz");
      expect(
        await application.applicationMetrics?.registry.metrics(),
      ).toContain(
        'page_http_requests_total{plane="management",operation="managementFrontend",method="GET",status_class="4xx",outcome="rejected"} 1',
      );
    } finally {
      await application.close();
    }
  });

  it("does not allocate a registry, sampler, or metrics listener while metrics are disabled", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const application = await createApplication(fixture.config, fixture.paths);
    try {
      expect(application.applicationMetrics).toBeNull();
      expect(application.processSampler).toBeNull();
      expect(application.metricsServer).toBeNull();
    } finally {
      await application.close();
    }
  });

  it("composes the enabled metrics listener with the exact configured host and port", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const metricsPort = await reservePort();
    const application = await createApplication(
      {
        ...fixture.config,
        metricsEnabled: true,
        metricsHost: "127.0.0.1",
        metricsPort,
      },
      fixture.paths,
    );
    try {
      await application.start();
      expect(application.metricsServer).not.toBeNull();
      expect(application.metricsServer?.address()).toMatchObject({
        address: "127.0.0.1",
        family: "IPv4",
        port: metricsPort,
      });
    } finally {
      await application.close();
    }
  });

  it("stages management uploads outside the reconciled data directory", async () => {
    const fixture = await createFixture();
    const stagingDirectory = managementMultipartStagingDirectory();
    const relativePath = path.relative(
      fixture.config.dataDirectory,
      stagingDirectory,
    );

    expect(path.isAbsolute(stagingDirectory)).toBe(true);
    expect(relativePath.startsWith("..") || path.isAbsolute(relativePath)).toBe(
      true,
    );
  });

  it("uses the application data coordinator for publishing mutations", async () => {
    const fixture = await createFixture();
    const application = await createApplication(fixture.config, fixture.paths);
    const coordinatorEntered = deferred<void>();
    const releaseCoordinator = deferred<void>();
    let publishingFinished = false;
    try {
      const heldMutation = application.mutationCoordinator.runExclusive(
        async () => {
          coordinatorEntered.resolve();
          await releaseCoordinator.promise;
        },
      );
      await coordinatorEntered.promise;
      const publishing = application.publishingService
        .createSite({
          name: "Coordinated fixture",
          slug: "coordinated-fixture",
          upload: {
            filename: "index.html",
            stream: Readable.from("<h1>coordinated marker</h1>"),
          },
        })
        .then(() => {
          publishingFinished = true;
        });

      await Promise.resolve();
      expect(publishingFinished).toBe(false);
      releaseCoordinator.resolve();
      await Promise.all([heldMutation, publishing]);
      expect(publishingFinished).toBe(true);
    } finally {
      releaseCoordinator.resolve();
      await application.close();
    }
  });

  it("keeps resource-only consumers timer-free while honoring the configured default retention", async () => {
    const fixture = await createFixture({ defaultSiteRetentionDays: 1 });
    const clock = new MutableClock("2026-08-16T00:00:00.000Z");
    const resources = await createApplicationResources(
      fixture.config,
      fixture.paths,
      { clock },
    );
    try {
      const site = await resources.publishingService.createSite({
        name: "Seed-style fixture",
        slug: "seed-style-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from("<h1>seed marker</h1>"),
        },
      });
      clock.set("2026-08-18T00:00:00.000Z");

      expect(resources.queryService.getSite(site.id)).toMatchObject({
        retention: { mode: "finite", days: 1 },
        lifecycle: { status: "active" },
      });

      await resources.retentionService.sweep();
      expect(resources.queryService.getSite(site.id).lifecycle.status).toBe(
        "expired",
      );
    } finally {
      resources.database.close();
    }
  });

  it("serves health, the production SPA, and artifact content", async () => {
    const fixture = await createFixture();
    const application = await createApplication(fixture.config, fixture.paths);
    try {
      const site = await application.publishingService.createSite({
        name: "Runtime fixture",
        slug: "runtime-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from("<h1>runtime marker</h1>"),
        },
      });

      const health = await application.managementServer.inject({
        method: "GET",
        url: "/health",
      });
      const dashboard = await application.managementServer.inject({
        method: "GET",
        url: "/",
      });
      const detailRoute = await application.managementServer.inject({
        method: "GET",
        url: `/sites/${site.id}`,
      });
      const artifact = await application.artifactServer.inject({
        method: "GET",
        url: "/s/runtime-fixture/",
      });

      expect(health.statusCode).toBe(200);
      expect(dashboard.body).toContain("dashboard marker");
      expect(detailRoute.body).toContain("dashboard marker");
      expect(artifact.body).toContain("runtime marker");
    } finally {
      await application.close();
    }
  });

  it("hides unexpected frontend errors while logging sanitized diagnostics and request IDs", async () => {
    const fixture = await createFixture();
    const events: OperationalEventInput[] = [];
    const application = await createApplication(fixture.config, fixture.paths, {
      structuredLogger: { write: (event) => events.push(event) },
    });
    const sensitivePath = "/private/runtime/frontend-secret.txt";
    const frontendError = new Error(`Could not read ${sensitivePath}`);
    const requestIds: string[] = [];
    application.managementServer.get(
      "/frontend-error-fixture",
      async (request) => {
        requestIds.push(request.id);
        throw frontendError;
      },
    );

    try {
      const responses = await Promise.all([
        application.managementServer.inject({
          method: "GET",
          url: "/frontend-error-fixture",
        }),
        application.managementServer.inject({
          method: "GET",
          url: "/frontend-error-fixture",
        }),
      ]);

      expect(requestIds).toHaveLength(2);
      const firstRequestId = requiredArrayItem(
        requestIds,
        0,
        "first request id",
      );
      const secondRequestId = requiredArrayItem(
        requestIds,
        1,
        "second request id",
      );
      expect(firstRequestId).not.toBe("");
      expect(secondRequestId).not.toBe("");
      expect(secondRequestId).not.toBe(firstRequestId);
      expect(frontendError.message).toBe(`Could not read ${sensitivePath}`);
      for (const response of responses) {
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({ error: "Internal Server Error" });
        expect(response.body).not.toContain(sensitivePath);
        expect(response.body).not.toContain(frontendError.message);
      }
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.requestId)).toEqual([
        firstRequestId,
        secondRequestId,
      ]);
      expect(events.every((event) => event.event === "request.completed")).toBe(
        true,
      );
      expect(events.every((event) => event.error?.frames !== undefined)).toBe(
        true,
      );
      expect(JSON.stringify(events)).not.toContain(sensitivePath);
      expect(JSON.stringify(events)).not.toContain(frontendError.message);
    } finally {
      await application.close();
    }
  });

  it("hides development proxy connection failures", async () => {
    const upstream = createHttpServer((_request, response) => {
      response.socket?.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", resolve);
    });
    const address = upstream.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an active HTTP upstream listener");
    }
    const fixture = await createFixture({
      nodeEnvironment: "development",
      webDevelopmentServerUrl: `http://127.0.0.1:${address.port}`,
    });
    const events: OperationalEventInput[] = [];
    const application = await createApplication(fixture.config, fixture.paths, {
      structuredLogger: { write: (event) => events.push(event) },
    });
    const requestIds: string[] = [];
    const proxyFailures: Array<{ error: Error; requestId: string }> = [];
    application.managementServer.addHook("onRequest", async (request) => {
      requestIds.push(request.id);
    });
    application.managementServer.addHook(
      "onError",
      async (request, _reply, error) => {
        proxyFailures.push({ error, requestId: request.id });
      },
    );

    try {
      const responses = [];
      for (let requestNumber = 0; requestNumber < 2; requestNumber += 1) {
        responses.push(
          await application.managementServer.inject({
            method: "GET",
            url: "/",
          }),
        );
      }

      expect(requestIds).toHaveLength(2);
      expect(proxyFailures).toHaveLength(2);
      const firstRequestId = requiredArrayItem(
        requestIds,
        0,
        "first request id",
      );
      const secondRequestId = requiredArrayItem(
        requestIds,
        1,
        "second request id",
      );
      const firstFailure = requiredArrayItem(
        proxyFailures,
        0,
        "first proxy failure",
      );
      const secondFailure = requiredArrayItem(
        proxyFailures,
        1,
        "second proxy failure",
      );
      expect(firstRequestId).not.toBe("");
      expect(secondRequestId).not.toBe("");
      expect(secondRequestId).not.toBe(firstRequestId);
      expect(firstFailure.requestId).toBe(firstRequestId);
      expect(secondFailure.requestId).toBe(secondRequestId);
      expect(firstFailure.error.message).toBe("Undici Socket Error");
      expect(secondFailure.error.message).toBe("Undici Socket Error");
      expect(Reflect.get(firstFailure.error, "code")).toBe("UND_ERR_SOCKET");
      expect(Reflect.get(secondFailure.error, "code")).toBe("UND_ERR_SOCKET");
      for (const response of responses) {
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({ error: "Internal Server Error" });
        expect(response.body).not.toContain(
          fixture.config.webDevelopmentServerUrl,
        );
        expect(response.body).not.toMatch(
          /UND_ERR_SOCKET|Undici Socket Error/iu,
        );
      }
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.requestId)).toEqual([
        firstRequestId,
        secondRequestId,
      ]);
      expect(events.every((event) => event.outcome === "failed")).toBe(true);
      expect(events.every((event) => event.error?.systemCode === null)).toBe(
        true,
      );
      expect(JSON.stringify(events)).not.toContain("Undici Socket Error");
    } finally {
      await application.close();
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => {
          if (error === undefined) {
            resolve();
            return;
          }
          reject(error);
        });
      });
    }
  });

  it("preserves management API validation, domain, and internal-error contracts", async () => {
    const fixture = await createFixture();
    const application = await createApplication(fixture.config, fixture.paths);
    const missingSiteId = "00000000-0000-4000-8000-000000000000";

    try {
      const validationResponse = await application.managementServer.inject({
        method: "PATCH",
        url: `/api/sites/${missingSiteId}/retention`,
        headers: { "content-type": "application/json" },
        payload: { mode: "finite", days: 0 },
      });
      expect(validationResponse.statusCode).toBe(400);
      expect(validationResponse.json()).toEqual({
        error: {
          code: "INVALID_INPUT",
          message: "Request input is invalid",
          details: {},
        },
      });

      const domainResponse = await application.managementServer.inject({
        method: "GET",
        url: `/api/sites/${missingSiteId}`,
      });
      expect(domainResponse.statusCode).toBe(404);
      expect(domainResponse.json()).toEqual({
        error: {
          code: "SITE_NOT_FOUND",
          message: `Site '${missingSiteId}' was not found`,
          details: { siteId: missingSiteId },
        },
      });

      const sensitivePath = "/private/runtime/database-secret.sqlite";
      application.queryService.listSites = () => {
        throw new Error(`Could not read ${sensitivePath}`);
      };
      const internalResponse = await application.managementServer.inject({
        method: "GET",
        url: "/api/sites",
      });
      expect(internalResponse.statusCode).toBe(500);
      expect(internalResponse.json()).toEqual({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
          details: {},
        },
      });
      expect(internalResponse.body).not.toContain(sensitivePath);
    } finally {
      await application.close();
    }
  });

  it("expires due sites during startup before either listener accepts requests", async () => {
    const fixture = await createFixture({
      defaultSiteRetentionDays: 1,
      useEphemeralPorts: true,
    });
    const clock = new MutableClock("2026-08-16T00:00:00.000Z");
    const timer = new ManualSchedulerTimer();
    const application = await createApplication(fixture.config, fixture.paths, {
      clock,
      retentionTimer: timer,
    });
    try {
      const site = await application.publishingService.createSite({
        name: "Startup expiry fixture",
        slug: "startup-expiry-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from("<h1>must not be served</h1>"),
        },
      });
      clock.set("2026-08-17T00:00:00.000Z");

      await application.start();

      expect(application.queryService.getSite(site.id).lifecycle.status).toBe(
        "expired",
      );
      const response = await fetch(
        `${artifactListenerOrigin(application.artifactServer)}/s/startup-expiry-fixture/`,
        { headers: { connection: "close" } },
      );
      expect(response.status).toBe(404);
      expect(timer.activeIntervals).toBe(1);
      expect(timer.lastIntervalMilliseconds).toBe(60_000);
    } finally {
      await application.close();
    }
  });

  it("drives expiry and permanent purge through periodic scheduler ticks in the real application", async () => {
    const fixture = await createFixture({
      defaultSiteRetentionDays: 1,
      useEphemeralPorts: true,
    });
    const clock = new MutableClock("2026-08-16T00:00:00.000Z");
    const expiryTimer = new ManualSchedulerTimer();
    const application = await createApplication(fixture.config, fixture.paths, {
      clock,
      retentionTimer: expiryTimer,
    });
    const site = await application.publishingService.createSite({
      name: "Periodic lifecycle fixture",
      slug: "periodic-lifecycle-fixture",
      upload: {
        filename: "index.html",
        stream: Readable.from("<h1>retained during grace</h1>"),
      },
    });
    const artifactDirectory = path.join(
      fixture.config.dataDirectory,
      "artifacts",
      site.id,
    );

    try {
      await application.start();
      clock.set("2026-08-17T00:00:00.000Z");
      expiryTimer.fire();
      await application.retentionScheduler.stop();

      const expiredDetail = await application.managementServer.inject({
        method: "GET",
        url: `/api/sites/${site.id}`,
      });
      expect(expiredDetail.statusCode).toBe(200);
      expect(expiredDetail.json()).toMatchObject({
        id: site.id,
        retention: { mode: "finite", days: 1 },
        lifecycle: {
          status: "expired",
          lastActivityAt: "2026-08-16T00:00:00.000Z",
          expiredAt: "2026-08-17T00:00:00.000Z",
          purgeAfter: "2026-08-20T00:00:00.000Z",
        },
      });
      const expiredArtifact = await application.artifactServer.inject({
        method: "GET",
        url: "/s/periodic-lifecycle-fixture/",
      });
      expect(expiredArtifact.statusCode).toBe(404);
      expect(expiredArtifact.body).toBe("");
      expect((await stat(artifactDirectory)).isDirectory()).toBe(true);
      expect(
        await readFile(
          path.join(artifactDirectory, site.activeDeploymentId, "index.html"),
          "utf8",
        ),
      ).toBe("<h1>retained during grace</h1>");
    } finally {
      await application.close();
    }

    const purgeTimer = new ManualSchedulerTimer();
    const restartedApplication = await createApplication(
      fixture.config,
      fixture.paths,
      { clock, retentionTimer: purgeTimer },
    );
    try {
      await restartedApplication.start();
      expect(
        restartedApplication.queryService.getSite(site.id).lifecycle.status,
      ).toBe("expired");

      clock.set("2026-08-20T00:00:00.000Z");
      purgeTimer.fire();
      await restartedApplication.retentionScheduler.stop();

      const purgedDetail = await restartedApplication.managementServer.inject({
        method: "GET",
        url: `/api/sites/${site.id}`,
      });
      expect(purgedDetail.statusCode).toBe(404);
      expect(
        restartedApplication.repository.findDetailById(site.id),
      ).toBeNull();
      expect(
        restartedApplication.database
          .prepare("SELECT COUNT(*) AS count FROM sites WHERE id = ?")
          .get(site.id),
      ).toEqual({ count: 0 });
      expect(
        restartedApplication.database
          .prepare(
            "SELECT COUNT(*) AS count FROM site_retention WHERE site_id = ?",
          )
          .get(site.id),
      ).toEqual({ count: 0 });
      expect(
        restartedApplication.database
          .prepare(
            "SELECT COUNT(*) AS count FROM deployments WHERE site_id = ?",
          )
          .get(site.id),
      ).toEqual({ count: 0 });
      expect(
        restartedApplication.repository.findArtifactCandidateBySlug(
          "periodic-lifecycle-fixture",
        ),
      ).toBeNull();
      const purgedArtifact = await restartedApplication.artifactServer.inject({
        method: "GET",
        url: "/s/periodic-lifecycle-fixture/",
      });
      expect(purgedArtifact.statusCode).toBe(404);
      expect(purgedArtifact.body).toBe("");
      await expect(stat(artifactDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await restartedApplication.close();
    }
  });

  it("fails startup without opening a listener or interval when the initial sweep fails", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const timer = new ManualSchedulerTimer();
    const application = await createApplication(fixture.config, fixture.paths, {
      retentionTimer: timer,
    });
    application.database.exec("DROP TABLE site_retention");

    await expect(application.start()).rejects.toMatchObject({
      component: "retention",
      cause: expect.objectContaining({
        message: expect.stringMatching(/site_retention/iu),
      }),
    });

    expect(application.managementServer.server.listening).toBe(false);
    expect(application.artifactServer.server.listening).toBe(false);
    expect(timer.activeIntervals).toBe(0);
    expect(application.database.open).toBe(false);
    await expect(application.close()).resolves.toBeUndefined();
    await expect(application.close()).resolves.toBeUndefined();
  });

  it.each([
    ["audit cleanup", "audit"],
    ["Artifact listener", "artifact"],
  ] as const)(
    "preserves the typed component and original cause when %s startup fails",
    async (boundary, component) => {
      const fixture = await createFixture({ useEphemeralPorts: true });
      const application = await createApplication(
        fixture.config,
        fixture.paths,
      );
      const failure = new Error(`${boundary} failure marker`);
      if (component === "audit") {
        application.auditCleanupScheduler.start = async () => {
          throw failure;
        };
      } else {
        application.artifactServer.listen = async () => {
          throw failure;
        };
      }

      const error = await application
        .start()
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ApplicationStartupPhaseError);
      expect(error).toMatchObject({ component, cause: failure });
      expect(application.managementServer.server.listening).toBe(false);
      expect(application.artifactServer.server.listening).toBe(false);
      expect(application.database.open).toBe(false);
      await expect(application.close()).resolves.toBeUndefined();
    },
  );

  it("reports close-driven startup cancellation with its exported lifecycle error", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const startupSweepStarted = deferred<void>();
    const releaseStartupSweep = deferred<void>();
    const application = await createApplication(fixture.config, fixture.paths);
    application.retentionService.sweep =
      async (): Promise<RetentionSweepResult> => {
        startupSweepStarted.resolve();
        await releaseStartupSweep.promise;
        return {
          expiredSites: 0,
          purgedSites: 0,
          artifactCleanupFailures: 0,
        };
      };

    const starting = application.start();
    await startupSweepStarted.promise;
    const closing = application.close();
    releaseStartupSweep.resolve();

    await expect(starting).rejects.toBeInstanceOf(
      ApplicationStartupCancelledError,
    );
    await expect(closing).resolves.toBeUndefined();
    expect(application.managementServer.server.listening).toBe(false);
    expect(application.artifactServer.server.listening).toBe(false);
    expect(application.database.open).toBe(false);
  });

  it("cleans up the scheduler, first listener, and database when the second listener fails", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const occupiedListener = createTcpServer();
    await new Promise<void>((resolve, reject) => {
      occupiedListener.once("error", reject);
      occupiedListener.listen(0, "127.0.0.1", resolve);
    });
    const occupiedAddress = occupiedListener.address();
    if (occupiedAddress === null || typeof occupiedAddress === "string") {
      throw new Error("Expected an occupied TCP listener");
    }
    const timer = new ManualSchedulerTimer();
    const application = await createApplication(
      {
        ...fixture.config,
        managementPort: occupiedAddress.port,
      },
      fixture.paths,
      { retentionTimer: timer },
    );
    try {
      await expect(application.start()).rejects.toMatchObject({
        component: "http",
        cause: expect.objectContaining({ code: "EADDRINUSE" }),
      });

      expect(application.managementServer.server.listening).toBe(false);
      expect(application.artifactServer.server.listening).toBe(false);
      expect(timer.activeIntervals).toBe(0);
      expect(application.database.open).toBe(false);
      await expect(application.close()).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => {
        occupiedListener.close((error) => {
          if (error === undefined) {
            resolve();
            return;
          }
          reject(error);
        });
      });
    }
  });

  it("reverses all startup resources when the metrics listener port is occupied", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const occupiedListener = createTcpServer();
    await new Promise<void>((resolve, reject) => {
      occupiedListener.once("error", reject);
      occupiedListener.listen(0, "127.0.0.1", resolve);
    });
    const occupiedAddress = occupiedListener.address();
    if (occupiedAddress === null || typeof occupiedAddress === "string") {
      throw new Error("Expected an occupied metrics listener");
    }
    const timer = new ManualSchedulerTimer();
    const application = await createApplication(
      {
        ...fixture.config,
        metricsEnabled: true,
        metricsPort: occupiedAddress.port,
      },
      fixture.paths,
      { retentionTimer: timer },
    );
    try {
      await expect(application.start()).rejects.toMatchObject({
        component: "metrics",
        cause: expect.objectContaining({ code: "EADDRINUSE" }),
      });
      expect(application.managementServer.server.listening).toBe(false);
      expect(application.artifactServer.server.listening).toBe(false);
      expect(timer.activeIntervals).toBe(0);
      expect(application.database.open).toBe(false);
      await expect(application.close()).resolves.toBeUndefined();
      await expect(application.close()).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => {
        occupiedListener.close((error) =>
          error === undefined ? resolve() : reject(error),
        );
      });
    }
  });

  it("binds metrics before starting the sampler and reverses listeners when sampler start fails", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const metricsPort = await reservePort();
    const samplerFailure = new Error("injected sampler start failure");
    const adapters: ProcessSamplerAdapters = {
      monotonicMicroseconds: () => 0,
      cpuUsage: () => ({ user: 0, system: 0 }),
      memoryUsage: () => ({ rss: 1, heapUsed: 1 }),
      uptime: () => 0,
      timer: { setInterval: () => 1, clearInterval() {} },
      eventLoopDelay: {
        enable: () => {
          throw samplerFailure;
        },
        disable() {},
        reset() {},
        mean: 0,
        percentile: () => 0,
      },
    };
    const application = await createApplication(
      { ...fixture.config, metricsEnabled: true, metricsPort },
      fixture.paths,
      { processSamplerAdapters: adapters },
    );

    await expect(application.start()).rejects.toMatchObject({
      component: "metrics",
      cause: samplerFailure,
    });
    expect(application.managementServer.server.listening).toBe(false);
    expect(application.artifactServer.server.listening).toBe(false);
    expect(application.database.open).toBe(false);
    const rebound = createTcpServer();
    await new Promise<void>((resolve, reject) =>
      rebound.listen(metricsPort, "127.0.0.1", resolve).once("error", reject),
    );
    await new Promise<void>((resolve, reject) =>
      rebound.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
  });

  it.each([
    "audit scheduler",
    "retention scheduler",
    "artifact bind",
    "management bind",
    "metrics bind",
  ] as const)(
    "cancels with the typed error when close arrives during %s",
    async (boundary) => {
      const fixture = await createFixture({ useEphemeralPorts: true });
      const metricsPort = await reservePort();
      const application = await createApplication(
        {
          ...fixture.config,
          metricsEnabled: true,
          metricsPort,
        },
        fixture.paths,
      );
      const entered = deferred<void>();
      const release = deferred<void>();
      let samplerStarts = 0;
      const originalSamplerStart = application.processSampler!.start.bind(
        application.processSampler,
      );
      application.processSampler!.start = () => {
        samplerStarts += 1;
        originalSamplerStart();
      };
      if (boundary === "audit scheduler") {
        const original = application.auditCleanupScheduler.start.bind(
          application.auditCleanupScheduler,
        );
        application.auditCleanupScheduler.start = async () => {
          await original();
          entered.resolve();
          await release.promise;
        };
      } else if (boundary === "retention scheduler") {
        const original = application.retentionScheduler.start.bind(
          application.retentionScheduler,
        );
        application.retentionScheduler.start = async () => {
          await original();
          entered.resolve();
          await release.promise;
        };
      } else if (boundary === "artifact bind") {
        const original = application.artifactServer.listen.bind(
          application.artifactServer,
        );
        application.artifactServer.listen = async (options) => {
          const address = await original(options);
          entered.resolve();
          await release.promise;
          return address;
        };
      } else if (boundary === "management bind") {
        const original = application.managementServer.listen.bind(
          application.managementServer,
        );
        application.managementServer.listen = async (options) => {
          const address = await original(options);
          entered.resolve();
          await release.promise;
          return address;
        };
      } else {
        const original = application.metricsServer!.start.bind(
          application.metricsServer,
        );
        application.metricsServer!.start = async () => {
          await original();
          entered.resolve();
          await release.promise;
        };
      }

      const starting = application.start();
      await entered.promise;
      const closing = application.close();
      await new Promise((resolve) => setImmediate(resolve));
      release.resolve();
      await expect(starting).rejects.toBeInstanceOf(
        ApplicationStartupCancelledError,
      );
      await expect(closing).resolves.toBeUndefined();
      expect(samplerStarts).toBe(0);
      expect(application.managementServer.server.listening).toBe(false);
      expect(application.artifactServer.server.listening).toBe(false);
      expect(application.database.open).toBe(false);
      const rebound = createTcpServer();
      await new Promise<void>((resolve, reject) =>
        rebound.listen(metricsPort, "127.0.0.1", resolve).once("error", reject),
      );
      await new Promise<void>((resolve) => rebound.close(() => resolve()));
    },
  );

  it("cancels with the typed error when close is requested during sampler start", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const application = await createApplication(
      {
        ...fixture.config,
        metricsEnabled: true,
        metricsPort: await reservePort(),
      },
      fixture.paths,
    );
    const original = application.processSampler!.start.bind(
      application.processSampler,
    );
    let closing: Promise<void> | null = null;
    application.processSampler!.start = () => {
      original();
      closing = application.close();
    };

    await expect(application.start()).rejects.toBeInstanceOf(
      ApplicationStartupCancelledError,
    );
    if (closing === null)
      throw new Error("Expected close during sampler start");
    await expect(closing).resolves.toBeUndefined();
    expect(application.database.open).toBe(false);
  });

  it.each(["artifact", "management", "metrics"] as const)(
    "maps only the known close-before-%s-bind failure to typed cancellation",
    async (boundary) => {
      const fixture = await createFixture({ useEphemeralPorts: true });
      const metricsPort = await reservePort();
      const application = await createApplication(
        { ...fixture.config, metricsEnabled: true, metricsPort },
        fixture.paths,
      );
      const entered = deferred<void>();
      const release = deferred<void>();
      let samplerStarts = 0;
      const samplerStart = application.processSampler!.start.bind(
        application.processSampler,
      );
      application.processSampler!.start = () => {
        samplerStarts += 1;
        samplerStart();
      };
      if (boundary === "artifact") {
        const original = application.artifactServer.listen.bind(
          application.artifactServer,
        );
        application.artifactServer.listen = async (options) => {
          entered.resolve();
          await release.promise;
          return await original(options);
        };
      } else if (boundary === "management") {
        const original = application.managementServer.listen.bind(
          application.managementServer,
        );
        application.managementServer.listen = async (options) => {
          entered.resolve();
          await release.promise;
          return await original(options);
        };
      } else {
        const original = application.metricsServer!.start.bind(
          application.metricsServer,
        );
        application.metricsServer!.start = async () => {
          entered.resolve();
          await release.promise;
          await original();
        };
      }

      const starting = application.start();
      await entered.promise;
      const closing = application.close();
      await new Promise((resolve) => setImmediate(resolve));
      release.resolve();
      const error = await starting.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ApplicationStartupCancelledError);
      if (boundary === "metrics") {
        expect((error as ApplicationStartupCancelledError).cause).toMatchObject(
          { name: "MetricsServerClosedError" },
        );
      }
      await closing;
      expect(samplerStarts).toBe(0);
      expect(application.managementServer.server.listening).toBe(false);
      expect(application.artifactServer.server.listening).toBe(false);
      expect(application.database.open).toBe(false);
      const rebound = createTcpServer();
      await new Promise<void>((resolve, reject) =>
        rebound.listen(metricsPort, "127.0.0.1", resolve).once("error", reject),
      );
      await new Promise<void>((resolve) => rebound.close(() => resolve()));
    },
  );

  it("recognizes only typed or stable-code close-driven startup failures", () => {
    expect(
      isCloseDrivenStartupError(
        Object.assign(new Error("fastify closed"), {
          code: "FST_ERR_REOPENED_CLOSE_SERVER",
        }),
      ),
    ).toBe(true);
    expect(
      isCloseDrivenStartupError(
        new ApplicationStartupPhaseError(
          "metrics",
          Object.assign(new Error("closed"), {
            code: "FST_ERR_REOPENED_CLOSE_SERVER",
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isCloseDrivenStartupError(
        new Error("Application was closed during startup"),
      ),
    ).toBe(false);
  });

  it("collects every shutdown failure once for concurrent idempotent close calls", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const application = await createApplication(fixture.config, fixture.paths);
    const managementFailure = new Error("management close failed");
    const artifactFailure = new Error("artifact close failed");
    application.managementServer.close = async () => {
      throw managementFailure;
    };
    application.artifactServer.close = async () => {
      throw artifactFailure;
    };

    const results = await Promise.allSettled([
      application.close(),
      application.close(),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(ApplicationLifecycleError);
        expect((result.reason as ApplicationLifecycleError).errors).toEqual([
          managementFailure,
          artifactFailure,
        ]);
      }
    }
    expect(application.database.open).toBe(false);
  });

  it("initiates all three listener closes before scheduler drain and keeps the database alive", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const application = await createApplication(
      {
        ...fixture.config,
        metricsEnabled: true,
        metricsPort: await reservePort(),
      },
      fixture.paths,
    );
    await application.start();
    const invocations: string[] = [];
    const originalManagementClose = application.managementServer.close.bind(
      application.managementServer,
    );
    const originalArtifactClose = application.artifactServer.close.bind(
      application.artifactServer,
    );
    const originalMetricsClose = application.metricsServer?.close.bind(
      application.metricsServer,
    );
    if (originalMetricsClose === undefined) throw new Error("Expected metrics");
    application.managementServer.close = async () => {
      invocations.push("management");
      await originalManagementClose();
    };
    application.artifactServer.close = async () => {
      invocations.push("artifact");
      await originalArtifactClose();
    };
    application.metricsServer!.close = async () => {
      invocations.push("metrics");
      await originalMetricsClose();
    };
    const releaseScheduler = deferred<void>();
    const schedulerStopStarted = deferred<void>();
    const originalRetentionStop = application.retentionScheduler.stop.bind(
      application.retentionScheduler,
    );
    application.retentionScheduler.stop = async () => {
      schedulerStopStarted.resolve();
      await releaseScheduler.promise;
      await originalRetentionStop();
    };

    const closing = application.close();
    expect(invocations).toEqual(["management", "artifact", "metrics"]);
    await schedulerStopStarted.promise;
    expect(application.database.open).toBe(true);
    releaseScheduler.resolve();
    await closing;
    expect(application.database.open).toBe(false);
  });

  it("stops accepting requests before awaiting a periodic sweep and closes the database last", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const timer = new ManualSchedulerTimer();
    const periodicSweepStarted = deferred<void>();
    const releasePeriodicSweep = deferred<void>();
    const application = await createApplication(fixture.config, fixture.paths, {
      retentionTimer: timer,
    });
    const originalSweep = application.retentionService.sweep.bind(
      application.retentionService,
    );
    let sweepCount = 0;
    application.retentionService.sweep =
      async (): Promise<RetentionSweepResult> => {
        sweepCount += 1;
        if (sweepCount === 1) {
          return await originalSweep();
        }
        periodicSweepStarted.resolve();
        await releasePeriodicSweep.promise;
        application.database.prepare("SELECT 1").get();
        return {
          expiredSites: 0,
          purgedSites: 0,
          artifactCleanupFailures: 0,
        };
      };

    await application.start();
    timer.fire();
    await periodicSweepStarted.promise;
    let closeFinished = false;
    const closing = application.close().then(() => {
      closeFinished = true;
    });
    await vi.waitFor(() => expect(timer.activeIntervals).toBe(0));
    expect(closeFinished).toBe(false);
    expect(application.database.open).toBe(true);
    expect(application.managementServer.server.listening).toBe(false);
    expect(application.artifactServer.server.listening).toBe(false);

    timer.fire();
    expect(sweepCount).toBe(2);
    releasePeriodicSweep.resolve();
    await closing;

    expect(application.database.open).toBe(false);
    expect(application.managementServer.server.listening).toBe(false);
    expect(application.artifactServer.server.listening).toBe(false);
    timer.fire();
    await flushPromiseHandlers();
    expect(sweepCount).toBe(2);
  });

  it("drains an accepted Fastify request before closing SQLite and persists data for restart", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const requestAccepted = deferred<void>();
    const releaseRequest = deferred<void>();
    const application = await createApplication(fixture.config, fixture.paths);
    const site = await application.publishingService.createSite({
      name: "Drain persistence fixture",
      slug: "drain-persistence-fixture",
      upload: {
        filename: "index.html",
        stream: Readable.from("<h1>drain persistence marker</h1>"),
      },
    });
    application.managementServer.addHook("onRequest", async (request) => {
      if (request.url !== "/health") return;
      requestAccepted.resolve();
      await releaseRequest.promise;
      application.database.prepare("SELECT 1").get();
    });

    let restartedApplication: Awaited<
      ReturnType<typeof createApplication>
    > | null = null;
    try {
      await application.start();
      const address = application.managementServer.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected Management listener address");
      }
      const origin = `http://127.0.0.1:${address.port}`;
      const acceptedResponse = fetch(`${origin}/health`, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(2_000),
      });
      await requestAccepted.promise;

      const closing = application.close();
      const rejectedAttempt = await fetch(`${origin}/health`, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(1_000),
      }).then(
        (response) => ({ status: response.status, systemCode: null }),
        (error: unknown) => ({
          status: null,
          systemCode:
            error instanceof Error && error.cause instanceof Error
              ? Reflect.get(error.cause, "code")
              : null,
        }),
      );
      expect([
        { status: 503, systemCode: null },
        { status: null, systemCode: "ECONNREFUSED" },
      ]).toContainEqual(rejectedAttempt);
      expect(application.database.open).toBe(true);
      expect(application.queryService.getSite(site.id).slug).toBe(
        "drain-persistence-fixture",
      );

      releaseRequest.resolve();
      const response = await acceptedResponse;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
      await closing;
      expect(application.database.open).toBe(false);

      restartedApplication = await createApplication(
        fixture.config,
        fixture.paths,
      );
      expect(restartedApplication.queryService.getSite(site.id)).toMatchObject({
        id: site.id,
        slug: "drain-persistence-fixture",
      });
    } finally {
      releaseRequest.resolve();
      await application.close().catch(() => undefined);
      await restartedApplication?.close();
    }
  });

  it("keeps the retention policy, lifecycle, metadata, and artifacts after restart", async () => {
    const fixture = await createFixture({ useEphemeralPorts: true });
    const clock = new MutableClock("2026-08-16T00:00:00.000Z");
    const firstApplication = await createApplication(
      fixture.config,
      fixture.paths,
      {
        clock,
        retentionTimer: new ManualSchedulerTimer(),
      },
    );
    await firstApplication.start();
    const site = await firstApplication.publishingService.createSite({
      name: "Persistent fixture",
      slug: "persistent-fixture",
      upload: {
        filename: "index.html",
        stream: Readable.from("<h1>persistent marker</h1>"),
      },
    });
    const retained = await firstApplication.retentionService.updatePolicy(
      site.id,
      {
        mode: "finite",
        days: 30,
      },
    );
    const foreverSite = await firstApplication.publishingService.createSite({
      name: "Persistent forever fixture",
      slug: "persistent-forever-fixture",
      upload: {
        filename: "forever.html",
        stream: Readable.from("<h1>persistent forever marker</h1>"),
      },
    });
    await firstApplication.close();

    clock.set("2026-08-17T00:00:00.000Z");
    const restartedApplication = await createApplication(
      fixture.config,
      fixture.paths,
      { clock, retentionTimer: new ManualSchedulerTimer() },
    );
    try {
      await restartedApplication.start();
      expect(restartedApplication.queryService.getSite(site.id)).toMatchObject({
        slug: "persistent-fixture",
        retention: { mode: "finite", days: 30 },
        lifecycle: {
          status: "active",
          lastActivityAt: retained.lifecycle.lastActivityAt,
          expiresAt: "2026-09-15T00:00:00.000Z",
        },
      });
      expect(
        restartedApplication.queryService.getSite(foreverSite.id),
      ).toMatchObject({
        slug: "persistent-forever-fixture",
        retention: { mode: "forever" },
        lifecycle: {
          status: "active",
          lastActivityAt: foreverSite.lifecycle.lastActivityAt,
          expiresAt: null,
        },
        activeDeploymentId: foreverSite.activeDeploymentId,
      });
      const artifact = await fetch(
        `${artifactListenerOrigin(restartedApplication.artifactServer)}/s/persistent-fixture/`,
        { headers: { connection: "close" } },
      );
      expect(artifact.status).toBe(200);
      expect(await artifact.text()).toContain("persistent marker");
      expect(
        restartedApplication.queryService.getSite(site.id).lifecycle,
      ).toMatchObject({
        status: "active",
        lastActivityAt: "2026-08-17T00:00:00.000Z",
        expiresAt: "2026-09-16T00:00:00.000Z",
      });
    } finally {
      await restartedApplication.close();
    }
  });
});

async function createFixture(
  options: {
    defaultSiteRetentionDays?: number;
    useEphemeralPorts?: boolean;
    nodeEnvironment?: "development" | "production" | "test";
    webDevelopmentServerUrl?: string;
  } = {},
): Promise<{
  config: ReturnType<typeof loadConfig>;
  paths: ApplicationPaths;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-composition-"));
  temporaryDirectories.push(root);
  const webDistributionDirectory = path.join(root, "web-dist");
  await mkdir(webDistributionDirectory, { recursive: true });
  await writeFile(
    path.join(webDistributionDirectory, "index.html"),
    "<!doctype html><p>dashboard marker</p>",
  );

  const config = loadConfig(
    {
      NODE_ENV: options.nodeEnvironment ?? "production",
      APP_DATA_DIR: path.join(root, "data"),
      ...(options.webDevelopmentServerUrl === undefined
        ? {}
        : { WEB_DEV_SERVER_URL: options.webDevelopmentServerUrl }),
      ...(options.defaultSiteRetentionDays === undefined
        ? {}
        : {
            DEFAULT_SITE_RETENTION_DAYS:
              options.defaultSiteRetentionDays.toString(),
          }),
    },
    root,
  );

  return {
    config: options.useEphemeralPorts
      ? {
          ...config,
          managementHost: "127.0.0.1",
          managementPort: 0,
          artifactPort: 0,
        }
      : config,
    paths: { migrationsDirectory, webDistributionDirectory },
  };
}

async function sendRawRequest(port: number, payload: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.once("connect", () => socket.end(payload));
  });
}

class MutableClock implements ServiceClock {
  #current: Date;

  public constructor(timestamp: string) {
    this.#current = new Date(timestamp);
  }

  public now(): Date {
    return new Date(this.#current);
  }

  public set(timestamp: string): void {
    this.#current = new Date(timestamp);
  }
}

class ManualSchedulerTimer implements SchedulerTimer {
  readonly #callbacks = new Map<symbol, () => void>();
  public lastIntervalMilliseconds: number | null = null;

  public get activeIntervals(): number {
    return this.#callbacks.size;
  }

  public setInterval(callback: () => void, milliseconds: number): unknown {
    const handle = Symbol("retention-interval");
    this.lastIntervalMilliseconds = milliseconds;
    this.#callbacks.set(handle, callback);
    return handle;
  }

  public clearInterval(handle: unknown): void {
    if (typeof handle === "symbol") {
      this.#callbacks.delete(handle);
    }
  }

  public fire(): void {
    for (const callback of this.#callbacks.values()) {
      callback();
    }
  }
}

function artifactListenerOrigin(server: {
  server: { address(): string | import("node:net").AddressInfo | null };
}): string {
  const address = server.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected an active TCP artifact listener");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function flushPromiseHandlers(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function requiredArrayItem<T>(values: T[], index: number, label: string): T {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`Expected ${label}`);
  }
  return value;
}

async function reservePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP port");
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
  return address.port;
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
