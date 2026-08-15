import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import { runMigrations } from "./migrations.js";

export type OpenDatabaseOptions = {
  databasePath: string;
  migrationsDirectory: string;
  migrationClock?: () => Date;
};

export function openDatabase(options: OpenDatabaseOptions): Database.Database {
  mkdirSync(dirname(options.databasePath), { recursive: true });

  const database = new Database(options.databasePath);

  try {
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("synchronous = FULL");
    database.pragma("busy_timeout = 5000");
    runMigrations(
      database,
      options.migrationsDirectory,
      options.migrationClock,
    );

    const foreignKeyViolations = database.pragma("foreign_key_check") as unknown[];
    if (foreignKeyViolations.length > 0) {
      throw new Error("Database foreign key check failed");
    }

    return database;
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}
