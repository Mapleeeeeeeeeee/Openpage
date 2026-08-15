import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import {
  DeploymentNotFoundError,
  InvalidArtifactError,
  LimitExceededError,
  SiteNotFoundError,
  SlugConflictDomainError,
} from "../domain/errors.js";
import type { ServiceLogger } from "../domain/models.js";
import type { Deployment } from "../repositories/deployment-repository.js";
import {
  SlugConflictError as RepositorySlugConflictError,
  type ActiveSite,
  type AddDeploymentRecord,
  type CreateSiteRecord,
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

const SITE_ID = "00000000-0000-4000-8000-000000000001";
const FIRST_DEPLOYMENT_ID = "00000000-0000-4000-8000-000000000002";
const SECOND_DEPLOYMENT_ID = "00000000-0000-4000-8000-000000000003";
const OPERATION_ID = "00000000-0000-4000-8000-000000000004";
const NOW = new Date("2026-08-14T04:00:00.000Z");

describe("PublishingService", () => {
  it("creates a site whose first immutable deployment is active", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);

    const result = await context.service.createSite({
      name: "Handbook",
      slug: "handbook",
      isSystem: false,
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
      deployments: [
        {
          id: FIRST_DEPLOYMENT_ID,
          versionNumber: 1,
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
    });
    expect(context.repository.findDetailById(SITE_ID)?.isSystem).toBe(true);
  });

  it("publishes a new active deployment and preserves the previous deployment", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);

    const result = await context.service.publishDeployment(SITE_ID, htmlUpload());

    expect(result.activeDeploymentId).toBe(SECOND_DEPLOYMENT_ID);
    expect(result.deployments).toEqual([
      expect.objectContaining({
        id: SECOND_DEPLOYMENT_ID,
        versionNumber: 2,
        isActive: true,
      }),
      expect.objectContaining({
        id: FIRST_DEPLOYMENT_ID,
        versionNumber: 1,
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

    const publishing = context.service.publishDeployment(SITE_ID, htmlUpload());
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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
    ).rejects.toBeInstanceOf(InvalidArtifactError);

    expect(context.repository.findDetailById(SITE_ID)?.activeDeploymentId).toBe(
      FIRST_DEPLOYMENT_ID,
    );
    expect(context.repository.findDetailById(SITE_ID)?.deployments).toHaveLength(1);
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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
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
    context.repository.createError = new RepositorySlugConflictError("handbook");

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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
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
    await context.service.publishDeployment(SITE_ID, htmlUpload());

    const result = await context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);

    expect(result.activeDeploymentId).toBe(FIRST_DEPLOYMENT_ID);
    expect(result.deployments).toHaveLength(2);
    expect(result.deployments.filter((deployment) => deployment.isActive)).toEqual([
      expect.objectContaining({ id: FIRST_DEPLOYMENT_ID }),
    ]);
    expect(context.storage.activeKeys).toHaveLength(2);
  });

  it("returns the same state when rollback targets the active deployment", async () => {
    const context = createContext([SITE_ID, FIRST_DEPLOYMENT_ID]);
    await createInitialSite(context);

    const result = await context.service.rollback(SITE_ID, FIRST_DEPLOYMENT_ID);

    expect(result.updatedAt).toBe(NOW.toISOString());
    expect(result.deployments).toHaveLength(1);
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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
    ).rejects.toBeInstanceOf(SiteNotFoundError);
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
  });

  it("publishes and rolls back without reading the full deployment history", async () => {
    const context = createContext([
      SITE_ID,
      FIRST_DEPLOYMENT_ID,
      SECOND_DEPLOYMENT_ID,
    ]);
    await createInitialSite(context);

    context.repository.resetReadCounts();
    await context.service.publishDeployment(SITE_ID, htmlUpload());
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
      context.service.publishDeployment(SITE_ID, htmlUpload()),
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
  });

  it("uses production clock and UUID defaults when dependencies are not overridden", async () => {
    const repository = new InMemorySiteRepository();
    const storage = new InMemoryArtifactStorage();
    const service = new PublishingService({
      repository,
      storage,
      artifactPublicBaseUrl: "http://127.0.0.1:3001",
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
  it("maps list, detail, and active lookup from repository state", async () => {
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
    expect(queries.findActiveBySlug("handbook")).toEqual({
      siteId: SITE_ID,
      activeDeploymentId: FIRST_DEPLOYMENT_ID,
      deploymentKey: `${SITE_ID}/${FIRST_DEPLOYMENT_ID}`,
    });
  });

  it("reports a missing detail and returns null for a missing active slug", () => {
    const context = createContext([]);
    const queries = new SiteQueryService(
      context.repository,
      "http://127.0.0.1:3001",
    );

    expect(() => queries.getSite(SITE_ID)).toThrow(SiteNotFoundError);
    expect(queries.findActiveBySlug("missing")).toBeNull();
  });
});

type TestContext = ReturnType<typeof createContext>;

function createContext(
  ids: string[],
  mutationCoordinator?: DataMutationCoordinator,
) {
  const repository = new InMemorySiteRepository();
  const storage = new InMemoryArtifactStorage();
  const warnings: Array<{ message: string; error: unknown }> = [];
  const logger: ServiceLogger = {
    warn(message, error) {
      warnings.push({ message, error });
    },
  };
  const idQueue = [...ids];
  const service = new PublishingService({
    repository,
    storage,
    artifactPublicBaseUrl: "http://127.0.0.1:3001",
    clock: { now: () => NOW },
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
  });
  return { repository, storage, service, warnings };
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
  deleteDuringActivation = false;

  list(): SiteSummary[] {
    return [...this.#sites.values()].map(({ deployments: _deployments, ...site }) => site);
  }

  exists(siteId: string): boolean {
    return this.#sites.has(siteId);
  }

  findDetailById(siteId: string): SiteDetail | null {
    this.detailReadCount += 1;
    const site = this.#sites.get(siteId);
    return site === undefined ? null : structuredClone(site);
  }

  resetReadCounts(): void {
    this.detailReadCount = 0;
  }

  findActiveBySlug(slug: string): ActiveSite | null {
    const site = [...this.#sites.values()].find((candidate) => candidate.slug === slug);
    return site === undefined
      ? null
      : {
          siteId: site.id,
          activeDeploymentId: site.activeDeploymentId,
          deploymentKey: `${site.id}/${site.activeDeploymentId}`,
        };
  }

  createWithInitialDeployment(input: CreateSiteRecord): SiteDetail {
    if (this.createError !== undefined) {
      throw this.createError;
    }
    const deployment = deploymentFromRecord(input, 1, true);
    const site: SiteDetail = {
      id: input.siteId,
      name: input.name,
      slug: input.slug,
      isSystem: input.isSystem,
      activeDeploymentId: input.deploymentId,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
      deployments: [deployment],
    };
    this.#sites.set(site.id, site);
    return structuredClone(site);
  }

  addAndActivateDeployment(input: AddDeploymentRecord): SiteDetail {
    if (this.addError !== undefined) {
      if (this.deleteBeforeAddError) {
        this.#sites.delete(input.siteId);
      }
      throw this.addError;
    }
    const site = this.#sites.get(input.siteId);
    if (site === undefined) {
      throw new Error("Site disappeared");
    }
    for (const deployment of site.deployments) {
      deployment.isActive = false;
    }
    site.deployments.unshift(
      deploymentFromRecord(input, site.deployments.length + 1, true),
    );
    site.activeDeploymentId = input.deploymentId;
    site.updatedAt = input.updatedAt;
    return structuredClone(site);
  }

  activateDeployment(
    siteId: string,
    deploymentId: string,
    updatedAt: string,
  ): SiteDetail | null {
    if (this.deleteDuringActivation) {
      this.#sites.delete(siteId);
      return null;
    }
    const site = this.#sites.get(siteId);
    const target = site?.deployments.find(
      (deployment) => deployment.id === deploymentId,
    );
    if (site === undefined || target === undefined) {
      return null;
    }
    if (site.activeDeploymentId === deploymentId) {
      return structuredClone(site);
    }
    for (const deployment of site.deployments) {
      deployment.isActive = deployment.id === deploymentId;
    }
    site.activeDeploymentId = deploymentId;
    site.updatedAt = updatedAt;
    return structuredClone(site);
  }

  delete(siteId: string): boolean {
    return this.#sites.delete(siteId);
  }

  listReferencedDeploymentKeys(): ReadonlySet<string> {
    return new Set(
      [...this.#sites.values()].flatMap((site) =>
        site.deployments.map((deployment) => `${site.id}/${deployment.id}`),
      ),
    );
  }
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
    sourceKind: input.sourceKind,
    sourceFilename: input.sourceFilename,
    fileCount: input.fileCount,
    totalBytes: input.totalBytes,
    createdAt: input.createdAt,
    isActive,
  };
}
