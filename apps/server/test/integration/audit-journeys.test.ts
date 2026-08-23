import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import Fastify, { LogController } from "fastify";
import { describe, expect, it } from "vitest";

import {
  managementOperationForRequest,
  registerSiteController,
} from "../../src/controllers/site-controller.js";
import { AsyncOperationContextStore } from "../../src/observability/operation-context.js";
import { createRequestObserver } from "../../src/observability/request-observer.js";
import { ApplicationMetrics } from "../../src/observability/metrics.js";
import { createStructuredLogger } from "../../src/observability/structured-logger.js";
import { SqliteAuditRepository } from "../../src/repositories/audit-repository.js";
import { openDatabase } from "../../src/repositories/database.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import {
  AuditAttemptObserver,
  StructuredAuditWriteObserver,
} from "../../src/services/audit-attempt-observer.js";
import { FilesystemDataMutationCoordinator } from "../../src/services/data-mutation-coordinator.js";
import { PublishingService } from "../../src/services/publishing-service.js";
import { SiteQueryService } from "../../src/services/site-query-service.js";
import { SiteRetentionService } from "../../src/services/site-retention-service.js";
import { FilesystemArtifactStorage } from "../../src/storage/artifact-storage.js";
import { DEFAULT_UPLOAD_POLICY } from "../../src/storage/upload-policy.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);

describe("Audit journeys", () => {
  it("records true HTTP controller-first rejections once and preserves responses when Audit is unavailable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "audit-http-journey-"));
    const dataDirectory = path.join(root, "data");
    await mkdir(path.join(dataDirectory, "db"), { recursive: true });
    const database = openDatabase({
      databasePath: path.join(dataDirectory, "db", "app.sqlite"),
      migrationsDirectory,
    });
    const contextStore = new AsyncOperationContextStore();
    const logLines: string[] = [];
    const logger = createStructuredLogger({
      stdout: { write: (line) => logLines.push(line) },
      stderr: { write: (line) => logLines.push(line) },
    });
    const writeObserver = new StructuredAuditWriteObserver(logger, {
      appRoot: process.cwd(),
      dataDirectory,
    });
    const metrics = new ApplicationMetrics();
    const auditRepository = new SqliteAuditRepository(
      database,
      metrics,
      writeObserver,
    );
    const repository = new SqliteSiteRepository(
      database,
      metrics,
      auditRepository,
    );
    const auditObserver = new AuditAttemptObserver(auditRepository);
    const storage = new FilesystemArtifactStorage({
      dataDirectory,
      uploadPolicy: DEFAULT_UPLOAD_POLICY,
    });
    const mutationCoordinator = new FilesystemDataMutationCoordinator(
      dataDirectory,
    );
    const queryService = new SiteQueryService(
      repository,
      "http://artifact.test",
    );
    const publishingService = new PublishingService({
      repository,
      storage,
      artifactPublicBaseUrl: "http://artifact.test",
      defaultRetentionPolicy: { mode: "forever" },
      mutationCoordinator,
      operationContextStore: contextStore,
      auditAttemptObserver: auditObserver,
      metrics,
    });
    const retentionService = new SiteRetentionService({
      repository,
      storage,
      queryService,
      mutationCoordinator,
      operationContextStore: contextStore,
      auditAttemptObserver: auditObserver,
      metrics,
    });
    const server = Fastify({
      logger: false,
      logController: new LogController({ disableRequestLogging: true }),
    });
    const requestObserver = createRequestObserver({
      logger,
      contextStore,
      operationForRequest: managementOperationForRequest,
      roots: { appRoot: process.cwd(), dataDirectory },
    });
    requestObserver.register(server);
    await registerSiteController(server, {
      publishingService,
      queryService,
      retentionService,
      healthCheck: () => database.prepare("SELECT 1").get(),
      maxUploadBytes: DEFAULT_UPLOAD_POLICY.maxUploadBytes,
      requestObserver,
      auditAttemptObserver: auditObserver,
      auditQueryService: { list: () => ({ events: [], nextCursor: null }) },
    });
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });

    try {
      const systemSite = await publishingService.createSystemSite({
        name: "System audit fixture",
        slug: "system-audit-fixture",
        upload: {
          filename: "index.html",
          stream: Readable.from(["<!doctype html><p>system</p>"]),
        },
      });
      const rollbackRejection = await fetch(
        `${origin}/api/sites/${systemSite.id}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deploymentId: systemSite.activeDeploymentId }),
        },
      );
      const systemPublish = new FormData();
      systemPublish.set(
        "expectedActiveDeploymentId",
        systemSite.activeDeploymentId,
      );
      systemPublish.set(
        "artifact",
        new File(["<!doctype html><p>rejected</p>"], "index.html"),
      );
      const publishRejection = await fetch(
        `${origin}/api/sites/${systemSite.id}/deployments`,
        { method: "POST", body: systemPublish },
      );
      const retentionRejection = await fetch(
        `${origin}/api/sites/${systemSite.id}/retention`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "forever" }),
        },
      );
      const restoreRejection = await fetch(
        `${origin}/api/sites/${systemSite.id}/restore`,
        { method: "POST" },
      );
      const deleteRejection = await fetch(
        `${origin}/api/sites/${systemSite.id}`,
        { method: "DELETE" },
      );
      expect([
        rollbackRejection.status,
        publishRejection.status,
        retentionRejection.status,
        restoreRejection.status,
        deleteRejection.status,
      ]).toEqual([409, 409, 409, 409, 409]);
      expect(
        database
          .prepare(
            `SELECT action, actor_type, metadata_json
             FROM audit_events
             WHERE resource_id = ? AND outcome = 'rejected'
             ORDER BY rowid`,
          )
          .all(systemSite.id),
      ).toEqual([
        {
          action: "deployment.rolled_back",
          actor_type: "anonymous",
          metadata_json: JSON.stringify({
            siteId: systemSite.id,
            deploymentId: systemSite.activeDeploymentId,
            expectedActiveDeploymentId: systemSite.activeDeploymentId,
            actualActiveDeploymentId: systemSite.activeDeploymentId,
            isSystem: true,
          }),
        },
        {
          action: "deployment.published",
          actor_type: "anonymous",
          metadata_json: JSON.stringify({
            siteId: systemSite.id,
            expectedActiveDeploymentId: systemSite.activeDeploymentId,
            actualActiveDeploymentId: systemSite.activeDeploymentId,
            isSystem: true,
          }),
        },
        {
          action: "retention.changed",
          actor_type: "anonymous",
          metadata_json: JSON.stringify({
            siteId: systemSite.id,
            retentionDays: null,
            isSystem: true,
          }),
        },
        {
          action: "site.restored",
          actor_type: "anonymous",
          metadata_json: JSON.stringify({
            siteId: systemSite.id,
            isSystem: true,
          }),
        },
        {
          action: "site.deleted",
          actor_type: "anonymous",
          metadata_json: JSON.stringify({
            siteId: systemSite.id,
            isSystem: true,
          }),
        },
      ]);
      const beforeControllerRowId = (
        database.prepare("SELECT MAX(rowid) AS id FROM audit_events").get() as {
          id: number;
        }
      ).id;

      const invalidCreate = new FormData();
      invalidCreate.set("name", "missing artifact");
      const createResponse = await fetch(`${origin}/api/sites`, {
        method: "POST",
        body: invalidCreate,
      });

      const invalidPublish = new FormData();
      invalidPublish.set("expectedActiveDeploymentId", DEPLOYMENT_ID);
      invalidPublish.set(
        "artifact",
        new File(["<p>valid artifact</p>"], "index.html"),
      );
      const publishResponse = await fetch(
        `${origin}/api/sites/not-a-uuid/deployments`,
        { method: "POST", body: invalidPublish },
      );
      const retentionResponse = await fetch(
        `${origin}/api/sites/${SITE_ID}/retention`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "finite", days: 0 }),
        },
      );

      expect([
        createResponse.status,
        publishResponse.status,
        retentionResponse.status,
      ]).toEqual([400, 400, 400]);
      expect(
        database
          .prepare(
            `SELECT action, resource_id, outcome, error_code
             FROM audit_events WHERE rowid > ? ORDER BY rowid`,
          )
          .all(beforeControllerRowId),
      ).toEqual([
        {
          action: "site.created",
          resource_id: null,
          outcome: "rejected",
          error_code: "INVALID_INPUT",
        },
        {
          action: "deployment.published",
          resource_id: null,
          outcome: "rejected",
          error_code: "INVALID_INPUT",
        },
        {
          action: "retention.changed",
          resource_id: SITE_ID,
          outcome: "rejected",
          error_code: "INVALID_INPUT",
        },
      ]);

      database.exec(`
        DELETE FROM audit_events;
        CREATE TRIGGER reject_best_effort_audit
        BEFORE INSERT ON audit_events
        BEGIN
          SELECT RAISE(ABORT, 'forced best-effort failure');
        END
      `);
      const metricsBeforeAuditFailure = await metrics.registry.metrics();
      expect(
        metricValue(
          metricsBeforeAuditFailure,
          "page_audit_write_failures_total",
          {
            operation: "deployment.rolled_back",
            outcome: "rejected",
          },
        ),
      ).toBe(0);
      const responseWithAuditFailure = await fetch(
        `${origin}/api/sites/${systemSite.id}/rollback`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "client-spoof",
          },
          body: JSON.stringify({ deploymentId: systemSite.activeDeploymentId }),
        },
      );

      const serverRequestId =
        responseWithAuditFailure.headers.get("x-request-id");
      const auditFailureBody = await responseWithAuditFailure.json();
      expect(serverRequestId).toMatch(/^req-[0-9a-z]+$/u);
      expect(serverRequestId).not.toBe("client-spoof");
      expect({
        status: responseWithAuditFailure.status,
        body: auditFailureBody,
      }).toEqual({
        status: 409,
        body: {
          error: {
            code: "SYSTEM_SITE_IMMUTABLE",
            message: `System site '${systemSite.id}' cannot be changed`,
            details: { siteId: systemSite.id },
          },
        },
      });
      const auditWriteFailures = logLines
        .map(
          (line) =>
            JSON.parse(line) as { event: string; requestId: string | null },
        )
        .filter((event) => event.event === "audit.write.failed");
      expect(auditWriteFailures).toEqual([
        expect.objectContaining({ requestId: serverRequestId }),
      ]);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM audit_events").get(),
      ).toEqual({ count: 0 });
      const metricsAfterAuditFailure = await metrics.registry.metrics();
      expect(
        metricValue(
          metricsAfterAuditFailure,
          "page_audit_write_failures_total",
          {
            operation: "deployment.rolled_back",
            outcome: "rejected",
          },
        ),
      ).toBe(1);
    } finally {
      await server.close();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

function metricValue(
  exposition: string,
  name: string,
  labels: Readonly<Record<string, string>>,
): number {
  const serializedLabels = Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(",");
  const match = new RegExp(
    `^${name}\\{${serializedLabels}\\} ([0-9]+(?:\\.[0-9]+)?)$`,
    "mu",
  ).exec(exposition);
  return match === null ? 0 : Number(match[1]);
}
