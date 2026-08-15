import { rename, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import {
  createApplication,
  type ApplicationPaths,
} from "../apps/server/dist/app.js";
import { loadConfig } from "../apps/server/dist/config.js";

const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));
const readyFile = process.env.ACCEPTANCE_READY_FILE;

if (readyFile === undefined || readyFile.trim() === "") {
  throw new Error("ACCEPTANCE_READY_FILE is required");
}

const loadedConfig = loadConfig(process.env, workspaceDirectory);
const config = {
  ...loadedConfig,
  managementPort: 0,
  artifactPort: 0,
};
const paths: ApplicationPaths = {
  migrationsDirectory: fileURLToPath(new URL("../migrations", import.meta.url)),
  webDistributionDirectory: fileURLToPath(
    new URL("../apps/web/dist", import.meta.url),
  ),
};
const application = await createApplication(config, paths);
let isShuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  try {
    await application.close();
  } catch (error: unknown) {
    console.error(`Acceptance server failed to shut down after ${signal}`, error);
    process.exitCode = 1;
  }
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await application.start();
  const readyState = {
    managementOrigin: listenerOrigin(
      application.managementServer.server.address(),
    ),
    artifactOrigin: listenerOrigin(application.artifactServer.server.address()),
    artifactPublicBaseUrl: config.artifactPublicBaseUrl,
  };
  const pendingReadyFile = `${readyFile}.pending-${process.pid}`;
  await writeFile(pendingReadyFile, `${JSON.stringify(readyState)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(pendingReadyFile, readyFile);
} catch (error: unknown) {
  await application.close().catch(() => undefined);
  throw error;
}

function listenerOrigin(address: string | AddressInfo | null): string {
  if (address === null || typeof address === "string") {
    throw new Error("Expected the acceptance server to listen on a TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}
