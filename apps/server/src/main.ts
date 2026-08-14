import { fileURLToPath } from "node:url";
import path from "node:path";

import { createApplication, type ApplicationPaths } from "./app.js";
import { loadConfig } from "./config.js";

const workspaceDirectory = fileURLToPath(new URL("../../../", import.meta.url));

export function defaultApplicationPaths(): ApplicationPaths {
  return {
    migrationsDirectory: fileURLToPath(new URL("../../../migrations", import.meta.url)),
    webDistributionDirectory: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  };
}

export async function run(): Promise<void> {
  const config = loadConfig(process.env, workspaceDirectory);
  const application = await createApplication(config, defaultApplicationPaths());
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    try {
      await application.close();
      process.exitCode = 0;
    } catch (error: unknown) {
      console.error(`Failed to shut down after ${signal}`, error);
      process.exitCode = 1;
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await application.start();
  console.log(`Management UI: ${config.managementPublicUrl}`);
  console.log(`Artifact base URL: ${config.artifactPublicBaseUrl}`);
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntryPoint) {
  run().catch((error: unknown) => {
    console.error("Server startup failed", error);
    process.exitCode = 1;
  });
}
