import type {
  AuditAttemptInput,
  AuditIdentity,
  RetentionPolicy,
  SiteDetailResponse,
} from "@static-html-publishing/contracts";
import { performance } from "node:perf_hooks";

import {
  SiteExpiredError,
  SiteNotExpiredError,
  SiteNotFoundError,
  SystemSiteImmutableError,
} from "../domain/errors.js";
import type { ServiceClock } from "../domain/models.js";
import { calculatePurgeAfter } from "../domain/site-retention.js";
import type { SiteRepository } from "../repositories/site-repository.js";
import type { ArtifactStorage } from "../storage/artifact-storage.js";
import type { DataMutationCoordinator } from "./data-mutation-coordinator.js";
import type { SiteQueryService } from "./site-query-service.js";
import type { OperationContextStore } from "../observability/operation-context.js";
import {
  auditIdentityFromContext,
  auditOutcomeForError,
  createAuditAttemptToken,
  type AuditAttemptObserver,
} from "./audit-attempt-observer.js";
import {
  NOOP_METRICS,
  type MetricsObserver,
} from "../observability/metrics.js";

const systemClock: ServiceClock = { now: () => new Date() };

export type RetentionLogContext = Readonly<Record<string, unknown>>;

export interface RetentionLogger {
  warn(context: RetentionLogContext, message: string): void;
  error(context: RetentionLogContext, message: string): void;
}

export type SiteRetentionRepository = Pick<
  SiteRepository,
  | "updateRetention"
  | "restore"
  | "findDetailById"
  | "listDueExpireCandidates"
  | "expireDueSites"
  | "listDuePurgeCandidates"
  | "deleteExpiredIfDue"
>;

export type SiteDetailMapper = Pick<SiteQueryService, "mapDetail">;
export type SiteArtifactRemover = Pick<ArtifactStorage, "removeSite">;

export type SiteRetentionServiceOptions = {
  repository: SiteRetentionRepository;
  storage: SiteArtifactRemover;
  queryService: SiteDetailMapper;
  mutationCoordinator: DataMutationCoordinator;
  clock?: ServiceClock;
  logger?: RetentionLogger;
  operationContextStore?: OperationContextStore;
  auditAttemptObserver?: Pick<AuditAttemptObserver, "recordOnce">;
  metrics?: MetricsObserver;
};

export type RetentionSweepResult = {
  expiredSites: number;
  purgedSites: number;
  artifactCleanupFailures: number;
};

export class SiteRetentionService {
  readonly #repository: SiteRetentionRepository;
  readonly #storage: SiteArtifactRemover;
  readonly #queryService: SiteDetailMapper;
  readonly #mutationCoordinator: DataMutationCoordinator;
  readonly #clock: ServiceClock;
  readonly #logger: RetentionLogger;
  readonly #operationContextStore: OperationContextStore | undefined;
  readonly #auditAttemptObserver: Pick<AuditAttemptObserver, "recordOnce">;
  readonly #metrics: MetricsObserver;

  public constructor(options: SiteRetentionServiceOptions) {
    this.#repository = options.repository;
    this.#storage = options.storage;
    this.#queryService = options.queryService;
    this.#mutationCoordinator = options.mutationCoordinator;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? console;
    this.#operationContextStore = options.operationContextStore;
    this.#auditAttemptObserver = options.auditAttemptObserver ?? {
      recordOnce: () => undefined,
    };
    this.#metrics = options.metrics ?? NOOP_METRICS;
  }

  public async updatePolicy(
    siteId: string,
    policy: RetentionPolicy,
  ): Promise<SiteDetailResponse> {
    const occurredAt = this.#clock.now();
    const identity = this.#auditIdentity(false, occurredAt);
    const token = createAuditAttemptToken();
    let attemptIsSystem = false;
    try {
      return await this.#mutationCoordinator.runExclusive(async () => {
        const activityAt = occurredAt.toISOString();
        const result = this.#repository.updateRetention(
          {
            siteId,
            policy,
            activityAt,
          },
          {
            ...identity,
            action: "retention.changed",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: {
              siteId,
              retentionDays: policy.mode === "finite" ? policy.days : null,
              isSystem: false,
            },
          },
        );

        switch (result.kind) {
          case "updated":
            return this.#queryService.mapDetail(result.site);
          case "missing":
            throw new SiteNotFoundError(siteId);
          case "expired":
            throw new SiteExpiredError(siteId);
          case "system":
            attemptIsSystem = true;
            throw new SystemSiteImmutableError(siteId);
        }
      }, "updateRetention");
    } catch (error: unknown) {
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "retention.changed",
          resourceId: siteId,
          metadata: {
            siteId,
            retentionDays: policy.mode === "finite" ? policy.days : null,
            isSystem: attemptIsSystem,
          },
        },
        error,
      );
      throw error;
    }
  }

  public async restore(siteId: string): Promise<SiteDetailResponse> {
    const occurredAt = this.#clock.now();
    const identity = this.#auditIdentity(false, occurredAt);
    const token = createAuditAttemptToken();
    const retentionDays = 1;
    let attemptIsSystem = false;
    try {
      const result = await this.#mutationCoordinator.runExclusive(async () => {
        const result = this.#repository.restore(
          siteId,
          occurredAt.toISOString(),
          {
            ...identity,
            action: "site.restored",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, retentionDays, isSystem: false },
          },
        );

        switch (result.kind) {
          case "restored":
            return this.#queryService.mapDetail(result.site);
          case "missing":
          case "graceElapsed":
            throw new SiteNotFoundError(siteId);
          case "active":
            throw new SiteNotExpiredError(siteId);
          case "system":
            attemptIsSystem = true;
            throw new SystemSiteImmutableError(siteId);
        }
      }, "restoreSite");
      this.#metrics.retentionTransition("restored", "succeeded");
      return result;
    } catch (error: unknown) {
      this.#metrics.retentionTransition(
        "restored",
        auditOutcomeForError(error).outcome,
      );
      this.#recordAttempt(
        token,
        {
          ...identity,
          action: "site.restored",
          resourceId: siteId,
          metadata: { siteId, isSystem: attemptIsSystem },
        },
        error,
      );
      throw error;
    }
  }

  public async sweep(): Promise<RetentionSweepResult> {
    const now = this.#clock.now().toISOString();
    const purgeAfter = calculatePurgeAfter(now);
    const identity = this.#auditIdentity(true, new Date(now));
    const expireCandidates = this.#repository.listDueExpireCandidates(now);
    let expiredSites: number;
    try {
      expiredSites = await this.#mutationCoordinator.runExclusive(
        async () =>
          this.#repository.expireDueSites({
            expiredAt: now,
            purgeAfter,
            audit: identity,
          }),
        "retentionSweep",
      );
      for (let index = 0; index < expiredSites; index += 1) {
        this.#metrics.retentionTransition("expired", "succeeded");
      }
    } catch (error: unknown) {
      for (const candidate of expireCandidates) {
        this.#metrics.retentionTransition(
          "expired",
          auditOutcomeForError(error).outcome,
        );
        this.#recordAttempt(
          createAuditAttemptToken(),
          {
            ...identity,
            action: "site.expired",
            resourceId: candidate.siteId,
            metadata: {
              siteId: candidate.siteId,
              retentionDays: candidate.retentionDays,
              isSystem: false,
            },
          },
          error,
        );
      }
      throw error;
    }
    const candidates = this.#repository.listDuePurgeCandidates(now);
    let purgedSites = 0;
    let artifactCleanupFailures = 0;

    for (const candidate of candidates) {
      const purgeResult = await this.#mutationCoordinator
        .runExclusive(async () => {
          const deleted = this.#repository.deleteExpiredIfDue({
            siteId: candidate.siteId,
            expectedPurgeAfter: candidate.expectedPurgeAfter,
            now,
            audit: {
              ...identity,
              action: "site.purged",
              outcome: "succeeded",
              errorCode: null,
              resourceType: "site",
              resourceId: candidate.siteId,
              metadata: { siteId: candidate.siteId, isSystem: false },
            },
          });
          if (!deleted) {
            return { deleted: false, cleanupFailed: false } as const;
          }

          const removeStartedAt = performance.now();
          try {
            await this.#storage.removeSite(candidate.siteId);
            this.#metrics.storageCompleted({
              operation: "remove",
              outcome: "succeeded",
              durationSeconds: (performance.now() - removeStartedAt) / 1_000,
            });
            return { deleted: true, cleanupFailed: false } as const;
          } catch (error: unknown) {
            this.#metrics.storageCompleted({
              operation: "remove",
              outcome: "failed",
              durationSeconds: (performance.now() - removeStartedAt) / 1_000,
            });
            this.#metrics.cleanupFailed("retention", "cleanup");
            this.#logger.warn(
              {
                event: "retention_artifact_cleanup_failed",
                siteId: candidate.siteId,
                expectedPurgeAfter: candidate.expectedPurgeAfter,
                err: error,
              },
              "Expired site metadata was deleted, but artifact cleanup failed",
            );
            return { deleted: true, cleanupFailed: true } as const;
          }
        }, "retentionSweep")
        .catch((error: unknown) => {
          this.#metrics.retentionTransition(
            "purged",
            auditOutcomeForError(error).outcome,
          );
          this.#recordAttempt(
            createAuditAttemptToken(),
            {
              ...identity,
              action: "site.purged",
              resourceId: candidate.siteId,
              metadata: { siteId: candidate.siteId, isSystem: false },
            },
            error,
          );
          throw error;
        });

      if (purgeResult.deleted) {
        purgedSites += 1;
        this.#metrics.retentionTransition("purged", "succeeded");
      }
      if (purgeResult.cleanupFailed) {
        artifactCleanupFailures += 1;
      }
    }

    return { expiredSites, purgedSites, artifactCleanupFailures };
  }

  #auditIdentity(isSystem: boolean, occurredAt: Date): AuditIdentity {
    return auditIdentityFromContext({
      contextStore: this.#operationContextStore,
      occurredAt,
      fallbackActor: isSystem ? "system" : "anonymous",
    });
  }

  #recordAttempt(
    token: object,
    intent: Omit<AuditAttemptInput, "outcome" | "errorCode" | "resourceType">,
    error: unknown,
  ): void {
    this.#auditAttemptObserver.recordOnce(token, {
      ...intent,
      ...auditOutcomeForError(error),
      resourceType: "site",
    } as AuditAttemptInput);
  }
}
