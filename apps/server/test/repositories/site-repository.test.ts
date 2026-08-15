import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../../src/repositories/database.js";
import {
  DeploymentVersionConflictError,
  SlugConflictError,
  SqliteSiteRepository,
  type AddDeploymentRecord,
  type CreateSiteRecord,
} from "../../src/repositories/site-repository.js";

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
    ).toEqual([{ version: 1 }, { version: 2 }]);
    expect(testDatabase.database.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(testDatabase.database.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(testDatabase.database.pragma("synchronous", { simple: true })).toBe(2);
    expect(testDatabase.database.pragma("busy_timeout", { simple: true })).toBe(5000);

    const databasePath = testDatabase.database.name;
    testDatabase.database.close();
    const reopenedDatabase = openDatabase({ databasePath, migrationsDirectory });
    testDatabase.database = reopenedDatabase;
    testDatabase.repository = new SqliteSiteRepository(reopenedDatabase);

    expect(
      reopenedDatabase
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all(),
    ).toEqual([{ version: 1 }, { version: 2 }]);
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
        .run("site-deferred", "Deferred", "deferred", "deployment-deferred", createdAt, createdAt);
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
    ["invalid filename", "migration.sql", "SELECT 1", /Invalid migration filename/],
    ["zero version", "000-invalid.sql", "SELECT 1", /version must be positive/],
  ])("stops startup for an %s", (_caseName, filename, sql, expectedError) => {
    const directory = mkdtempSync(join(tmpdir(), "static-publisher-migration-"));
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
    const directory = mkdtempSync(join(tmpdir(), "static-publisher-migration-"));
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
    const directory = mkdtempSync(join(tmpdir(), "static-publisher-migration-"));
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
      deployments: [
        {
          id: "deployment-1",
          siteId: "site-1",
          versionNumber: 1,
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
      },
    ]);
    expect(repository.exists("site-1")).toBe(true);
    expect(repository.exists("missing-site")).toBe(false);
    expect(repository.findActiveBySlug("quarterly-report")).toEqual({
      siteId: "site-1",
      activeDeploymentId: "deployment-1",
      deploymentKey: "site-1/deployment-1",
    });
    expect(repository.listReferencedDeploymentKeys()).toEqual(
      new Set(["site-1/deployment-1"]),
    );
  });

  it("round-trips the system marker through detail and list queries", () => {
    const { repository } = createTestDatabase();
    const systemSite = {
      ...initialSite(),
      isSystem: true,
      name: "Publishing capability demo",
      slug: "demo",
    };

    const created = repository.createWithInitialDeployment(systemSite);

    expect(created.isSystem).toBe(true);
    expect(repository.findDetailById(systemSite.siteId)?.isSystem).toBe(true);
    expect(repository.list()).toEqual([
      expect.objectContaining({ id: systemSite.siteId, isSystem: true }),
    ]);
  });

  it("enforces case-insensitive slug uniqueness and lookup", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    expect(repository.findActiveBySlug("QUARTERLY-REPORT")).toEqual({
      siteId: "site-1",
      activeDeploymentId: "deployment-1",
      deploymentKey: "site-1/deployment-1",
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
    const { repository } = createTestDatabase();

    expect(() =>
      repository.createWithInitialDeployment({
        ...initialSite(),
        fileCount: 0,
      }),
    ).toThrow(/CHECK constraint failed/);

    expect(repository.findDetailById("site-1")).toBeNull();
  });

  it("allocates increasing versions and makes the latest deployment active", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const detail = repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );

    expect(detail.activeDeploymentId).toBe("deployment-2");
    expect(detail.updatedAt).toBe("2026-08-14T04:00:00.000Z");
    expect(detail.deployments.map((deployment) => deployment.versionNumber)).toEqual([
      2, 1,
    ]);
    expect(detail.deployments.map((deployment) => deployment.isActive)).toEqual([
      true,
      false,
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

    await Promise.all(workers.map((worker) => waitForWorkerMessage(worker, "ready")));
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
    expect(detail?.deployments.map((deployment) => deployment.versionNumber)).toEqual([
      3, 2, 1,
    ]);
    expect(
      new Set(detail?.deployments.map((deployment) => deployment.versionNumber)),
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

    expect(() =>
      repository.addAndActivateDeployment({
        ...nextDeployment("deployment-orphan", "2026-08-14T04:00:00.000Z"),
        siteId: "missing-site",
      }),
    ).toThrow(/FOREIGN KEY constraint failed/);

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

    expect(rolledBack?.activeDeploymentId).toBe("deployment-1");
    expect(rolledBack?.deployments).toHaveLength(2);
    expect(rolledBack?.deployments.find((item) => item.id === "deployment-1")?.isActive).toBe(true);
    expect(
      repository.activateDeployment(
        "site-1",
        "deployment-other",
        "2026-08-14T07:00:00.000Z",
      ),
    ).toBeNull();
    expect(repository.findDetailById("site-1")?.activeDeploymentId).toBe(
      "deployment-1",
    );
  });

  it("returns the current state without changing updatedAt when rollback targets the active version", () => {
    const { repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());

    const unchanged = repository.activateDeployment(
      "site-1",
      "deployment-1",
      "2026-08-14T09:00:00.000Z",
    );

    expect(unchanged?.activeDeploymentId).toBe("deployment-1");
    expect(unchanged?.updatedAt).toBe(createdAt);
    expect(unchanged?.deployments).toHaveLength(1);
  });

  it("deletes the site and cascades all deployments", () => {
    const { database, repository } = createTestDatabase();
    repository.createWithInitialDeployment(initialSite());
    repository.addAndActivateDeployment(
      nextDeployment("deployment-2", "2026-08-14T04:00:00.000Z"),
    );

    expect(repository.delete("site-1")).toBe(true);
    expect(repository.delete("site-1")).toBe(false);
    expect(repository.exists("site-1")).toBe(false);
    expect(repository.findDetailById("site-1")).toBeNull();
    expect(repository.findActiveBySlug("quarterly-report")).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS count FROM deployments").get(),
    ).toEqual({ count: 0 });
    expect(repository.listReferencedDeploymentKeys()).toEqual(new Set());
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
  return new Worker(new URL("./version-allocation.worker.mjs", import.meta.url), {
    workerData: {
      databasePath,
      migrationsDirectory,
      control,
      deployment: nextDeployment(deploymentId, timestamp),
    },
  });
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
      reject(new Error(`Version allocation worker exited with code ${exitCode}`));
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
    sourceKind: "html",
    sourceFilename: "report.html",
    fileCount: 1,
    totalBytes: 42,
    createdAt,
    updatedAt: createdAt,
  };
}

function nextDeployment(
  deploymentId: string,
  timestamp: string,
): AddDeploymentRecord {
  return {
    siteId: "site-1",
    deploymentId,
    sourceKind: "zip",
    sourceFilename: `${deploymentId}.zip`,
    fileCount: 3,
    totalBytes: 84,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}
