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
  type AuditIdentity,
  type AuditSuccessInput,
  siteDetailResponseSchema,
  siteListResponseSchema,
} from "@static-html-publishing/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/repositories/database.js";
import {
  NOOP_AUDIT_WRITE_OBSERVER,
  SqliteAuditRepository,
} from "../../src/repositories/audit-repository.js";
import { NOOP_METRICS } from "../../src/observability/metrics.js";
import {
  DeploymentVersionConflictError,
  ExpireDueSitesError,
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
    ).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
    ]);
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
    testDatabase.repository = createAuditedRepository(reopenedDatabase);

    expect(
      reopenedDatabase
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
    ]);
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
            "00000000-0000-4000-8000-000000000007",
            "Other",
            "other",
            "00000000-0000-4000-8000-000000000101",
            createdAt,
            createdAt,
          );
      })();
    }).toThrow(/FOREIGN KEY constraint failed/);

    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000007"),
    ).toBeNull();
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
      .run(
        "orphan",
        "00000000-0000-4000-8000-000000000005",
        1,
        "html",
        "index.html",
        1,
        1,
        createdAt,
      );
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
    copyFileSync(
      join(migrationsDirectory, "005-audit-events.sql"),
      join(legacyMigrations, "005-audit-events.sql"),
    );
    const migratedDatabase = openDatabase({
      databasePath,
      migrationsDirectory: legacyMigrations,
    });
    const migratedRepository = createAuditedRepository(migratedDatabase);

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
      "UPDATE site_retention SET retention_days = 0 WHERE site_id = '00000000-0000-4000-8000-000000000001'",
      "UPDATE site_retention SET retention_days = 366 WHERE site_id = '00000000-0000-4000-8000-000000000001'",
      "UPDATE site_retention SET retention_days = NULL WHERE site_id = '00000000-0000-4000-8000-000000000001'",
      `UPDATE site_retention
       SET lifecycle_status = 'expired',
           expired_at = '2026-08-28T03:00:00.000Z',
           purge_after = NULL
       WHERE site_id = '00000000-0000-4000-8000-000000000001'`,
      `UPDATE site_retention
       SET lifecycle_status = 'expired',
           expired_at = '2026-08-28T03:00:00.000Z',
           purge_after = '2026-08-28T03:00:00.000Z'
       WHERE site_id = '00000000-0000-4000-8000-000000000001'`,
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
        .get("00000000-0000-4000-8000-000000000101"),
    ).toEqual({ label: null });
    for (const invalidLabel of ["", "   ", "x".repeat(121)]) {
      expect(() =>
        repository.addAndActivateDeployment({
          ...nextDeployment(
            invalidLabel.length === 0
              ? "00000000-0000-4000-8000-000000000220"
              : invalidLabel.length === 3
                ? "00000000-0000-4000-8000-000000000221"
                : "00000000-0000-4000-8000-000000000222",
            "2026-08-14T04:00:00.000Z",
          ),
          label: invalidLabel,
        }),
      ).toThrow(/CHECK constraint failed/);
    }
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.deployments,
    ).toHaveLength(1);
  });
});

describe("SqliteSiteRepository", () => {
  it("creates a site and its first deployment atomically with mapped detail", () => {
    const { repository } = createTestDatabase();

    const detail = repository.createWithInitialDeployment(initialSite());

    expect(detail).toEqual({
      id: "00000000-0000-4000-8000-000000000001",
      name: "Quarterly Report",
      slug: "quarterly-report",
      isSystem: false,
      activeDeploymentId: "00000000-0000-4000-8000-000000000101",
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
          id: "00000000-0000-4000-8000-000000000101",
          siteId: "00000000-0000-4000-8000-000000000001",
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
        id: "00000000-0000-4000-8000-000000000001",
        name: "Quarterly Report",
        slug: "quarterly-report",
        isSystem: false,
        activeDeploymentId: "00000000-0000-4000-8000-000000000101",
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
    expect(repository.exists("00000000-0000-4000-8000-000000000001")).toBe(
      true,
    );
    expect(repository.exists("00000000-0000-4000-8000-000000000005")).toBe(
      false,
    );
    expect(repository.findArtifactCandidateBySlug("quarterly-report")).toEqual({
      siteId: "00000000-0000-4000-8000-000000000001",
      activeDeploymentId: "00000000-0000-4000-8000-000000000101",
    });
    expect(repository.listReferencedDeploymentKeys()).toEqual(
      new Set([
        "00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000101",
      ]),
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
    const repository = createAuditedRepository(testDatabase.database);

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
      siteId: "00000000-0000-4000-8000-000000000001",
      activeDeploymentId: "00000000-0000-4000-8000-000000000101",
    });
    expect(() =>
      repository.createWithInitialDeployment({
        ...initialSite(),
        siteId: "00000000-0000-4000-8000-000000000002",
        deploymentId: "00000000-0000-4000-8000-000000000102",
        slug: "quarterly-report",
      }),
    ).toThrow(SlugConflictError);
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000002"),
    ).toBeNull();
  });

  it("rolls back site creation when deployment metadata violates a constraint", () => {
    const { database, repository } = createTestDatabase();

    expect(() =>
      repository.createWithInitialDeployment({
        ...initialSite(),
        fileCount: 0,
      }),
    ).toThrow(/CHECK constraint failed/);

    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM site_retention").get(),
    ).toEqual({ count: 0 });
  });

  it("allocates increasing versions and makes the latest deployment active", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const result = repository.addAndActivateDeployment(
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
    );
    expect(result.kind).toBe("updated");
    if (result.kind !== "updated") {
      throw new Error("Expected deployment to update the site");
    }
    const detail = result.site;

    expect(detail.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000102",
    );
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
    const before = repository.findDetailById(
      "00000000-0000-4000-8000-000000000001",
    );

    const stale = repository.addAndActivateDeployment({
      ...nextDeployment(
        "00000000-0000-4000-8000-000000000209",
        "2026-08-14T05:00:00.000Z",
      ),
      expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000205",
      force: false,
    });

    expect(stale).toEqual({
      kind: "conflict",
      actualActiveDeploymentId: "00000000-0000-4000-8000-000000000101",
    });
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toEqual(before);

    const forced = repository.addAndActivateDeployment({
      ...nextDeployment(
        "00000000-0000-4000-8000-000000000209",
        "2026-08-14T05:00:00.000Z",
      ),
      expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000205",
      force: true,
    });
    expect(forced).toMatchObject({
      kind: "updated",
      site: {
        activeDeploymentId: "00000000-0000-4000-8000-000000000209",
        deployments: [
          { id: "00000000-0000-4000-8000-000000000209", versionNumber: 2 },
          { id: "00000000-0000-4000-8000-000000000101", versionNumber: 1 },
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
    testDatabase.repository = createAuditedRepository(reopened);

    expect(
      testDatabase.repository.findDetailBySlug("QUARTERLY-REPORT"),
    ).toMatchObject({
      id: "00000000-0000-4000-8000-000000000001",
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
      ...nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
      label: "Mobile fixes",
    });
    testDatabase.repository.addAndActivateDeployment(
      nextDeployment(
        "00000000-0000-4000-8000-000000000103",
        "2026-08-14T05:00:00.000Z",
      ),
    );

    expect(
      testDatabase.repository
        .findDetailById("00000000-0000-4000-8000-000000000001")
        ?.deployments.map(({ id, label }) => ({ id, label })),
    ).toEqual([
      { id: "00000000-0000-4000-8000-000000000103", label: "Deployment 3" },
      { id: "00000000-0000-4000-8000-000000000102", label: "Mobile fixes" },
      { id: "00000000-0000-4000-8000-000000000101", label: "First release" },
    ]);
    expect(
      testDatabase.database
        .prepare("SELECT id, label FROM deployments ORDER BY version_number")
        .all(),
    ).toEqual([
      { id: "00000000-0000-4000-8000-000000000101", label: "First release" },
      { id: "00000000-0000-4000-8000-000000000102", label: "Mobile fixes" },
      { id: "00000000-0000-4000-8000-000000000103", label: null },
    ]);

    const databasePath = testDatabase.database.name;
    testDatabase.database.close();
    const reopenedDatabase = openDatabase({
      databasePath,
      migrationsDirectory,
    });
    testDatabase.database = reopenedDatabase;
    testDatabase.repository = createAuditedRepository(reopenedDatabase);
    expect(
      testDatabase.repository
        .findDetailById("00000000-0000-4000-8000-000000000001")
        ?.deployments.map(({ id, label }) => ({ id, label })),
    ).toEqual([
      { id: "00000000-0000-4000-8000-000000000103", label: "Deployment 3" },
      { id: "00000000-0000-4000-8000-000000000102", label: "Mobile fixes" },
      { id: "00000000-0000-4000-8000-000000000101", label: "First release" },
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
        "00000000-0000-4000-8000-000000000201",
        "2026-08-14T04:00:00.000Z",
      ),
      createVersionAllocationWorker(
        first.database.name,
        control,
        "00000000-0000-4000-8000-000000000202",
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

    const detail = first.repository.findDetailById(
      "00000000-0000-4000-8000-000000000001",
    );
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
        ...nextDeployment(
          "00000000-0000-4000-8000-000000000204",
          "2026-08-14T04:00:00.000Z",
        ),
        fileCount: 0,
      }),
    ).toThrow(/CHECK constraint failed/);

    const detail = repository.findDetailById(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(detail?.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000101",
    );
    expect(detail?.deployments.map((deployment) => deployment.id)).toEqual([
      "00000000-0000-4000-8000-000000000101",
    ]);
  });

  it("translates a deployment version collision and rolls back the transaction", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    database.exec(`
      CREATE TRIGGER simulate_concurrent_version_allocation
      BEFORE INSERT ON deployments
      WHEN NEW.id = '00000000-0000-4000-8000-000000000211'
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
        nextDeployment(
          "00000000-0000-4000-8000-000000000211",
          "2026-08-14T04:00:00.000Z",
        ),
      ),
    ).toThrow(DeploymentVersionConflictError);

    const detail = repository.findDetailById(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(detail?.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000101",
    );
    expect(detail?.deployments.map((deployment) => deployment.id)).toEqual([
      "00000000-0000-4000-8000-000000000101",
    ]);
  });

  it("rejects a deployment for a missing site without persisting an orphan", () => {
    const { database, repository } = createTestDatabase();

    expect(
      repository.addAndActivateDeployment({
        ...nextDeployment(
          "00000000-0000-4000-8000-000000000206",
          "2026-08-14T04:00:00.000Z",
        ),
        siteId: "00000000-0000-4000-8000-000000000005",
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
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
    );
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "00000000-0000-4000-8000-000000000002",
      deploymentId: "00000000-0000-4000-8000-000000000207",
      slug: "other-site",
    });

    const rolledBack = repository.activateDeployment(
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000101",
      "2026-08-14T06:00:00.000Z",
    );

    expect(rolledBack.kind).toBe("updated");
    if (rolledBack.kind !== "updated") {
      throw new Error("Expected rollback to update the site");
    }
    expect(rolledBack.site.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000101",
    );
    expect(rolledBack.site.deployments).toHaveLength(2);
    expect(
      rolledBack.site.deployments.find(
        (item) => item.id === "00000000-0000-4000-8000-000000000101",
      )?.isActive,
    ).toBe(true);
    expect(
      repository.activateDeployment(
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000207",
        "2026-08-14T07:00:00.000Z",
      ),
    ).toEqual({ kind: "missing" });
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.activeDeploymentId,
    ).toBe("00000000-0000-4000-8000-000000000101");
  });

  it("rejects rollback of a system site before changing its active deployment or retention", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment({
      ...initialSite(),
      isSystem: true,
      retentionPolicy: { mode: "forever" },
    });
    repository.addAndActivateDeployment({
      ...nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
      trustedSystemMutation: true,
    });
    const detailBefore = repository.findDetailById(
      "00000000-0000-4000-8000-000000000001",
    );
    const retentionBefore = database
      .prepare("SELECT * FROM site_retention WHERE site_id = ?")
      .get("00000000-0000-4000-8000-000000000001");

    const result = repository.activateDeployment(
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000101",
      "2026-08-14T06:00:00.000Z",
    );

    expect(result).toEqual({
      kind: "system",
      activeDeploymentId: "00000000-0000-4000-8000-000000000102",
    });
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toEqual(detailBefore);
    expect(
      database
        .prepare("SELECT * FROM site_retention WHERE site_id = ?")
        .get("00000000-0000-4000-8000-000000000001"),
    ).toEqual(retentionBefore);
  });

  it("records activity when rollback targets the already active version", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const unchanged = repository.activateDeployment(
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000101",
      "2026-08-14T09:00:00.000Z",
    );

    expect(unchanged.kind).toBe("updated");
    if (unchanged.kind !== "updated") {
      throw new Error("Expected rollback to record activity");
    }
    expect(unchanged.site.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000101",
    );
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
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
    );

    expect(repository.delete("00000000-0000-4000-8000-000000000001")).toEqual({
      kind: "deleted",
    });
    expect(repository.delete("00000000-0000-4000-8000-000000000001")).toEqual({
      kind: "missing",
    });
    expect(repository.exists("00000000-0000-4000-8000-000000000001")).toBe(
      false,
    );
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toBeNull();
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
      .run("00000000-0000-4000-8000-000000000001");

    expect(() =>
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toThrow(/invalid or missing retention row/);
    expect(() => repository.list()).toThrow(/invalid or missing retention row/);
  });

  it("updates finite and forever policies as monotonic management activity", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const finite = repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000001",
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
      siteId: "00000000-0000-4000-8000-000000000001",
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
        siteId: "00000000-0000-4000-8000-000000000006",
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
        siteId: "00000000-0000-4000-8000-000000000001",
        policy: { mode: "finite", days: 1 },
        activityAt: "2026-08-15T03:00:00.000Z",
      }),
    ).toEqual({
      kind: "system",
      activeDeploymentId: "00000000-0000-4000-8000-000000000101",
    });
    expect(repository.delete("00000000-0000-4000-8000-000000000001")).toEqual({
      kind: "system",
      isSystem: true,
    });
    expect(
      repository.restore(
        "00000000-0000-4000-8000-000000000001",
        "2026-08-15T03:00:00.000Z",
      ),
    ).toEqual({
      kind: "system",
      activeDeploymentId: "00000000-0000-4000-8000-000000000101",
    });
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).not.toBeNull();
  });

  it("records only active expected-deployment access and never moves activity backward", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(
      repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "wrong-deployment",
        accessedAt: "2026-08-14T04:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000101",
        accessedAt: "2026-08-14T04:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000101",
        accessedAt: "2026-08-14T03:30:00.000Z",
      }),
    ).toBe(true);

    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toEqual(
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
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T05:00:00.000Z",
      ),
    );
    expect(published.kind).toBe("updated");
    expect(
      repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000101",
        accessedAt: "2026-08-14T06:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.lifecycle,
    ).toEqual({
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
    const secondRepository = createAuditedRepository(secondDatabase);

    expect(
      first.repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000101",
        accessedAt: "2026-08-14T06:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      secondRepository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000101",
        accessedAt: "2026-08-14T05:00:00.000Z",
      }),
    ).toBe(true);
    secondDatabase.close();

    expect(
      first.repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.lifecycle,
    ).toEqual({
      status: "active",
      lastActivityAt: "2026-08-14T06:00:00.000Z",
      expiresAt: "2026-08-28T06:00:00.000Z",
    });
  });

  it("expires only due finite normal sites and preserves all deployment references", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
    );
    repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000001",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "00000000-0000-4000-8000-000000000003",
      deploymentId: "00000000-0000-4000-8000-000000000203",
      slug: "forever",
    });
    repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000003",
      policy: { mode: "forever" },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "00000000-0000-4000-8000-000000000004",
      deploymentId: "00000000-0000-4000-8000-000000000210",
      slug: "demo",
      isSystem: true,
      retentionPolicy: { mode: "forever" },
    });
    database.exec(`
      UPDATE site_retention
      SET retention_days = 1, expires_at = '2026-08-15T03:00:00.000Z'
      WHERE site_id = '00000000-0000-4000-8000-000000000004'
    `);

    expect(
      repository.expireDueSites(
        "2026-08-15T04:00:00.000Z",
        "2026-08-18T04:00:00.000Z",
      ),
    ).toEqual({
      expiredSites: [
        {
          siteId: "00000000-0000-4000-8000-000000000001",
          retentionDays: 1,
        },
      ],
    });
    expect(
      repository.findArtifactCandidateBySlug("quarterly-report"),
    ).toBeNull();
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.lifecycle,
    ).toEqual({
      status: "expired",
      lastActivityAt: "2026-08-14T04:00:00.000Z",
      expiredAt: "2026-08-15T04:00:00.000Z",
      purgeAfter: "2026-08-18T04:00:00.000Z",
    });
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000003")
        ?.lifecycle.status,
    ).toBe("active");
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000004")
        ?.lifecycle.status,
    ).toBe("active");
    expect(repository.listReferencedDeploymentKeys()).toEqual(
      new Set([
        "00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000101",
        "00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000102",
        "00000000-0000-4000-8000-000000000003/00000000-0000-4000-8000-000000000203",
        "00000000-0000-4000-8000-000000000004/00000000-0000-4000-8000-000000000210",
      ]),
    );
    expect(
      repository.addAndActivateDeployment(
        nextDeployment(
          "00000000-0000-4000-8000-000000000208",
          "2026-08-16T04:00:00.000Z",
        ),
      ),
    ).toEqual({ kind: "expired" });
    expect(
      repository.updateRetention({
        siteId: "00000000-0000-4000-8000-000000000001",
        policy: { mode: "forever" },
        activityAt: "2026-08-16T04:00:00.000Z",
      }),
    ).toEqual({ kind: "expired" });
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM deployments WHERE id = ?")
        .get("00000000-0000-4000-8000-000000000208"),
    ).toEqual({ count: 0 });
    expect(
      repository.activateDeployment(
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000101",
        "2026-08-16T05:00:00.000Z",
      ),
    ).toEqual({ kind: "expired" });
    expect(
      repository.recordArtifactAccess({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedDeploymentId: "00000000-0000-4000-8000-000000000102",
        accessedAt: "2026-08-16T06:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("carries the canonical expiration candidates when the atomic expiration fails", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000001",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    database.exec(`
      CREATE TRIGGER reject_expiration_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'site.expired'
      BEGIN SELECT RAISE(ABORT, 'injected expiration audit failure'); END
    `);

    expect(() =>
      repository.expireDueSites(
        "2026-08-15T04:00:00.000Z",
        "2026-08-18T04:00:00.000Z",
      ),
    ).toThrowError(
      expect.objectContaining<Partial<ExpireDueSitesError>>({
        name: "ExpireDueSitesError",
        candidates: [
          {
            siteId: "00000000-0000-4000-8000-000000000001",
            retentionDays: 1,
          },
        ],
      }),
    );
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001")
        ?.lifecycle.status,
    ).toBe("active");
  });

  it("restores only before the grace deadline without changing deployment history", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment(
        "00000000-0000-4000-8000-000000000102",
        "2026-08-14T04:00:00.000Z",
      ),
    );
    repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000001",
      policy: { mode: "finite", days: 1 },
      activityAt: "2026-08-14T04:00:00.000Z",
    });
    repository.expireDueSites(
      "2026-08-15T04:00:00.000Z",
      "2026-08-18T04:00:00.000Z",
    );

    const restored = repository.restore(
      "00000000-0000-4000-8000-000000000001",
      "2026-08-18T03:59:59.999Z",
    );
    expect(restored.kind).toBe("restored");
    if (restored.kind !== "restored") {
      throw new Error("Expected restore before the deadline to succeed");
    }
    expect(restored.site.activeDeploymentId).toBe(
      "00000000-0000-4000-8000-000000000102",
    );
    expect(
      restored.site.deployments.map((deployment) => deployment.id),
    ).toEqual([
      "00000000-0000-4000-8000-000000000102",
      "00000000-0000-4000-8000-000000000101",
    ]);
    expect(restored.site.lifecycle).toEqual({
      status: "active",
      lastActivityAt: "2026-08-18T03:59:59.999Z",
      expiresAt: "2026-08-19T03:59:59.999Z",
    });
    expect(
      repository.restore(
        "00000000-0000-4000-8000-000000000001",
        "2026-08-18T04:00:00.000Z",
      ),
    ).toEqual({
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
        siteId: "00000000-0000-4000-8000-000000000001",
        policy: { mode: "finite", days: 1 },
        activityAt: "2026-08-14T04:00:00.000Z",
      });
      repository.expireDueSites(
        "2026-08-15T04:00:00.000Z",
        "2026-08-18T04:00:00.000Z",
      );
      const before = repository.findDetailById(
        "00000000-0000-4000-8000-000000000001",
      );

      expect(
        repository.restore("00000000-0000-4000-8000-000000000001", restoredAt),
      ).toEqual({
        kind: "graceElapsed",
      });
      expect(
        repository.findDetailById("00000000-0000-4000-8000-000000000001"),
      ).toEqual(before);
      expect(repository.delete("00000000-0000-4000-8000-000000000001")).toEqual(
        { kind: "deleted" },
      );
    },
  );

  it("purges with deadline CAS, cascades metadata, and releases the slug", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.updateRetention({
      siteId: "00000000-0000-4000-8000-000000000001",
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
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
      },
    ]);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
        now: "2026-08-18T03:59:59.999Z",
      }),
    ).toBe(false);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedPurgeAfter: "2026-08-18T04:00:00.001Z",
        now: "2026-08-18T04:00:00.001Z",
      }),
    ).toBe(false);
    expect(
      repository.deleteExpiredIfDue({
        siteId: "00000000-0000-4000-8000-000000000001",
        expectedPurgeAfter: "2026-08-18T04:00:00.000Z",
        now: "2026-08-18T04:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      repository.findDetailById("00000000-0000-4000-8000-000000000001"),
    ).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM site_retention").get(),
    ).toEqual({ count: 0 });

    const replacement = repository.createWithInitialDeployment({
      ...initialSite(),
      siteId: "00000000-0000-4000-8000-000000000008",
      deploymentId: "00000000-0000-4000-8000-000000000212",
    });
    expect(replacement.slug).toBe("quarterly-report");
    expect(replacement.deployments).toHaveLength(1);
    expect(replacement.deployments[0]?.id).toBe(
      "00000000-0000-4000-8000-000000000212",
    );
    expect(
      repository.restore("00000000-0000-4000-8000-000000000005", createdAt),
    ).toEqual({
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
    repository: createAuditedRepository(database),
    directory,
  };
  openDatabases.push(testDatabase);
  return testDatabase;
}

const TEST_CORRELATION_ID = "00000000-0000-4000-8000-00000000a001";

function createAuditedRepository(
  database: Database.Database,
): SqliteSiteRepository {
  const repository = new SqliteSiteRepository(
    database,
    NOOP_METRICS,
    new SqliteAuditRepository(
      database,
      NOOP_METRICS,
      NOOP_AUDIT_WRITE_OBSERVER,
    ),
  );
  const identity = (occurredAt: string, system = false): AuditIdentity => ({
    occurredAt: Date.parse(occurredAt),
    requestId: null,
    correlationId: TEST_CORRELATION_ID,
    actor: { type: system ? "system" : "anonymous", id: null },
  });
  return new Proxy(repository, {
    get(target, property) {
      if (property === "createWithInitialDeployment") {
        return (input: CreateSiteRecord) => {
          const audit: AuditSuccessInput = input.isSystem
            ? {
                ...identity(input.createdAt, true),
                action: "system_demo.seeded",
                outcome: "succeeded",
                errorCode: null,
                resourceType: "site",
                resourceId: input.siteId,
                metadata: {
                  siteId: input.siteId,
                  deploymentId: input.deploymentId,
                  version: 1,
                  isSystem: true,
                },
              }
            : {
                ...identity(input.createdAt),
                action: "site.created",
                outcome: "succeeded",
                errorCode: null,
                resourceType: "site",
                resourceId: input.siteId,
                metadata: {
                  siteId: input.siteId,
                  deploymentId: input.deploymentId,
                  version: 1,
                  isSystem: false,
                },
              };
          return target.createWithInitialDeployment(input, audit);
        };
      }
      if (property === "addAndActivateDeployment") {
        return (input: AddDeploymentRecord) => {
          const detail = target.findDetailById(input.siteId);
          const version = (detail?.deployments[0]?.versionNumber ?? 0) + 1;
          const audit: AuditSuccessInput = input.trustedSystemMutation
            ? {
                ...identity(input.createdAt, true),
                action: "system_demo.updated",
                outcome: "succeeded",
                errorCode: null,
                resourceType: "site",
                resourceId: input.siteId,
                metadata: {
                  siteId: input.siteId,
                  deploymentId: input.deploymentId,
                  version,
                  isSystem: true,
                },
              }
            : {
                ...identity(input.createdAt),
                action: "deployment.published",
                outcome: "succeeded",
                errorCode: null,
                resourceType: "site",
                resourceId: input.siteId,
                metadata: {
                  siteId: input.siteId,
                  deploymentId: input.deploymentId,
                  version,
                  expectedActiveDeploymentId: input.expectedActiveDeploymentId,
                  actualActiveDeploymentId: input.deploymentId,
                  isSystem: false,
                },
              };
          return target.addAndActivateDeployment(input, audit);
        };
      }
      if (property === "activateDeployment") {
        return (siteId: string, deploymentId: string, updatedAt: string) => {
          const expectedActiveDeploymentId =
            target.findDetailById(siteId)?.activeDeploymentId ?? deploymentId;
          return target.activateDeployment(siteId, deploymentId, updatedAt, {
            ...identity(updatedAt),
            action: "deployment.rolled_back",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: {
              siteId,
              deploymentId,
              expectedActiveDeploymentId,
              actualActiveDeploymentId: deploymentId,
              isSystem: false,
            },
          });
        };
      }
      if (property === "updateRetention") {
        return (input: {
          siteId: string;
          policy: { mode: "forever" } | { mode: "finite"; days: number };
          activityAt: string;
        }) =>
          target.updateRetention(input, {
            ...identity(input.activityAt),
            action: "retention.changed",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: input.siteId,
            metadata: {
              siteId: input.siteId,
              retentionDays:
                input.policy.mode === "finite" ? input.policy.days : null,
              isSystem: false,
            },
          });
      }
      if (property === "restore") {
        return (siteId: string, restoredAt: string) => {
          const detail = target.findDetailById(siteId);
          const retentionDays =
            detail?.retention.mode === "finite" ? detail.retention.days : 1;
          return target.restore(siteId, restoredAt, {
            ...identity(restoredAt),
            action: "site.restored",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, retentionDays, isSystem: false },
          });
        };
      }
      if (property === "expireDueSites") {
        return (expiredAt: string, purgeAfter: string) =>
          target.expireDueSites({
            expiredAt,
            purgeAfter,
            audit: identity(expiredAt, true),
          });
      }
      if (property === "deleteExpiredIfDue") {
        return (input: {
          siteId: string;
          expectedPurgeAfter: string;
          now: string;
        }) =>
          target.deleteExpiredIfDue({
            ...input,
            audit: {
              ...identity(input.now, true),
              action: "site.purged",
              outcome: "succeeded",
              errorCode: null,
              resourceType: "site",
              resourceId: input.siteId,
              metadata: { siteId: input.siteId, isSystem: false },
            },
          });
      }
      if (property === "delete") {
        return (siteId: string) =>
          target.delete(siteId, {
            ...identity(createdAt),
            action: "site.deleted",
            outcome: "succeeded",
            errorCode: null,
            resourceType: "site",
            resourceId: siteId,
            metadata: { siteId, isSystem: false },
          });
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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
    siteId: "00000000-0000-4000-8000-000000000001",
    name: "Quarterly Report",
    slug: "quarterly-report",
    isSystem: false,
    deploymentId: "00000000-0000-4000-8000-000000000101",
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
    siteId: "00000000-0000-4000-8000-000000000001",
    deploymentId,
    label: null,
    sourceKind: "zip",
    sourceFilename: `${deploymentId}.zip`,
    fileCount: 3,
    totalBytes: 84,
    createdAt: timestamp,
    updatedAt: timestamp,
    expectedActiveDeploymentId: "00000000-0000-4000-8000-000000000101",
    force: true,
    trustedSystemMutation: false,
  };
}
