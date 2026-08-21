import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import {
  createApplication,
  type Application,
  type ApplicationPaths,
} from "../apps/server/dist/app.js";
import {
  ApplicationStartupCancelledError,
  ApplicationStartupPhaseError,
} from "../apps/server/dist/application-lifecycle-error.js";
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
  RETENTION_QA_LISTENER_DRAIN_TIMEOUT_MILLISECONDS,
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
  ownedDirectory: OwnedRetentionQaRunDirectory | null;
  application: RetentionQaHarnessApplication | null;
  controlServer: RetentionQaControlServer | null;
};

type ShutdownOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: unknown };

export type RetentionQaHarnessApplication = {
  start(): Promise<void>;
  close(): Promise<void>;
  sweep(): Promise<unknown>;
  managementAddress(): string | AddressInfo | null;
  artifactAddress(): string | AddressInfo | null;
  hasOpenListeners(): boolean;
  forceCloseConnections(): void;
};

export class RetentionQaStartupCancelledError extends Error {
  public constructor(options?: ErrorOptions) {
    super("Retention QA startup was cancelled by shutdown", options);
    this.name = "RetentionQaStartupCancelledError";
  }
}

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
      return adaptApplicationForRetentionQaHarness(application);
    },
    createControlServer: createRetentionQaControlServer,
    publishReadyFile: publishRetentionQaReadyFile,
  };
}

export function adaptApplicationForRetentionQaHarness(
  application: Application,
): RetentionQaHarnessApplication {
  let hasStarted = false;
  let isCloseRequested = false;
  let closePromise: Promise<void> | null = null;

  return {
    async start() {
      try {
        await application.start();
        hasStarted = true;
      } catch (error: unknown) {
        const startupCause = unwrapStartupPhaseErrors(error);
        if (
          isCloseRequested &&
          startupCause instanceof ApplicationStartupCancelledError
        ) {
          throw new RetentionQaStartupCancelledError({ cause: error });
        }
        throw startupCause;
      }
    },
    async close() {
      if (closePromise !== null) {
        return await closePromise;
      }
      isCloseRequested = true;
      const pendingClose = hasStarted
        ? closeStartedApplicationWithoutRacingMutations(application)
        : application.close();
      closePromise = pendingClose;
      return await pendingClose;
    },
    sweep: async () => await application.retentionService.sweep(),
    managementAddress: () => application.managementServer.server.address(),
    artifactAddress: () => application.artifactServer.server.address(),
    hasOpenListeners: () =>
      application.managementServer.server.listening ||
      application.artifactServer.server.listening,
    forceCloseConnections() {
      application.managementServer.server.closeAllConnections();
      application.artifactServer.server.closeAllConnections();
    },
  };
}

function unwrapStartupPhaseErrors(error: unknown): unknown {
  const original = error;
  const seen = new Set<ApplicationStartupPhaseError>();
  let current = error;
  while (current instanceof ApplicationStartupPhaseError) {
    if (seen.has(current)) return original;
    seen.add(current);
    current = current.cause;
  }
  return current;
}

export async function runRetentionQaHarness(
  dependencies: RetentionQaHarnessDependencies =
    createDefaultRetentionQaHarnessDependencies(),
): Promise<void> {
  const resources: HarnessResources = {
    ownedDirectory: null,
    application: null,
    controlServer: null,
  };
  let shutdownOutcomePromise: Promise<ShutdownOutcome> | null = null;

  const shutdown = async (): Promise<ShutdownOutcome> => {
    if (shutdownOutcomePromise !== null) {
      return await shutdownOutcomePromise;
    }
    const pendingOutcome = shutdownHarness(resources).then(
      () => ({ kind: "completed" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    shutdownOutcomePromise = pendingOutcome;
    return await pendingOutcome;
  };

  const shutdownSignal = installShutdownSignalLatch();
  let lifecycleFailure: { error: unknown } | null = null;

  try {
    lifecycle: {
      if (process.env.APP_DATA_DIR !== undefined) {
        throw new Error("Retention QA harness refuses APP_DATA_DIR overrides");
      }

      const runId = randomUUID();
      const controlToken = generateControlToken();
      const startedAt = new Date().toISOString();
      const clock = new MonotonicQaClock(startedAt);
      const ownedDirectory = await createOwnedRetentionQaRunDirectory(runId);
      resources.ownedDirectory = ownedDirectory;
      if (shutdownSignal.received()) {
        break lifecycle;
      }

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
      if (shutdownSignal.received()) {
        break lifecycle;
      }
      if (!await completeStartupPhaseOrShutdown(
        application.start(),
        shutdownSignal.promise,
        shutdown,
      )) {
        break lifecycle;
      }
      if (shutdownSignal.received()) {
        break lifecycle;
      }

      const controlServer = dependencies.createControlServer({
        clock,
        controlToken,
        sweep: async () => await application.sweep(),
        logger: console,
      });
      resources.controlServer = controlServer;
      if (shutdownSignal.received()) {
        break lifecycle;
      }
      const controlOriginResult = await completeStartupValueOrShutdown(
        controlServer.listen(),
        shutdownSignal.promise,
        shutdown,
      );
      if (controlOriginResult.kind === "shutdown") {
        break lifecycle;
      }
      if (shutdownSignal.received()) {
        break lifecycle;
      }
      const controlOrigin = controlOriginResult.value;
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
      if (shutdownSignal.received()) {
        break lifecycle;
      }
      console.log(`Retention QA ready file: ${readyFilePath}`);

      await shutdownSignal.promise;
    }
  } catch (error: unknown) {
    lifecycleFailure = { error };
  }

  const shutdownOutcome = await shutdown();
  shutdownSignal.dispose();
  throwForHarnessLifecycleFailure(lifecycleFailure, shutdownOutcome);
}

function throwForHarnessLifecycleFailure(
  lifecycleFailure: { error: unknown } | null,
  shutdownOutcome: ShutdownOutcome,
): void {
  if (lifecycleFailure !== null && shutdownOutcome.kind === "failed") {
    throw new AggregateError(
      [lifecycleFailure.error, shutdownOutcome.error],
      "Retention QA harness failed and cleanup was incomplete",
    );
  }
  if (lifecycleFailure !== null) {
    throw lifecycleFailure.error;
  }
  if (shutdownOutcome.kind === "failed") {
    throw shutdownOutcome.error;
  }
}

async function shutdownHarness(resources: HarnessResources): Promise<void> {
  const errors: unknown[] = [];
  if (resources.controlServer !== null) {
    const controlServer = resources.controlServer;
    try {
      await controlServer.close();
      if (controlServer.server.listening) {
        throw new Error("Retention QA control listener remained open after close");
      }
      resources.controlServer = null;
    } catch (error: unknown) {
      controlServer.server.closeAllConnections();
      errors.push(error);
    }
  }
  if (resources.application !== null) {
    const application = resources.application;
    try {
      await closeApplicationWithinDrainPeriod(application);
      if (application.hasOpenListeners()) {
        throw new Error("Retention QA product listener remained open after close");
      }
      resources.application = null;
    } catch (error: unknown) {
      application.forceCloseConnections();
      errors.push(error);
    }
  }

  if (errors.length === 0 && resources.ownedDirectory !== null) {
    try {
      await cleanupOwnedRetentionQaRunDirectory(resources.ownedDirectory);
      resources.ownedDirectory = null;
    } catch (error: unknown) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Retention QA harness cleanup failed");
  }
}

async function closeApplicationWithinDrainPeriod(
  application: RetentionQaHarnessApplication,
): Promise<void> {
  const closePromise = application.close();
  const forceCloseTimer = setTimeout(() => {
    application.forceCloseConnections();
  }, RETENTION_QA_LISTENER_DRAIN_TIMEOUT_MILLISECONDS);
  forceCloseTimer.unref();
  try {
    await closePromise;
  } finally {
    clearTimeout(forceCloseTimer);
  }
}

async function closeStartedApplicationWithoutRacingMutations(
  application: Awaited<ReturnType<typeof createApplication>>,
): Promise<void> {
  const errors: unknown[] = [];
  const schedulerStopPromise = application.retentionScheduler.stop();
  const listenerClosePromise = Promise.allSettled([
    application.managementServer.close(),
    application.artifactServer.close(),
  ]);
  try {
    await schedulerStopPromise;
  } catch (error: unknown) {
    errors.push(error);
  }

  const listenerCloseResults = await listenerClosePromise;
  for (const result of listenerCloseResults) {
    if (result.status === "rejected") {
      errors.push(result.reason);
    }
  }

  try {
    await application.mutationCoordinator.runExclusive(async () => undefined);
  } catch (error: unknown) {
    errors.push(error);
  }
  try {
    await application.close();
  } catch (error: unknown) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Retention QA application cleanup failed");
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
  if (address.address !== LOOPBACK_HOST || address.family !== "IPv4") {
    throw new Error("Retention QA product listeners must bind to 127.0.0.1 over IPv4");
  }
  return `http://${LOOPBACK_HOST}:${address.port}`;
}

type ShutdownSignalLatch = {
  promise: Promise<NodeJS.Signals>;
  received(): boolean;
  dispose(): void;
};

function installShutdownSignalLatch(): ShutdownSignalLatch {
  let receivedSignal: NodeJS.Signals | null = null;
  let resolveSignal!: (signal: NodeJS.Signals) => void;
  const promise = new Promise<NodeJS.Signals>((resolve) => {
    resolveSignal = resolve;
  });
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (receivedSignal !== null) {
      return;
    }
    receivedSignal = signal;
    resolveSignal(signal);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  return {
    promise,
    received: () => receivedSignal !== null,
    dispose() {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    },
  };
}

async function completeStartupPhaseOrShutdown(
  startupPhase: Promise<void>,
  shutdownSignal: Promise<NodeJS.Signals>,
  shutdown: () => Promise<ShutdownOutcome>,
): Promise<boolean> {
  const result = await completeStartupValueOrShutdown(
    startupPhase,
    shutdownSignal,
    shutdown,
  );
  return result.kind === "completed";
}

async function completeStartupValueOrShutdown<T>(
  startupPhase: Promise<T>,
  shutdownSignal: Promise<NodeJS.Signals>,
  shutdown: () => Promise<ShutdownOutcome>,
): Promise<{ kind: "completed"; value: T } | { kind: "shutdown" }> {
  const startupOutcome = startupPhase.then(
    (value) => ({ kind: "completed" as const, value }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  const result = await Promise.race([
    startupOutcome,
    shutdownSignal.then(() => ({ kind: "shutdown" as const })),
  ]);
  if (result.kind === "completed") {
    return result;
  }
  if (result.kind === "failed") {
    throw result.error;
  }

  await shutdown();
  const finalStartupOutcome = await startupOutcome;
  if (
    finalStartupOutcome.kind === "failed" &&
    !(finalStartupOutcome.error instanceof RetentionQaStartupCancelledError)
  ) {
    throw finalStartupOutcome.error;
  }
  return { kind: "shutdown" };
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
