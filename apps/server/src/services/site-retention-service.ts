import type {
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

  public constructor(options: SiteRetentionServiceOptions) {
    this.#repository = options.repository;
    this.#storage = options.storage;
    this.#queryService = options.queryService;
    this.#mutationCoordinator = options.mutationCoordinator;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? console;
  }

  public async updatePolicy(
    siteId: string,
    policy: RetentionPolicy,
  ): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(async () => {
      const activityAt = this.#clock.now().toISOString();
      const result = this.#repository.updateRetention({
        siteId,
        policy,
        activityAt,
      });

      switch (result.kind) {
        case "updated":
          return this.#queryService.mapDetail(result.site);
        case "missing":
          throw new SiteNotFoundError(siteId);
        case "expired":
          throw new SiteExpiredError(siteId);
        case "system":
          throw new SystemSiteImmutableError(siteId);
      }
    });
  }

  public async restore(siteId: string): Promise<SiteDetailResponse> {
    return await this.#mutationCoordinator.runExclusive(async () => {
      const result = this.#repository.restore(
        siteId,
        this.#clock.now().toISOString(),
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
          throw new SystemSiteImmutableError(siteId);
      }
    });
  }

  public async sweep(): Promise<RetentionSweepResult> {
    const now = this.#clock.now().toISOString();
    const purgeAfter = calculatePurgeAfter(now);
    const expiredSites = await this.#mutationCoordinator.runExclusive(
      async () => this.#repository.expireDueSites(now, purgeAfter),
    );
    const candidates = this.#repository.listDuePurgeCandidates(now);
    let purgedSites = 0;
    let artifactCleanupFailures = 0;

    for (const candidate of candidates) {
      const purgeResult = await this.#mutationCoordinator.runExclusive(
        async () => {
          const deleted = this.#repository.deleteExpiredIfDue({
            siteId: candidate.siteId,
            expectedPurgeAfter: candidate.expectedPurgeAfter,
            now,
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
        },
      );

      if (purgeResult.deleted) {
        purgedSites += 1;
      }
      if (purgeResult.cleanupFailed) {
        artifactCleanupFailures += 1;
      }
    }

    return { expiredSites, purgedSites, artifactCleanupFailures };
  }
}
