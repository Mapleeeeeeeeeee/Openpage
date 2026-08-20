import { randomUUID } from "node:crypto";

import {
  DEFAULT_SITE_RETENTION_DAYS,
  deploymentLabelInputSchema,
  retentionPolicySchema,
  type RetentionPolicy,
  type SiteDetailResponse,
} from "@static-html-publishing/contracts";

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
import type {
  CreateSiteInput,
  CreateSystemSiteInput,
  IdGenerator,
  PublishDeploymentInput,
  ServiceClock,
  ServiceLogger,
} from "../domain/models.js";
import {
  SlugConflictError as RepositorySlugConflictError,
  type SiteRepository,
} from "../repositories/site-repository.js";
import {
  ArtifactStorageError,
  type ArtifactStorage,
  type PreparedDeployment,
  type UploadStream,
} from "../storage/artifact-storage.js";
import { SiteQueryService } from "./site-query-service.js";
import {
  InProcessDataMutationCoordinator,
  type DataMutationCoordinator,
} from "./data-mutation-coordinator.js";

const systemClock: ServiceClock = { now: () => new Date() };
const uuidGenerator: IdGenerator = { generate: randomUUID };

export type PublishingServiceOptions = {
  repository: SiteRepository;
  storage: ArtifactStorage;
  artifactPublicBaseUrl: string;
  clock?: ServiceClock;
  idGenerator?: IdGenerator;
  logger?: ServiceLogger;
  mutationCoordinator?: DataMutationCoordinator;
  defaultSiteRetentionDays?: number;
  operationObserver?: PublishingOperationObserver;
};

export interface PublishingOperationObserver {
  deploymentPublishFailed(input: {
    siteId: string;
    deploymentId: string;
    error: unknown;
  }): void;
}

export class PublishingService {
  readonly #repository: SiteRepository;
  readonly #storage: ArtifactStorage;
  readonly #queries: SiteQueryService;
  readonly #clock: ServiceClock;
  readonly #idGenerator: IdGenerator;
  readonly #logger: ServiceLogger;
  readonly #mutationCoordinator: DataMutationCoordinator;
  readonly #defaultRetentionPolicy: RetentionPolicy;
  readonly #operationObserver: PublishingOperationObserver;

  public constructor(options: PublishingServiceOptions) {
    this.#repository = options.repository;
    this.#storage = options.storage;
    this.#queries = new SiteQueryService(
      options.repository,
      options.artifactPublicBaseUrl,
    );
    this.#clock = options.clock ?? systemClock;
    this.#idGenerator = options.idGenerator ?? uuidGenerator;
    this.#logger = options.logger ?? console;
    this.#mutationCoordinator =
      options.mutationCoordinator ?? new InProcessDataMutationCoordinator();
    this.#defaultRetentionPolicy = retentionPolicySchema.parse({
      mode: "finite",
      days: options.defaultSiteRetentionDays ?? DEFAULT_SITE_RETENTION_DAYS,
    });
    this.#operationObserver = options.operationObserver ?? {
      deploymentPublishFailed: () => undefined,
    };
  }

  public async createSite(input: CreateSiteInput): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(
      async () => await this.#createSite(input, false),
    );
  }

  public async createSystemSite(
    input: CreateSystemSiteInput,
  ): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(
      async () => await this.#createSite(input, true),
    );
  }

  async #createSite(
    input: CreateSiteInput | CreateSystemSiteInput,
    isSystem: boolean,
  ): Promise<SiteDetailResponse> {
    const label = "label" in input ? normalizeLabel(input.label) : null;
    const retentionPolicy = isSystem
      ? ({ mode: "forever" } as const)
      : retentionPolicySchema.parse(
          "retention" in input && input.retention !== undefined
            ? input.retention
            : this.#defaultRetentionPolicy,
        );
    const prepared = await this.#prepareUpload(input.upload);
    const siteId = this.#idGenerator.generate();
    const deploymentId = this.#idGenerator.generate();
    const timestamp = this.#clock.now().toISOString();
    const name = input.name ?? siteId;
    const slug = input.slug ?? siteId;

    await this.#promote(prepared, siteId, deploymentId);
    try {
      const site = this.#repository.createWithInitialDeployment({
        siteId,
        deploymentId,
        label,
        name,
        slug,
        isSystem,
        retentionPolicy,
        sourceKind: prepared.sourceKind,
        sourceFilename: prepared.sourceFilename,
        fileCount: prepared.fileCount,
        totalBytes: prepared.totalBytes,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return this.#queries.mapDetail(site);
    } catch (error: unknown) {
      await this.#compensatePromotedDeployment(siteId, deploymentId);
      if (error instanceof RepositorySlugConflictError) {
        throw new SlugConflictDomainError(slug);
      }
      throw error;
    } finally {
      await this.#discardAfterPromotion(prepared.operationId);
    }
  }

  public async publishDeployment(
    siteId: string,
    input: PublishDeploymentInput,
  ): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(
      async () => await this.#publishDeployment(siteId, input, false),
    );
  }

  public async publishSystemDeployment(
    siteId: string,
    input: {
      upload: UploadStream;
      expectedActiveDeploymentId: string;
    },
  ): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(
      async () =>
        await this.#publishDeployment(
          siteId,
          {
            upload: input.upload,
            expectedActiveDeploymentId: input.expectedActiveDeploymentId,
            force: true,
          },
          true,
        ),
    );
  }

  async #publishDeployment(
    siteId: string,
    input: PublishDeploymentInput,
    isTrustedSystemMutation: boolean,
  ): Promise<SiteDetailResponse> {
    if (!this.#repository.exists(siteId)) {
      throw new SiteNotFoundError(siteId);
    }

    const label = normalizeLabel(input.label);
    const prepared = await this.#prepareUpload(input.upload);
    const deploymentId = this.#idGenerator.generate();
    const timestamp = this.#clock.now().toISOString();

    await this.#promote(prepared, siteId, deploymentId);
    try {
      const result = this.#repository.addAndActivateDeployment({
        siteId,
        deploymentId,
        label,
        sourceKind: prepared.sourceKind,
        sourceFilename: prepared.sourceFilename,
        fileCount: prepared.fileCount,
        totalBytes: prepared.totalBytes,
        createdAt: timestamp,
        updatedAt: timestamp,
        expectedActiveDeploymentId: input.expectedActiveDeploymentId,
        force: input.force,
        trustedSystemMutation: isTrustedSystemMutation,
      });
      if (result.kind === "missing") {
        throw new SiteNotFoundError(siteId);
      }
      if (result.kind === "expired") {
        throw new SiteExpiredError(siteId);
      }
      if (result.kind === "system") {
        throw new SystemSiteImmutableError(siteId);
      }
      if (result.kind === "conflict") {
        throw new StaleDeploymentError(
          siteId,
          input.expectedActiveDeploymentId,
          result.actualActiveDeploymentId,
        );
      }
      return this.#queries.mapDetail(result.site);
    } catch (error: unknown) {
      await this.#compensatePromotedDeployment(siteId, deploymentId);
      if (
        error instanceof SiteNotFoundError ||
        error instanceof SiteExpiredError ||
        error instanceof SystemSiteImmutableError ||
        error instanceof StaleDeploymentError
      ) {
        throw error;
      }
      if (!this.#repository.exists(siteId)) {
        throw new SiteNotFoundError(siteId);
      }
      throw error;
    } finally {
      await this.#discardAfterPromotion(prepared.operationId);
    }
  }

  public async rollback(
    siteId: string,
    deploymentId: string,
  ): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(async () => {
      const result = this.#repository.activateDeployment(
        siteId,
        deploymentId,
        this.#clock.now().toISOString(),
      );
      if (result.kind === "updated") {
        return this.#queries.mapDetail(result.site);
      }
      if (result.kind === "expired") {
        throw new SiteExpiredError(siteId);
      }
      if (result.kind === "system") {
        throw new SystemSiteImmutableError(siteId);
      }
      if (!this.#repository.exists(siteId)) {
        throw new SiteNotFoundError(siteId);
      }
      throw new DeploymentNotFoundError(siteId, deploymentId);
    });
  }

  public async deleteSite(siteId: string): Promise<void> {
    await this.#mutationCoordinator.runExclusive(async () => {
      const result = this.#repository.delete(siteId);
      if (result.kind === "missing") {
        throw new SiteNotFoundError(siteId);
      }
      if (result.kind === "system") {
        throw new SystemSiteImmutableError(siteId);
      }

      try {
        await this.#storage.removeSite(siteId);
      } catch (error: unknown) {
        this.#logger.warn(
          `Site '${siteId}' metadata was deleted, but its artifact cleanup failed`,
          error,
        );
      }
    });
  }

  async #prepareUpload(upload: UploadStream): Promise<PreparedDeployment> {
    try {
      return await this.#storage.prepareUpload(upload);
    } catch (error: unknown) {
      if (error instanceof ArtifactStorageError) {
        if (error.code === "LIMIT_EXCEEDED") {
          throw new LimitExceededError(error.message, error.details);
        }
        throw new InvalidArtifactError(error.message);
      }
      throw error;
    }
  }

  async #promote(
    prepared: PreparedDeployment,
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    try {
      await this.#storage.promote(prepared, siteId, deploymentId);
    } catch (error: unknown) {
      try {
        await this.#storage.discard(prepared.operationId);
      } catch (cleanupError: unknown) {
        this.#logger.warn(
          `Upload operation '${prepared.operationId}' cleanup failed after promotion failed`,
          cleanupError,
        );
      }
      this.#operationObserver.deploymentPublishFailed({
        siteId,
        deploymentId,
        error,
      });
      throw error;
    }
  }

  async #compensatePromotedDeployment(
    siteId: string,
    deploymentId: string,
  ): Promise<void> {
    try {
      await this.#storage.removeDeployment(siteId, deploymentId);
    } catch (error: unknown) {
      this.#logger.warn(
        `Deployment '${siteId}/${deploymentId}' cleanup failed after metadata write failed`,
        error,
      );
    }
  }

  async #discardAfterPromotion(operationId: string): Promise<void> {
    try {
      await this.#storage.discard(operationId);
    } catch (error: unknown) {
      this.#logger.warn(
        `Upload operation '${operationId}' cleanup failed after publishing`,
        error,
      );
    }
  }
}

function normalizeLabel(label: string | undefined): string | null {
  return label === undefined ? null : deploymentLabelInputSchema.parse(label);
}
