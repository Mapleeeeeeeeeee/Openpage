import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import {
  createApplication,
  type ApplicationPaths,
} from "../apps/server/dist/app.js";
import { loadConfig, type AppConfig } from "../apps/server/dist/config.js";
import type { ServiceClock } from "../apps/server/dist/domain/models.js";
import type { SchedulerTimer } from "../apps/server/dist/services/retention-scheduler.js";
import {
  cleanupOwnedRetentionQaRunDirectory,
  createOwnedRetentionQaRunDirectory,
  createRetentionQaControlServer,
  generateControlToken,
  MonotonicQaClock,
  publishRetentionQaReadyFile,
  type OwnedRetentionQaRunDirectory,
  type RetentionQaControlServer,
  type RetentionQaReadyState,
} from "./lib/retention-qa-control.ts";

const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));
const LOOPBACK_HOST = "127.0.0.1";
const MANAGEMENT_PLACEHOLDER_PORT = "3000";
const ARTIFACT_PLACEHOLDER_PORT = "3001";
const MANAGEMENT_PUBLIC_URL = "http://management.retention-qa.invalid";
const ARTIFACT_PUBLIC_BASE_URL = "http://artifact.retention-qa.invalid";

const inertRetentionTimer: SchedulerTimer = {
  setInterval() {
    return Symbol("retention-qa-inert-timer");
  },
  clearInterval() {},
};

type HarnessResources = {
  ownedDirectory: OwnedRetentionQaRunDirectory;
  application: RetentionQaHarnessApplication | null;
  controlServer: RetentionQaControlServer | null;
};

export type RetentionQaHarnessApplication = {
  start(): Promise<void>;
  close(): Promise<void>;
  sweep(): Promise<unknown>;
  managementAddress(): string | AddressInfo | null;
  artifactAddress(): string | AddressInfo | null;
  hasOpenListeners(): boolean;
};

export type RetentionQaHarnessDependencies = {
  createApplication(options: {
    config: AppConfig;
    paths: ApplicationPaths;
    clock: ServiceClock;
    retentionTimer: SchedulerTimer;
  }): Promise<RetentionQaHarnessApplication>;
  createControlServer: typeof createRetentionQaControlServer;
  publishReadyFile: typeof publishRetentionQaReadyFile;
};

export function createDefaultRetentionQaHarnessDependencies(): RetentionQaHarnessDependencies {
  return {
    async createApplication(options) {
      const application = await createApplication(options.config, options.paths, {
        clock: options.clock,
        retentionTimer: options.retentionTimer,
      });
      return {
        start: async () => await application.start(),
        close: async () => await application.close(),
        sweep: async () => await application.retentionService.sweep(),
        managementAddress: () => application.managementServer.server.address(),
        artifactAddress: () => application.artifactServer.server.address(),
        hasOpenListeners: () =>
          application.managementServer.server.listening ||
          application.artifactServer.server.listening,
      };
    },
    createControlServer: createRetentionQaControlServer,
    publishReadyFile: publishRetentionQaReadyFile,
  };
}

export async function runRetentionQaHarness(
  dependencies: RetentionQaHarnessDependencies =
    createDefaultRetentionQaHarnessDependencies(),
): Promise<void> {
  if (process.env.APP_DATA_DIR !== undefined) {
    throw new Error("Retention QA harness refuses APP_DATA_DIR overrides");
  }

  const runId = randomUUID();
  const controlToken = generateControlToken();
  const startedAt = new Date().toISOString();
  const clock = new MonotonicQaClock(startedAt);
  const ownedDirectory = await createOwnedRetentionQaRunDirectory(runId);
  const resources: HarnessResources = {
    ownedDirectory,
    application: null,
    controlServer: null,
  };
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = async (): Promise<void> => {
    if (shutdownPromise !== null) {
      return await shutdownPromise;
    }
    shutdownPromise = shutdownHarness(resources);
    return await shutdownPromise;
  };

  try {
    const dataDirectory = path.join(ownedDirectory.path, "data");
    const loadedConfig = loadConfig(safeHarnessEnvironment(dataDirectory), workspaceDirectory);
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
    const application = await dependencies.createApplication({
      config,
      paths,
      clock,
      retentionTimer: inertRetentionTimer,
    });
    resources.application = application;
    await application.start();

    const controlServer = dependencies.createControlServer({
      clock,
      controlToken,
      sweep: async () => await application.sweep(),
      logger: console,
    });
    resources.controlServer = controlServer;
    const controlOrigin = await controlServer.listen();
    const readyState: RetentionQaReadyState = {
      schemaVersion: 1,
      runId,
      pid: process.pid,
      startedAt,
      clockNow: clock.now().toISOString(),
      managementOrigin: listenerOrigin(application.managementAddress()),
      artifactOrigin: listenerOrigin(application.artifactAddress()),
      artifactPublicBaseUrl: config.artifactPublicBaseUrl,
      controlOrigin,
      controlToken,
      dataDirectory: config.dataDirectory,
      databasePath: path.join(config.dataDirectory, "db", "app.sqlite"),
      artifactsDirectory: path.join(config.dataDirectory, "artifacts"),
    };
    const readyFilePath = await dependencies.publishReadyFile(ownedDirectory, readyState);
    console.log(`Retention QA ready file: ${readyFilePath}`);

    await waitForShutdownSignal(shutdown);
  } catch (error: unknown) {
    try {
      await shutdown();
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [error, cleanupError],
        "Retention QA harness failed and cleanup was incomplete",
      );
    }
    throw error;
  }
}

async function shutdownHarness(resources: HarnessResources): Promise<void> {
  const errors: unknown[] = [];
  if (resources.controlServer !== null) {
    try {
      await resources.controlServer.close();
      if (resources.controlServer.server.listening) {
        throw new Error("Retention QA control listener remained open after close");
      }
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  if (resources.application !== null) {
    try {
      await resources.application.close();
      if (resources.application.hasOpenListeners()) {
        throw new Error("Retention QA product listener remained open after close");
      }
    } catch (error: unknown) {
      errors.push(error);
    }
  }

  if (errors.length === 0) {
    try {
      await cleanupOwnedRetentionQaRunDirectory(resources.ownedDirectory);
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Retention QA harness cleanup failed");
  }
}

function safeHarnessEnvironment(dataDirectory: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    MANAGEMENT_HOST: LOOPBACK_HOST,
    MANAGEMENT_PORT: MANAGEMENT_PLACEHOLDER_PORT,
    MANAGEMENT_PUBLIC_URL,
    ARTIFACT_HOST: LOOPBACK_HOST,
    ARTIFACT_PORT: ARTIFACT_PLACEHOLDER_PORT,
    ARTIFACT_PUBLIC_BASE_URL,
    APP_DATA_DIR: dataDirectory,
  };
}

function listenerOrigin(address: string | AddressInfo | null): string {
  if (address === null || typeof address === "string") {
    throw new Error("Expected the retention QA listener to use a TCP address");
  }
  return `http://${LOOPBACK_HOST}:${address.port}`;
}

async function waitForShutdownSignal(shutdown: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let receivedSignal = false;
    const removeSignalHandlers = (): void => {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    };
    const handleSignal = (): void => {
      if (receivedSignal) {
        return;
      }
      receivedSignal = true;
      void shutdown().then(
        () => {
          removeSignalHandlers();
          resolve();
        },
        (error: unknown) => {
          removeSignalHandlers();
          reject(error);
        },
      );
    };
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  });
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntryPoint) {
  runRetentionQaHarness().catch((error: unknown) => {
    console.error("Retention QA harness failed", error);
    process.exitCode = 1;
  });
}
