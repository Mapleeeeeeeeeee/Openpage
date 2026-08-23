import { Readable } from "node:stream";

import type { RetentionPolicy } from "@static-html-publishing/contracts";
import { describe, expect, it } from "vitest";

import {
  DeploymentNotFoundError,
  InvalidArtifactError,
  LimitExceededError,
  SiteExpiredError,
  SiteNotFoundError,
  SlugConflictDomainError,
  StaleDeploymentError,
  SystemSiteImmutableError,
} from "../domain/errors.js";
import type { ServiceLogger } from "../domain/models.js";
import type { Deployment } from "../repositories/deployment-repository.js";
import {
  SlugConflictError as RepositorySlugConflictError,
  type AddDeploymentRecord,
  type ArtifactCandidate,
  type CreateSiteRecord,
  type DeleteSiteResult,
  type SiteDetail,
  type SiteRepository,
  type SiteSummary,
} from "../repositories/site-repository.js";
import {
  ArtifactStorageError,
  type ArtifactStorage,
  type PreparedDeployment,
  type UploadStream,
} from "../storage/artifact-storage.js";
import { PublishingService } from "./publishing-service.js";
import { SiteQueryService } from "./site-query-service.js";
import {
  InProcessDataMutationCoordinator,
  type DataMutationCoordinator,
} from "./data-mutation-coordinator.js";
import { ApplicationMetrics, NOOP_METRICS } from "../observability/metrics.js";
import { NOOP_AUDIT_ATTEMPT_OBSERVER } from "./audit-attempt-observer.js";
import { ObservedArtifactStorage } from "../storage/observed-artifact-storage.js";

const SITE_ID = "00000000-0000-4000-8000-000000000001";
const FIRST_DEPLOYMENT_ID = "00000000-0000-4000-8000-000000000002";
const SECOND_DEPLOYMENT_ID = "00000000-0000-4000-8000-000000000003";
const OPERATION_ID = "00000000-0000-4000-8000-000000000004";
const NOW = new Date("2026-08-14T04:00:00.000Z");
const LATER = new Date("2026-08-15T05:30:00.000Z");

describe("PublishingService", () => {
  it("uses an injected forever policy when create omits retention", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID], undefined, {
      mode: "forever",
    });

    const result = await context.service.createSite({
      name: "Handbook",
      slug: "handbook",
      upload: htmlUpload(),
    });

    expect(result.retention).toEqual({ mode: "forever" });
    expect(result.lifecycle).toEqual({
      status: "active",
      lastActivityAt: NOW.toISOString(),
      expiresAt: null,
    });
  });

  it("creates a site whose first immutable deployment is active", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);

    const result = await context.service.createSite({
      name: "Handbook",
      slug: "handbook",
      upload: htmlUpload(),
    });

    expect(result).toMatchObject({
      id: SITE_ID,
      name: "Handbook",
      slug: "handbook",
      artifactUrl: "http://127.0.0.1:3001/s/handbook/",
      activeDeploymentId: FIRST_DEPLOYMENT_ID,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      retention: { mode: "finite", days: 14 },
      lifecycle: {
        status: "active",
        lastActivityAt: NOW.toISOString(),
        expiresAt: "2026-08-28T04:00:00.000Z",
      },
      deployments: [
        {
          id: FIRST_DEPLOYMENT_ID,
          versionNumber: 1,
          label: "Initial deployment",
          sourceKind: "html",
          sourceFilename: "page.html",
          isActive: true,
        },
      ],
    });
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
    expect(context.storage.preparedOperations).toEqual(new Set());
  });

  it("uses generated UUID defaults after preparation and preserves custom create fields", async () => {
    const defaults = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);

    const generated = await defaults.service.createSite({
      upload: htmlUpload(),
    });

    expect(generated).toMatchObject({
      id: SITE_ID,
      name: SITE_ID,
      slug: SITE_ID,
      retention: { mode: "finite", days: 14 },
      deployments: [expect.objectContaining({ label: "Initial deployment" })],
    });

    const custom = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    const configured = await custom.service.createSite({
      name: "Report",
      slug: "report",
      label: "  First release  ",
      retention: { mode: "finite", days: 30 },
      upload: htmlUpload(),
    });
    expect(configured).toMatchObject({
      name: "Report",
      slug: "report",
      retention: { mode: "finite", days: 30 },
      lifecycle: {
        expiresAt: "2026-09-13T04:00:00.000Z",
      },
      deployments: [expect.objectContaining({ label: "First release" })],
    });
  });

  it("marks only sites created through the internal system path", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);

    const result = await context.service.createSystemSite({
      name: "Publishing capability demo",
      slug: "demo",
      upload: htmlUpload(),
    });

    expect(result).toMatchObject({
      id: SITE_ID,
      name: "Publishing capability demo",
      slug: "demo",
      isSystem: true,
      retention: { mode: "forever" },
      lifecycle: {
        status: "active",
        lastActivityAt: NOW.toISOString(),
        expiresAt: null,
      },
    });
    expect(context.repository.findDetailById(SITE_ID)?.isSystem).toBe(true);
  });

  it("keeps system deployment updates behind the explicit trusted path", async () => {
    const trustedDeploymentId = "00000000-0000-4000-8000-000000000005";
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
      trustedDeploymentId,
    ]);
    const created = await context.service.createSystemSite({
      name: "Publishing capability demo",
      slug: "demo",
      upload: htmlUpload(),
    });

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(SystemSiteImmutableError);
    expect(
      context.repository.findDetailById(SITE_ID)?.deployments,
    ).toHaveLength(1);

    const updated = await context.service.publishSystemDeployment(SITE_ID, {
      upload: htmlUpload(),
      expectedActiveDeploymentId: created.activeDeploymentId,
    });
    expect(updated).toMatchObject({
      activeDeploymentId: trustedDeploymentId,
      isSystem: true,
      retention: { mode: "forever" },
      deployments: [
        expect.objectContaining({ id: trustedDeploymentId, versionNumber: 2 }),
        expect.objectContaining({ id: FIRST_DEPLOYMENT_ID, versionNumber: 1 }),
      ],
    });
    const exposition = await context.metrics.registry.metrics();
    expect(exposition).toContain(
      'page_publish_operations_total{source_kind="html",outcome="succeeded"} 2',
    );
    expect(exposition).toContain(
      'page_publish_operations_total{source_kind="html",outcome="rejected"} 1',
    );

    const detailBeforeRollback = context.repository.findDetailById(SITE_ID);
    const filesBeforeRollback = new Set(context.storage.activeKeys);
    await expect(
      context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID),
    ).rejects.toBeInstanceOf(SystemSiteImmutableError);
    expect(context.repository.findDetailById(SITE_ID)).toEqual(
      detailBeforeRollback,
    );
    expect(context.storage.activeKeys).toEqual(filesBeforeRollback);
  });

  it("publishes a new active deployment and preserves the previous deployment", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.setNow(LATER);

    const result = await context.service.publishDeployment(
      SITE_ID,
      publishInput(),
    );

    expect(result.activeDeploymentId).toBe(SECOND_DEPLOYMENT_ID);
    expect(result.updatedAt).toBe(LATER.toISOString());
    expect(result.lifecycle).toEqual({
      status: "active",
      lastActivityAt: LATER.toISOString(),
      expiresAt: "2026-08-29T05:30:00.000Z",
    });
    expect(result.deployments).toEqual([
      expect.objectContaining({
        id: SECOND_DEPLOYMENT_ID,
        versionNumber: 2,
        label: "Deployment 2",
        isActive: true,
      }),
      expect.objectContaining({
        id: FIRST_DEPLOYMENT_ID,
        versionNumber: 1,
        label: "Initial deployment",
        isActive: false,
      }),
    ]);
    expect(context.storage.activeKeys).toEqual(
      new Set([
        `${SITE_ID}/${FIRST_DEPLOYMENT_ID}`,
        `${SITE_ID}/${SECOND_DEPLOYMENT_ID}`,
      ]),
    );
  });

  it("compensates a promoted stale deployment and permits an explicit force retry", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
      "00000000-0000-4000-8000-000000000005",
    ]);
    await createInitialSite(context);
    const before = context.repository.findDetailById(SITE_ID)!;

    await expect(
      context.service.publishDeployment(
        SITE_ID,
        publishInput({
          label: "  Stale candidate  ",
          expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000099",
        }),
      ),
    ).rejects.toEqual(
      expect.objectContaining<Partial<StaleDeploymentError>>({
        code: "STALE_DEPLOYMENT",
        details: {
          expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000099",
          actualActiveDeploymentId: FIRST_DEPLOYMENT_ID,
        },
      }),
    );
    expect(context.repository.findDetailById(SITE_ID)).toEqual(before);
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );

    const forced = await context.service.publishDeployment(
      SITE_ID,
      publishInput({
        label: "  Forced release  ",
        expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000099",
        force: true,
      }),
    );
    expect(forced).toMatchObject({
      activeDeploymentId: "00000000-0000-4000-8000-000000000005",
      deployments: [
        expect.objectContaining({ versionNumber: 2, label: "Forced release" }),
        expect.objectContaining({ versionNumber: 1 }),
      ],
    });
  });

  it("rejects publish for an expired site without changing its pointer or files", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.repository.expireDueSites(
      "2026-08-28T04:00:00.000Z",
      "2026-08-31T04:00:00.000Z",
    );
    const before = context.repository.findDetailById(SITE_ID)!;

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(SiteExpiredError);

    const after = context.repository.findDetailById(SITE_ID)!;
    expect(after.activeDeploymentId).toBe(before.activeDeploymentId);
    expect(after.deployments).toEqual(before.deployments);
    expect(after.lifecycle).toEqual(before.lifecycle);
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
    expect(context.storage.preparedOperations).toEqual(new Set());
  });

  // Regression: startup reconciliation could delete a promoted Demo deployment
  // before the publishing process committed its SQLite metadata.
  it("queues startup reconciliation until promoted deployment metadata is committed", async () => {
    const coordinator = new InProcessDataMutationCoordinator();
    const context = createContext(
      [SITE_ID, FIRST_DEPLOYMENT_ID, SECOND_DEPLOYMENT_ID],
      coordinator,
    );
    await createInitialSite(context);
    const promoted = deferred<void>();
    const allowMetadataCommit = deferred<void>();
    context.storage.afterPromote = async () => {
      promoted.resolve();
      await allowMetadataCommit.promise;
    };

    const publishing = context.service.publishDeployment(
      SITE_ID,
      publishInput(),
    );
    await promoted.promise;
    let reconciliationEntered = false;
    const reconciliation = coordinator.runExclusive(async () => {
      reconciliationEntered = true;
      await context.storage.reconcile(
        context.repository.listReferencedDeploymentKeys(),
      );
    });

    await Promise.resolve();
    expect(reconciliationEntered).toBe(false);
    allowMetadataCommit.resolve();
    await Promise.all([publishing, reconciliation]);
    expect(reconciliationEntered).toBe(true);
    expect(context.storage.activeKeys).toEqual(
      new Set([
        `${SITE_ID}/${FIRST_DEPLOYMENT_ID}`,
        `${SITE_ID}/${SECOND_DEPLOYMENT_ID}`,
      ]),
    );
  });

  it("keeps the old deployment active when preparing an update fails", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    context.storage.prepareError = new ArtifactStorageError(
      "INVALID_ARTIFACT",
      "Root index.html is missing",
    );

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(InvalidArtifactError);

    expect(context.repository.findDetailById(SITE_ID)?.activeDeploymentId).toBe(
      FIRST_DEPLOYMENT_ID,
    );
    expect(
      context.repository.findDetailById(SITE_ID)?.deployments,
    ).toHaveLength(1);
  });

  it("keeps the old deployment active and discards staging when promotion fails", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.storage.promoteError = new Error("rename failed");

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toThrow("rename failed");

    expect(context.repository.findDetailById(SITE_ID)?.activeDeploymentId).toBe(
      FIRST_DEPLOYMENT_ID,
    );
    expect(context.storage.preparedOperations).toEqual(new Set());
  });

  it("removes a promoted deployment when the metadata transaction fails", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.repository.addError = new Error("database unavailable");

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toThrow("database unavailable");

    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
    expect(context.repository.findDetailById(SITE_ID)?.activeDeploymentId).toBe(
      FIRST_DEPLOYMENT_ID,
    );
  });

  it("maps create slug conflicts after compensating the promoted deployment", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    context.repository.createError = new RepositorySlugConflictError(
      "handbook",
    );

    await expect(
      context.service.createSite({
        name: "Handbook",
        slug: "handbook",
        upload: htmlUpload(),
      }),
    ).rejects.toBeInstanceOf(SlugConflictDomainError);

    expect(context.storage.activeKeys).toEqual(new Set());
    expect(context.repository.list()).toEqual([]);
  });

  it("preserves an unexpected create transaction error after compensation", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    context.repository.createError = new Error("database unavailable");

    await expect(
      context.service.createSite({
        name: "Handbook",
        slug: "handbook",
        upload: htmlUpload(),
      }),
    ).rejects.toThrow("database unavailable");

    expect(context.storage.activeKeys).toEqual(new Set());
  });

  it("maps storage size failures to the limit domain error", async () => {
    const context = createContext([]);
    context.storage.prepareError = new ArtifactStorageError(
      "LIMIT_EXCEEDED",
      "Upload is too large",
      { limit: "uploadBytes", maximum: 10 },
    );

    await expect(
      context.service.createSite({
        name: "Handbook",
        slug: "handbook",
        upload: htmlUpload(),
      }),
    ).rejects.toMatchObject({
      name: "LimitExceededError",
      details: { limit: "uploadBytes", maximum: 10 },
    });
  });

  it("does not translate an unexpected storage preparation error", async () => {
    const context = createContext([]);
    context.storage.prepareError = new Error("read stream failed");

    await expect(
      context.service.createSite({
        name: "Handbook",
        slug: "handbook",
        upload: htmlUpload(),
      }),
    ).rejects.toThrow("read stream failed");
  });

  it("rejects an update for a missing site before preparing content", async () => {
    const context = createContext([]);

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(SiteNotFoundError);

    expect(context.storage.preparedOperations).toEqual(new Set());
  });

  it("rolls back by changing the active pointer without adding a deployment", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    await context.service.publishDeployment(SITE_ID, publishInput());

    const result = await context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);

    expect(result.activeDeploymentId).toBe(FIRST_DEPLOYMENT_ID);
    expect(result.deployments).toHaveLength(2);
    expect(
      result.deployments.filter((deployment) => deployment.isActive),
    ).toEqual([expect.objectContaining({ id: FIRST_DEPLOYMENT_ID })]);
    expect(context.storage.activeKeys).toHaveLength(2);
  });

  it("refreshes activity when rollback targets the active deployment", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    context.setNow(LATER);

    const result = await context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);

    expect(result.updatedAt).toBe(LATER.toISOString());
    expect(result.lifecycle).toEqual({
      status: "active",
      lastActivityAt: LATER.toISOString(),
      expiresAt: "2026-08-29T05:30:00.000Z",
    });
    expect(result.deployments).toHaveLength(1);
  });

  it("rejects rollback for an expired site without changing its active pointer", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    await context.service.publishDeployment(SITE_ID, publishInput());
    context.repository.expireDueSites(
      "2026-08-28T04:00:00.000Z",
      "2026-08-31T04:00:00.000Z",
    );
    const before = context.repository.findDetailById(SITE_ID)!;

    await expect(
      context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID),
    ).rejects.toBeInstanceOf(SiteExpiredError);

    const after = context.repository.findDetailById(SITE_ID)!;
    expect(after.activeDeploymentId).toBe(SECOND_DEPLOYMENT_ID);
    expect(after.deployments).toEqual(before.deployments);
    expect(after.lifecycle).toEqual(before.lifecycle);
  });

  it("serializes rollback through the shared data mutation coordinator", async () => {
    const coordinator = new InProcessDataMutationCoordinator();
    const context = createContext(
      [SITE_ID, FIRST_DEPLOYMENT_ID, SECOND_DEPLOYMENT_ID],
      coordinator,
    );
    await createInitialSite(context);
    await context.service.publishDeployment(SITE_ID, publishInput());
    const coordinatorEntered = deferred<void>();
    const releaseCoordinator = deferred<void>();
    const heldMutation = coordinator.runExclusive(async () => {
      coordinatorEntered.resolve();
      await releaseCoordinator.promise;
    });
    await coordinatorEntered.promise;

    const rollback = context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);
    await Promise.resolve();
    expect(context.repository.findDetailById(SITE_ID)?.activeDeploymentId).toBe(
      SECOND_DEPLOYMENT_ID,
    );

    releaseCoordinator.resolve();
    const result = await rollback;
    await heldMutation;
    expect(result.activeDeploymentId).toBe(FIRST_DEPLOYMENT_ID);
  });

  it("distinguishes a missing site from a deployment outside the site", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);

    await expect(
      context.service.rollback(SITE_ID, SECOND_DEPLOYMENT_ID),
    ).rejects.toBeInstanceOf(DeploymentNotFoundError);
    await expect(
      context.service.rollback(SECOND_DEPLOYMENT_ID, FIRST_DEPLOYMENT_ID),
    ).rejects.toBeInstanceOf(SiteNotFoundError);
  });

  it("reports a site removed while an update was being prepared as missing", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.repository.deleteBeforeAddError = true;
    context.repository.addError = new Error("foreign key failed");

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(SiteNotFoundError);
  });

  it("maps a missing publish transaction result after cleaning promoted files", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.repository.deleteBeforeAddResult = true;

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toBeInstanceOf(SiteNotFoundError);

    expect(context.repository.findDetailById(SITE_ID)).toBeNull();
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
    expect(context.storage.preparedOperations).toEqual(new Set());
  });

  it("reports a site removed during rollback as missing", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    context.repository.deleteDuringActivation = true;

    await expect(
      context.service.rollback(SITE_ID, SECOND_DEPLOYMENT_ID),
    ).rejects.toBeInstanceOf(SiteNotFoundError);
  });

  it("makes a deleted site unqueryable before attempting filesystem cleanup", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    context.storage.removeSiteError = new Error("filesystem busy");

    await context.service.deleteSite(SITE_ID);

    expect(context.repository.findDetailById(SITE_ID)).toBeNull();
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
    expect(context.warnings).toHaveLength(1);

    await context.storage.reconcile(
      context.repository.listReferencedDeploymentKeys(),
    );
    expect(context.storage.activeKeys).toEqual(new Set());
  });

  it("deletes an expired normal site and its artifacts", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    context.repository.expireDueSites(
      "2026-08-28T04:00:00.000Z",
      "2026-08-31T04:00:00.000Z",
    );

    await context.service.deleteSite(SITE_ID);

    expect(context.repository.findDetailById(SITE_ID)).toBeNull();
    expect(context.storage.activeKeys).toEqual(new Set());
  });

  it("protects the system site from manual deletion", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await context.service.createSystemSite({
      name: "Publishing capability demo",
      slug: "demo",
      upload: htmlUpload(),
    });

    await expect(context.service.deleteSite(SITE_ID)).rejects.toBeInstanceOf(
      SystemSiteImmutableError,
    );

    expect(context.repository.findDetailById(SITE_ID)?.isSystem).toBe(true);
    expect(context.storage.activeKeys).toEqual(
      new Set([`${SITE_ID}/${FIRST_DEPLOYMENT_ID}`]),
    );
  });

  it("publishes and rolls back without reading the full deployment history", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);

    context.repository.resetReadCounts();
    await context.service.publishDeployment(SITE_ID, publishInput());
    expect(context.repository.detailReadCount).toBe(0);

    context.repository.resetReadCounts();
    await context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);
    expect(context.repository.detailReadCount).toBe(0);
  });

  it("rejects deletion of a missing site", async () => {
    const context = createContext([]);

    await expect(context.service.deleteSite(SITE_ID)).rejects.toBeInstanceOf(
      SiteNotFoundError,
    );
  });

  it("preserves the database failure when compensation cleanup also fails", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);
    context.repository.addError = new Error("database unavailable");
    context.storage.removeDeploymentError = new Error("filesystem busy");

    await expect(
      context.service.publishDeployment(SITE_ID, publishInput()),
    ).rejects.toThrow("database unavailable");

    expect(context.warnings).toEqual([
      expect.objectContaining({ error: context.storage.removeDeploymentError }),
    ]);
  });

  it("logs staging cleanup failures without changing a successful publish", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    context.storage.discardError = new Error("temporary directory busy");

    const result = await context.service.createSite({
      name: "Handbook",
      slug: "handbook",
      upload: htmlUpload(),
    });

    expect(result.activeDeploymentId).toBe(FIRST_DEPLOYMENT_ID);
    expect(context.warnings).toHaveLength(1);
  });

  it("preserves a promotion failure when staging cleanup also fails", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    context.storage.promoteError = new Error("rename failed");
    context.storage.discardError = new Error("temporary directory busy");

    await expect(
      context.service.createSite({
        name: "Handbook",
        slug: "handbook",
        upload: htmlUpload(),
      }),
    ).rejects.toThrow("rename failed");

    expect(context.warnings).toHaveLength(1);
    const exposition = await context.metrics.registry.metrics();
    expect(exposition).toContain(
      'page_storage_failures_total{operation="promote"} 1',
    );
    expect(exposition).toContain(
      'page_storage_failures_total{operation="discard"} 1',
    );
    expect(exposition).toContain(
      'page_cleanup_failures_total{component="storage",operation="cleanup"} 1',
    );
  });

  it("uses production clock and UUID defaults when dependencies are not overridden", async () => {
    const repository = new InMemorySiteRepository();
    const storage = new InMemoryArtifactStorage();
    const service = new PublishingService({
      repository,
      storage: new ObservedArtifactStorage(storage, NOOP_METRICS),
      artifactPublicBaseUrl: "http://127.0.0.1:3001",
      defaultRetentionPolicy: { mode: "forever" },
      auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
      metrics: NOOP_METRICS,
    });

    const result = await service.createSite({
      name: "Handbook",
      slug: "handbook",
      upload: htmlUpload(),
    });

    expect(result.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(result.activeDeploymentId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(Number.isNaN(Date.parse(result.createdAt))).toBe(false);
  });
});

describe("SiteQueryService", () => {
  it("maps list and detail from repository state", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);
    const queries = new SiteQueryService(
      context.repository,
      "http://127.0.0.1:3001/",
    );

    expect(queries.listSites()).toEqual({
      sites: [
        expect.objectContaining({
          id: SITE_ID,
          artifactUrl: "http://127.0.0.1:3001/s/handbook/",
        }),
      ],
    });
    expect(queries.getSite(SITE_ID).deployments).toHaveLength(1);
  });

  it("reports a missing detail", () => {
    const context = createContext([]);
    const queries = new SiteQueryService(
      context.repository,
      "http://127.0.0.1:3001",
    );

    expect(() => queries.getSite(SITE_ID)).toThrow(SiteNotFoundError);
  });
});

type TestContext = ReturnType<typeof createContext>;

function createContext(
  ids: string[],
  mutationCoordinator?: DataMutationCoordinator,
  defaultRetentionPolicy: RetentionPolicy = { mode: "finite", days: 14 },
) {
  const repository = new InMemorySiteRepository();
  const storage = new InMemoryArtifactStorage();
  const metrics = new ApplicationMetrics();
  const warnings: Array<{ message: string; error: unknown }> = [];
  const logger: ServiceLogger = {
    warn(message, error) {
      warnings.push({ message, error });
    },
  };
  const idQueue = [...ids];
  let now = NOW;
  const service = new PublishingService({
    repository,
    storage: new ObservedArtifactStorage(storage, metrics),
    artifactPublicBaseUrl: "http://127.0.0.1:3001",
    defaultRetentionPolicy,
    clock: { now: () => now },
    idGenerator: {
      generate() {
        const id = idQueue.shift();
        if (id === undefined) {
          throw new Error("Test ID queue is empty");
        }
        return id;
      },
    },
    logger,
    mutationCoordinator,
    auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
    metrics,
  });
  return {
    repository,
    storage,
    service,
    warnings,
    metrics,
    setNow(next: Date) {
      now = next;
    },
  };
}

async function createInitialSite(context: TestContext): Promise<void> {
  await context.service.createSite({
    name: "Handbook",
    slug: "handbook",
    upload: htmlUpload(),
  });
}

function htmlUpload(): UploadStream {
  return { filename: "page.html", stream: Readable.from("<h1>Handbook</h1>") };
}

function publishInput(
  overrides: Partial<{
    upload: UploadStream;
    label: string;
    expectedActiveDeploymentId: string;
    force: boolean;
  }> = {},
) {
  return {
    upload: htmlUpload(),
    expectedActiveDeploymentId: FIRST_DEPLOYMENT_ID,
    force: false,
    ...overrides,
  };
}

class InMemoryArtifactStorage implements ArtifactStorage {
  readonly preparedOperations = new Set<string>();
  readonly activeKeys = new Set<string>();
  prepareError: unknown;
  promoteError: unknown;
  discardError: unknown;
  removeDeploymentError: unknown;
  removeSiteError: unknown;
  afterPromote?: () => Promise<void>;

  async prepareUpload(input: UploadStream): Promise<PreparedDeployment> {
    if (this.prepareError !== undefined) {
      throw this.prepareError;
    }
    this.preparedOperations.add(OPERATION_ID);
    return {
      operationId: OPERATION_ID,
      contentDirectory: `/tmp/${OPERATION_ID}/content`,
      sourceKind: input.filename.endsWith(".zip") ? "zip" : "html",
      sourceFilename: input.filename,
      fileCount: 1,
      totalBytes: 17,
    };
  }

  async promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    if (this.promoteError !== undefined) {
      throw this.promoteError;
    }
    this.activeKeys.add(`${siteId}/${deploymentId}`);
    this.preparedOperations.delete(prepared.operationId);
    await this.afterPromote?.();
  }

  async discard(operationId: string): Promise<void> {
    if (this.discardError !== undefined) {
      throw this.discardError;
    }
    this.preparedOperations.delete(operationId);
  }

  async removeDeployment(siteId: string, deploymentId: string): Promise<void> {
    if (this.removeDeploymentError !== undefined) {
      throw this.removeDeploymentError;
    }
    this.activeKeys.delete(`${siteId}/${deploymentId}`);
  }

  async removeSite(siteId: string): Promise<void> {
    if (this.removeSiteError !== undefined) {
      throw this.removeSiteError;
    }
    for (const key of this.activeKeys) {
      if (key.startsWith(`${siteId}/`)) {
        this.activeKeys.delete(key);
      }
    }
  }

  async reconcile(referencedDeployments: ReadonlySet<string>): Promise<void> {
    for (const key of this.activeKeys) {
      if (!referencedDeployments.has(key)) {
        this.activeKeys.delete(key);
      }
    }
  }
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

class InMemorySiteRepository implements SiteRepository {
  readonly #sites = new Map<string, SiteDetail>();
  detailReadCount = 0;
  createError: unknown;
  addError: unknown;
  deleteBeforeAddError = false;
  deleteBeforeAddResult = false;
  deleteDuringActivation = false;

  list(): SiteSummary[] {
    return [...this.#sites.values()].map(
      ({ deployments: _deployments, ...site }) => site,
    );
  }

  exists(siteId: string): boolean {
    return this.#sites.has(siteId);
  }

  findDetailById(siteId: string): SiteDetail | null {
    this.detailReadCount += 1;
    const site = this.#sites.get(siteId);
    return site === undefined ? null : structuredClone(site);
  }

  findDetailBySlug(slug: string): SiteDetail | null {
    const site = [...this.#sites.values()].find(
      (candidate) => candidate.slug.toLowerCase() === slug.toLowerCase(),
    );
    return site === undefined ? null : structuredClone(site);
  }

  resetReadCounts(): void {
    this.detailReadCount = 0;
  }

  findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null {
    const site = [...this.#sites.values()].find(
      (candidate) => candidate.slug === slug,
    );
    if (site === undefined || site.lifecycle.status !== "active") {
      return null;
    }
    return {
      siteId: site.id,
      activeDeploymentId: site.activeDeploymentId,
    };
  }

  createWithInitialDeployment(input: CreateSiteRecord): SiteDetail {
    if (this.createError !== undefined) {
      throw this.createError;
    }
    const deployment = deploymentFromRecord(input, 1, true);
    const retention = input.retentionPolicy;
    const site: SiteDetail = {
      id: input.siteId,
      name: input.name,
      slug: input.slug,
      isSystem: input.isSystem,
      activeDeploymentId: input.deploymentId,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
      retention,
      lifecycle: {
        status: "active",
        lastActivityAt: input.updatedAt,
        expiresAt: expiresAt(input.updatedAt, retention),
      },
      deployments: [deployment],
    };
    this.#sites.set(site.id, site);
    return structuredClone(site);
  }

  addAndActivateDeployment(input: AddDeploymentRecord) {
    if (this.deleteBeforeAddResult) {
      this.#sites.delete(input.siteId);
      return { kind: "missing" } as const;
    }
    if (this.addError !== undefined) {
      if (this.deleteBeforeAddError) {
        this.#sites.delete(input.siteId);
      }
      throw this.addError;
    }
    const site = this.#sites.get(input.siteId);
    if (site === undefined) {
      return { kind: "missing" } as const;
    }
    if (site.lifecycle.status === "expired") {
      return { kind: "expired" } as const;
    }
    if (site.isSystem && !input.trustedSystemMutation) {
      return {
        kind: "system",
        activeDeploymentId: site.activeDeploymentId,
      } as const;
    }
    if (
      !input.force &&
      site.activeDeploymentId !== input.expectedActiveDeploymentId
    ) {
      return {
        kind: "conflict",
        actualActiveDeploymentId: site.activeDeploymentId,
      } as const;
    }
    for (const deployment of site.deployments) {
      deployment.isActive = false;
    }
    site.deployments.unshift(
      deploymentFromRecord(input, site.deployments.length + 1, true),
    );
    site.activeDeploymentId = input.deploymentId;
    refreshActivity(site, input.updatedAt);
    return { kind: "updated", site: structuredClone(site) } as const;
  }

  activateDeployment(siteId: string, deploymentId: string, updatedAt: string) {
    if (this.deleteDuringActivation) {
      this.#sites.delete(siteId);
      return { kind: "missing" } as const;
    }
    const site = this.#sites.get(siteId);
    if (site === undefined) {
      return { kind: "missing" } as const;
    }
    if (site.isSystem) {
      return {
        kind: "system",
        activeDeploymentId: site.activeDeploymentId,
      } as const;
    }
    if (site.lifecycle.status === "expired") {
      return { kind: "expired" } as const;
    }
    if (
      !site.deployments.some((deployment) => deployment.id === deploymentId)
    ) {
      return { kind: "missing" } as const;
    }
    for (const deployment of site.deployments) {
      deployment.isActive = deployment.id === deploymentId;
    }
    site.activeDeploymentId = deploymentId;
    refreshActivity(site, updatedAt);
    return { kind: "updated", site: structuredClone(site) } as const;
  }

  recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean {
    const site = this.#sites.get(input.siteId);
    if (
      site === undefined ||
      site.lifecycle.status !== "active" ||
      site.activeDeploymentId !== input.expectedDeploymentId
    ) {
      return false;
    }
    refreshActivity(site, input.accessedAt, false);
    return true;
  }

  updateRetention(input: {
    siteId: string;
    policy: RetentionPolicy;
    activityAt: string;
  }) {
    const site = this.#sites.get(input.siteId);
    if (site === undefined) {
      return { kind: "missing" } as const;
    }
    if (site.isSystem) {
      return { kind: "system" } as const;
    }
    if (site.lifecycle.status === "expired") {
      return { kind: "expired" } as const;
    }
    site.retention = input.policy;
    refreshActivity(site, input.activityAt);
    return { kind: "updated", site: structuredClone(site) } as const;
  }

  restore(siteId: string, restoredAt: string) {
    const site = this.#sites.get(siteId);
    if (site === undefined) {
      return { kind: "missing" } as const;
    }
    if (site.isSystem) {
      return { kind: "system" } as const;
    }
    if (site.lifecycle.status === "active") {
      return { kind: "active" } as const;
    }
    if (site.lifecycle.purgeAfter <= restoredAt) {
      return { kind: "graceElapsed" } as const;
    }
    site.lifecycle = {
      status: "active",
      lastActivityAt: restoredAt,
      expiresAt: expiresAt(restoredAt, site.retention),
    };
    site.updatedAt = restoredAt;
    return { kind: "restored", site: structuredClone(site) } as const;
  }

  expireDueSites(expiredAt: string, purgeAfter: string): number {
    let expiredCount = 0;
    for (const site of this.#sites.values()) {
      if (
        !site.isSystem &&
        site.lifecycle.status === "active" &&
        site.lifecycle.expiresAt !== null &&
        site.lifecycle.expiresAt <= expiredAt
      ) {
        site.lifecycle = {
          status: "expired",
          lastActivityAt: site.lifecycle.lastActivityAt,
          expiredAt,
          purgeAfter,
        };
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  listDuePurgeCandidates(now: string) {
    return [...this.#sites.values()].flatMap((site) =>
      !site.isSystem &&
      site.lifecycle.status === "expired" &&
      site.lifecycle.purgeAfter <= now
        ? [{ siteId: site.id, expectedPurgeAfter: site.lifecycle.purgeAfter }]
        : [],
    );
  }

  deleteExpiredIfDue(input: {
    siteId: string;
    expectedPurgeAfter: string;
    now: string;
  }): boolean {
    const site = this.#sites.get(input.siteId);
    if (
      site === undefined ||
      site.isSystem ||
      site.lifecycle.status !== "expired" ||
      site.lifecycle.purgeAfter !== input.expectedPurgeAfter ||
      site.lifecycle.purgeAfter > input.now
    ) {
      return false;
    }
    return this.#sites.delete(input.siteId);
  }

  delete(siteId: string): DeleteSiteResult {
    const site = this.#sites.get(siteId);
    if (site === undefined) {
      return { kind: "missing" };
    }
    if (site.isSystem) {
      return { kind: "system", isSystem: true };
    }
    this.#sites.delete(siteId);
    return { kind: "deleted" };
  }

  listReferencedDeploymentKeys(): ReadonlySet<string> {
    return new Set(
      [...this.#sites.values()].flatMap((site) =>
        site.deployments.map((deployment) => `${site.id}/${deployment.id}`),
      ),
    );
  }
}

function refreshActivity(
  site: SiteDetail,
  requestedAt: string,
  updateSiteTimestamp = true,
): void {
  if (site.lifecycle.status !== "active") {
    throw new Error("Cannot refresh an expired fixture site");
  }
  const activityAt =
    site.lifecycle.lastActivityAt >= requestedAt
      ? site.lifecycle.lastActivityAt
      : requestedAt;
  site.lifecycle = {
    status: "active",
    lastActivityAt: activityAt,
    expiresAt: expiresAt(activityAt, site.retention),
  };
  if (updateSiteTimestamp && site.updatedAt < requestedAt) {
    site.updatedAt = requestedAt;
  }
}

function expiresAt(
  timestamp: string,
  retention: RetentionPolicy,
): string | null {
  if (retention.mode === "forever") {
    return null;
  }
  const value = new Date(timestamp);
  value.setUTCDate(value.getUTCDate() + retention.days);
  return value.toISOString();
}

function deploymentFromRecord(
  input: (CreateSiteRecord | AddDeploymentRecord) & { siteId: string },
  versionNumber: number,
  isActive: boolean,
): Deployment {
  return {
    id: input.deploymentId,
    siteId: input.siteId,
    versionNumber,
    label:
      input.label ??
      (versionNumber === 1
        ? "Initial deployment"
        : `Deployment ${versionNumber}`),
    sourceKind: input.sourceKind,
    sourceFilename: input.sourceFilename,
    fileCount: input.fileCount,
    totalBytes: input.totalBytes,
    createdAt: input.createdAt,
    isActive,
  };
}
