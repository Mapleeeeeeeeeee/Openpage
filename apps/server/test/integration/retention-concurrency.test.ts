import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import type Database from "better-sqlite3";
import type { SiteDetailResponse } from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { buildArtifactServer } from "../../src/controllers/artifact-controller.js";
import {
  SiteExpiredError,
  SiteNotFoundError,
} from "../../src/domain/errors.js";
import type { IdGenerator, ServiceClock } from "../../src/domain/models.js";
import { openDatabase } from "../../src/repositories/database.js";
import { SqliteSiteRepository } from "../../src/repositories/site-repository.js";
import {
  NOOP_AUDIT_WRITE_OBSERVER,
  SqliteAuditRepository,
} from "../../src/repositories/audit-repository.js";
import { AsyncOperationContextStore } from "../../src/observability/operation-context.js";
import { NOOP_METRICS } from "../../src/observability/metrics.js";
import { createRequestObserver } from "../../src/observability/request-observer.js";
import { artifactOperationForRequest } from "../../src/controllers/artifact-controller.js";
import { ArtifactAccessService } from "../../src/services/artifact-access-service.js";
import {
  InProcessDataMutationCoordinator,
  type DataMutationCoordinator,
} from "../../src/services/data-mutation-coordinator.js";
import { PublishingService } from "../../src/services/publishing-service.js";
import { SiteQueryService } from "../../src/services/site-query-service.js";
import { SiteRetentionService } from "../../src/services/site-retention-service.js";
import { NOOP_AUDIT_ATTEMPT_OBSERVER } from "../../src/services/audit-attempt-observer.js";
import {
  FilesystemArtifactReader,
  type ArtifactReader,
  type ReadArtifact,
} from "../../src/storage/artifact-reader.js";
import {
  FilesystemArtifactStorage,
  type ArtifactStorage,
} from "../../src/storage/artifact-storage.js";
import { ObservedArtifactStorage } from "../../src/storage/observed-artifact-storage.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations", import.meta.url),
);
const artifactPublicBaseUrl = "http://artifact.test";
const initialActivityAt = "2026-08-14T00:00:00.000Z";
const retentionAnchor = "2026-08-14T02:00:00.000Z";
const expiryRaceAt = "2026-08-15T02:00:00.001Z";
const expiredAt = "2026-08-15T02:00:00.000Z";
const purgeAfter = "2026-08-18T02:00:00.000Z";
const immediatelyBeforePurge = "2026-08-18T01:59:59.999Z";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
};

type Harness = {
  directory: string;
  database: Database.Database;
  repository: SqliteSiteRepository;
  storage: ArtifactStorage;
  coordinator: ObservableDataMutationCoordinator;
  clock: MutableClock;
  publishing: PublishingService;
  queryService: SiteQueryService;
  retention: SiteRetentionService;
};

type Settled<T> =
  { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown };

const harnesses = new Set<Harness>();
const artifactServers = new Set<ReturnType<typeof buildArtifactServer>>();

afterEach(async () => {
  await Promise.allSettled(
    [...artifactServers].map(async (server) => server.close()),
  );
  artifactServers.clear();

  for (const harness of harnesses) {
    if (harness.database.open) {
      harness.database.close();
    }
    await rm(harness.directory, { recursive: true, force: true });
  }
  harnesses.clear();
});

describe("retention concurrency", () => {
  describe("artifact access versus expiry", () => {
    it("serves the artifact and extends retention when access commits first", async () => {
      const harness = await createHarness();
      const site = await createFiniteSite(harness, "access-wins");
      const reader = new BarrierArtifactReader(
        new FilesystemArtifactReader(harness.directory),
      );
      const readerBarrier = reader.pauseNextRead("");
      const server = createArtifactServer(harness, reader);
      harness.clock.set(expiryRaceAt);
      const heldCoordinator = await holdCoordinator(harness.coordinator);

      const request = server.inject({
        method: "GET",
        url: `/s/${site.slug}/`,
      });
      expect(await readerBarrier.resolved).not.toBeNull();

      const sweepRequested = harness.coordinator.observeNextRequest();
      const sweep = harness.retention.sweep();
      await sweepRequested;
      readerBarrier.release();
      const response = await request;
      heldCoordinator.release();
      await heldCoordinator.settled;
      const sweepResult = await sweep;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("access-wins");
      expect(sweepResult).toMatchObject({ expiredSites: 0, purgedSites: 0 });
      expect(harness.repository.findDetailById(site.id)?.lifecycle).toEqual({
        status: "active",
        lastActivityAt: expiryRaceAt,
        expiresAt: "2026-08-16T02:00:00.001Z",
      });
    });

    it("returns the same 404 without activity when expiry commits first", async () => {
      const harness = await createHarness();
      const site = await createFiniteSite(harness, "expiry-wins");
      const reader = new BarrierArtifactReader(
        new FilesystemArtifactReader(harness.directory),
      );
      const readerBarrier = reader.pauseNextRead("");
      const server = createArtifactServer(harness, reader);
      harness.clock.set(expiryRaceAt);

      const request = server.inject({
        method: "GET",
        url: `/s/${site.slug}/`,
      });
      expect(await readerBarrier.resolved).not.toBeNull();

      const sweep = await harness.retention.sweep();
      readerBarrier.release();
      const response = await request;

      expect(sweep).toMatchObject({ expiredSites: 1, purgedSites: 0 });
      expect(response.statusCode).toBe(404);
      expect(response.body).toBe("");
      expect(harness.repository.findDetailById(site.id)?.lifecycle).toEqual({
        status: "expired",
        lastActivityAt: retentionAnchor,
        expiredAt: expiryRaceAt,
        purgeAfter: "2026-08-18T02:00:00.001Z",
      });
      await expect(siteDirectoryExists(harness, site.id)).resolves.toBe(true);
    });

    it("rejects an already-resolved artifact when publish switches the active deployment", async () => {
      const harness = await createHarness();
      const site = await createFiniteSite(harness, "publish-switch");
      const reader = new BarrierArtifactReader(
        new FilesystemArtifactReader(harness.directory),
      );
      const readerBarrier = reader.pauseNextRead("");
      const server = createArtifactServer(harness, reader);
      harness.clock.set("2026-08-14T03:00:00.000Z");

      const request = server.inject({
        method: "GET",
        url: `/s/${site.slug}/`,
      });
      expect(await readerBarrier.resolved).not.toBeNull();

      const published = await harness.publishing.publishDeployment(site.id, {
        upload: htmlUpload("publish-switch-v2"),
        expectedActiveDeploymentId: site.activeDeploymentId,
        force: false,
      });
      readerBarrier.release();
      const response = await request;

      expect(response.statusCode).toBe(404);
      expect(response.body).toBe("");
      expect(harness.repository.findDetailById(site.id)?.lifecycle).toEqual({
        status: "active",
        lastActivityAt: "2026-08-14T03:00:00.000Z",
        expiresAt: "2026-08-15T03:00:00.000Z",
      });
      expect(
        harness.repository.findDetailById(site.id)?.activeDeploymentId,
      ).toBe(published.activeDeploymentId);
      expect(await deploymentFilesystemSnapshot(harness, site.id)).toEqual(
        expect.objectContaining({
          [published.activeDeploymentId]:
            expect.stringContaining("publish-switch-v2"),
        }),
      );
    });
  });

  describe("restore versus purge", () => {
    it("keeps metadata and files when a deadline-valid restore enters the coordinator first", async () => {
      const harness = await createHarness();
      const site = await createExpiredSite(harness, "restore-wins");
      const restoreService = retentionServiceAt(
        harness,
        immediatelyBeforePurge,
      );
      const purgeService = retentionServiceAt(harness, purgeAfter);
      const heldCoordinator = await holdCoordinator(harness.coordinator);

      const restore = restoreService.restore(site.id);
      const purge = purgeService.sweep();
      heldCoordinator.release();
      await heldCoordinator.settled;

      const restored = await restore;
      const sweep = await purge;

      expect(restored.lifecycle).toEqual({
        status: "active",
        lastActivityAt: immediatelyBeforePurge,
        expiresAt: "2026-08-19T01:59:59.999Z",
      });
      expect(sweep).toMatchObject({ expiredSites: 0, purgedSites: 0 });
      expect(
        harness.repository.findDetailById(site.id)?.activeDeploymentId,
      ).toBe(site.activeDeploymentId);
      await expect(siteDirectoryExists(harness, site.id)).resolves.toBe(true);
    });

    it.each([
      ["before", immediatelyBeforePurge],
      ["at", purgeAfter],
    ])(
      "returns 404 and removes DB/files when purge enters first and restore timestamp is %s the deadline",
      async (_position, restoredAt) => {
        const harness = await createHarness();
        const site = await createExpiredSite(
          harness,
          `purge-wins-${_position}`,
        );
        const storageBarrier = new BarrierSiteRemover(harness.storage);
        const purgeService = retentionServiceAt(
          harness,
          purgeAfter,
          storageBarrier,
        );
        const restoreService = retentionServiceAt(harness, restoredAt);

        const purge = purgeService.sweep();
        await storageBarrier.entered;
        expect(harness.repository.findDetailById(site.id)).toBeNull();

        const restore = settle(restoreService.restore(site.id));
        storageBarrier.release();
        const [sweep, restoreResult] = await Promise.all([purge, restore]);

        expect(sweep).toMatchObject({ expiredSites: 0, purgedSites: 1 });
        expect(restoreResult).toEqual({
          status: "rejected",
          reason: expect.any(SiteNotFoundError),
        });
        expect(harness.repository.findDetailById(site.id)).toBeNull();
        await expect(siteDirectoryStat(harness, site.id)).rejects.toMatchObject(
          {
            code: "ENOENT",
          },
        );
      },
    );

    it("does not restore at deadline even when restore enters first", async () => {
      const harness = await createHarness();
      const site = await createExpiredSite(harness, "equal-restore-first");
      const restoreService = retentionServiceAt(harness, purgeAfter);
      const purgeService = retentionServiceAt(harness, purgeAfter);
      const heldCoordinator = await holdCoordinator(harness.coordinator);

      const restore = settle(restoreService.restore(site.id));
      const purge = purgeService.sweep();
      heldCoordinator.release();
      await heldCoordinator.settled;

      const [restoreResult, sweep] = await Promise.all([restore, purge]);

      expect(restoreResult).toEqual({
        status: "rejected",
        reason: expect.any(SiteNotFoundError),
      });
      expect(sweep).toMatchObject({ expiredSites: 0, purgedSites: 1 });
      expect(harness.repository.findDetailById(site.id)).toBeNull();
      await expect(siteDirectoryStat(harness, site.id)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  describe.each(["publish", "rollback"] as const)(
    "%s versus expiry",
    (mutationKind) => {
      it("keeps the site active when the management mutation enters the coordinator first", async () => {
        const harness = await createHarness();
        const site = await createDueSiteWithHistory(
          harness,
          `${mutationKind}-wins`,
        );
        const originalDeploymentId = site.deployments.at(-1)?.id;
        if (originalDeploymentId === undefined) {
          throw new Error("Expected the original deployment to exist");
        }
        harness.clock.set(expiryRaceAt);
        const heldCoordinator = await holdCoordinator(harness.coordinator);

        const mutation = runManagementMutation(
          harness,
          mutationKind,
          site.id,
          originalDeploymentId,
          site.activeDeploymentId,
        );
        const sweep = harness.retention.sweep();
        heldCoordinator.release();
        await heldCoordinator.settled;

        const [updated, sweepResult] = await Promise.all([mutation, sweep]);

        expect(updated.lifecycle).toEqual({
          status: "active",
          lastActivityAt: expiryRaceAt,
          expiresAt: "2026-08-16T02:00:00.001Z",
        });
        expect(sweepResult).toMatchObject({ expiredSites: 0, purgedSites: 0 });
        expect(updated.activeDeploymentId).toBe(
          mutationKind === "publish"
            ? updated.deployments[0]?.id
            : originalDeploymentId,
        );
        expect(updated.deployments).toHaveLength(
          mutationKind === "publish" ? 3 : 2,
        );
        await expect(
          deploymentDirectories(harness, site.id),
        ).resolves.toHaveLength(mutationKind === "publish" ? 3 : 2);
      });

      it("rejects without changing pointer, history, or files when expiry commits first", async () => {
        const harness = await createHarness();
        const site = await createDueSiteWithHistory(
          harness,
          `expiry-wins-${mutationKind}`,
        );
        const originalDeploymentId = site.deployments.at(-1)?.id;
        if (originalDeploymentId === undefined) {
          throw new Error("Expected the original deployment to exist");
        }
        const before = harness.repository.findDetailById(site.id);
        const filesBefore = await deploymentFilesystemSnapshot(
          harness,
          site.id,
        );
        harness.clock.set(expiryRaceAt);
        const heldCoordinator = await holdCoordinator(harness.coordinator);

        const sweep = harness.retention.sweep();
        const mutation = settle(
          runManagementMutation(
            harness,
            mutationKind,
            site.id,
            originalDeploymentId,
            site.activeDeploymentId,
          ),
        );
        heldCoordinator.release();
        await heldCoordinator.settled;

        const [sweepResult, mutationResult] = await Promise.all([
          sweep,
          mutation,
        ]);
        const after = harness.repository.findDetailById(site.id);

        expect(sweepResult).toMatchObject({ expiredSites: 1, purgedSites: 0 });
        expect(mutationResult).toEqual({
          status: "rejected",
          reason: expect.any(SiteExpiredError),
        });
        expect(after?.activeDeploymentId).toBe(before?.activeDeploymentId);
        expect(after?.deployments).toEqual(before?.deployments);
        expect(after?.lifecycle).toEqual({
          status: "expired",
          lastActivityAt: retentionAnchor,
          expiredAt: expiryRaceAt,
          purgeAfter: "2026-08-18T02:00:00.001Z",
        });
        expect(await deploymentFilesystemSnapshot(harness, site.id)).toEqual(
          filesBefore,
        );
      });
    },
  );

  it("keeps concurrent artifact activity monotonic when a newer touch commits first", async () => {
    const harness = await createHarness();
    const site = await createFiniteSite(harness, "monotonic-touches");
    const realReader = new FilesystemArtifactReader(harness.directory);
    const newerReader = new BarrierArtifactReader(realReader);
    const olderReader = new BarrierArtifactReader(realReader);
    const newerBarrier = newerReader.pauseNextRead("");
    const olderBarrier = olderReader.pauseNextRead("");
    const newerAccess = new ArtifactAccessService({
      repository: harness.repository,
      artifactReader: newerReader,
      clock: fixedClock("2026-08-14T12:00:00.000Z"),
    });
    const olderAccess = new ArtifactAccessService({
      repository: harness.repository,
      artifactReader: olderReader,
      clock: fixedClock("2026-08-14T11:00:00.000Z"),
    });

    const olderRequest = olderAccess.resolve(site.slug, "");
    const newerRequest = newerAccess.resolve(site.slug, "");
    expect(await olderBarrier.resolved).not.toBeNull();
    expect(await newerBarrier.resolved).not.toBeNull();

    newerBarrier.release();
    await expect(newerRequest).resolves.not.toBeNull();
    olderBarrier.release();
    await expect(olderRequest).resolves.not.toBeNull();

    expect(harness.repository.findDetailById(site.id)?.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-14T12:00:00.000Z",
      expiresAt: "2026-08-15T12:00:00.000Z",
    });
  });
});

class MutableClock implements ServiceClock {
  #current: Date;

  public constructor(initial: string) {
    this.#current = new Date(initial);
  }

  public now(): Date {
    return new Date(this.#current);
  }

  public set(timestamp: string): void {
    this.#current = new Date(timestamp);
  }
}

class SequentialIdGenerator implements IdGenerator {
  #next = 1;

  public generate(): string {
    const suffix = String(this.#next).padStart(12, "0");
    this.#next += 1;
    return `00000000-0000-4000-8000-${suffix}`;
  }
}

class ObservableDataMutationCoordinator implements DataMutationCoordinator {
  readonly #delegate = new InProcessDataMutationCoordinator();
  readonly #requestObservers: Deferred<void>[] = [];

  public observeNextRequest(): Promise<void> {
    const observer = deferred<void>();
    this.#requestObservers.push(observer);
    return observer.promise;
  }

  public async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    this.#requestObservers.shift()?.resolve();
    return await this.#delegate.runExclusive(operation);
  }
}

class BarrierArtifactReader implements ArtifactReader {
  readonly #delegate: ArtifactReader;
  #barrier:
    | {
        rawArtifactPath: string;
        resolved: Deferred<ReadArtifact | null>;
        released: Deferred<void>;
      }
    | undefined;

  public constructor(delegate: ArtifactReader) {
    this.#delegate = delegate;
  }

  public pauseNextRead(rawArtifactPath: string): {
    resolved: Promise<ReadArtifact | null>;
    release(): void;
  } {
    if (this.#barrier !== undefined) {
      throw new Error("A reader barrier is already armed");
    }
    const resolved = deferred<ReadArtifact | null>();
    const released = deferred<void>();
    this.#barrier = { rawArtifactPath, resolved, released };
    return {
      resolved: resolved.promise,
      release: () => released.resolve(),
    };
  }

  public async read(
    siteId: string,
    deploymentId: string,
    rawArtifactPath: string,
  ): Promise<ReadArtifact | null> {
    const artifact = await this.#delegate.read(
      siteId,
      deploymentId,
      rawArtifactPath,
    );
    const barrier = this.#barrier;
    if (barrier === undefined || barrier.rawArtifactPath !== rawArtifactPath) {
      return artifact;
    }

    this.#barrier = undefined;
    barrier.resolved.resolve(artifact);
    await barrier.released.promise;
    return artifact;
  }
}

class BarrierSiteRemover implements Pick<ArtifactStorage, "removeSite"> {
  readonly #delegate: Pick<ArtifactStorage, "removeSite">;
  readonly #entered = deferred<void>();
  readonly #released = deferred<void>();

  public constructor(delegate: Pick<ArtifactStorage, "removeSite">) {
    this.#delegate = delegate;
  }

  public get entered(): Promise<void> {
    return this.#entered.promise;
  }

  public release(): void {
    this.#released.resolve();
  }

  public async removeSite(siteId: string): Promise<void> {
    this.#entered.resolve();
    await this.#released.promise;
    await this.#delegate.removeSite(siteId);
  }
}

async function createHarness(): Promise<Harness> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "retention-concurrency-"),
  );
  const database = openDatabase({
    databasePath: path.join(directory, "db.sqlite"),
    migrationsDirectory,
    migrationClock: () => new Date(initialActivityAt),
  });
  const repository = new SqliteSiteRepository(
    database,
    NOOP_METRICS,
    new SqliteAuditRepository(
      database,
      NOOP_METRICS,
      NOOP_AUDIT_WRITE_OBSERVER,
    ),
  );
  const storage = new ObservedArtifactStorage(
    new FilesystemArtifactStorage({ dataDirectory: directory }),
    NOOP_METRICS,
  );
  const coordinator = new ObservableDataMutationCoordinator();
  const clock = new MutableClock(initialActivityAt);
  const queryService = new SiteQueryService(repository, artifactPublicBaseUrl);
  const publishing = new PublishingService({
    repository,
    storage,
    artifactPublicBaseUrl,
    defaultRetentionPolicy: { mode: "finite", days: 14 },
    mutationCoordinator: coordinator,
    clock,
    idGenerator: new SequentialIdGenerator(),
    auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
    metrics: NOOP_METRICS,
  });
  const retention = new SiteRetentionService({
    repository,
    storage,
    queryService,
    mutationCoordinator: coordinator,
    clock,
    auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
    metrics: NOOP_METRICS,
  });
  const harness = {
    directory,
    database,
    repository,
    storage,
    coordinator,
    clock,
    publishing,
    queryService,
    retention,
  };
  harnesses.add(harness);
  return harness;
}

function createArtifactServer(
  harness: Harness,
  artifactReader: ArtifactReader,
): ReturnType<typeof buildArtifactServer> {
  const artifactAccessService = new ArtifactAccessService({
    repository: harness.repository,
    artifactReader,
    clock: harness.clock,
  });
  const server = buildArtifactServer({
    artifactAccessService,
    requestObserver: createRequestObserver({
      logger: { write() {} },
      contextStore: new AsyncOperationContextStore(),
      operationForRequest: artifactOperationForRequest,
      roots: { appRoot: process.cwd() },
      plane: "artifact",
      metrics: NOOP_METRICS,
    }),
  });
  artifactServers.add(server);
  return server;
}

async function createFiniteSite(
  harness: Harness,
  slug: string,
): Promise<SiteDetailResponse> {
  harness.clock.set(initialActivityAt);
  const site = await harness.publishing.createSite({
    name: slug,
    slug,
    upload: htmlUpload(slug),
  });
  harness.clock.set(retentionAnchor);
  return await harness.retention.updatePolicy(site.id, {
    mode: "finite",
    days: 1,
  });
}

async function createExpiredSite(
  harness: Harness,
  slug: string,
): Promise<SiteDetailResponse> {
  const site = await createFiniteSite(harness, slug);
  const sweep = await retentionServiceAt(harness, expiredAt).sweep();
  expect(sweep).toMatchObject({ expiredSites: 1, purgedSites: 0 });
  expect(harness.repository.findDetailById(site.id)?.lifecycle).toEqual({
    status: "expired",
    lastActivityAt: retentionAnchor,
    expiredAt,
    purgeAfter,
  });
  return site;
}

async function createDueSiteWithHistory(
  harness: Harness,
  slug: string,
): Promise<SiteDetailResponse> {
  harness.clock.set(initialActivityAt);
  const created = await harness.publishing.createSite({
    name: slug,
    slug,
    upload: htmlUpload(`${slug}-v1`),
  });
  harness.clock.set("2026-08-14T01:00:00.000Z");
  await harness.publishing.publishDeployment(created.id, {
    upload: htmlUpload(`${slug}-v2`),
    expectedActiveDeploymentId: created.activeDeploymentId,
    force: false,
  });
  harness.clock.set(retentionAnchor);
  return await harness.retention.updatePolicy(created.id, {
    mode: "finite",
    days: 1,
  });
}

function retentionServiceAt(
  harness: Harness,
  timestamp: string,
  storage: Pick<ArtifactStorage, "removeSite"> = harness.storage,
): SiteRetentionService {
  return new SiteRetentionService({
    repository: harness.repository,
    storage,
    queryService: harness.queryService,
    mutationCoordinator: harness.coordinator,
    clock: fixedClock(timestamp),
    auditAttemptObserver: NOOP_AUDIT_ATTEMPT_OBSERVER,
    metrics: NOOP_METRICS,
  });
}

async function runManagementMutation(
  harness: Harness,
  mutationKind: "publish" | "rollback",
  siteId: string,
  originalDeploymentId: string,
  expectedActiveDeploymentId: string,
): Promise<SiteDetailResponse> {
  if (mutationKind === "rollback") {
    return await harness.publishing.rollback(siteId, originalDeploymentId);
  }
  return await harness.publishing.publishDeployment(siteId, {
    upload: htmlUpload("concurrent-publish"),
    expectedActiveDeploymentId,
    force: false,
  });
}

async function holdCoordinator(
  coordinator: DataMutationCoordinator,
): Promise<{ release(): void; settled: Promise<void> }> {
  const entered = deferred<void>();
  const released = deferred<void>();
  const settled = coordinator.runExclusive(async () => {
    entered.resolve();
    await released.promise;
  });
  await entered.promise;
  return { release: () => released.resolve(), settled };
}

function htmlUpload(marker: string): {
  stream: NodeJS.ReadableStream;
  filename: string;
} {
  return {
    stream: Readable.from([`<!doctype html><p>${marker}</p>`]),
    filename: "index.html",
  };
}

function fixedClock(timestamp: string): ServiceClock {
  return { now: () => new Date(timestamp) };
}

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { status: "fulfilled", value: await promise };
  } catch (reason: unknown) {
    return { status: "rejected", reason };
  }
}

async function deploymentDirectories(
  harness: Harness,
  siteId: string,
): Promise<string[]> {
  return (
    await readdir(path.join(harness.directory, "artifacts", siteId))
  ).sort();
}

async function deploymentFilesystemSnapshot(
  harness: Harness,
  siteId: string,
): Promise<Record<string, string>> {
  const deployments = await deploymentDirectories(harness, siteId);
  const entries = await Promise.all(
    deployments.map(
      async (deploymentId) =>
        [
          deploymentId,
          await readFile(
            path.join(
              harness.directory,
              "artifacts",
              siteId,
              deploymentId,
              "index.html",
            ),
            "utf8",
          ),
        ] as const,
    ),
  );
  return Object.fromEntries(entries);
}

function siteDirectoryStat(harness: Harness, siteId: string) {
  return stat(path.join(harness.directory, "artifacts", siteId));
}

async function siteDirectoryExists(
  harness: Harness,
  siteId: string,
): Promise<boolean> {
  return (await siteDirectoryStat(harness, siteId)).isDirectory();
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
