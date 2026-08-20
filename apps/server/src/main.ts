import { fileURLToPath } from "node:url";
import path from "node:path";

import { createApplication, type ApplicationPaths } from "./app.js";
import { loadConfig } from "./config.js";
import { createSystemOperationContext } from "./observability/operation-context.js";
import {
  createStructuredLogger,
  emptyMeasurements,
  sanitizeError,
  type OperationalEventName,
  type SafeDiagnosticCode,
  type StructuredLogger,
} from "./observability/structured-logger.js";

const workspaceDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const bootstrapLogger = createStructuredLogger();

export function defaultApplicationPaths(): ApplicationPaths {
  return {
    migrationsDirectory: fileURLToPath(
      new URL("../../../migrations", import.meta.url),
    ),
    webDistributionDirectory: fileURLToPath(
      new URL("../../web/dist", import.meta.url),
    ),
  };
}

export async function run(): Promise<void> {
  const config = loadConfig(process.env, workspaceDirectory);
  const application = await createApplication(
    config,
    defaultApplicationPaths(),
    {
      structuredLogger: bootstrapLogger,
    },
  );
  let isShuttingDown = false;

  const shutdown = async (_signal: NodeJS.Signals): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    try {
      await application.close();
      process.exitCode = 0;
    } catch (error: unknown) {
      writeLifecycleFailure(
        bootstrapLogger,
        "shutdownApplication",
        "scheduler.run.failed",
        "UNEXPECTED_FAILURE",
        error,
        false,
      );
      process.exitCode = 1;
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await application.start();
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntryPoint) {
  run().catch((error: unknown) => {
    writeLifecycleFailure(
      bootstrapLogger,
      "startApplication",
      "application.start.failed",
      "STARTUP_FAILED",
      error,
      true,
    );
    process.exitCode = 1;
  });
}

function writeLifecycleFailure(
  logger: StructuredLogger,
  operation: string,
  event: OperationalEventName,
  diagnostic: SafeDiagnosticCode,
  error: unknown,
  fatal: boolean,
): void {
  const context = createSystemOperationContext(operation);
  logger.write({
    level: fatal ? "fatal" : "error",
    component: "scheduler",
    event,
    diagnostic,
    retryable: false,
    operation: context.operation,
    correlationId: context.correlationId,
    requestId: null,
    outcome: "failed",
    durationMs: null,
    errorCode: "INTERNAL_ERROR",
    statusClass: null,
    method: null,
    siteId: null,
    deploymentId: null,
    error: sanitizeError(error, { appRoot: workspaceDirectory }),
    measurements: emptyMeasurements(),
  });
}
