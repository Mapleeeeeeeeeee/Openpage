import type {
  AuditAttemptInput,
  AuditIdentity,
  RetentionPolicy,
  SiteDetailResponse,
} from "@static-html-publishing/contracts";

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
      });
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
      return await this.#mutationCoordinator.runExclusive(async () => {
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
      });
    } catch (error: unknown) {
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
      expiredSites = await this.#mutationCoordinator.runExclusive(async () =>
        this.#repository.expireDueSites({
          expiredAt: now,
          purgeAfter,
          audit: identity,
        }),
      );
    } catch (error: unknown) {
      for (const candidate of expireCandidates) {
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

          try {
            await this.#storage.removeSite(candidate.siteId);
            return { deleted: true, cleanupFailed: false } as const;
          } catch (error: unknown) {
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
        })
        .catch((error: unknown) => {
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
