import { workerData, parentPort } from "node:worker_threads";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const compiledDirectory = mkdtempSync(
  join(dirname(workerData.databasePath), "repository-worker-"),
);

try {
  symlinkSync(
    new URL("../../node_modules", import.meta.url),
    join(compiledDirectory, "node_modules"),
  );
  const repositorySourceDirectory = fileURLToPath(
    new URL("../../src/repositories", import.meta.url),
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url)),
      "--ignoreConfig",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--target",
      "es2024",
      "--esModuleInterop",
      "true",
      "--skipLibCheck",
      "true",
      "--outDir",
      compiledDirectory,
      join(repositorySourceDirectory, "database.ts"),
      join(repositorySourceDirectory, "migrations.ts"),
      join(repositorySourceDirectory, "deployment-repository.ts"),
      join(repositorySourceDirectory, "site-repository.ts"),
      join(repositorySourceDirectory, "../domain/site-retention.ts"),
    ],
    { stdio: "inherit" },
  );

  const { openDatabase } = await import(
    new URL(`file://${join(compiledDirectory, "repositories/database.js")}`)
  );
  const { SqliteSiteRepository } = await import(
    new URL(`file://${join(compiledDirectory, "repositories/site-repository.js")}`)
  );
  const database = openDatabase({
    databasePath: workerData.databasePath,
    migrationsDirectory: workerData.migrationsDirectory,
  });
  const repository = new SqliteSiteRepository(database);
  const control = new Int32Array(workerData.control);

  try {
    database.pragma("busy_timeout = 25");
    parentPort.postMessage({ type: "ready" });
    Atomics.wait(control, 0, 0);

    try {
      repository.addAndActivateDeployment(workerData.deployment);
      throw new Error("Expected the held write lock to reject the first allocation");
    } catch (error) {
      if (error?.code !== "SQLITE_BUSY") {
        throw error;
      }
      parentPort.postMessage({ type: "contended", errorCode: error.code });
    }

    Atomics.wait(control, 0, 1);
    database.pragma("busy_timeout = 5000");
    repository.addAndActivateDeployment(workerData.deployment);
    parentPort.postMessage({ type: "completed" });
  } finally {
    database.close();
  }
} finally {
  rmSync(compiledDirectory, { recursive: true, force: true });
}
