import { homedir } from "node:os";
import { dirname, parse, resolve } from "node:path";
import { access, lstat, realpath, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../apps/server/dist/config.js";

const SERVICE_DATA_DIRECTORIES = ["db", "artifacts", "tmp", "trash"] as const;
const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));

async function cleanData(): Promise<void> {
  const config = loadConfig(process.env, workspaceDirectory);
  const configuredDirectory = resolve(config.dataDirectory);
  const targetDirectory = await resolveExistingDirectory(configuredDirectory);
  assertSafeDataDirectory(targetDirectory);

  if (!process.argv.includes("--yes")) {
    console.log(`Data directory: ${targetDirectory}`);
    console.log("No files removed. Run pnpm clean:data -- --yes to confirm.");
    return;
  }

  for (const directoryName of SERVICE_DATA_DIRECTORIES) {
    const serviceDirectory = resolve(targetDirectory, directoryName);
    if (dirname(serviceDirectory) !== targetDirectory) {
      throw new Error(`Unsafe service data path: ${serviceDirectory}`);
    }
    await rm(serviceDirectory, { recursive: true, force: true });
  }
  console.log(`Removed service data from: ${targetDirectory}`);
}

async function resolveExistingDirectory(configuredDirectory: string): Promise<string> {
  try {
    await access(configuredDirectory);
    const configuredStats = await lstat(configuredDirectory);
    if (configuredStats.isSymbolicLink()) {
      throw new Error("APP_DATA_DIR must not be a symbolic link");
    }
    const canonicalDirectory = await realpath(configuredDirectory);
    return canonicalDirectory;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return configuredDirectory;
    }
    throw error;
  }
}

function assertSafeDataDirectory(targetDirectory: string): void {
  const filesystemRoot = parse(targetDirectory).root;
  const forbiddenDirectories = new Set([
    filesystemRoot,
    resolve(homedir()),
    resolve(workspaceDirectory),
  ]);
  if (forbiddenDirectories.has(targetDirectory)) {
    throw new Error(`Refusing to clean unsafe APP_DATA_DIR: ${targetDirectory}`);
  }
}

cleanData().catch((error: unknown) => {
  console.error("Data cleanup failed", error);
  process.exitCode = 1;
});
