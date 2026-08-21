import type { RetentionPolicy } from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SiteExpiredError,
  SiteNotExpiredError,
  SiteNotFoundError,
  SystemSiteImmutableError,
} from "../domain/errors.js";
import type { SiteDetail } from "../repositories/site-repository.js";
import type { DataMutationCoordinator } from "./data-mutation-coordinator.js";
import {
  SiteRetentionService,
  type RetentionLogContext,
  type RetentionLogger,
  type SiteRetentionRepository,
} from "./site-retention-service.js";
import { ApplicationMetrics } from "../observability/metrics.js";
import { NOOP_AUDIT_ATTEMPT_OBSERVER } from "./audit-attempt-observer.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-08-15T04:00:00.000Z");
const EXPECTED_PURGE_AFTER = "2026-08-18T04:00:00.000Z";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SiteRetentionService", () => {
  it("updates an active site's policy at the injected time and maps its detail", async () => {
    const context = createContext();
    const policy = { mode: "finite", days: 30 } as const;
    context.repository.updateResult = {
      kind: "updated",
      site: detail(policy),
    };

    const response = await context.service.updatePolicy(SITE_ID, policy);

    expect(response).toMatchObject({
      id: SITE_ID,
      retention: policy,
      artifactUrl: "http://artifact.test/s/handbook/",
    });
    expect(context.repository.lastPolicyUpdate).toEqual({
      siteId: SITE_ID,
      policy,
      activityAt: NOW.toISOString(),
    });
  });

  it.each([
    ["missing", SiteNotFoundError, "SITE_NOT_FOUND"],
    ["expired", SiteExpiredError, "SITE_EXPIRED"],
    ["system", SystemSiteImmutableError, "SYSTEM_SITE_IMMUTABLE"],
  ] as const)(
    "maps an updateRetention %s result to its domain error",
    async (kind, ErrorType, code) => {
      const context = createContext();
      context.repository.updateResult = { kind };

      const rejection = context.service.updatePolicy(SITE_ID, {
        mode: "forever",
      });

      await expect(rejection).rejects.toBeInstanceOf(ErrorType);
      await expect(rejection).rejects.toMatchObject({ code });
    },
  );

  it("restores an expired site at the injected time and preserves its detail", async () => {
    const context = createContext();
    context.repository.restoreResult = {
      kind: "restored",
      site: detail({ mode: "finite", days: 14 }),
    };

    const response = await context.service.restore(SITE_ID);

    expect(response).toMatchObject({
      id: SITE_ID,
      activeDeploymentId: DEPLOYMENT_ID,
      lifecycle: { status: "active" },
    });
    expect(context.repository.lastRestore).toEqual({
      siteId: SITE_ID,
      restoredAt: NOW.toISOString(),
    });
    expect(await context.metrics.registry.metrics()).toContain(
      'page_retention_site_transitions_total{operation="restored",outcome="succeeded"} 1',
    );
  });

  it.each(["missing", "graceElapsed"] as const)(
    "does not reveal whether restore failed because the site was %s",
    async (kind) => {
      const context = createContext();
      context.repository.restoreResult = { kind };

      const rejection = context.service.restore(SITE_ID);

      await expect(rejection).rejects.toBeInstanceOf(SiteNotFoundError);
      await expect(rejection).rejects.toMatchObject({ code: "SITE_NOT_FOUND" });
    },
  );

  it.each([
    ["active", SiteNotExpiredError, "SITE_NOT_EXPIRED"],
    ["system", SystemSiteImmutableError, "SYSTEM_SITE_IMMUTABLE"],
  ] as const)(
    "maps a restore %s result to its domain error",
    async (kind, ErrorType, code) => {
      const context = createContext();
      context.repository.restoreResult = { kind };

      const rejection = context.service.restore(SITE_ID);

      await expect(rejection).rejects.toBeInstanceOf(ErrorType);
      await expect(rejection).rejects.toMatchObject({ code });
    },
  );

  it("expires and purges due sites with one clock value while removing artifacts", async () => {
    const context = createContext();
    context.repository.dueCandidates = [
      { siteId: SITE_ID, expectedPurgeAfter: "2026-08-15T04:00:00.000Z" },
    ];
    context.repository.metadataSiteIds.add(SITE_ID);
    context.storageSiteIds.add(SITE_ID);

    const result = await context.service.sweep();

    expect(result).toEqual({
      expiredSites: 2,
      purgedSites: 1,
      artifactCleanupFailures: 0,
    });
    expect(context.repository.lastExpiration).toEqual({
      expiredAt: NOW.toISOString(),
      purgeAfter: EXPECTED_PURGE_AFTER,
    });
    expect(context.repository.lastPurge).toEqual({
      siteId: SITE_ID,
      expectedPurgeAfter: NOW.toISOString(),
      now: NOW.toISOString(),
      audit: expect.objectContaining({
        action: "site.purged",
        outcome: "succeeded",
        resourceId: SITE_ID,
        metadata: { siteId: SITE_ID, isSystem: false },
      }),
    });
    expect(context.repository.lastPurgeListAt).toBe(NOW.toISOString());
    expect(context.clockReads).toBe(1);
    expect(context.repository.metadataSiteIds).not.toContain(SITE_ID);
    expect(context.storageSiteIds).not.toContain(SITE_ID);
    const exposition = await context.metrics.registry.metrics();
    expect(exposition).toContain(
      'page_retention_site_transitions_total{operation="expired",outcome="succeeded"} 2',
    );
    expect(exposition).toContain(
      'page_retention_site_transitions_total{operation="purged",outcome="succeeded"} 1',
    );
  });

  it("keeps a DB-first purge successful when artifact cleanup fails", async () => {
    const cleanupError = new Error("filesystem busy");
    const context = createContext();
    context.repository.dueCandidates = [
      { siteId: SITE_ID, expectedPurgeAfter: NOW.toISOString() },
    ];
    context.repository.metadataSiteIds.add(SITE_ID);
    context.storageSiteIds.add(SITE_ID);
    context.storageError = cleanupError;

    await expect(context.service.sweep()).resolves.toEqual({
      expiredSites: 2,
      purgedSites: 1,
      artifactCleanupFailures: 1,
    });

    expect(context.repository.metadataSiteIds).not.toContain(SITE_ID);
    expect(context.storageSiteIds).toContain(SITE_ID);
    expect(context.warnings).toEqual([
      {
        context: {
          event: "retention_artifact_cleanup_failed",
          siteId: SITE_ID,
          expectedPurgeAfter: NOW.toISOString(),
          err: cleanupError,
        },
        message:
          "Expired site metadata was deleted, but artifact cleanup failed",
      },
    ]);
  });

  it("uses the production clock and structured logger when adapters are omitted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const cleanupError = new Error("filesystem busy");
    const consoleWarning = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const context = createContext({
      useDefaultClock: true,
      useDefaultLogger: true,
    });
    context.repository.dueCandidates = [
      { siteId: SITE_ID, expectedPurgeAfter: NOW.toISOString() },
    ];
    context.repository.metadataSiteIds.add(SITE_ID);
    context.storageSiteIds.add(SITE_ID);
    context.storageError = cleanupError;

    await expect(context.service.sweep()).resolves.toEqual({
      expiredSites: 2,
      purgedSites: 1,
      artifactCleanupFailures: 1,
    });

    expect(context.repository.lastExpiration).toEqual({
      expiredAt: NOW.toISOString(),
      purgeAfter: EXPECTED_PURGE_AFTER,
    });
    expect(consoleWarning).toHaveBeenCalledWith(
      {
        event: "retention_artifact_cleanup_failed",
        siteId: SITE_ID,
        expectedPurgeAfter: NOW.toISOString(),
        err: cleanupError,
      },
      "Expired site metadata was deleted, but artifact cleanup failed",
    );
  });

  it("does not remove artifacts when a stale purge candidate loses its CAS", async () => {
    const context = createContext();
    context.repository.dueCandidates = [
      { siteId: SITE_ID, expectedPurgeAfter: NOW.toISOString() },
    ];
    context.repository.metadataSiteIds.add(SITE_ID);
    context.repository.staleCandidateSiteIds.add(SITE_ID);
    context.storageSiteIds.add(SITE_ID);

    await expect(context.service.sweep()).resolves.toEqual({
      expiredSites: 2,
      purgedSites: 0,
      artifactCleanupFailures: 0,
    });

    expect(context.repository.metadataSiteIds).toContain(SITE_ID);
    expect(context.storageSiteIds).toContain(SITE_ID);
  });
});

function createContext(
  options: {
    useDefaultClock?: boolean;
    useDefaultLogger?: boolean;
  } = {},
) {
  const coordinator = new GuardedCoordinator();
  const repository = new StatefulRetentionRepository(coordinator);
  const storageSiteIds = new Set<string>();
  const warnings: Array<{
    context: RetentionLogContext;
    message: string;
  }> = [];
  let storageError: unknown;
  let clockReads = 0;
  const metrics = new ApplicationMetrics();
  const logger: RetentionLogger = {
    warn(context, message) {
      warnings.push({ context, message });
    },
    error() {
      throw new Error("Unexpected scheduler log from retention service test");
    },
  };
  const service = new SiteRetentionService({
    repository,
    storage: {
      async removeSite(siteId) {
        if (storageError !== undefined) {
          throw storageError;
        }
        storageSiteIds.delete(siteId);
      },
    },
    queryService: {
      mapDetail(site) {
        return {
          ...site,
          artifactUrl: `http://artifact.test/s/${site.slug}/`,
        };
      },
    },
    mutationCoordinator: coordinator,
    ...(options.useDefaultClock
      ? {}
      : {
          clock: {
            now() {
              clockReads += 1;
              return NOW;
            },
          },
        }),
    ...(options.useDefaultLogger ? {} : { logger }),
    auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
    metrics,
  });

  return {
    coordinator,
    repository,
    service,
    storageSiteIds,
    warnings,
    metrics,
    get clockReads() {
      return clockReads;
    },
    get storageError() {
      return storageError;
    },
    set storageError(error: unknown) {
      storageError = error;
    },
  };
}

class GuardedCoordinator implements DataMutationCoordinator {
  isInsideMutation = false;

  public async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isInsideMutation) {
      throw new Error("Test coordinator does not support nested mutations");
    }
    this.isInsideMutation = true;
    try {
      return await operation();
    } finally {
      this.isInsideMutation = false;
    }
  }
}

class StatefulRetentionRepository implements SiteRetentionRepository {
  updateResult: ReturnType<SiteRetentionRepository["updateRetention"]> = {
    kind: "missing",
  };
  restoreResult: ReturnType<SiteRetentionRepository["restore"]> = {
    kind: "missing",
  };
  dueCandidates: ReturnType<SiteRetentionRepository["listDuePurgeCandidates"]> =
    [];
  readonly metadataSiteIds = new Set<string>();
  readonly staleCandidateSiteIds = new Set<string>();
  lastPolicyUpdate:
    Parameters<SiteRetentionRepository["updateRetention"]>[0] | null = null;
  lastRestore: { siteId: string; restoredAt: string } | null = null;
  lastExpiration: { expiredAt: string; purgeAfter: string } | null = null;
  lastPurgeListAt: string | null = null;
  lastPurge:
    Parameters<SiteRetentionRepository["deleteExpiredIfDue"]>[0] | null = null;

  public constructor(private readonly coordinator: GuardedCoordinator) {}

  public updateRetention(
    input: Parameters<SiteRetentionRepository["updateRetention"]>[0],
    _audit: Parameters<SiteRetentionRepository["updateRetention"]>[1],
  ): ReturnType<SiteRetentionRepository["updateRetention"]> {
    this.#assertCoordinated();
    this.lastPolicyUpdate = input;
    return this.updateResult;
  }

  public restore(
    siteId: string,
    restoredAt: string,
    _audit: Parameters<SiteRetentionRepository["restore"]>[2],
  ): ReturnType<SiteRetentionRepository["restore"]> {
    this.#assertCoordinated();
    this.lastRestore = { siteId, restoredAt };
    return this.restoreResult;
  }

  public expireDueSites(
    input: Parameters<SiteRetentionRepository["expireDueSites"]>[0],
  ): ReturnType<SiteRetentionRepository["expireDueSites"]> {
    this.#assertCoordinated();
    this.lastExpiration = {
      expiredAt: input.expiredAt,
      purgeAfter: input.purgeAfter,
    };
    return {
      expiredSites: [
        { siteId: SITE_ID, retentionDays: 14 },
        {
          siteId: "33333333-3333-4333-8333-333333333333",
          retentionDays: 30,
        },
      ],
    };
  }

  public findDetailById(_siteId: string): SiteDetail | null {
    return detail({ mode: "finite", days: 14 });
  }

  public listDuePurgeCandidates(
    now: string,
  ): ReturnType<SiteRetentionRepository["listDuePurgeCandidates"]> {
    this.lastPurgeListAt = now;
    return this.dueCandidates;
  }

  public deleteExpiredIfDue(
    input: Parameters<SiteRetentionRepository["deleteExpiredIfDue"]>[0],
  ): boolean {
    this.#assertCoordinated();
    this.lastPurge = input;
    if (this.staleCandidateSiteIds.has(input.siteId)) {
      return false;
    }
    return this.metadataSiteIds.delete(input.siteId);
  }

  #assertCoordinated(): void {
    if (!this.coordinator.isInsideMutation) {
      throw new Error("Retention mutation escaped the coordinator");
    }
  }
}

function detail(policy: RetentionPolicy): SiteDetail {
  return {
    id: SITE_ID,
    name: "Handbook",
    slug: "handbook",
    isSystem: false,
    activeDeploymentId: DEPLOYMENT_ID,
    createdAt: "2026-08-01T04:00:00.000Z",
    updatedAt: NOW.toISOString(),
    retention: policy,
    lifecycle: {
      status: "active",
      lastActivityAt: NOW.toISOString(),
      expiresAt: policy.mode === "forever" ? null : "2026-09-14T04:00:00.000Z",
    },
    deployments: [
      {
        id: DEPLOYMENT_ID,
        siteId: SITE_ID,
        versionNumber: 1,
        label: "Initial deployment",
        sourceKind: "html",
        sourceFilename: "index.html",
        fileCount: 1,
        totalBytes: 17,
        createdAt: "2026-08-01T04:00:00.000Z",
        isActive: true,
      },
    ],
  };
}
