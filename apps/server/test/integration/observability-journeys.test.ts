import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { LogController } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import {
  managementOperationForRequest,
  registerSiteController,
} from "../../src/controllers/site-controller.js";
import { AsyncOperationContextStore } from "../../src/observability/operation-context.js";
import { createRequestObserver } from "../../src/observability/request-observer.js";
import { ApplicationMetrics } from "../../src/observability/metrics.js";
import {
  createStructuredLogger,
  emptyMeasurements,
  sanitizeError,
  type OperationalEvent,
} from "../../src/observability/structured-logger.js";
import { openDatabase } from "../../src/repositories/database.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import {
  NOOP_AUDIT_WRITE_OBSERVER,
  SqliteAuditRepository,
} from "../../src/repositories/audit-repository.js";
import { FilesystemDataMutationCoordinator } from "../../src/services/data-mutation-coordinator.js";
import { PublishingService } from "../../src/services/publishing-service.js";
import { SiteQueryService } from "../../src/services/site-query-service.js";
import { SiteRetentionService } from "../../src/services/site-retention-service.js";
import { NOOP_AUDIT_ATTEMPT_OBSERVER } from "../../src/services/audit-attempt-observer.js";
import {
  FilesystemArtifactStorage,
  type ArtifactStorage,
  type PreparedDeployment,
} from "../../src/storage/artifact-storage.js";
import { DEFAULT_UPLOAD_POLICY } from "../../src/storage/upload-policy.js";
import { ObservedArtifactStorage } from "../../src/storage/observed-artifact-storage.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const roots: string[] = [];
const closeTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(closeTasks.splice(0).map(async (close) => close()));
  await Promise.all(
    roots
      .splice(0)
      .map(async (root) => rm(root, { recursive: true, force: true })),
  );
});

describe("observability journeys", () => {
  it("correlates a real multipart storage failure with one safe HTTP completion", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "observability-journey-"));
    roots.push(root);
    const dataDirectory = path.join(root, "private-data-marker");
    await mkdir(path.join(dataDirectory, "db"), { recursive: true });
    const database = openDatabase({
      databasePath: path.join(dataDirectory, "db", "app.sqlite"),
      migrationsDirectory,
      migrationClock: () => new Date("2026-08-20T00:00:00.000Z"),
    });
    const metrics = new ApplicationMetrics();
    const repository = new SqliteSiteRepository(
      database,
      metrics,
      new SqliteAuditRepository(database, metrics, NOOP_AUDIT_WRITE_OBSERVER),
    );
    const realStorage = new FilesystemArtifactStorage({
      dataDirectory,
      uploadPolicy: DEFAULT_UPLOAD_POLICY,
    });
    const privacyMarkers = {
      filename: "private-filename.html",
      name: "private-site-name",
      label: "private-deployment-label",
      body: "private-html-body-marker",
      token: "private-bearer-token",
    } as const;
    const storageError = Object.assign(
      new Error(
        `${privacyMarkers.filename} ${privacyMarkers.name} ${privacyMarkers.label} ${privacyMarkers.body} ${privacyMarkers.token} ${path.join(dataDirectory, "raw-secret-path")}`,
      ),
      { code: "EACCES" },
    );
    const storage = new ObservedArtifactStorage(
      failingPromotionStorage(realStorage, storageError),
      metrics,
    );
    const contextStore = new AsyncOperationContextStore();
    const logLines: string[] = [];
    const logger = createStructuredLogger({
      stdout: { write: (line) => logLines.push(line) },
      stderr: { write: (line) => logLines.push(line) },
      clock: { now: () => new Date("2026-08-20T01:02:03.004Z") },
    });
    const rootsForLog = { appRoot: process.cwd(), dataDirectory };
    const mutationCoordinator = new FilesystemDataMutationCoordinator(
      dataDirectory,
      metrics,
    );
    const queryService = new SiteQueryService(
      repository,
      "http://pages.localhost:3001",
    );
    const publishingService = new PublishingService({
      repository,
      storage,
      artifactPublicBaseUrl: "http://pages.localhost:3001",
      defaultRetentionPolicy: { mode: "forever" },
      mutationCoordinator,
      operationObserver: {
        deploymentPublishFailed(input) {
          const context = contextStore.require();
          logger.write({
            level: "error",
            component: "publishing",
            event: "deployment.publish.failed",
            diagnostic: "FILESYSTEM_OPERATION_FAILED",
            retryable: false,
            operation: context.operation,
            correlationId: context.correlationId,
            requestId: context.requestId,
            outcome: "failed",
            durationMs: null,
            errorCode: "INTERNAL_ERROR",
            statusClass: null,
            method: "POST",
            siteId: input.siteId,
            deploymentId: input.deploymentId,
            error: sanitizeError(input.error, rootsForLog),
            measurements: emptyMeasurements(),
          });
        },
      },
      auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
      metrics,
    });
    const retentionService = new SiteRetentionService({
      repository,
      storage,
      queryService,
      mutationCoordinator,
      logger: { warn: () => undefined, error: () => undefined },
      auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
      metrics,
    });
    const server = Fastify({
      logger: false,
      logController: new LogController({ disableRequestLogging: true }),
    });
    const observer = createRequestObserver({
      logger,
      contextStore,
      operationForRequest: managementOperationForRequest,
      roots: rootsForLog,
      metrics,
    });
    observer.register(server);
    await registerSiteController(server, {
      publishingService,
      queryService,
      retentionService,
      healthCheck: () => database.prepare("SELECT 1").get(),
      maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
      multipartStagingDirectory: path.join(root, "multipart-staging"),
      requestObserver: observer,
      auditAttemptObserver: { recordOnce() {} },
      auditQueryService: { list: () => ({ events: [], nextCursor: null }) },
    });
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    closeTasks.push(async () => {
      await server.close();
      database.close();
    });

    const form = new FormData();
    form.set("name", privacyMarkers.name);
    form.set("label", privacyMarkers.label);
    form.set(
      "artifact",
      new File(
        [`<!doctype html><p>${privacyMarkers.body}</p>`],
        privacyMarkers.filename,
        { type: "text/html" },
      ),
    );
    const response = await fetch(`${origin}/api/sites`, {
      method: "POST",
      headers: { authorization: `Bearer ${privacyMarkers.token}` },
      body: form,
    });
    const responseBody = await response.text();
    const events = logLines.map((line) => JSON.parse(line) as OperationalEvent);

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toMatch(/^req-[0-9a-z]+$/u);
    expect(JSON.parse(responseBody)).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        details: {},
      },
    });
    expect(events).toHaveLength(2);
    expect(logLines.every((line) => line.endsWith("\n"))).toBe(true);
    expect(events[0]).toMatchObject({
      component: "publishing",
      event: "deployment.publish.failed",
      operation: "createSite",
      outcome: "failed",
      error: { systemCode: "EACCES" },
    });
    expect(events[1]).toMatchObject({
      component: "http",
      event: "request.completed",
      operation: "createSite",
      outcome: "failed",
      statusClass: "5xx",
    });
    expect(events[0]?.requestId).toBe(response.headers.get("x-request-id"));
    expect(events[1]?.requestId).toBe(events[0]?.requestId);
    expect(events[1]?.correlationId).toBe(events[0]?.correlationId);
    expect(JSON.stringify(events)).not.toContain(root);
    for (const marker of Object.values(privacyMarkers)) {
      expect(responseBody).not.toContain(marker);
      expect(JSON.stringify(events)).not.toContain(marker);
    }
    const exposition = await metrics.registry.metrics();
    expect(exposition).toContain(
      'page_http_requests_total{plane="management",operation="createSite",method="POST",status_class="5xx",outcome="failed"} 1',
    );
    expect(exposition).toContain(
      'page_publish_operations_total{source_kind="html",outcome="failed"} 1',
    );
    expect(exposition).toContain(
      'page_storage_failures_total{operation="promote"} 1',
    );
    expect(exposition).not.toMatch(
      /\b(site_id|slug|deployment_id|request_id|filename|url|error)=/u,
    );
  });
});

function failingPromotionStorage(
  storage: FilesystemArtifactStorage,
  failure: Error,
): ArtifactStorage {
  return {
    prepareUpload: async (input) => await storage.prepareUpload(input),
    promote: async (_prepared: PreparedDeployment) => {
      throw failure;
    },
    discard: async (operationId) => await storage.discard(operationId),
    removeDeployment: async (siteId, deploymentId) =>
      await storage.removeDeployment(siteId, deploymentId),
    removeSite: async (siteId) => await storage.removeSite(siteId),
    reconcile: async (referencedDeployments) =>
      await storage.reconcile(referencedDeployments),
  };
}
