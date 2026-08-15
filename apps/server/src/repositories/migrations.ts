import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import type Database from "better-sqlite3";

const MIGRATION_FILENAME = /^(?<version>\d+)-[a-z0-9-]+\.sql$/;

type Migration = {
  version: number;
  filename: string;
  sql: string;
};

function loadMigrations(migrationsDirectory: string): Migration[] {
  const migrations = readdirSync(migrationsDirectory)
    .filter((filename) => filename.endsWith(".sql"))
    .map((filename) => {
      const match = MIGRATION_FILENAME.exec(filename);
      const versionText = match?.groups?.version;

      if (versionText === undefined) {
        throw new Error(`Invalid migration filename: ${filename}`);
      }

      const version = Number.parseInt(versionText, 10);
      if (version < 1) {
        throw new Error(`Migration version must be positive: ${filename}`);
      }

      return {
        version,
        filename,
        sql: readFileSync(join(migrationsDirectory, filename), "utf8"),
      };
    })
    .sort((left, right) => left.version - right.version);

  const versions = new Set<number>();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    versions.add(migration.version);
  }

  return migrations;
}

export function runMigrations(
  database: Database.Database,
  migrationsDirectory: string,
  migrationClock: () => Date = () => new Date(),
): void {
  const migrations = loadMigrations(migrationsDirectory);

  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT
  `);

  const appliedVersions = new Set(
    database
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => (row as { version: number }).version),
  );
  const recordMigration = database.prepare(
    "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
  );

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }

    const appliedAt = migrationClock().toISOString();
    database.transaction(() => {
      database.exec(`
        CREATE TEMP TABLE migration_context (
          applied_at TEXT NOT NULL
        ) STRICT
      `);
      database
        .prepare("INSERT INTO migration_context (applied_at) VALUES (?)")
        .run(appliedAt);

      try {
        database.exec(migration.sql);
        recordMigration.run(migration.version, appliedAt);
      } finally {
        database.exec("DROP TABLE migration_context");
      }
    })();
  }

  const migrationDirectoryName = basename(migrationsDirectory);
  if (migrations.length === 0) {
    throw new Error(`No migrations found in ${migrationDirectoryName}`);
  }
}
