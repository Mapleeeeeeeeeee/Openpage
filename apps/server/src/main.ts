import { fileURLToPath } from "node:url";
import path from "node:path";
import { ZodError } from "zod";

import { createApplication, type ApplicationPaths } from "./app.js";
import {
  ApplicationLifecycleError,
  ApplicationStartupPhaseError,
} from "./application-lifecycle-error.js";
import { CONFIG_VALIDATION_ISSUE_IDS, loadConfig } from "./config.js";
import { createSystemOperationContext } from "./observability/operation-context.js";
import {
  createStructuredLogger,
  emptyMeasurements,
  sanitizeError,
  type OperationalEventName,
  type SafeDiagnosticCode,
  type StructuredLogger,
  type Component,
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
        "scheduler",
      );
      process.exitCode = 1;
    } finally {
      bootstrapLogger.dispose?.();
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
      startupDiagnosticForError(error),
      error,
      true,
      startupComponentForError(error),
    );
    bootstrapLogger.dispose?.();
    process.exitCode = 1;
  });
}

export function startupDiagnosticForError(error: unknown): SafeDiagnosticCode {
  if (!(error instanceof ZodError)) return "STARTUP_FAILED";
  if (
    error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        issue.params?.configValidationIssueId ===
          CONFIG_VALIDATION_ISSUE_IDS.METRICS_HOST_INVALID,
    )
  ) {
    return "CONFIG_METRICS_HOST_INVALID";
  }
  if (
    error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        issue.params?.configValidationIssueId ===
          CONFIG_VALIDATION_ISSUE_IDS.PUBLIC_HOST_CONFLICT,
    )
  ) {
    return "CONFIG_PUBLIC_HOST_CONFLICT";
  }
  return "STARTUP_FAILED";
}

function writeLifecycleFailure(
  logger: StructuredLogger,
  operation: string,
  event: OperationalEventName,
  diagnostic: SafeDiagnosticCode,
  error: unknown,
  fatal: boolean,
  component: Component,
): void {
  const context = createSystemOperationContext(operation);
  logger.write({
    level: fatal ? "fatal" : "error",
    component,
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

export function startupComponentForError(error: unknown): Component {
  const seen = new Set<object>();
  let current: unknown = error;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (current instanceof ApplicationStartupPhaseError) {
      return current.component;
    }
    if (current instanceof ApplicationLifecycleError) {
      current = current.primary ?? current.cause;
      continue;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return "application";
}
