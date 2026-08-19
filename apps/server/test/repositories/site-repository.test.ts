import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import type Database from "better-sqlite3";
import {
  siteDetailResponseSchema,
  siteListResponseSchema,
} from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/repositories/database.js";
import {
  DeploymentVersionConflictError,
  SlugConflictError,
  SqliteSiteRepository,
  type AddDeploymentRecord,
  type CreateSiteRecord,
} from "../../src/repositories/site-repository.js";
import { SiteQueryService } from "../../src/services/site-query-service.js";

const migrationsDirectory = fileURLToPath(
  new URL("../../../../migrations/", import.meta.url),
);
const createdAt = "2026-08-14T03:00:00.000Z";

type TestDatabase = {
  database: Database.Database;
  repository: SqliteSiteRepository;
  directory: string;
};

const openDatabases: TestDatabase[] = [];

afterEach(() => {
  for (const testDatabase of openDatabases.splice(0)) {
    if (testDatabase.database.open) {
      testDatabase.database.close();
    }
    rmSync(testDatabase.directory, { recursive: true, force: true });
  }
});

describe("database bootstrap", () => {
  it("applies the migration once and enables the required SQLite settings", () => {
    const testDatabase = createTestDatabase();

    expect(
      testDatabase.database
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
    expect(testDatabase.database.pragma("foreign_keys", { simple: true })).toBe(
      1,
    );
    expect(testDatabase.database.pragma("journal_mode", { simple: true })).toBe(
      "wal",
    );
    expect(testDatabase.database.pragma("synchronous", { simple: true })).toBe(
      2,
    );
    expect(testDatabase.database.pragma("busy_timeout", { simple: true })).toBe(
      5000,
    );

    const databasePath = testDatabase.database.name;
    testDatabase.database.close();
    const reopenedDatabase = openDatabase({
      databasePath,
      migrationsDirectory,
    });
    testDatabase.database = reopenedDatabase;
    testDatabase.repository = new SqliteSiteRepository(reopenedDatabase);

    expect(
      reopenedDatabase
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
  });

  it("defers the initial active-deployment foreign key until transaction commit", () => {
    const { database } = createTestDatabase();

    database.transaction(() => {
      database
        .prepare(
          `INSERT INTO sites
            (id, name, slug, active_deployment_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "site-deferred",
          "Deferred",
          "deferred",
          "deployment-deferred",
          createdAt,
          createdAt,
        );
      database
        .prepare(
          `INSERT INTO deployments
            (id, site_id, version_number, source_kind, source_filename,
             file_count, total_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "deployment-deferred",
          "site-deferred",
          1,
          "html",
          "index.html",
          1,
          42,
          createdAt,
        );
    })();

    expect(
      database.prepare("SELECT COUNT(*) AS count FROM sites").get(),
    ).toEqual({ count: 1 });
  });

  it("rejects an active deployment owned by another site at commit", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(() => {
      database.transaction(() => {
        database
          .prepare(
            `INSERT INTO sites
              (id, name, slug, active_deployment_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "site-other",
            "Other",
            "other",
            "deployment-1",
            createdAt,
            createdAt,
          );
      })();
    }).toThrow(/FOREIGN KEY constraint failed/);

    expect(repository.findDetailById("site-other")).toBeNull();
  });

  it.each([
    [
      "invalid filename",
      "migration.sql",
      "SELECT 1",
      /Invalid migration filename/,
    ],
    ["zero version", "000-invalid.sql", "SELECT 1", /version must be positive/],
  ])("stops startup for an %s", (_caseName, filename, sql, expectedError) => {
    const directory = mkdtempSync(
      join(tmpdir(), "static-publisher-migration-"),
    );
    const customMigrations = join(directory, "migrations");
    mkdirSync(customMigrations);
    writeFileSync(join(customMigrations, filename), sql);

    expect(() =>
      openDatabase({
        databasePath: join(directory, "app.sqlite"),
        migrationsDirectory: customMigrations,
      }),
    ).toThrow(expectedError);

    rmSync(directory, { recursive: true, force: true });
  });

  it("stops startup when migration versions are duplicated", () => {
    const directory = mkdtempSync(
      join(tmpdir(), "static-publisher-migration-"),
    );
    const customMigrations = join(directory, "migrations");
    mkdirSync(customMigrations);
    writeFileSync(join(customMigrations, "001-first.sql"), "SELECT 1");
    writeFileSync(join(customMigrations, "001-second.sql"), "SELECT 1");

    expect(() =>
      openDatabase({
        databasePath: join(directory, "app.sqlite"),
        migrationsDirectory: customMigrations,
      }),
    ).toThrow(/Duplicate migration version: 1/);

    rmSync(directory, { recursive: true, force: true });
  });

  it("stops startup when the migration directory contains no migrations", () => {
    const directory = mkdtempSync(
      join(tmpdir(), "static-publisher-migration-"),
    );
    const customMigrations = join(directory, "migrations");
    mkdirSync(customMigrations);

    expect(() =>
      openDatabase({
        databasePath: join(directory, "app.sqlite"),
        migrationsDirectory: customMigrations,
      }),
    ).toThrow(/No migrations found in migrations/);

    rmSync(directory, { recursive: true, force: true });
  });

  it("stops startup when persisted rows violate a foreign key", () => {
    const testDatabase = createTestDatabase();
    const databasePath = testDatabase.database.name;
    testDatabase.database.pragma("foreign_keys = OFF");
    testDatabase.database
      .prepare(
        `INSERT INTO deployments
          (id, site_id, version_number, source_kind, source_filename,
           file_count, total_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("orphan", "missing-site", 1, "html", "index.html", 1, 1, createdAt);
    testDatabase.database.close();

    expect(() => openDatabase({ databasePath, migrationsDirectory })).toThrow(
      /Database foreign key check failed/,
    );
  });

  it("backfills every legacy site from one migration timestamp without aging from updated_at", () => {
    const directory = mkdtempSync(join(tmpdir(), "static-publisher-legacy-"));
    const legacyMigrations = join(directory, "migrations");
    mkdirSync(legacyMigrations);
    copyFileSync(
      join(migrationsDirectory, "001-initial.sql"),
      join(legacyMigrations, "001-initial.sql"),
    );
    copyFileSync(
      join(migrationsDirectory, "002-system-sites.sql"),
      join(legacyMigrations, "002-system-sites.sql"),
    );
    const databasePath = join(directory, "app.sqlite");
    const legacyDatabase = openDatabase({
      databasePath,
      migrationsDirectory: legacyMigrations,
      migrationClock: () => new Date("2020-01-01T00:00:00.000Z"),
    });
    insertLegacySite(legacyDatabase, {
      siteId: "legacy-normal",
      deploymentId: "legacy-normal-deployment",
      slug: "legacy-normal",
      isSystem: false,
      timestamp: "2020-02-03T04:05:06.000Z",
    });
    insertLegacySite(legacyDatabase, {
      siteId: "legacy-system",
      deploymentId: "legacy-system-deployment",
      slug: "legacy-system",
      isSystem: true,
      timestamp: "2021-03-04T05:06:07.000Z",
    });
    legacyDatabase.close();

    copyFileSync(
      join(migrationsDirectory, "003-site-retention.sql"),
      join(legacyMigrations, "003-site-retention.sql"),
    );
    const migratedAt = "2026-08-15T12:34:56.789Z";
    const migratedDatabase = openDatabase({
      databasePath,
      migrationsDirectory: legacyMigrations,
      migrationClock: () => new Date(migratedAt),
    });

    expect(
      migratedDatabase.prepare("SELECT COUNT(*) AS count FROM sites").get(),
    ).toEqual({ count: 2 });
    expect(
      migratedDatabase
        .prepare("SELECT COUNT(*) AS count FROM site_retention")
        .get(),
    ).toEqual({ count: 2 });
    expect(
      migratedDatabase
        .prepare(
          `SELECT retention_days, lifecycle_status, last_activity_at,
                  expires_at, expired_at, purge_after
           FROM site_retention WHERE site_id = ?`,
        )
        .get("legacy-normal"),
    ).toEqual({
      retention_days: 14,
      lifecycle_status: "active",
      last_activity_at: migratedAt,
      expires_at: "2026-08-29T12:34:56.789Z",
      expired_at: null,
      purge_after: null,
    });
    expect(
      migratedDatabase
        .prepare(
          `SELECT retention_days, lifecycle_status, last_activity_at,
                  expires_at, expired_at, purge_after
           FROM site_retention WHERE site_id = ?`,
        )
        .get("legacy-system"),
    ).toEqual({
      retention_days: null,
      lifecycle_status: "active",
      last_activity_at: migratedAt,
      expires_at: null,
      expired_at: null,
      purge_after: null,
    });
    expect(
      migratedDatabase
        .prepare("SELECT applied_at FROM schema_migrations WHERE version = 3")
        .get(),
    ).toEqual({ applied_at: migratedAt });

    migratedDatabase.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("migrates 003 deployment rows without rewriting their metadata", () => {
    const directory = mkdtempSync(
      join(tmpdir(), "static-publisher-label-legacy-"),
    );
    const legacyMigrations = join(directory, "migrations");
    mkdirSync(legacyMigrations);
    for (const filename of [
      "001-initial.sql",
      "002-system-sites.sql",
      "003-site-retention.sql",
    ]) {
      copyFileSync(
        join(migrationsDirectory, filename),
        join(legacyMigrations, filename),
      );
    }
    const databasePath = join(directory, "app.sqlite");
    const legacyDatabase = openDatabase({
      databasePath,
      migrationsDirectory: legacyMigrations,
      migrationClock: () => new Date(createdAt),
    });
    insertLegacySiteWithRetention(legacyDatabase, {
      siteId: "legacy-label-site",
      deploymentId: "legacy-label-deployment",
      slug: "legacy-label",
      timestamp: createdAt,
    });
    legacyDatabase.close();

    copyFileSync(
      join(migrationsDirectory, "004-deployment-label.sql"),
      join(legacyMigrations, "004-deployment-label.sql"),
    );
    const migratedDatabase = openDatabase({
      databasePath,
      migrationsDirectory: legacyMigrations,
    });
    const migratedRepository = new SqliteSiteRepository(migratedDatabase);

    expect(
      migratedDatabase
        .prepare(
          `SELECT id, site_id, version_number, source_filename, label
           FROM deployments WHERE id = ?`,
        )
        .get("legacy-label-deployment"),
    ).toEqual({
      id: "legacy-label-deployment",
      site_id: "legacy-label-site",
      version_number: 1,
      source_filename: "index.html",
      label: null,
    });
    expect(
      migratedRepository.findDetailById("legacy-label-site")?.deployments,
    ).toEqual([
      expect.objectContaining({
        id: "legacy-label-deployment",
        label: "Initial deployment",
      }),
    ]);

    migratedDatabase.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("enforces retention cross-field checks and exposes both due-query indexes", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const invalidMutations = [
      "UPDATE site_retention SET retention_days = 0 WHERE site_id = 'site-1'",
      "UPDATE site_retention SET retention_days = 366 WHERE site_id = 'site-1'",
      "UPDATE site_retention SET retention_days = NULL WHERE site_id = 'site-1'",
      `UPDATE site_retention
       SET lifecycle_status = 'expired',
           expired_at = '2026-08-28T03:00:00.000Z',
           purge_after = NULL
       WHERE site_id = 'site-1'`,
      `UPDATE site_retention
       SET lifecycle_status = 'expired',
           expired_at = '2026-08-28T03:00:00.000Z',
           purge_after = '2026-08-28T03:00:00.000Z'
       WHERE site_id = 'site-1'`,
    ];
    for (const sql of invalidMutations) {
      expect(() => database.exec(sql)).toThrow(/CHECK constraint failed/);
    }

    const indexes = database
      .prepare("PRAGMA index_list(site_retention)")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "site_retention_due_expiry",
        "site_retention_due_purge",
      ]),
    );

    const expiryPlan = database
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT site_id FROM site_retention
         WHERE lifecycle_status = 'active'
           AND retention_days IS NOT NULL
           AND expires_at <= ?`,
      )
      .all("2026-09-01T00:00:00.000Z")
      .map((row) => (row as { detail: string }).detail)
      .join(" ");
    const purgePlan = database
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT site_id FROM site_retention
         WHERE lifecycle_status = 'expired'
           AND purge_after <= ?`,
      )
      .all("2026-09-01T00:00:00.000Z")
      .map((row) => (row as { detail: string }).detail)
      .join(" ");
    expect(expiryPlan).toContain("site_retention_due_expiry");
    expect(purgePlan).toContain("site_retention_due_purge");
  });

  it("allows null deployment labels and rejects labels outside the persistence boundary", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(
      database
        .prepare("SELECT label FROM deployments WHERE id = ?")
        .get("deployment-1"),
    ).toEqual({ label: null });
    for (const invalidLabel of ["", "   ", "x".repeat(121)]) {
      expect(() =>
        repository.addAndActivateDeployment({
          ...nextDeployment(
            `deployment-invalid-label-${invalidLabel.length}`,
            "2026-08-14T04:00:00.000Z",
          ),
          label: invalidLabel,
        }),
      ).toThrow(/CHECK constraint failed/);
    }
    expect(repository.findDetailById("site-1")?.deployments).toHaveLength(1);
  });
});

describe("SqliteSiteRepository", () => {
  it("creates a site and its first deployment atomically with mapped detail", () => {
    const { repository } = createTestDatabase();

    const detail = repository.createWithInitialDeployment(initialSite());

    expect(detail).toEqual({
      id: "site-1",
      name: "Quarterly Report",
      slug: "quarterly-report",
      isSystem: false,
      activeDeploymentId: "deployment-1",
      createdAt,
      updatedAt: createdAt,
      retention: { mode: "finite", days: 14 },
      lifecycle: {
        status: "active",
        lastActivityAt: createdAt,
        expiresAt: "2026-08-28T03:00:00.000Z",
      },
      deployments: [
        {
          id: "deployment-1",
          siteId: "site-1",
          versionNumber: 1,
          label: "Initial deployment",
          sourceKind: "html",
          sourceFilename: "report.html",
          fileCount: 1,
          totalBytes: 42,
          createdAt,
          isActive: true,
        },
      ],
    });
    expect(repository.list()).toEqual([
      {
        id: "site-1",
        name: "Quarterly Report",
        slug: "quarterly-report",
        isSystem: false,
        activeDeploymentId: "deployment-1",
        createdAt,
        updatedAt: createdAt,
        retention: { mode: "finite", days: 14 },
        lifecycle: {
          status: "active",
          lastActivityAt: createdAt,
          expiresAt: "2026-08-28T03:00:00.000Z",
        },
      },
    ]);
    expect(repository.exists("site-1")).toBe(true);
    expect(repository.exists("missing-site")).toBe(false);
    expect(repository.findArtifactCandidateBySlug("quarterly-report")).toEqual({
      siteId: "site-1",
      activeDeploymentId: "deployment-1",
    });
    expect(repository.listReferencedDeploymentKeys()).toEqual(
      new Set(["site-1/deployment-1"]),
    );
  });

  it("maps required retention and lifecycle fields into shared list and detail contracts", () => {
    const { repository } = createTestDatabase();
    const contractSiteId = "00000000-0000-4000-8000-000000000001";
    const contractDeploymentId = "00000000-0000-4000-8000-000000000002";
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: contractSiteId,
      deploymentId: contractDeploymentId,
    });
    const queries = new SiteQueryService(repository, "http://artifact.test/");

    expect(siteListResponseSchema.parse(queries.listSites())).toEqual({
      sites: [
        expect.objectContaining({
          id: contractSiteId,
          artifactUrl: "http://artifact.test/s/quarterly-report/",
          retention: { mode: "finite", days: 14 },
          lifecycle: {
            status: "active",
            lastActivityAt: createdAt,
            expiresAt: "2026-08-28T03:00:00.000Z",
          },
        }),
      ],
    });
    expect(
      siteDetailResponseSchema.parse(queries.getSite(contractSiteId)),
    ).toEqual(
      expect.objectContaining({
        id: contractSiteId,
        retention: { mode: "finite", days: 14 },
        lifecycle: {
          status: "active",
          lastActivityAt: createdAt,
          expiresAt: "2026-08-28T03:00:00.000Z",
        },
        deployments: [expect.objectContaining({ id: contractDeploymentId })],
      }),
    );
  });

  it("persists the explicit initial retention policy", () => {
    const testDatabase = createTestDatabase();
    const repository = new SqliteSiteRepository(testDatabase.database);

    const detail = repository.createWithInitialDeployment({
      ...initialSite(),
      retentionPolicy: { mode: "finite", days: 30 },
    });

    expect(detail.retention).toEqual({ mode: "finite", days: 30 });
    expect(detail.lifecycle).toEqual({
      status: "active",
      lastActivityAt: createdAt,
      expiresAt: "2026-09-13T03:00:00.000Z",
    });
  });

  it("round-trips the system marker through detail and list queries", () => {
    const { repository } = createTestDatabase();
    const systemSite = {
      ...initialSite(),
      isSystem: true,
      retentionPolicy: { mode: "forever" } as const,
      name: "Publishing capability demo",
      slug: "demo",
    };

    const created = repository.createWithInitialDeployment(systemSite);

    expect(created.isSystem).toBe(true);
    expect(created.retention).toEqual({ mode: "forever" });
    expect(created.lifecycle).toEqual({
      status: "active",
      lastActivityAt: createdAt,
      expiresAt: null,
    });
    expect(repository.findDetailById(systemSite.siteId)?.isSystem).toBe(true);
    expect(repository.list()).toEqual([
      expect.objectContaining({ id: systemSite.siteId, isSystem: true }),
    ]);
  });

  it("enforces case-insensitive slug uniqueness and lookup", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(repository.findArtifactCandidateBySlug("QUARTERLY-REPORT")).toEqual({
      siteId: "site-1",
      activeDeploymentId: "deployment-1",
    });
    expect(() =>
      repository.createWithInitialDeployment({
        ...initialSite(),
        siteId: "site-2",
        deploymentId: "deployment-2",
        slug: "quarterly-report",
      }),
    ).toThrow(SlugConflictError);
    expect(repository.findDetailById("site-2")).toBeNull();
  });

  it("rolls back site creation when deployment metadata violates a constraint", () => {
    const { database, repository } = createTestDatabase();

    expect(() =>
      repository.createWithInitialDeployment({
        ...initialSite(),
        fileCount: 0,
      }),
    ).toThrow(/CHECK constraint failed/);

    expect(repository.findDetailById("site-1")).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM site_retention").get(),
    ).toEqual({ count: 0 });
  });

  it("allocates increasing versions and makes the latest deployment active", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const result = repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );
    expect(result.kind).toBe("updated");
    if (result.kind !== "updated") {
      throw new Error("Expected deployment to update the site");
    }
    const detail = result.site;

    expect(detail.activeDeploymentId).toBe("deployment-2");
    expect(detail.updatedAt).toBe("2026-08-14T04:00:00.000Z");
    expect(
      detail.deployments.map((deployment) => deployment.versionNumber),
    ).toEqual([2, 1]);
    expect(detail.deployments.map((deployment) => deployment.isActive)).toEqual(
      [true, false],
    );
    expect(detail.deployments.map((deployment) => deployment.label)).toEqual([
      "Deployment 2",
      "Initial deployment",
    ]);
  });

  it("rejects a stale deployment before allocating a version or touching retention", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    const before = repository.findDetailById("site-1");

    const stale = repository.addAndActivateDeployment({
      ...nextDeployment("deployment-stale", "2026-08-14T05:00:00.000Z"),
      expectedActiveDeploymentId: "deployment-obsolete",
      force: false,
    });

    expect(stale).toEqual({
      kind: "conflict",
      actualActiveDeploymentId: "deployment-1",
    });
    expect(repository.findDetailById("site-1")).toEqual(before);

    const forced = repository.addAndActivateDeployment({
      ...nextDeployment("deployment-stale", "2026-08-14T05:00:00.000Z"),
      expectedActiveDeploymentId: "deployment-obsolete",
      force: true,
    });
    expect(forced).toMatchObject({
      kind: "updated",
      site: {
        activeDeploymentId: "deployment-stale",
        deployments: [
          { id: "deployment-stale", versionNumber: 2 },
          { id: "deployment-1", versionNumber: 1 },
        ],
      },
    });
  });

  it("resolves expired management details by slug after reopening the database", () => {
    const testDatabase = createTestDatabase();
    testDatabase.repository.createWithInitialDeployment(initialSite());
    testDatabase.repository.expireDueSites(
      "2026-08-28T03:00:00.000Z",
      "2026-08-31T03:00:00.000Z",
    );
    expect(
      testDatabase.repository.findArtifactCandidateBySlug("quarterly-report"),
    ).toBeNull();

    const databasePath = testDatabase.database.name;
    testDatabase.database.close();
    const reopened = openDatabase({ databasePath, migrationsDirectory });
    testDatabase.database = reopened;
    testDatabase.repository = new SqliteSiteRepository(reopened);

    expect(
      testDatabase.repository.findDetailBySlug("QUARTERLY-REPORT"),
    ).toMatchObject({
      id: "site-1",
      lifecycle: {
        status: "expired",
        expiredAt: "2026-08-28T03:00:00.000Z",
        purgeAfter: "2026-08-31T03:00:00.000Z",
      },
    });
  });

  it("persists explicit and default labels as immutable deployment metadata", () => {
    const testDatabase = createTestDatabase();
    testDatabase.repository.createWithInitialDeployment({
      ...initialSite(),
      label: "First release",
    });
    testDatabase.repository.addAndActivateDeployment({
      ...nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
      label: "Mobile fixes",
    });
    testDatabase.repository.addAndActivateDeployment(
      nextDeployment("deployment-3", "2026-08-14T05:00:00.000Z"),
    );

    expect(
      testDatabase.repository
        .findDetailById("site-1")
        ?.deployments.map(({ id, label }) => ({ id, label })),
    ).toEqual([
      { id: "deployment-3", label: "Deployment 3" },
      { id: "deployment-2", label: "Mobile fixes" },
      { id: "deployment-1", label: "First release" },
    ]);
    expect(
      testDatabase.database
        .prepare("SELECT id, label FROM deployments ORDER BY version_number")
        .all(),
    ).toEqual([
      { id: "deployment-1", label: "First release" },
      { id: "deployment-2", label: "Mobile fixes" },
      { id: "deployment-3", label: null },
    ]);

    const databasePath = testDatabase.database.name;
    testDatabase.database.close();
    const reopenedDatabase = openDatabase({
      databasePath,
      migrationsDirectory,
    });
    testDatabase.database = reopenedDatabase;
    testDatabase.repository = new SqliteSiteRepository(reopenedDatabase);
    expect(
      testDatabase.repository
        .findDetailById("site-1")
        ?.deployments.map(({ id, label }) => ({ id, label })),
    ).toEqual([
      { id: "deployment-3", label: "Deployment 3" },
      { id: "deployment-2", label: "Mobile fixes" },
      { id: "deployment-1", label: "First release" },
    ]);
  });

  it("serializes concurrent version allocation after observable lock contention", async () => {
    const first = createTestDatabase();
    first.repository.createWithInitialDeployment(initialSite());

    const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = [
      createVersionAllocationWorker(
        first.database.name,
        control,
        "deployment-concurrent-a",
        "2026-08-14T04:00:00.000Z",
      ),
      createVersionAllocationWorker(
        first.database.name,
        control,
        "deployment-concurrent-b",
        "2026-08-14T05:00:00.000Z",
      ),
    ];
    const workerExits = workers.map(waitForWorkerExit);

    await Promise.all(
      workers.map((worker) => waitForWorkerMessage(worker, "ready")),
    );
    first.database.exec("BEGIN IMMEDIATE");
    const contentionResults = workers.map((worker) =>
      waitForWorkerMessage(worker, "contended"),
    );
    Atomics.store(new Int32Array(control), 0, 1);
    Atomics.notify(new Int32Array(control), 0, workers.length);

    expect(await Promise.all(contentionResults)).toEqual([
      { type: "contended", errorCode: "SQLITE_BUSY" },
      { type: "contended", errorCode: "SQLITE_BUSY" },
    ]);

    first.database.exec("COMMIT");
    const completionResults = workers.map((worker) =>
      waitForWorkerMessage(worker, "completed"),
    );
    Atomics.store(new Int32Array(control), 0, 2);
    Atomics.notify(new Int32Array(control), 0, workers.length);
    await Promise.all(completionResults);
    await Promise.all(workerExits);

    const detail = first.repository.findDetailById("site-1");
    expect(
      detail?.deployments.map((deployment) => deployment.versionNumber),
    ).toEqual([3, 2, 1]);
    expect(
      new Set(
        detail?.deployments.map((deployment) => deployment.versionNumber),
      ),
    ).toEqual(new Set([1, 2, 3]));
    expect(
      detail?.deployments.find(
        (deployment) => deployment.id === detail.activeDeploymentId,
      )?.versionNumber,
    ).toBe(3);
  });

  it("rolls back a failed deployment insert without changing the active version", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(() =>
      repository.addAndActivateDeployment({
        ...nextDeployment("deployment-invalid", "2026-08-14T04:00:00.000Z"),
        fileCount: 0,
      }),
    ).toThrow(/CHECK constraint failed/);

    const detail = repository.findDetailById("site-1");
    expect(detail?.activeDeploymentId).toBe("deployment-1");
    expect(detail?.deployments.map((deployment) => deployment.id)).toEqual([
      "deployment-1",
    ]);
  });

  it("translates a deployment version collision and rolls back the transaction", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    database.exec(`
      CREATE TRIGGER simulate_concurrent_version_allocation
      BEFORE INSERT ON deployments
      WHEN NEW.id = 'deployment-trigger'
      BEGIN
        INSERT INTO deployments (
          id, site_id, version_number, source_kind, source_filename,
          file_count, total_bytes, created_at
        ) VALUES (
          'deployment-racer', NEW.site_id, NEW.version_number,
          NEW.source_kind, NEW.source_filename, NEW.file_count,
          NEW.total_bytes, NEW.created_at
        );
      END
    `);

    expect(() =>
      repository.addAndActivateDeployment(
        nextDeployment("deployment-trigger", "2026-08-14T04:00:00.000Z"),
      ),
    ).toThrow(DeploymentVersionConflictError);

    const detail = repository.findDetailById("site-1");
    expect(detail?.activeDeploymentId).toBe("deployment-1");
    expect(detail?.deployments.map((deployment) => deployment.id)).toEqual([
      "deployment-1",
    ]);
  });

  it("rejects a deployment for a missing site without persisting an orphan", () => {
    const { database, repository } = createTestDatabase();

    expect(
      repository.addAndActivateDeployment({
        ...nextDeployment("deployment-orphan", "2026-08-14T04:00:00.000Z"),
        siteId: "missing-site",
      }),
    ).toEqual({ kind: "missing" });

    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
  });

  it("rolls back by moving only the active pointer and rejects another site's deployment", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "site-2",
      deploymentId: "deployment-other",
      slug: "other-site",
    });

    const rolledBack = repository.activateDeployment(
      "site-1",
      "deployment-1",
      "2026-08-14T06:00:00.000Z",
    );

    expect(rolledBack.kind).toBe("updated");
    if (rolledBack.kind !== "updated") {
      throw new Error("Expected rollback to update the site");
    }
    expect(rolledBack.site.activeDeploymentId).toBe("deployment-1");
    expect(rolledBack.site.deployments).toHaveLength(2);
    expect(
      rolledBack.site.deployments.find((item) => item.id === "deployment-1")
        ?.isActive,
    ).toBe(true);
    expect(
      repository.activateDeployment(
        "site-1",
        "deployment-other",
        "2026-08-14T07:00:00.000Z",
      ),
    ).toEqual({ kind: "missing" });
    expect(repository.findDetailById("site-1")?.activeDeploymentId).toBe(
      "deployment-1",
    );
  });

  it("rejects rollback of a system site before changing its active deployment or retention", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment({
      ...initialSite(),
      isSystem: true,
      retentionPolicy: { mode: "forever" },
    });
    repository.addAndActivateDeployment({
      ...nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
      trustedSystemMutation: true,
    });
    const detailBefore = repository.findDetailById("site-1");
    const retentionBefore = database
      .prepare("SELECT * FROM site_retention WHERE site_id = ?")
      .get("site-1");

    const result = repository.activateDeployment(
      "site-1",
      "deployment-1",
      "2026-08-14T06:00:00.000Z",
    );

    expect(result).toEqual({ kind: "system" });
    expect(repository.findDetailById("site-1")).toEqual(detailBefore);
    expect(
      database
        .prepare("SELECT * FROM site_retention WHERE site_id = ?")
        .get("site-1"),
    ).toEqual(retentionBefore);
  });

  it("records activity when rollback targets the already active version", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const unchanged = repository.activateDeployment(
      "site-1",
      "deployment-1",
      "2026-08-14T09:00:00.000Z",
    );

    expect(unchanged.kind).toBe("updated");
    if (unchanged.kind !== "updated") {
      throw new Error("Expected rollback to record activity");
    }
    expect(unchanged.site.activeDeploymentId).toBe("deployment-1");
    expect(unchanged.site.updatedAt).toBe("2026-08-14T09:00:00.000Z");
    expect(unchanged.site.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-14T09:00:00.000Z",
      expiresAt: "2026-08-28T09:00:00.000Z",
    });
    expect(unchanged.site.deployments).toHaveLength(1);
  });

  it("deletes the site and cascades all deployments", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );

    expect(repository.delete("site-1")).toEqual({ kind: "deleted" });
    expect(repository.delete("site-1")).toEqual({ kind: "missing" });
    expect(repository.exists("site-1")).toBe(false);
    expect(repository.findDetailById("site-1")).toBeNull();
    expect(
      repository.findArtifactCandidateBySlug("quarterly-report"),
    ).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM site_retention").get(),
    ).toEqual({ count: 0 });
    expect(repository.listReferencedDeploymentKeys()).toEqual(new Set());
  });

  it("fails loudly when a site is missing its required retention aggregate row", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    database
      .prepare("DELETE FROM site_retention WHERE site_id = ?")
      .run("site-1");

    expect(() => repository.findDetailById("site-1")).toThrow(
      /invalid or missing retention row/,
    );
    expect(() => repository.list()).toThrow(/invalid or missing retention row/);
  });

  it("updates finite and forever policies as monotonic management activity", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const finite = repository.updateRetention({
      siteId: "site-1",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T05:00:00.000Z",
    });
    expect(finite).toEqual({
      kind: "updated",
      site: expect.objectContaining({
        updatedAt: "2026-08-14T05:00:00.000Z",
        retention: { mode: "finite", days: 1 },
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-14T05:00:00.000Z",
          expiresAt: "2026-08-15T05:00:00.000Z",
        },
      }),
    });

    const foreverWithOlderTimestamp = repository.updateRetention({
      siteId: "site-1",
      policy: { mode: "forever" },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    expect(foreverWithOlderTimestamp).toEqual({
      kind: "updated",
      site: expect.objectContaining({
        updatedAt: "2026-08-14T05:00:00.000Z",
        retention: { mode: "forever" },
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-14T05:00:00.000Z",
          expiresAt: null,
        },
      }),
    });
    expect(
      repository.updateRetention({
        siteId: "missing",
        policy: { mode: "finite", days: 14 },
        activityAt: createdAt,
      }),
    ).toEqual({ kind: "missing" });
  });

  it("rejects policy and manual delete mutations for system sites", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment({
      ...initialSite(),
      isSystem: true,
      retentionPolicy: { mode: "forever" },
      slug: "demo",
    });

    expect(
      repository.updateRetention({
        siteId: "site-1",
        policy: { mode: "finite", days: 1 },
        activityAt: "2026-08-15T03:00:00.000Z",
      }),
    ).toEqual({ kind: "system" });
    expect(repository.delete("site-1")).toEqual({ kind: "system" });
    expect(repository.restore("site-1", "2026-08-15T03:00:00.000Z")).toEqual({
      kind: "system",
    });
    expect(repository.findDetailById("site-1")).not.toBeNull();
  });

  it("records only active expected-deployment access and never moves activity backward", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(
      repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "wrong-deployment",
        accessedAt: "2026-08-14T04:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-1",
        accessedAt: "2026-08-14T04:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-1",
        accessedAt: "2026-08-14T03:30:00.000Z",
      }),
    ).toBe(true);

    expect(repository.findDetailById("site-1")).toEqual(
      expect.objectContaining({
        updatedAt: createdAt,
        lifecycle: {
          status: "active",
          lastActivityAt: "2026-08-14T04:00:00.000Z",
          expiresAt: "2026-08-28T04:00:00.000Z",
        },
      }),
    );

    const published = repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T05:00:00.000Z"),
    );
    expect(published.kind).toBe("updated");
    expect(
      repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-1",
        accessedAt: "2026-08-14T06:00:00.000Z",
      }),
    ).toBe(false);
    expect(repository.findDetailById("site-1")?.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-14T05:00:00.000Z",
      expiresAt: "2026-08-28T05:00:00.000Z",
    });
  });

  it("keeps the newest activity when independent connections commit timestamps out of order", () => {
    const first = createTestDatabase();
    first.repository.createWithInitialDeployment(initialSite());
    const secondDatabase = openDatabase({
      databasePath: first.database.name,
      migrationsDirectory,
    });
    const secondRepository = new SqliteSiteRepository(secondDatabase);

    expect(
      first.repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-1",
        accessedAt: "2026-08-14T06:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      secondRepository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-1",
        accessedAt: "2026-08-14T05:00:00.000Z",
      }),
    ).toBe(true);
    secondDatabase.close();

    expect(first.repository.findDetailById("site-1")?.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-14T06:00:00.000Z",
      expiresAt: "2026-08-28T06:00:00.000Z",
    });
  });

  it("expires only due finite normal sites and preserves all deployment references", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );
    repository.updateRetention({
      siteId: "site-1",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "site-forever",
      deploymentId: "deployment-forever",
      slug: "forever",
    });
    repository.updateRetention({
      siteId: "site-forever",
      policy: { mode: "forever" },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "site-system",
      deploymentId: "deployment-system",
      slug: "demo",
      isSystem: true,
      retentionPolicy: { mode: "forever" },
    });
    database.exec(`
      UPDATE site_retention
      SET retention_days = 1, expires_at = '2026-08-15T03:00:00.000Z'
      WHERE site_id = 'site-system'
    `);

    expect(
      repository.expireDueSites(
        "2026-08-15T04:00:00.000Z",
        "2026-08-18T04:00:00.000Z",
      ),
    ).toBe(1);
    expect(
      repository.findArtifactCandidateBySlug("quarterly-report"),
    ).toBeNull();
    expect(repository.findDetailById("site-1")?.lifecycle).toEqual({
      status: "expired",
      lastActivityAt: "2026-08-14T04:00:00.000Z",
      expiredAt: "2026-08-15T04:00:00.000Z",
      purgeAfter: "2026-08-18T04:00:00.000Z",
    });
    expect(repository.findDetailById("site-forever")?.lifecycle.status).toBe(
      "active",
    );
    expect(repository.findDetailById("site-system")?.lifecycle.status).toBe(
      "active",
    );
    expect(repository.listReferencedDeploymentKeys()).toEqual(
      new Set([
        "site-1/deployment-1",
        "site-1/deployment-2",
        "site-forever/deployment-forever",
        "site-system/deployment-system",
      ]),
    );
    expect(
      repository.addAndActivateDeployment(
        nextDeployment("deployment-rejected", "2026-08-16T04:00:00.000Z"),
      ),
    ).toEqual({ kind: "expired" });
    expect(
      repository.updateRetention({
        siteId: "site-1",
        policy: { mode: "forever" },
        activityAt: "2026-08-16T04:00:00.000Z",
      }),
    ).toEqual({ kind: "expired" });
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM deployments WHERE id = ?")
        .get("deployment-rejected"),
    ).toEqual({ count: 0 });
    expect(
      repository.activateDeployment(
        "site-1",
        "deployment-1",
        "2026-08-16T05:00:00.000Z",
      ),
    ).toEqual({ kind: "expired" });
    expect(
      repository.recordArtifactAccess({
        siteId: "site-1",
        expectedDeploymentId: "deployment-2",
        accessedAt: "2026-08-16T06:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("restores only before the grace deadline without changing deployment history", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );
    repository.updateRetention({
      siteId: "site-1",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.expireDueSites(
      "2026-08-15T04:00:00.000Z",
      "2026-08-18T04:00:00.000Z",
    );

    const restored = repository.restore("site-1", "2026-08-18T03:59:59.999Z");
    expect(restored.kind).toBe("restored");
    if (restored.kind !== "restored") {
      throw new Error("Expected restore before the deadline to succeed");
    }
    expect(restored.site.activeDeploymentId).toBe("deployment-2");
    expect(
      restored.site.deployments.map((deployment) => deployment.id),
    ).toEqual(["deployment-2", "deployment-1"]);
    expect(restored.site.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-18T03:59:59.999Z",
      expiresAt: "2026-08-19T03:59:59.999Z",
    });
    expect(repository.restore("site-1", "2026-08-18T04:00:00.000Z")).toEqual({
      kind: "active",
    });
  });

  it.each([
    ["at", "2026-08-18T04:00:00.000Z"],
    ["after", "2026-08-18T04:00:00.001Z"],
  ])(
    "keeps an expired site unchanged when restore is %s the purge deadline",
    (_case, restoredAt) => {
      const { repository } = createTestDatabase();
      repository.createWithInitialDeployment(initialSite());
      repository.updateRetention({
        siteId: "site-1",
        policy: { mode: "finite", days: 1 },
        activityAt: "2026-08-14T04:00:00.000Z",
      });
      repository.expireDueSites(
        "2026-08-15T04:00:00.000Z",
        "2026-08-18T04:00:00.000Z",
      );
      const before = repository.findDetailById("site-1");

      expect(repository.restore("site-1", restoredAt)).toEqual({
        kind: "graceElapsed",
      });
      expect(repository.findDetailById("site-1")).toEqual(before);
      expect(repository.delete("site-1")).toEqual({ kind: "deleted" });
    },
  );

  it("purges with deadline CAS, cascades metadata, and releases the slug", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.updateRetention({
      siteId: "site-1",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.expireDueSites(
      "2026-08-15T04:00:00.000Z",
      "2026-08-18T04:00:00.000Z",
    );

    expect(
      repository.listDuePurgeCandidates("2026-08-18T03:59:59.999Z"),
    ).toEqual([]);
    expect(
      repository.listDuePurgeCandidates("2026-08-18T04:00:00.000Z"),
    ).toEqual([
      {
        siteId: "site-1",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
      },
    ]);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "site-1",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
        now: "2026-08-18T03:59:59.999Z",
      }),
    ).toBe(false);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "site-1",
        expectedPurgeAfter: "2026-08-18T04:00:00.001Z",
        now: "2026-08-18T04:00:00.001Z",
      }),
    ).toBe(false);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "site-1",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
        now: "2026-08-18T04:00:00.000Z",
      }),
    ).toBe(true);
    expect(repository.findDetailById("site-1")).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM site_retention").get(),
    ).toEqual({ count: 0 });

    const replacement = repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "replacement-site",
      deploymentId: "replacement-deployment",
    });
    expect(replacement.slug).toBe("quarterly-report");
    expect(replacement.deployments).toHaveLength(1);
    expect(replacement.deployments[0]?.id).toBe("replacement-deployment");
    expect(repository.restore("missing-site", createdAt)).toEqual({
      kind: "missing",
    });
  });
});

function createTestDatabase(): TestDatabase {
  const directory = mkdtempSync(join(tmpdir(), "static-publisher-repository-"));
  const database = openDatabase({
    databasePath: join(directory, "app.sqlite"),
    migrationsDirectory,
  });
  const testDatabase = {
    database,
    repository: new SqliteSiteRepository(database),
    directory,
  };
  openDatabases.push(testDatabase);
  return testDatabase;
}

function insertLegacySite(
  database: Database.Database,
  input: {
    siteId: string;
    deploymentId: string;
    slug: string;
    isSystem: boolean;
    timestamp: string;
  },
): void {
  database.transaction(() => {
    database
      .prepare(
        `INSERT INTO sites (
           id, name, slug, active_deployment_id, created_at, updated_at, is_system
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.siteId,
        input.slug,
        input.slug,
        input.deploymentId,
        input.timestamp,
        input.timestamp,
        input.isSystem ? 1 : 0,
      );
    database
      .prepare(
        `INSERT INTO deployments (
           id, site_id, version_number, source_kind, source_filename,
           file_count, total_bytes, created_at
         ) VALUES (?, ?, 1, 'html', 'index.html', 1, 42, ?)`,
      )
      .run(input.deploymentId, input.siteId, input.timestamp);
  })();
}

function insertLegacySiteWithRetention(
  database: Database.Database,
  input: {
    siteId: string;
    deploymentId: string;
    slug: string;
    timestamp: string;
  },
): void {
  database.transaction(() => {
    database
      .prepare(
        `INSERT INTO sites (
           id, name, slug, active_deployment_id, created_at, updated_at, is_system
         ) VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        input.siteId,
        input.slug,
        input.slug,
        input.deploymentId,
        input.timestamp,
        input.timestamp,
      );
    database
      .prepare(
        `INSERT INTO deployments (
           id, site_id, version_number, source_kind, source_filename,
           file_count, total_bytes, created_at
         ) VALUES (?, ?, 1, 'html', 'index.html', 1, 42, ?)`,
      )
      .run(input.deploymentId, input.siteId, input.timestamp);
    database
      .prepare(
        `INSERT INTO site_retention (
           site_id, retention_days, lifecycle_status, last_activity_at,
           expires_at, expired_at, purge_after
         ) VALUES (?, 14, 'active', ?, ?, NULL, NULL)`,
      )
      .run(input.siteId, input.timestamp, "2026-08-28T03:00:00.000Z");
  })();
}

type WorkerMessage =
  | { type: "ready" }
  | { type: "contended"; errorCode: string }
  | { type: "completed" };

function createVersionAllocationWorker(
  databasePath: string,
  control: SharedArrayBuffer,
  deploymentId: string,
  timestamp: string,
): Worker {
  return new Worker(
    new URL("./version-allocation.worker.mjs", import.meta.url),
    {
      workerData: {
        databasePath,
        migrationsDirectory,
        control,
        deployment: nextDeployment(deploymentId, timestamp),
      },
    },
  );
}

function waitForWorkerMessage(
  worker: Worker,
  expectedType: WorkerMessage["type"],
): Promise<WorkerMessage> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: WorkerMessage): void => {
      if (message.type !== expectedType) {
        cleanup();
        reject(
          new Error(
            `Expected worker message '${expectedType}', received '${message.type}'`,
          ),
        );
        return;
      }

      cleanup();
      resolve(message);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onExit = (exitCode: number): void => {
      cleanup();
      reject(
        new Error(
          `Version allocation worker exited with code ${exitCode} before '${expectedType}'`,
        ),
      );
    };
    const cleanup = (): void => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
}

function waitForWorkerExit(worker: Worker): Promise<void> {
  return new Promise((resolve, reject) => {
    worker.once("exit", (exitCode) => {
      if (exitCode === 0) {
        resolve();
        return;
      }
      reject(
        new Error(`Version allocation worker exited with code ${exitCode}`),
      );
    });
    worker.once("error", reject);
  });
}

function initialSite(): CreateSiteRecord {
  return {
    siteId: "site-1",
    name: "Quarterly Report",
    slug: "quarterly-report",
    isSystem: false,
    deploymentId: "deployment-1",
    label: null,
    sourceKind: "html",
    sourceFilename: "report.html",
    fileCount: 1,
    totalBytes: 42,
    createdAt,
    updatedAt: createdAt,
    retentionPolicy: { mode: "finite", days: 14 },
  };
}

function nextDeployment(
  deploymentId: string,
  timestamp: string,
): AddDeploymentRecord {
  return {
    siteId: "site-1",
    deploymentId,
    label: null,
    sourceKind: "zip",
    sourceFilename: `${deploymentId}.zip`,
    fileCount: 3,
    totalBytes: 84,
    createdAt: timestamp,
    updatedAt: timestamp,
    expectedActiveDeploymentId: "deployment-1",
    force: true,
    trustedSystemMutation: false,
  };
}
