import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  createAuditAttemptInput,
  type AuditAttemptIntent,
  type AuditIdentity,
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
import type { OperationContextStore } from "../observability/operation-context.js";
import {
  auditIdentityFromContext,
  auditOutcomeForError,
  createAuditAttemptToken,
  type AuditAttemptObserver,
} from "./audit-attempt-observer.js";
import { type MetricsObserver } from "../observability/metrics.js";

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
  operationContextStore?: OperationContextStore;
  auditAttemptObserver: Pick<AuditAttemptObserver, "recordOnce">;
  metrics: MetricsObserver;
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
  readonly #operationContextStore: OperationContextStore | undefined;
  readonly #auditAttemptObserver: Pick<AuditAttemptObserver, "recordOnce">;
  readonly #metrics: MetricsObserver;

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
      options.mutationCoordinator ??
      new InProcessDataMutationCoordinator(options.metrics);
    this.#defaultRetentionPolicy = retentionPolicySchema.parse({
      mode: "finite",
      days: options.defaultSiteRetentionDays ?? DEFAULT_SITE_RETENTION_DAYS,
    });
    this.#operationObserver = options.operationObserver ?? {
      deploymentPublishFailed: () => undefined,
    };
    this.#operationContextStore = options.operationContextStore;
    this.#auditAttemptObserver = options.auditAttemptObserver;
    this.#metrics = options.metrics;
  }

  public async createSite(input: CreateSiteInput): Promise<SiteDetailResponse> {
    return await this.#withPublishMetrics(
      input.upload,
      async () => await this.#createSiteAttempt(input),
    );
  }

  async #createSiteAttempt(
    input: CreateSiteInput,
  ): Promise<SiteDetailResponse> {
    const identity = this.#auditIdentity(false);
    const token = createAuditAttemptToken();
    let allocatedSiteId: string | null = null;
    try {
      return await this.#mutationCoordinator.runExclusive(
        async () =>
          await this.#createSite(input, false, identity, (siteId) => {
            allocatedSiteId = siteId;
          }),
        "createSite",
      );
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "site.created",
          resourceType: "site",
          resourceId: allocatedSiteId,
          metadata: { siteId: allocatedSiteId, isSystem: false },
        },
        error,
      );
      throw error;
    }
  }

  public async createSystemSite(
    input: CreateSystemSiteInput,
  ): Promise<SiteDetailResponse> {
    return await this.#withPublishMetrics(
      input.upload,
      async () => await this.#createSystemSiteAttempt(input),
    );
  }

  async #createSystemSiteAttempt(
    input: CreateSystemSiteInput,
  ): Promise<SiteDetailResponse> {
    const identity = this.#auditIdentity(true);
    const token = createAuditAttemptToken();
    let allocatedSiteId: string | null = null;
    try {
      return await this.#mutationCoordinator.runExclusive(
        async () =>
          await this.#createSite(input, true, identity, (siteId) => {
            allocatedSiteId = siteId;
          }),
        "createSite",
      );
    } catch (error: unknown) {
      const attemptedSiteId = allocatedSiteId ?? randomUUID();
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "system_demo.seeded",
          resourceType: "site",
          resourceId: attemptedSiteId,
          metadata: { siteId: attemptedSiteId, isSystem: true },
        },
        error,
      );
      throw error;
    }
  }

  async #createSite(
    input: CreateSiteInput | CreateSystemSiteInput,
    isSystem: boolean,
    auditIdentity: AuditIdentity,
    noteAllocatedSite: (siteId: string) => void,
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
    noteAllocatedSite(siteId);
    const timestamp = this.#clock.now().toISOString();
    const name = input.name ?? siteId;
    const slug = input.slug ?? siteId;

    await this.#promote(prepared, siteId, deploymentId);
    try {
      const record = {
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
      };
      const audit = isSystem
        ? ({
            ...auditIdentity,
            action: "system_demo.seeded",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, deploymentId, version: 1, isSystem: true },
          } as const)
        : ({
            ...auditIdentity,
            action: "site.created",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, deploymentId, version: 1, isSystem: false },
          } as const);
      const site = this.#repository.createWithInitialDeployment(record, audit);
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
    return await this.#withPublishMetrics(
      input.upload,
      async () => await this.#publishDeploymentAttempt(siteId, input),
    );
  }

  async #publishDeploymentAttempt(
    siteId: string,
    input: PublishDeploymentInput,
  ): Promise<SiteDetailResponse> {
    const identity = this.#auditIdentity(false);
    const token = createAuditAttemptToken();
    const attemptState = {
      actualActiveDeploymentId: null as string | null,
      isSystem: false,
    };
    try {
      return await this.#mutationCoordinator.runExclusive(
        async () =>
          await this.#publishDeployment(
            siteId,
            input,
            false,
            identity,
            attemptState,
          ),
        "publishDeployment",
      );
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "deployment.published",
          resourceType: "site",
          resourceId: siteId,
          metadata: {
            siteId,
            expectedActiveDeploymentId: input.expectedActiveDeploymentId,
            actualActiveDeploymentId: attemptState.actualActiveDeploymentId,
            isSystem: attemptState.isSystem,
          },
        },
        error,
      );
      throw error;
    }
  }

  public async publishSystemDeployment(
    siteId: string,
    input: {
      upload: UploadStream;
      expectedActiveDeploymentId: string;
    },
  ): Promise<SiteDetailResponse> {
    return await this.#withPublishMetrics(
      input.upload,
      async () => await this.#publishSystemDeploymentAttempt(siteId, input),
    );
  }

  async #publishSystemDeploymentAttempt(
    siteId: string,
    input: {
      upload: UploadStream;
      expectedActiveDeploymentId: string;
    },
  ): Promise<SiteDetailResponse> {
    const identity = this.#auditIdentity(true);
    const token = createAuditAttemptToken();
    const attemptState = {
      actualActiveDeploymentId: null as string | null,
      isSystem: true,
    };
    try {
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
            identity,
            attemptState,
          ),
        "publishDeployment",
      );
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "system_demo.updated",
          resourceType: "site",
          resourceId: siteId,
          metadata: { siteId, isSystem: true },
        },
        error,
      );
      throw error;
    }
  }

  async #publishDeployment(
    siteId: string,
    input: PublishDeploymentInput,
    isTrustedSystemMutation: boolean,
    auditIdentity: AuditIdentity,
    attemptState: {
      actualActiveDeploymentId: string | null;
      isSystem: boolean;
    },
  ): Promise<SiteDetailResponse> {
    if (!this.#repository.exists(siteId)) {
      throw new SiteNotFoundError(siteId);
    }

    const label = normalizeLabel(input.label);
    const prepared = await this.#prepareUpload(input.upload);
    const deploymentId = this.#idGenerator.generate();
    const timestamp = this.#clock.now().toISOString();
    const version = 1;

    await this.#promote(prepared, siteId, deploymentId);
    try {
      const record = {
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
      };
      const audit = isTrustedSystemMutation
        ? ({
            ...auditIdentity,
            action: "system_demo.updated",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, deploymentId, version, isSystem: true },
          } as const)
        : ({
            ...auditIdentity,
            action: "deployment.published",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: {
              siteId,
              deploymentId,
              version,
              expectedActiveDeploymentId: input.expectedActiveDeploymentId,
              actualActiveDeploymentId: deploymentId,
              isSystem: false,
            },
          } as const);
      const result = this.#repository.addAndActivateDeployment(record, audit);
      if (result.kind === "missing") {
        throw new SiteNotFoundError(siteId);
      }
      if (result.kind === "expired") {
        throw new SiteExpiredError(siteId);
      }
      if (result.kind === "system") {
        attemptState.actualActiveDeploymentId = result.activeDeploymentId;
        attemptState.isSystem = true;
        throw new SystemSiteImmutableError(siteId);
      }
      if (result.kind === "conflict") {
        attemptState.actualActiveDeploymentId = result.actualActiveDeploymentId;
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
    const identity = this.#auditIdentity(false);
    const token = createAuditAttemptToken();
    const attemptState = {
      actualActiveDeploymentId: null as string | null,
      isSystem: false,
    };
    try {
      return await this.#mutationCoordinator.runExclusive(async () => {
        const result = this.#repository.activateDeployment(
          siteId,
          deploymentId,
          this.#clock.now().toISOString(),
          {
            ...identity,
            action: "deployment.rolled_back",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: {
              siteId,
              deploymentId,
              expectedActiveDeploymentId: deploymentId,
              actualActiveDeploymentId: deploymentId,
              isSystem: false,
            },
          },
        );
        if (result.kind === "updated") {
          return this.#queries.mapDetail(result.site);
        }
        if (result.kind === "expired") {
          throw new SiteExpiredError(siteId);
        }
        if (result.kind === "system") {
          attemptState.actualActiveDeploymentId = result.activeDeploymentId;
          attemptState.isSystem = true;
          throw new SystemSiteImmutableError(siteId);
        }
        if (!this.#repository.exists(siteId)) {
          throw new SiteNotFoundError(siteId);
        }
        throw new DeploymentNotFoundError(siteId, deploymentId);
      }, "rollbackDeployment");
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "deployment.rolled_back",
          resourceType: "site",
          resourceId: siteId,
          metadata: {
            siteId,
            deploymentId,
            expectedActiveDeploymentId: attemptState.actualActiveDeploymentId,
            actualActiveDeploymentId: attemptState.actualActiveDeploymentId,
            isSystem: attemptState.isSystem,
          },
        },
        error,
      );
      throw error;
    }
  }

  public async deleteSite(siteId: string): Promise<void> {
    const identity = this.#auditIdentity(false);
    const token = createAuditAttemptToken();
    let attemptIsSystem = false;
    try {
      await this.#mutationCoordinator.runExclusive(async () => {
        const result = this.#repository.delete(siteId, {
          ...identity,
          action: "site.deleted",
          outcome: "succeeded",
          errorCode: null,
          resourceType: "site",
          resourceId: siteId,
          metadata: { siteId, isSystem: false },
        });
        if (result.kind === "missing") {
          throw new SiteNotFoundError(siteId);
        }
        if (result.kind === "system") {
          attemptIsSystem = result.isSystem;
          throw new SystemSiteImmutableError(siteId);
        }

        try {
          await this.#storage.removeSite(siteId);
        } catch (error: unknown) {
          this.#metrics.cleanupFailed("storage", "cleanup");
          this.#logger.warn(
            `Site '${siteId}' metadata was deleted, but its artifact cleanup failed`,
            error,
          );
        }
      }, "deleteSite");
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "site.deleted",
          resourceType: "site",
          resourceId: siteId,
          metadata: { siteId, isSystem: attemptIsSystem },
        },
        error,
      );
      throw error;
    }
  }

  #auditIdentity(isSystem: boolean): AuditIdentity {
    return auditIdentityFromContext({
      contextStore: this.#operationContextStore,
      occurredAt: this.#clock.now(),
      fallbackActor: isSystem ? "system" : "anonymous",
    });
  }

  #recordAttempt(
    token: object,
    intent: AuditAttemptIntent,
    error: unknown,
  ): void {
    this.#auditAttemptObserver.recordOnce(
      token,
      createAuditAttemptInput(intent, auditOutcomeForError(error)),
    );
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
        this.#metrics.cleanupFailed("storage", "cleanup");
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
      this.#metrics.cleanupFailed("storage", "compensation");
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
      this.#metrics.cleanupFailed("storage", "cleanup");
      this.#logger.warn(
        `Upload operation '${operationId}' cleanup failed after publishing`,
        error,
      );
    }
  }

  async #withPublishMetrics<T>(
    upload: UploadStream,
    operation: () => Promise<T>,
  ): Promise<T> {
    const sourceKind = sourceKindFromFilename(upload.filename);
    const startedAt = performance.now();
    try {
      const result = await operation();
      this.#metrics.publishCompleted({
        sourceKind,
        outcome: "succeeded",
        durationSeconds: (performance.now() - startedAt) / 1_000,
      });
      return result;
    } catch (error: unknown) {
      this.#metrics.publishCompleted({
        sourceKind,
        outcome: outcomeForMetric(error),
        durationSeconds: (performance.now() - startedAt) / 1_000,
      });
      throw error;
    }
  }
}

function sourceKindFromFilename(filename: string): "html" | "zip" {
  return filename.toLowerCase().endsWith(".zip") ? "zip" : "html";
}

function outcomeForMetric(error: unknown): "rejected" | "failed" {
  return auditOutcomeForError(error).outcome;
}

function normalizeLabel(label: string | undefined): string | null {
  return label === undefined ? null : deploymentLabelInputSchema.parse(label);
}
